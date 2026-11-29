// plugins/marketing/domain/imageGen.ts —— 配图生成：复用 byted-ark-seedream-skill（M3a）
//
// 为什么是「适配外部 skill」而不是自己重写生图：
//   用户已有的 `byted-ark-seedream-skill`（MIT）已经封装了 Seedream 的文生图/连贯组图、
//   平台 Key 检测与落盘，复用它比内嵌一份生图调用更省维护；代价是它是个外部可执行依赖，
//   于是这里必须做**显式降级**——skill 不在 / 没 Key / 调用失败时，不静默失败、也不
//   静默换兜底图（对照项目就干过「换随机 prompt 再试」的静默降质），而是降级成
//   「配图提示词卡」让用户复制到任意工具生成。
//
// 安全红线（对着 AGENTS §6 密钥规则）：
//   - **绝不用 `--api-key`**（会进进程命令行，同机进程可读）；Key 只走 env `ANTHROPIC_AUTH_TOKEN`。
//   - **绝不传 `--save-api-key`**：那会让 skill 把 Key 写进 openclaw.json，违反「密钥不进配置」。
//   - 落盘目录强制 `ARK_SEEDREAM_SAVE_PATH=<dataDir>/plugins/marketing/assets/<runId>`，
//     否则 skill 默认写用户桌面（污染用户目录，且删记录不删图）。
//
// 边界：纯 Node 可测——spawn / exists / 时钟 / Key 读取全部注入，不 import electron。

import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AppError, ERROR_CODES } from '../../../plugin-sdk/src/official-errors'

// ── 常量 ─────────────────────────────────────────────────────────────────────

/** 单次最少/最多张数（产品口径：用户可选 1–4） */
export const IMAGE_MIN_COUNT = 1
export const IMAGE_MAX_COUNT = 4
/** skill 目录名（发布到技能仓后由「技能」页安装；三种落点都探测） */
export const SEEDREAM_SKILL_DIR = 'byted-ark-seedream-skill'
/** 读回本地图片的上限（超了让用户直接开文件夹，别把主进程内存撑爆） */
export const IMAGE_ASSET_MAX_BYTES = 12 * 1024 * 1024
/** 单次生成整体超时（skill 内部默认 120s/张；组图 4 张要留够） */
export const IMAGE_GEN_TIMEOUT_MS = 300_000
/** 连贯组图张数靠 prompt 语义触发（skill 的 --count 不透传 API），这句必须拼进去 */
export const SEQUENTIAL_PROMPT_TEMPLATE = (count: number, items: string) =>
  `生成 ${count} 张一组的连贯插画/图片：${items}。统一画风，保持风格一致。`
export const CHILD_ENV_WHITELIST = [
  'PATH',
  'Path',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'HOME',
  'LANG',
  'LC_ALL'
] as const

export { SINGLE_PROMPT_NOTE } from '../shared/promptText'
import { SINGLE_PROMPT_NOTE as SINGLE_PROMPT_NOTE_VALUE } from '../shared/promptText'

// ── 类型 ─────────────────────────────────────────────────────────────────────

export type ImageGenLevel = 'L1' | 'L3'

/** 降级原因（前端按 reason 分支给文案，不解析 message） */
export const IMAGE_GEN_REASONS = {
  disabled: 'imagery-disabled',
  skillMissing: 'skill-not-installed',
  noApiKey: 'skill-no-api-key',
  skillFailed: 'skill-failed',
  emptyResult: 'skill-empty-result',
  badCount: 'bad-count'
} as const

// ── Key：独立配置优先，未配置回落到模型配置页（M3a 设置入口） ────────────────────

/** Key 来源：plugin=插件设置里单独填的；model=复用模型配置页里 `ark-` 前缀的 provider key */
export type ImageApiKeySource = 'plugin' | 'model' | 'none'

export interface ImageApiKeyResolution {
  key: string | null
  source: ImageApiKeySource
}

