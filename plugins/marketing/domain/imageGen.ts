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
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AppError, ERROR_CODES } from '@umi/plugin-sdk/official-errors'

// ── 常量 ─────────────────────────────────────────────────────────────────────

/** 单次最少/最多张数（产品口径：用户可选 1–4） */
export const IMAGE_MIN_COUNT = 1
export const IMAGE_MAX_COUNT = 4
/** skill 目录名（发布到技能仓后由「技能」页安装；三种落点都探测） */
export const SEEDREAM_SKILL_DIR = 'byted-ark-seedream-skill'
/** 读回本地图片的上限（超了让用户直接开文件夹，别把主进程内存撑爆） */
export const IMAGE_ASSET_MAX_BYTES = 12 * 1024 * 1024
/** 单张生成的超时预算（N 张逐张调用，总预算 = 单张预算 × N，并有 IMAGE_GEN_MAX_TIMEOUT_MS 上限） */
export const IMAGE_GEN_TIMEOUT_MS = 300_000
/** 总预算上限：4 张 × 300s = 1200s 太长，封顶 15 分钟（skill 内部默认 120s/张） */
export const IMAGE_GEN_MAX_TIMEOUT_MS = 900_000
/** 最终提示词上限：与 skill 的 prepareParams（model-routing.js，prompt.length ≤ 3000，UTF-16 口径）对齐，超了在入口直接拒 */
export const IMAGE_MAX_PROMPT_CHARS = 3000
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
import { composePromptList, stripComposedPrompt } from '../shared/promptText'

/** 提示词里是否还有「可见内容」：剥掉历史追加句后，必须至少有一个字母/数字（Unicode 口径）。
 *  raw 模式由 composeSinglePrompt 保证；final 模式是用户原样确认值，必须单独校验（否则「。」/「——」/纯 emoji 也会付费 spawn）。
 *  用 \p{L}\p{N} 而不是固定标点黑名单：破折号/省略号/间隔号/波浪号等标点集合永远补不完。 */
function hasVisiblePromptText(prompt: string): boolean {
  return /[\p{L}\p{N}]/u.test(stripComposedPrompt(prompt))
}

/** 参考图校验：只接受图片 data URL（IPC 层已校验，domain 直调也要挡） */
const REF_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp);base64,/

/**
 * skill 参数中含 base64 参考图时，参数会远超 Windows 命令行 32k 限制。
 * 这时不直接 spawn `node skill ...`，而是 spawn `node -e <runner> skill cfgPath`：
 * runner 从配置文件读 args 再 require(skill)，大参数不经过命令行。
 */
const SKILL_RUNNER_CODE =
  "const fs=require('fs');const Module=require('module');const [skill,cfgPath]=process.argv.slice(1);const cfg=JSON.parse(fs.readFileSync(cfgPath,'utf8'));process.argv=[process.execPath,skill,...cfg.args.slice(1)];Module._load(skill,null,true)"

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
  /** 这张图对应 composedPrompts 的下标（部分失败时 UI 靠它与提示词对齐，不能只按成功图顺序） */
  promptIndex: number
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
   * 实际发给 skill 的完整提示词（逐张生成后：单张=该张；多张=用 \n\n 连起来，供老 UI 兜底）。
   * UI 展示「本次发送提示词」优先用 composedPrompts（逐张一条）。
   */
  composedPrompt: string
  /** 逐张实际发送的完整提示词（长度 = 本次选择的张数） */
  composedPrompts: string[]
  /** stderr 里解析出的进度文案（"2/4" 这类） */
  progress: string[]
  durationMs: number
  /** 逐张生成时失败的张数（部分成功时 >0） */
  failedCount: number
  /** 失败的张下标（对应 composedPrompts）；UI 用它把「第几张」标成未生成 */
  failedIndexes: number[]
}

