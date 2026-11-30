// plugins/marketing/main/ipc/prompt.ts —— 提示词管理面 IPC（二期 2a-1）
//
// 一期（promptRegistry/promptOverrides）只在 activate 时读 KV、没有写入口；本文件把覆盖存储
// 与编辑锁接到渲染端。通道统一在 marketing:prompt:* 命名空间，失败走统一信封，渲染端按 code 分支。
//
// 职责边界：
//   - 本文件只做「信封 + 锁 + 转发到一期 store/registry」，不含提示词正文规则（规则真源在 domain）；
//   - 编辑锁（promptLock）只挡写：list/get/lock:status 任何时候都开放，查看不要求 PIN；
//   - save 仍过一期 validateOverride（红线片段/超长/locked），锁是它前面的另一道闸，不替代校验。
//
// 失败统一信封：{ ok:false, error:{ code, message, details? } }，与同目录其它 IPC 同构。

import { channelHandle } from './channelRegistrar'
import { AppError, toErrorEnvelope, type ErrorEnvelope, ERROR_CODES } from '../../../../plugin-sdk/src/official-errors'
import {
  PROMPT_SPECS,
  PROMPT_IDS,
  resolvePrompt,
  type PromptId,
  type PromptOverrideMap
} from '../../domain/promptRegistry'
import { createPromptOverrideStore, type PromptKvLike, type PromptOverrideStore } from '../../domain/promptOverrides'
import { optimizePrompt, type OptimizeGateway } from '../../domain/promptOptimizer'
import type { PromptLock } from './promptLock'

export type PromptIpcResult<T> = { ok: true; data: T } | { ok: false; error: ErrorEnvelope }

export const MARKETING_PROMPT_CHANNELS = {
  list: 'marketing:prompt:list',
  get: 'marketing:prompt:get',
  save: 'marketing:prompt:save',
  rollback: 'marketing:prompt:rollback',
  reset: 'marketing:prompt:reset',
  optimize: 'marketing:prompt:optimize',
  lockStatus: 'marketing:prompt:lock:status',
  lockSet: 'marketing:prompt:lock:set',
  lockClear: 'marketing:prompt:lock:clear'
} as const

export interface PromptIpcDeps {
  kv: PromptKvLike | null
  /** 编辑锁（由 main.ts 用 secrets 装配）；测试可注入内存假锁 */
  lock: PromptLock
  now?: () => number
  /**
   * 复用调用方（main.ts activate）已建的同一个 store：避免 IPC 与运行时 Manager 各持一套
   * 实例。不传则按 kv 自建（测试用）。
   */
  store?: PromptOverrideStore
  /**
   * 写操作（save/rollback/reset）落盘成功后的回调，入参是最新覆盖表。
   * main.ts 用它刷新注入 Manager 的闭包快照——否则改了提示词、本进程 AI 在重启前仍用旧词。
   */
  onPersist?: (overrides: PromptOverrideMap) => void
  /** AI 优化用窄网关（2b）；不传则 optimize 通道回 SETUP/未就绪错误，不影响其余通道 */
  gateway?: OptimizeGateway | null
}

/** 给 UI 的 spec 视图：不带默认正文全文（正文走 get），只带元信息与红线提示 */
function specView(id: PromptId) {
  const spec = PROMPT_SPECS[id]
  return {
    id: spec.id,
    task: spec.task,
    title: spec.title,
    description: spec.description,
    edit: spec.edit,
    requiredFragments: spec.requiredFragments,
    maxChars: spec.maxChars,
    lockedReason: spec.lockedReason ?? null
  }
}