/** Ark Key 形态：与 skill 内部 validateArkKey 同口径（generate.js:184，`ark-` + 至少 1 位主体） */
export const ARK_KEY_RE = /^ark-[A-Za-z0-9._-]+$/

export function isArkKey(value: unknown): value is string {
  return typeof value === 'string' && ARK_KEY_RE.test(value.trim())
}

/**
 * 决定本次生图用哪把 Key。
 *
 * 顺序：插件单独配置 > 模型配置页回退 > 没有。
 * 为什么不把两把 key 都传：skill 只接受一把，显式裁决并回传 source 才能在 UI 上
 * 告诉用户「当前用的是复用 Key」，避免用户以为自己在设置页填过。
 */
export function pickImageApiKey(pluginKey: unknown, modelKey: unknown): ImageApiKeyResolution {
  const own = typeof pluginKey === 'string' ? pluginKey.trim() : ''
  if (own) return { key: own, source: 'plugin' }
  const fallback = typeof modelKey === 'string' ? modelKey.trim() : ''
  if (fallback) return { key: fallback, source: 'model' }
  return { key: null, source: 'none' }
}

export interface ImageGenImage {
  /** 在线地址（下载失败时给用户手动保存） */
  url: string
  /** skill 报告的本地绝对路径 */
  localPath: string | null
  /** 相对 assets 根的可读路径（经 asset:read 打开）；null = 不在受控目录内 */
  assetRel: string | null
  downloadOk: boolean
}

/** L3 降级产物：提示词卡（用户复制到任意生图工具） */
export interface ImageGenCard {
  prompt: string
  aspect: string
  note: string
}

export interface ImageGenResult {
  level: ImageGenLevel
  /** L3 时必有：为什么没出图 */
  reason: string | null
  images: ImageGenImage[]
  cards: ImageGenCard[]
  /**
   * 实际发给 skill 的完整提示词（= 用户描述 + 主进程追加的比例/构图句，
   * 或组图模板）。UI 的「本次提示词」必须显示它，而不是用户草稿。
   */
  composedPrompt: string
  /** stderr 里解析出的进度文案（"2/4" 这类） */
  progress: string[]
  durationMs: number
}

export interface ImageGenRequest {
  runId: string
  /** 每张图的画面描述（至少 1 条；不足 count 时循环取用） */
  prompts: string[]
  count: number
  size?: '2K' | '3K'
}

export interface SpawnLike {
  (command: string, args: string[], options: Record<string, unknown>): ChildLike
}
export interface ChildLike {
  stdout?: { on(event: 'data', cb: (chunk: Buffer | string) => void): void } | null
  stderr?: { on(event: 'data', cb: (chunk: Buffer | string) => void): void } | null
  on(event: 'error', cb: (e: Error) => void): void
  on(event: 'close', cb: (code: number | null) => void): void
  kill?: () => void
}

export interface ImageGenOptions {
  /** `<dataDir>`：资产落到 `<dataDir>/plugins/marketing/assets/<runId>` */
  dataDir: string
  /** 跑 skill 的 node（宿主便携 node） */
  nodePath: string
  /** skill 候选目录（按顺序探测），由装配层给（插件不自己摸宿主路径） */
  skillDirs: string[]
  /** 读 Key（主进程从 safeStorage 取；没有就 null → 仍会尝试 skill 自带检测） */
  readApiKey?: () => Promise<string | null>
  /** 记录开关（默认开） */
  enabled?: boolean
  spawnImpl?: SpawnLike
  existsImpl?: (path: string) => boolean
  now?: () => number
  timeoutMs?: number
  logger?: (message: string) => void
}

// ── 工具 ─────────────────────────────────────────────────────────────────────

/** 资产根（固定）：所有读写都必须先落到这里，再看 runId 子目录 */
function assetsBase(dataDir: string): string {
  return join(dataDir, 'plugins', 'marketing', 'assets')
}

function assetRoot(dataDir: string, runId: string): string {
  return join(assetsBase(dataDir), runId)
}