export interface ImageGenRequest {
  runId: string
  /** 每张图的画面描述（至少 1 条；不足 count 时循环取用） */
  prompts: string[]
  count: number
  size?: '2K' | '3K'
  /**
   * raw（默认）= prompts 是「用户描述」，由主进程追加比例/构图句；
   * final = prompts 是确认页里用户最终确认的完整提示词，原样发送（不再追加，避免二次叠加）。
   */
  promptMode?: 'raw' | 'final'
  /**
   * 逐页参考图（data URL，与 prompts 对齐；每页最多 3 张）。
   * 有值时 skill 走图生图（reference_images），把用户上传的图「放进」生成画面。
   */
  referenceImages?: string[][]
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
    // 参考图 runner 的临时配置含 base64；进程崩溃/强杀时 finish 不会执行，启动时扫掉残留
    this.sweepTmpConfigs()
  }

  /** 清掉上次异常退出遗留的 skill 参数临时文件（只删本模块固定前缀，避免误删用户文件） */
  private sweepTmpConfigs(): void {
    try {
      const dir = join(this.dataDir, 'plugins', 'marketing', 'tmp')
      if (!existsSync(dir)) return
      for (const name of readdirSync(dir)) {
        if (!/^skill-args-.*\.json$/.test(name)) continue
        try {
          unlinkSync(join(dir, name))
        } catch {
          /* 单文件清理失败不影响启动 */
        }
      }
    } catch {
      /* 临时目录不可读：不影响生成 */
    }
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

  /**
   * 生成：L1 真出图；任何前提不满足都显式降级到 L3（提示词卡），不抛裸错。
   *
   * 2026-12 修复（用户反馈「选 1 张能生成，选 2 张及以上不能生成」）：
   *   旧实现把 N 张拼成一句「生成 N 张一组的连贯插画」并把 `--sequential/--count` 传给 skill。
   *   但安装的 byted-ark-seedream-skill v5.2.6 内置模型注册表只接受 count=1，sequential 不支持，
   *   skill 会以「Seedream 5.0 Flash 不支持 sequential」退出 1 → 适配器降级 L3，用户看到「不能生成」。
   *   现在改为**逐张调用**：N 张 = N 次单图调用，每次一张独立提示词；不再传 sequential/count。
   *   代价是 N 次计费/耗时（用户自己选张数），换来的是版本无关的确定行为与可逐张改词。
   */
  async generate(request: ImageGenRequest): Promise<ImageGenResult> {
    const startedAt = this.now()
    const count = Math.floor(Number(request?.count))
    const promptMode: 'raw' | 'final' = request?.promptMode === 'final' ? 'final' : 'raw'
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

    // final 模式是「确认页逐条确认过的最终值」：条数必须和张数一一对应，
    // 否则不足会静默循环补齐、多余会静默丢弃（IPC 直调时是付费行为，不能靠 UI 自觉）
    if (promptMode === 'final' && prompts.length !== count) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '最终提示词条数必须与配图张数一致', {
        field: 'prompts',
        reason: 'image-final-count-mismatch',
        prompts: prompts.length,
        count
      })
    }

    // 最终提示词：raw 模式追加比例/构图句，final 模式原样使用（确认页里用户已看过/改过）
    const finalPrompts = this.resolvePrompts(prompts, count, promptMode)
    // 组装后可能出现空串/纯标点（如用户只填了「。」）：raw 由 compose 兜住，final 原样值也要挡，
    // 否则会拿空 prompt 去 spawn（skill 白跑一次、用户付费）。
    if (!finalPrompts.length || finalPrompts.some((p) => !hasVisiblePromptText(p))) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '提示词不能为空（每张都要有画面描述）', {
        field: 'prompts'
      })
    }
    // 长度口径必须与 skill 的 validateParams 一致（UTF-16 length，不是 code point）
    const oversize = finalPrompts.find((p) => p.length > IMAGE_MAX_PROMPT_CHARS)
    if (oversize !== undefined) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `单张提示词不能超过 ${IMAGE_MAX_PROMPT_CHARS} 字`, {
        field: 'prompts',
        max: IMAGE_MAX_PROMPT_CHARS,
        actual: oversize.length
      })
    }
    const composedPrompt = this.joinPrompts(finalPrompts)
    const cards = this.buildCards(finalPrompts)
    const allIndexes = finalPrompts.map((_, index) => index)
    if (!this.enabled) {
      return this.degraded(IMAGE_GEN_REASONS.disabled, cards, [], startedAt, composedPrompt, finalPrompts, allIndexes)
    }
    const script = this.findSkillScript()
    if (!script) {
      return this.degraded(IMAGE_GEN_REASONS.skillMissing, cards, [], startedAt, composedPrompt, finalPrompts, allIndexes)
    }

    const root = assetRoot(this.dataDir, runId)
    const env = this.buildEnv(root)
    // Key 只读一次：N 张逐次调用共用同一把，避免中途配置变化导致半组成功半组失败
    const apiKey = this.readApiKey ? await this.readApiKey().catch(() => null) : null
    if (apiKey) env.ANTHROPIC_AUTH_TOKEN = apiKey

    // 总预算随张数放大（skill 内部 120s/张；固定 300s 会让 3-4 张在慢模型下稳定丢尾），再封顶
    const deadline = startedAt + Math.min(this.timeoutMs * finalPrompts.length, IMAGE_GEN_MAX_TIMEOUT_MS)
    const images: ImageGenImage[] = []
    const progress: string[] = []
    const failedIndexes: number[] = []
    let firstFailure: string | null = null
    for (let index = 0; index < finalPrompts.length; index += 1) {
      const remaining = deadline - this.now()
      if (remaining <= 0) {
        // 总预算用完：剩余张数按失败计（保留已成功的图，不整批作废）
        for (let rest = index; rest < finalPrompts.length; rest += 1) failedIndexes.push(rest)
        firstFailure = firstFailure ?? IMAGE_GEN_REASONS.skillFailed
        this.log(`[images] 总超时 run=${runId} 已完成 ${index}/${finalPrompts.length}`)
        break
      }
      // 逐页参考图：只接受图片 data URL、每页最多 3 张；非法直接拒绝（不把脏字符串塞进子进程）
      const pageRefs = request.referenceImages?.[index]
      const references = Array.isArray(pageRefs) ? pageRefs.slice(0, 3) : []
      if (references.some((ref) => typeof ref !== 'string' || !REF_IMAGE_DATA_URL_RE.test(ref))) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '参考图必须是 png/jpeg/webp 图片', {
          field: 'referenceImages',
          index
        })
      }
      const args = this.buildArgs(script, finalPrompts[index], request.size, references)
      // skill 自带的 HTTP 超时（ARK_SEEDREAM_TIMEOUT_MS）默认 120s；这里按「本次单张预算」下发，
      // 否则固定 120s 会让「单张 300s」形同虚设，慢图会被 skill 先超时掉。
      const callBudget = Math.max(1000, Math.min(this.timeoutMs, remaining))
      const callEnv = { ...env, ARK_SEEDREAM_TIMEOUT_MS: String(callBudget) }
      const outcome = await this.runSkill(args, callEnv, callBudget)
      // 保留 skill 自己吐的进度（单张时是 1/1），再追加整体进度，UI 侧能看出「第几张/共几张」
      if (outcome.progress.length) progress.push(...outcome.progress)
      progress.push(`${index + 1}/${finalPrompts.length}`)
      if (!outcome.ok || !outcome.images.length) {
        failedIndexes.push(index)
        firstFailure = firstFailure ?? (outcome.ok ? IMAGE_GEN_REASONS.emptyResult : outcome.reason)
        this.log(
          `[images] skill 失败 run=${runId} index=${index + 1}/${finalPrompts.length} reason=${
            outcome.ok ? IMAGE_GEN_REASONS.emptyResult : outcome.reason
          }`
        )
        continue
      }
      for (const item of outcome.images) {
        const localPath = typeof item.localPath === 'string' ? item.localPath : null
        images.push({
          url: typeof item.url === 'string' ? item.url : '',
          localPath,
          assetRel: toAssetRel(root, localPath),
          downloadOk: item.downloadOk === true,
          promptIndex: index
        })
      }
    }
    if (!images.length) {
      return this.degraded(
        firstFailure ?? IMAGE_GEN_REASONS.emptyResult,
        cards,
        progress,
        startedAt,
        composedPrompt,
        finalPrompts,
        failedIndexes
      )
    }
    return {
      level: 'L1',
      reason: null,
      images,
      cards,
      composedPrompt,
      composedPrompts: finalPrompts,
      progress,
      durationMs: Math.max(0, this.now() - startedAt),
      failedCount: failedIndexes.length,
      failedIndexes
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

  /** 逐张解析最终提示词：raw 追加画面句，final 原样；不足 count 时循环取用 */
  private resolvePrompts(prompts: string[], count: number, mode: 'raw' | 'final'): string[] {
    const items = prompts.map((p) => (typeof p === 'string' ? p.trim() : '')).filter(Boolean)
    if (!items.length) return []
    if (mode === 'final') {
      // final：用户在确认页里逐张看过/改过，原样发送（不足 count 才循环补齐）
      return Array.from({ length: count }, (_, index) => items[index % items.length])
    }
    return composePromptList(items, count)
  }

  /** 多张时用空行连接（老 UI / 索引只存一个字符串时的兜底展示） */
  private joinPrompts(prompts: string[]): string {
    return prompts.length === 1 ? prompts[0] : prompts.join('\n\n')
  }

  /**
   * 单次调用 argv：只跑「一张图」。
   * - 不传 `--sequential/--count`：v5.2.6 内置模型只接受 count=1，传了直接 capability 报错退出 1
   *   （这正是「选 2 张及以上不能生成」的根因）；
   * - `--prompt=<prompt>` 必须是**单个 token**：skill 的 parseArgv 只把「下一个不以 -- 开头的 token」
   *   当作 `--prompt` 的值；用户提示词可以从别的工具粘贴成 `--ar 3:4` 这类以 -- 开头的文本，
   *   分两个 token 传会被当成未知 flag（实测 skill 实际发送的是 "true"），且 argv 会出现
   *   `--api-key` 字样。单 token 形式 skill 已验证可原样解析。
   * - 传 `--optimize false`：让用户在确认页看到的提示词就是**实际请求**的提示词，不做隐藏增强。
   * - 安全红线：`--api-key` / `--save-api-key` 绝不作为独立 flag 出现。
   */
  private buildArgs(script: string, prompt: string, size?: '2K' | '3K', references: string[] = []): string[] {
    const args = [
      script,
      `--prompt=${prompt}`,
      '--size',
      size ?? '2K',
      '--response_format',
      'jpeg',
      '--watermark',
      'false',
      '--optimize',
      'false'
    ]
    if (references.length) {
      // skill 自动从 reference_images 推断 image-to-image；JSON 数组形式（最多 3 张/页）
      args.push('--reference_images', JSON.stringify(references))
    }
    return args
  }

  private buildEnv(root: string): Record<string, string> {
    // 只递「跑起来必需」的环境变量：`...process.env` 会把宿主里其它密钥/令牌一起交给外部脚本
    const env: Record<string, string> = {}
    for (const key of CHILD_ENV_WHITELIST) {
      const value = process.env[key]
      if (typeof value === 'string' && value) env[key] = value
    }
    // 保存目录：不设它 skill 会写用户桌面（删记录也不删图）
    env.ARK_SEEDREAM_SAVE_PATH = root
    // ARK_SEEDREAM_TIMEOUT_MS 不在这里固定：逐张循环按「本次单张预算」覆盖下发（见 generate 循环）
    return env
  }

  /** L3 提示词卡：逐张一条（用户复制到任意生图工具，第 i 条对应第 i 张） */
  private buildCards(prompts: string[]): ImageGenCard[] {
    return prompts.map((prompt, index) => ({
      prompt,
      aspect: '3:4',
      note: prompts.length > 1 ? `第 ${index + 1}/${prompts.length} 张（逐张生成）` : '单张首图'
    }))
  }

  private degraded(
    reason: string,
    cards: ImageGenCard[],
    progress: string[],
    startedAt: number,
    composedPrompt = '',
    composedPrompts: string[] = [],
    failedIndexes: number[] = []
  ): ImageGenResult {
    return {
      level: 'L3',
      reason,
      images: [],
      cards,
      composedPrompt,
      composedPrompts,
      progress,
      durationMs: Math.max(0, this.now() - startedAt),
      failedCount: failedIndexes.length,
      failedIndexes
    }
  }

  /** 真跑 skill：收 stderr 进度 + 末段 JSON；失败给可分支 reason。timeoutMs 由逐张循环按总预算分配 */
  private runSkill(
    args: string[],
    env: Record<string, string>,
    timeoutMs: number
  ): Promise<{ ok: true; images: Array<Record<string, unknown>>; progress: string[] } | { ok: false; reason: string; progress: string[] }> {
    return new Promise((resolvePromise) => {
      const progress: string[] = []
      let stdout = ''
      let stderr = ''
      let settled = false
      let child: ChildLike
      let cfgPath: string | null = null
      const finish = (value: { ok: true; images: Array<Record<string, unknown>>; progress: string[] } | { ok: false; reason: string; progress: string[] }): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        // 参考图走配置文件时，子进程结束后清理临时配置（避免 base64 残留在 tmp）
        if (cfgPath) {
          try {
            unlinkSync(cfgPath)
          } catch {
            /* 清理失败不影响结果 */
          }
          cfgPath = null
        }
        resolvePromise(value)
      }
      const timer = setTimeout(() => {
        try {
          child?.kill?.()
        } catch {
          /* 忽略 */
        }
        finish({ ok: false, reason: IMAGE_GEN_REASONS.skillFailed, progress })
      }, timeoutMs)

      // 参数里有大块 base64（参考图）时不能直接上命令行：写配置文件 + 用 runner 读回 args
      let spawnArgs = args
      if (args.some((arg) => typeof arg === 'string' && arg.length > 8000)) {
        try {
          const dir = join(this.dataDir, 'plugins', 'marketing', 'tmp')
          mkdirSync(dir, { recursive: true })
          cfgPath = join(dir, `skill-args-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`)
          writeFileSync(cfgPath, JSON.stringify({ args }), 'utf8')
          spawnArgs = ['-e', SKILL_RUNNER_CODE, args[0], cfgPath]
        } catch {
          finish({ ok: false, reason: IMAGE_GEN_REASONS.skillFailed, progress })
          return
        }
      }
      try {
        child = this.spawnImpl(this.nodePath, spawnArgs, { env, windowsHide: true })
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