/** 入参形态校验：渲染端契约保证传对象，但畸形直调要回 VALIDATION_ERROR 而不是被 wrap 兜成 DB_ERROR */
function requireObject(input: unknown, channel: string): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${channel} 的入参必须是对象`, { reason: 'prompt-bad-input' })
  }
  return input as Record<string, unknown>
}

/** mode 白名单：非法值若落盘会变成永不生效的幽灵版本（读回 fail-open 回落默认），在入口直接拒 */
function requireEditMode(input: unknown): 'append' | 'full' {
  if (input !== 'append' && input !== 'full') {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'mode 只能是 append 或 full', {
      reason: 'prompt-bad-mode',
      actual: typeof input === 'string' ? input : typeof input
    })
  }
  return input
}

export function registerPromptIpc(deps: PromptIpcDeps): void {
  // 优先复用调用方注入的 store（与运行时 Manager 同源），否则按 kv 自建
  const store: PromptOverrideStore = deps.store ?? createPromptOverrideStore({ kv: deps.kv, now: deps.now })
  const lock = deps.lock

  async function wrap<T>(fn: () => Promise<T>): Promise<PromptIpcResult<T>> {
    try {
      return { ok: true, data: await fn() }
    } catch (e) {
      return { ok: false, error: toErrorEnvelope(e) }
    }
  }

  // 每次调用实时读 KV：二期保存后立即反映，不依赖 activate 时的一次性快照
  async function loadMap(): Promise<PromptOverrideMap> {
    return store.load()
  }

  /** 写操作落盘后：回读最新表并通知调用方刷新运行时闭包，保证「改词即生效、不用重启」 */
  async function persistAndNotify(): Promise<PromptOverrideMap> {
    const overrides = await loadMap()
    deps.onPersist?.(overrides)
    return overrides
  }

  channelHandle(MARKETING_PROMPT_CHANNELS.list, () =>
    wrap(async () => {
      const overrides = await loadMap()
      return {
        specs: PROMPT_IDS.map(specView),
        // 只回活动版本号与版本计数，不回正文全文（正文走 get，避免列表载荷过大）
        overrides: Object.fromEntries(
          PROMPT_IDS.filter((id) => overrides[id]).map((id) => {
            const rec = overrides[id]!
            return [
              id,
              {
                active: rec.active,
                revisionCount: rec.revisions.length,
                latestAt: rec.revisions[rec.revisions.length - 1]?.at ?? null
              }
            ]
          })
        )
      }
    })
  )

  channelHandle(MARKETING_PROMPT_CHANNELS.get, (id: string) =>
    wrap(async () => {
      if (typeof id !== 'string' || !id) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '提示词 id 必须是非空字符串', { reason: 'prompt-bad-id' })
      }
      const overrides = await loadMap()
      const spec = PROMPT_SPECS[id as PromptId]
      if (!spec) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `未知提示词：${id}`, { promptId: id })
      }
      return {
        spec: specView(id as PromptId),
        defaultBody: spec.defaultBody(),
        record: overrides[id as PromptId] ?? null,
        resolution: resolvePrompt(id as PromptId, overrides)
      }
    })
  )

  channelHandle(
    MARKETING_PROMPT_CHANNELS.save,
    (id: string, input: { mode: 'append' | 'full'; body: string; pin?: string | null; origin?: 'user' | 'ai' }) =>
      wrap(async () => {
        if (typeof id !== 'string' || !id) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, '提示词 id 必须是非空字符串', { reason: 'prompt-bad-id' })
        }
        const arg = requireObject(input, MARKETING_PROMPT_CHANNELS.save)
        const mode = requireEditMode(arg.mode)
        await lock.requireUnlocked((arg.pin as string | null | undefined) ?? null)
        // origin 白名单：只许 user/ai，畸形值统一回落 user（默认手动保存），不透传脏值进版本记录
        const origin = arg.origin === 'ai' ? 'ai' : 'user'
        await store.save(id as PromptId, mode, arg.body as string, origin)
        const overrides = await persistAndNotify()
        return { record: overrides[id as PromptId] ?? null, resolution: resolvePrompt(id as PromptId, overrides) }
      })
  )

  channelHandle(
    MARKETING_PROMPT_CHANNELS.rollback,
    (id: string, input: { version: number; pin?: string | null }) =>
      wrap(async () => {
        if (typeof id !== 'string' || !id) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, '提示词 id 必须是非空字符串', { reason: 'prompt-bad-id' })
        }
        const arg = requireObject(input, MARKETING_PROMPT_CHANNELS.rollback)
        await lock.requireUnlocked((arg.pin as string | null | undefined) ?? null)
        await store.rollback(id as PromptId, arg.version as number)
        const overrides = await persistAndNotify()
        return { record: overrides[id as PromptId] ?? null, resolution: resolvePrompt(id as PromptId, overrides) }
      })
  )

  channelHandle(
    MARKETING_PROMPT_CHANNELS.reset,
    (id: string, input: { pin?: string | null } = {}) =>
      wrap(async () => {
        if (typeof id !== 'string' || !id) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, '提示词 id 必须是非空字符串', { reason: 'prompt-bad-id' })
        }
        const arg = requireObject(input ?? {}, MARKETING_PROMPT_CHANNELS.reset)
        await lock.requireUnlocked((arg.pin as string | null | undefined) ?? null)
        await store.reset(id as PromptId)
        const overrides = await persistAndNotify()
        return { record: overrides[id as PromptId] ?? null, resolution: resolvePrompt(id as PromptId, overrides) }
      })
  )

  // AI 优化（2b）：只产草稿、不落库。读操作不要 PIN；落库由用户随后走 save（带 origin:'ai'）。
  channelHandle(
    MARKETING_PROMPT_CHANNELS.optimize,
    (id: string, input: { body?: string; defaultBody?: string } = {}) =>
      wrap(async () => {
        if (typeof id !== 'string' || !id) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, '提示词 id 必须是非空字符串', { reason: 'prompt-bad-id' })
        }
        if (!PROMPT_IDS.includes(id as PromptId)) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, `未知提示词：${id}`, { promptId: id })
        }
        if (!deps.gateway) {
          // 网关未注入（如测试/降级环境）：明确报未就绪，不静默给空草稿
          throw new AppError(ERROR_CODES.SETUP_REQUIRED, 'AI 网关未就绪，无法优化提示词', { reason: 'prompt-optimize-no-gateway' })
        }
        const spec = PROMPT_SPECS[id as PromptId]
        const arg = requireObject(input ?? {}, MARKETING_PROMPT_CHANNELS.optimize)
        // append 规格的待优化对象只能是用户写的补充段；缺 body 时若回退默认段，会把内置默认当成
        // 「补充段」发给模型，语义错误，故显式拒绝（full 规格允许回退默认段——优化默认词本身合法）。
        if (spec.edit === 'append' && !(typeof arg.body === 'string' && arg.body.trim())) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'append 提示词优化必须提供待优化的补充段正文', {
            reason: 'prompt-optimize-missing-body'
          })
        }
        // 待优化正文：full 缺省回退内置默认，保证总有基准；append 已在上面保证 body 非空
        const originalBody =
          typeof arg.body === 'string' && arg.body ? arg.body : spec.defaultBody()
        const result = await optimizePrompt(
          {
            id: spec.id,
            title: spec.title,
            edit: spec.edit,
            requiredFragments: spec.requiredFragments,
            maxChars: spec.maxChars,
            lockedReason: spec.lockedReason ?? null
          },
          originalBody,
          {
            gateway: deps.gateway,
            // append 红线整体复验需要内置默认段
            defaultBody: typeof arg.defaultBody === 'string' ? arg.defaultBody : spec.defaultBody()
          }
        )
        if (!result.ok) {
          // domain 的 PROMPT_* 内容码不在宿主 ERROR_CODES 白名单内。AppError 虽会原样透传非法码，
          // 但那会污染信封契约、让渲染端拿到无法在 ERROR_CODES 分支里处理的码；这里统一成宿主合法码
          // VALIDATION_ERROR，原始 domain 码放进 details.reason 供 UI 精确分支（不依赖 message 文案）。
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, result.error.message, {
            reason: result.error.code,
            ...(result.error.detail ?? {})
          })
        }
        return { draft: result.draft }
      })
  )

  channelHandle(MARKETING_PROMPT_CHANNELS.lockStatus, () =>
    wrap(async () => ({ locked: await lock.isLocked() }))
  )

  channelHandle(
    MARKETING_PROMPT_CHANNELS.lockSet,
    (input: { pin: string; oldPin?: string | null }) =>
      wrap(async () => {
        const arg = requireObject(input, MARKETING_PROMPT_CHANNELS.lockSet)
        await lock.setPin({ pin: arg.pin as string, oldPin: (arg.oldPin as string | null | undefined) ?? null })
        return { locked: true }
      })
  )

  channelHandle(MARKETING_PROMPT_CHANNELS.lockClear, (input: { pin: string }) =>
    wrap(async () => {
      const arg = requireObject(input, MARKETING_PROMPT_CHANNELS.lockClear)
      const { previouslyLocked } = await lock.clearPin({ pin: arg.pin as string })
      return { locked: false, previouslyLocked }
    })
  )
}