/**
 * runId 白名单：它会被拼进文件路径（读资产、以及交给 skill 的保存目录）。
 * 不校验的话 `runId='../../..'` 能把「根」整体抬出 assets，前缀校验随之失效
 * （对抗审查 B2 实测：可读同盘任意文件）。
 */
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function requireRunId(value: unknown): string {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!id || !RUN_ID_RE.test(id) || id === '.' || id === '..') {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'runId 非法（只允许字母数字与 ._-，且不得以 . 开头）', {
      field: 'runId'
    })
  }
  return id
}

/**
 * 从任意文本里抽出所有「括号平衡的 JSON 对象」。
 * 字符串感知：跳过字符串里的 `{` `}` 与转义，避免被正文里的花括号带偏。
 */
function extractJsonObjects(raw: string): unknown[] {
  const out: unknown[] = []
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] !== '{') continue
    let depth = 0
    let inString = false
    let escaped = false
    for (let j = i; j < raw.length; j += 1) {
      const ch = raw[j]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') {
        inString = true
        continue
      }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          try {
            out.push(JSON.parse(raw.slice(i, j + 1)))
            i = j
          } catch {
            /* 不是合法 JSON，继续找下一个 '{' */
          }
          break
        }
      }
    }
  }
  return out
}

function mimeOf(file: string): string {
  switch (extname(file).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    case '.gif':
      return 'image/gif'
    default:
      return 'image/png'
  }
}

function toAssetRel(root: string, localPath: string | null): string | null {
  if (!localPath) return null
  const rel = relative(root, resolve(localPath))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.split(sep).join('/')
}

/** 从 stderr 抽「(2/4)」这类进度：skill 的真实输出是 `[生成中] ██… 50% (2/4) · 12.3s` */
function parseProgress(line: string): string | null {
  const m = /\((\d+)\/(\d+)\)/.exec(line)
  return m ? `${m[1]}/${m[2]}` : null
}

// ── 服务 ─────────────────────────────────────────────────────────────────────

export class ImageGenService {
  private readonly dataDir: string
  private readonly nodePath: string
  private readonly skillDirs: string[]
  private readonly readApiKey?: () => Promise<string | null>
  private readonly enabled: boolean
  private readonly spawnImpl: SpawnLike
  private readonly existsImpl: (path: string) => boolean
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly logger?: (message: string) => void

  constructor(options: ImageGenOptions) {
    if (!options || typeof options !== 'object') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ImageGenService 需要注入式依赖配置')
    }
    if (!options.dataDir) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'ImageGenService 缺少依赖: dataDir')
    }
    this.dataDir = options.dataDir
    this.nodePath = options.nodePath
    this.skillDirs = Array.isArray(options.skillDirs) ? options.skillDirs : []
    this.readApiKey = options.readApiKey
    this.enabled = options.enabled !== false
    this.spawnImpl = options.spawnImpl ?? (nodeSpawn as unknown as SpawnLike)
    this.existsImpl = options.existsImpl ?? ((p: string) => existsSync(p))
    this.now = options.now ?? (() => Date.now())
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : IMAGE_GEN_TIMEOUT_MS
    this.logger = options.logger
  }

  isEnabled(): boolean {
    return this.enabled
  }

  /** 找已安装的 skill 入口脚本；找不到返回 null（调用方据此降级） */
  findSkillScript(): string | null {
    for (const dir of this.skillDirs) {
      const script = join(dir, 'scripts', 'generate.js')
      try {
        if (this.existsImpl(script)) return script
      } catch {
        /* 目录不可读按未安装处理 */
      }
    }
    return null
  }

  /** 默认 skill 候选目录（装配层也可覆盖）：便携技能目录 / 内置技能目录 / 旧版 ~/.openclaw */
  static defaultSkillDirs(dataDir: string): string[] {
    return [
      join(dataDir, 'config', '.openclaw', 'skills', SEEDREAM_SKILL_DIR),
      join(dataDir, 'openclaw', 'node_modules', 'openclaw', 'skills', SEEDREAM_SKILL_DIR),
      join(homedir(), '.openclaw', 'skills', SEEDREAM_SKILL_DIR)
    ]
  }

  /** 生成：L1 真出图；任何前提不满足都显式降级到 L3（提示词卡），不抛裸错 */
  async generate(request: ImageGenRequest): Promise<ImageGenResult> {
    const startedAt = this.now()
    const count = Math.floor(Number(request?.count))
    const prompts = (Array.isArray(request?.prompts) ? request!.prompts : [])
      .map((p) => (typeof p === 'string' ? p.trim() : ''))
      .filter(Boolean)
    if (!Number.isFinite(count) || count < IMAGE_MIN_COUNT || count > IMAGE_MAX_COUNT) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配图张数只能是 ${IMAGE_MIN_COUNT}–${IMAGE_MAX_COUNT}`, {
        field: 'count',
        min: IMAGE_MIN_COUNT,
        max: IMAGE_MAX_COUNT,
        actual: request?.count
      })
    }
    if (!prompts.length) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少配图描述（prompts 至少 1 条）', { field: 'prompts' })
    }
    // runId 会拼进文件路径（读资产 / 交给 skill 的保存目录），必须白名单校验（对抗审查 B2）
    const runId = requireRunId(request?.runId)

    const cards = this.buildCards(prompts, count)
    if (!this.enabled) {
      return this.degraded(IMAGE_GEN_REASONS.disabled, cards, [], startedAt, this.composePrompt(prompts, count))
    }
    const script = this.findSkillScript()
    if (!script) {
      return this.degraded(IMAGE_GEN_REASONS.skillMissing, cards, [], startedAt, this.composePrompt(prompts, count))
    }

    const root = assetRoot(this.dataDir, runId)
    const composedPrompt = this.composePrompt(prompts, count)
    const args = this.buildArgs(script, composedPrompt, count, request.size)
    // 只递「跑起来必需」的环境变量：`...process.env` 会把宿主里其它密钥/令牌一起交给外部脚本
    const env: Record<string, string> = {}
    for (const key of CHILD_ENV_WHITELIST) {
      const value = process.env[key]
      if (typeof value === 'string' && value) env[key] = value
    }
    // 保存目录：不设它 skill 会写用户桌面（删记录也不删图）
    env.ARK_SEEDREAM_SAVE_PATH = root
    // skill 内部默认 120s/张；组图给足（它自己读这个变量）
    env.ARK_SEEDREAM_TIMEOUT_MS = '120000'
    const apiKey = this.readApiKey ? await this.readApiKey().catch(() => null) : null
    if (apiKey) env.ANTHROPIC_AUTH_TOKEN = apiKey

    const outcome = await this.runSkill(args, env)
    if (!outcome.ok) {
      this.log(`[images] skill 失败 run=${runId} reason=${outcome.reason}`)
      return this.degraded(outcome.reason, cards, outcome.progress, startedAt, composedPrompt)
    }
    const images: ImageGenImage[] = []
    for (const item of outcome.images) {
      const localPath = typeof item.localPath === 'string' ? item.localPath : null
      images.push({
        url: typeof item.url === 'string' ? item.url : '',
        localPath,
        assetRel: toAssetRel(root, localPath),
        downloadOk: item.downloadOk === true
      })
    }
    if (!images.length) {
      return this.degraded(IMAGE_GEN_REASONS.emptyResult, cards, outcome.progress, startedAt, composedPrompt)
    }
    return {
      level: 'L1',
      reason: null,
      images,
      cards,
      composedPrompt,
      progress: outcome.progress,
      durationMs: Math.max(0, this.now() - startedAt)
    }
  }

  /** 读回本地图片 → dataURL（渲染端 <img> 直接可用）；越界/超限一律拒绝 */
  readAsset(runId: string, relPath: string): { dataUrl: string; mime: string; bytes: number } {
    const id = requireRunId(runId)
    const rel = typeof relPath === 'string' ? relPath.trim() : ''
    if (!rel) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '缺少 relPath', { field: 'relPath' })
    }
    const base = resolve(assetsBase(this.dataDir))
    const root = resolve(assetRoot(this.dataDir, id))
    // 双重前缀校验：① runId 拼出来的根必须在固定 assets 根之内；② 目标必须在根之内
    if (root !== base && !root.startsWith(base + sep)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '资产路径越界（runId）', { field: 'runId' })
    }
    const target = resolve(root, rel)
    // 路径穿越守卫：解析后必须仍在 assets/<runId> 之内
    if (target !== root && !target.startsWith(root + sep)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '资产路径越界', { field: 'relPath' })
    }
    if (!this.existsImpl(target)) {
      throw new AppError(ERROR_CODES.NOT_FOUND, `图片不存在: ${rel}`, { field: 'relPath' })
    }
    // 符号链接守卫：resolve 只能防 ..，防不住「受控目录里指向外部的软链」
    try {
      const realRoot = realpathSync(root)
      const realTarget = realpathSync(target)
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '资产路径越界（软链）', { field: 'relPath' })
      }
    } catch (e) {
      if (e instanceof AppError) throw e
      throw new AppError(ERROR_CODES.NOT_FOUND, `图片不存在: ${rel}`, { field: 'relPath' })
    }
    const size = statSync(target).size
    if (size > IMAGE_ASSET_MAX_BYTES) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '图片过大（>12MB），请直接打开所在文件夹', {
        field: 'relPath',
        bytes: size
      })
    }
    const mime = mimeOf(target)
    return {
      dataUrl: `data:${mime};base64,${readFileSync(target).toString('base64')}`,
      mime,
      bytes: size
    }
  }

  // ── 内部 ───────────────────────────────────────────────────────────────────

  /** 组装实际发给 skill 的提示词（单张补比例句；组图用连贯模板） */
  private composePrompt(prompts: string[], count: number): string {
    return count > 1
      ? SEQUENTIAL_PROMPT_TEMPLATE(count, prompts.slice(0, count).join('；'))
      : `${prompts[0]}。${SINGLE_PROMPT_NOTE_VALUE}`
  }

  private buildArgs(script: string, composed: string, count: number, size?: '2K' | '3K'): string[] {
    const args = [script, '--prompt', composed, '--size', size ?? '2K', '--response_format', 'jpeg', '--watermark', 'false']
    // 组图必须同时给 sequential + count（张数靠 prompt 语义，count 供 skill 本地校验/进度）
    if (count > 1) args.push('--sequential', 'true', '--count', String(count))
    // 安全红线：这两个参数**永不**出现
    // --api-key（进命令行）、--save-api-key（把 Key 写进配置文件）
    return args
  }

  private buildCards(prompts: string[], count: number): ImageGenCard[] {
    // 组图是「一次生成 N 张」，所以只给**一张**整组提示词卡；
    // 按张生成 N 张同文卡（每张都写「生成 N 张一组」）是自相矛盾的（对抗审查 R2）。
    if (count > 1) {
      const items = prompts.slice(0, count).join('；')
      return [
        {
          prompt: SEQUENTIAL_PROMPT_TEMPLATE(count, items),
          aspect: '3:4',
          note: `整组 ${count} 张（一次生成，风格统一）`
        }
      ]
    }
    return [{ prompt: `${prompts[0]}。${SINGLE_PROMPT_NOTE_VALUE}`, aspect: '3:4', note: '单张首图' }]
  }

  private degraded(
    reason: string,
    cards: ImageGenCard[],
    progress: string[],
    startedAt: number,
    composedPrompt = ''
  ): ImageGenResult {
    return {
      level: 'L3',
      reason,
      images: [],
      cards,
      composedPrompt,
      progress,
      durationMs: Math.max(0, this.now() - startedAt)
    }
  }

  /** 真跑 skill：收 stderr 进度 + 末段 JSON；失败给可分支 reason */
  private runSkill(
    args: string[],
    env: Record<string, string>
  ): Promise<{ ok: true; images: Array<Record<string, unknown>>; progress: string[] } | { ok: false; reason: string; progress: string[] }> {
    return new Promise((resolvePromise) => {
      const progress: string[] = []
      let stdout = ''
      let stderr = ''
      let settled = false
      let child: ChildLike
      const finish = (value: { ok: true; images: Array<Record<string, unknown>>; progress: string[] } | { ok: false; reason: string; progress: string[] }): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise(value)
      }
      const timer = setTimeout(() => {
        try {
          child?.kill?.()
        } catch {
          /* 忽略 */
        }
        finish({ ok: false, reason: IMAGE_GEN_REASONS.skillFailed, progress })
      }, this.timeoutMs)

      try {
        child = this.spawnImpl(this.nodePath, args, { env, windowsHide: true })
      } catch (e) {
        finish({ ok: false, reason: IMAGE_GEN_REASONS.skillMissing, progress })
        return
      }
      child.stdout?.on('data', (chunk) => {
        stdout += String(chunk)
      })
      child.stderr?.on('data', (chunk) => {
        const text = String(chunk)
        stderr += text
        for (const line of text.split(/\r?\n/)) {
          const p = parseProgress(line)
          if (p) progress.push(p)
        }
      })
      child.on('error', () => finish({ ok: false, reason: IMAGE_GEN_REASONS.skillMissing, progress }))
      child.on('close', (code) => {
        const parsed = this.parseStdout(stdout)
        if (code !== 0 || !parsed || parsed.success !== true) {
          // 「没 Key」要和「技能挂了」分开报：前者用户能自己配 Key，后者只能报障。
          // skill 的真实提示是「未检测到有效的 Agent Plan API Key」（generate.js 的 Key 检测分支），
          // 这里按关键词判（它是外部脚本，没有结构化 reason 可用）。
          const noKey = !parsed && !stdout.trim() && /api[\s_-]?key|未检测到|no\s+key/i.test(stderr)
          finish({
            ok: false,
            reason: noKey ? IMAGE_GEN_REASONS.noApiKey : IMAGE_GEN_REASONS.skillFailed,
            progress
          })
          return
        }
        const raw = Array.isArray(parsed.images) ? parsed.images : []
        const images = raw.map((item) => {
          const rec = (item ?? {}) as Record<string, unknown>
          return {
            url: typeof rec.url === 'string' ? rec.url : '',
            localPath: typeof rec.local_path === 'string' ? rec.local_path : null,
            downloadOk: rec.download_success === true
          }
        })
        finish({ ok: true, images, progress })
      })
    })
  }

  /** stdout 是最终 JSON（可能被日志污染）：从后往前找第一个能解析且带 success 的对象 */
  /**
   * stdout 是最终 JSON，但 skill 用 `console.log(JSON.stringify(out, null, 2))` **多行美化**输出
   * （参考实现 generate.js 末尾两处）。逐行 parse 会永远失败 → 配图 100% 降级，
   * 所以这里按「平衡括号块」抽取，再取**最后一个带 success 字段的对象**。
   * 为什么不用 JSON.parse(整段)：stdout 可能混入日志/告警行。
   */
  private parseStdout(raw: string): { success?: unknown; images?: unknown } | null {
    const found = extractJsonObjects(raw)
    for (let i = found.length - 1; i >= 0; i -= 1) {
      const candidate = found[i]
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate) && 'success' in candidate) {
        return candidate as { success?: unknown; images?: unknown }
      }
    }
    return null
  }

  private log(message: string): void {
    this.logger?.(message)
  }
}

export function createImageGenService(options: ImageGenOptions): ImageGenService {
  return new ImageGenService(options)
}
