// plugins/marketing/ui/promptEditor.ts —— 提示词设置页纯逻辑（风险分级/锁交互/校验/版本视图/保存闸门）
//
// 为什么单独抽出来：PromptCenter.vue 只负责渲染与转发 IPC，所有「能不能存、要不要确认、版本怎么排」
// 这类规则放纯函数里，才能在 Node 侧打真源码做行为断言（test/prompt-editor.accept.mjs），
// 不依赖挂载 Vue。错误码与 domain/promptRegistry 的 validateOverride 对齐，UI 不另造码。
//
// 与主进程校验的分工：主进程 store.save 内的 validateOverride 是最后一道闸（不可绕过）；
// 这里是它在编辑时的「前置预览」——把会被拒的原因提前、逐条地展示给用户，少一次失败往返。
// 两者对红线/空/超长的判定口径一致（含 append 模式把默认段拼在补充段前再核对）。

import { diffLines, type DiffRow } from './versionDiff'

/** 与主进程 IPC specView 同形（字段逐字对齐，不得加入 specView 不返回的字段，否则测试夹具会与真实数据流脱节） */
export interface PromptSpecView {
  id: string
  task: string
  title: string
  description: string
  edit: 'none' | 'append' | 'full'
  requiredFragments: string[]
  maxChars: number
  lockedReason: string | null
}

export interface PromptRevisionView {
  v: number
  mode: 'append' | 'full'
  body: string
  at: number
  origin: 'user' | 'ai'
}

export interface PromptRecordView {
  active: number
  revisions: PromptRevisionView[]
}

export type RiskLevel = 'high' | 'medium' | 'locked'

export interface RiskAssessment {
  level: RiskLevel
  /** 是否必须弹风险确认（仅高风险） */
  requireConfirm: boolean
  /** 是否允许进入编辑（locked=false） */
  canEdit: boolean
  message: string
  lockedReason: string | null
}

/**
 * 风险分级：
 *   - 护栏类（id 含 .security）改动会影响每一次 AI 产出的事实红线 → 高风险，强制二次确认
 *   - 分镜 JSON 契约等 edit=none → 锁定，根本不允许编辑
 *   - 其余（写作角度、平台规则）→ 中风险，提示但不强制弹窗
 */
export function assessRisk(spec: PromptSpecView): RiskAssessment {
  if (spec.edit === 'none') {
    return {
      level: 'locked',
      requireConfirm: false,
      canEdit: false,
      message: spec.lockedReason ?? '该提示词已锁定，不可编辑',
      lockedReason: spec.lockedReason
    }
  }
  if (spec.id.includes('.security')) {
    return {
      level: 'high',
      requireConfirm: true,
      canEdit: true,
      message: '这是护栏提示词，改动会影响此后每一次 AI 产出的事实红线，请确认你清楚后果。',
      lockedReason: null
    }
  }
  return {
    level: 'medium',
    requireConfirm: false,
    canEdit: true,
    message: '改动只影响对应风格/平台口径，可随时回滚到历史版本。',
    lockedReason: null
  }
}

export interface LockGate {
  canView: boolean
  canEditWithoutPin: boolean
  needPinForWrite: boolean
  pinReady: boolean
}

/** 编辑锁在 UI 侧的交互态：查看永远开放；上锁后写动作必须有非空 PIN */
export function lockGate(state: { locked: boolean; pin?: string | null }): LockGate {
  const pin = typeof state.pin === 'string' ? state.pin : ''
  return {
    canView: true,
    canEditWithoutPin: !state.locked,
    needPinForWrite: state.locked === true,
    pinReady: state.locked !== true || pin.trim().length > 0
  }
}

/** PIN 形态与主进程 promptLock.ts 的 PIN_RE 同口径（6-12 位字母/数字）；UI 前置校验，省一次失败往返 */
const PIN_PATTERN = /^[A-Za-z0-9]{6,12}$/

export type LockActionDecision =
  | {
      action: 'block'
      reason: 'PIN_REQUIRED' | 'NEW_PIN_REQUIRED' | 'PIN_MISMATCH' | 'PIN_FORMAT'
      message: string
    }
  | { action: 'set'; pin: string; oldPin: string | null }
  | { action: 'clear'; pin: string }

/**
 * 编辑锁弹窗的提交决策（纯函数）：把「首次设 PIN / 改 PIN / 解除」三种意图与校验收在一处。
 *   - 未锁：必须设置新 PIN，且两次输入必须逐字一致——防手滑打错一位，设出一个自己都解不开的锁；
 *   - 已锁 + 填了新 PIN：改 PIN，同样要两次一致，并把旧 PIN 带给主进程验证（UI 判不了旧 PIN 正误）；
 *   - 已锁 + 新 PIN 留空：解除，只要求当前 PIN。
 * 旧 PIN 是否正确属于主进程 secrets 校验，UI 只做形态与一致性前置（不把 secrets 判定搬到渲染端）。
 */
export function decideLockAction(state: {
  locked: boolean
  currentPin?: string | null
  newPin?: string | null
  confirmPin?: string | null
}): LockActionDecision {
  const locked = state.locked === true
  const currentPin = typeof state.currentPin === 'string' ? state.currentPin : ''
  const newPin = typeof state.newPin === 'string' ? state.newPin : ''
  const confirmPin = typeof state.confirmPin === 'string' ? state.confirmPin : ''
  const wantsNewPin = newPin.trim().length > 0

  if (locked && !currentPin.trim()) {
    return { action: 'block', reason: 'PIN_REQUIRED', message: '请输入当前 PIN' }
  }
  if (!locked && !wantsNewPin) {
    return { action: 'block', reason: 'NEW_PIN_REQUIRED', message: '请设置 6-12 位字母或数字的 PIN' }
  }
  if (!wantsNewPin) {
    return { action: 'clear', pin: currentPin }
  }
  // 逐字比较而不是 trim 后比较：多打一个尾随空格不能被悄悄当成「一致」
  if (newPin !== confirmPin) {
    return { action: 'block', reason: 'PIN_MISMATCH', message: '两次输入的 PIN 不一致，请重新输入' }
  }
  if (!PIN_PATTERN.test(newPin)) {
    return {
      action: 'block',
      reason: 'PIN_FORMAT',
      message: 'PIN 必须是 6-12 位字母或数字，不能含空格或中文'
    }
  }
  return { action: 'set', pin: newPin, oldPin: locked ? currentPin : null }
}

export type RecoveryActionDecision =
  | {
      action: 'block'
      reason: 'RECOVERY_REQUIRED' | 'NEW_PIN_REQUIRED' | 'PIN_MISMATCH' | 'PIN_FORMAT'
      message: string
    }
  | { action: 'reset'; recoveryCode: string; pin: string }

/**
 * 「忘记 PIN」恢复区的提交决策（纯函数）：只做前置形态校验，恢复码是否正确由主进程比对。
 * 为什么不在渲染端判恢复码：比对逻辑属于主进程（渲染端判定可被改包/改源码绕过，当安全边界是假锁）。
 * 注意：恢复码本身是公开项目地址（UI 会展示），不是秘密；这里只保证「填了恢复码、新 PIN 两次一致且形态合法」。
 */
export function decideRecoveryAction(state: {
  recoveryCode?: string | null
  newPin?: string | null
  confirmPin?: string | null
}): RecoveryActionDecision {
  const recoveryCode = typeof state.recoveryCode === 'string' ? state.recoveryCode : ''
  const newPin = typeof state.newPin === 'string' ? state.newPin : ''
  const confirmPin = typeof state.confirmPin === 'string' ? state.confirmPin : ''
  // 恢复码只 trim 判空，原样交给主进程归一化比对（大小写/尾斜杠的放宽口径只在主进程定义一次）
  if (!recoveryCode.trim()) {
    return { action: 'block', reason: 'RECOVERY_REQUIRED', message: '请输入恢复密码' }
  }
  if (!newPin.trim()) {
    return { action: 'block', reason: 'NEW_PIN_REQUIRED', message: '请设置 6-12 位字母或数字的新 PIN' }
  }
  // 逐字比较而不是 trim 后比较：多打一个尾随空格不能被悄悄当成「一致」
  if (newPin !== confirmPin) {
    return { action: 'block', reason: 'PIN_MISMATCH', message: '两次输入的新 PIN 不一致，请重新输入' }
  }
  if (!PIN_PATTERN.test(newPin)) {
    return {
      action: 'block',
      reason: 'PIN_FORMAT',
      message: '新 PIN 必须是 6-12 位字母或数字，不能含空格或中文'
    }
  }
  return { action: 'reset', recoveryCode, pin: newPin }
}

export interface DraftError {
  code:
    | 'PROMPT_NOT_EDITABLE'
    | 'PROMPT_BODY_REQUIRED'
    | 'PROMPT_BODY_TOO_LONG'
    | 'PROMPT_REQUIRED_FRAGMENT_MISSING'
  message: string
  /** 红线缺失时是缺失片段；超长时是字数统计 */
  detail: { fragment?: string; current?: number; max?: number }
}

export interface DraftValidation {
  ok: boolean
  errors: DraftError[]
}

/**
 * 编辑期校验（主进程 validateOverride 的可展示版）：
 * 与主进程不同的是，红线片段逐条列出全部缺失项，而不是只回第一个，方便用户一次补齐。
 * 口径与主进程严格对齐：
 *   - append：编辑框只承载「补充段」，落库时主进程把内置默认段拼在前面；红线对
 *     「默认段 + 补充段」整体核对（红线本就在默认段，补充段不会删掉它）。
 *   - full：编辑框即最终全文，直接核对草稿本体。
 *   - 空/超长都按 trim 后的长度判定（与主进程一致）。
 *
 * @param defaultBody 主进程 get 通道返回的内置默认正文（res.data.defaultBody），append 拼接口径用；
 *                    full 模式不使用。它是独立入参而非 spec 字段——spec 与主进程 specView 逐字同形，
 *                    不得加入 specView 不返回的字段（否则测试夹具会与真实数据流脱节）。
 */
export function validateDraft(
  spec: PromptSpecView,
  body: string,
  options: { mode?: 'append' | 'full'; defaultBody?: string } = {}
): DraftValidation {
  const mode: 'append' | 'full' = options.mode ?? (spec.edit === 'append' ? 'append' : 'full')
  const defaultBody = options.defaultBody ?? ''
  const errors: DraftError[] = []
  const text = String(body ?? '')

  if (spec.edit === 'none') {
    return {
      ok: false,
      errors: [
        {
          code: 'PROMPT_NOT_EDITABLE',
          message: spec.lockedReason ?? '该提示词不可编辑',
          detail: {}
        }
      ]
    }
  }

  // 长度按 trim 后判定，与主进程 validateOverride 的 text.length（入参已 trim）对齐
  const trimmed = text.trim()
  if (!trimmed) {
    errors.push({ code: 'PROMPT_BODY_REQUIRED', message: '正文不能为空', detail: {} })
  }
  if (trimmed.length > spec.maxChars) {
    errors.push({
      code: 'PROMPT_BODY_TOO_LONG',
      message: `正文超长（${trimmed.length} > ${spec.maxChars}）`,
      detail: { current: trimmed.length, max: spec.maxChars }
    })
  }
  // append：红线在被保留的默认段里，对「默认段 + 补充段」整体核对；full：默认段会被换走，核对草稿本体。
  const finalText = mode === 'append' ? `${defaultBody}\n\n${text}` : text
  if (spec.requiredFragments.length) {
    for (const fragment of spec.requiredFragments) {
      if (!finalText.includes(fragment)) {
        errors.push({
          code: 'PROMPT_REQUIRED_FRAGMENT_MISSING',
          message: `必须保留红线片段：${fragment}`,
          detail: { fragment }
        })
      }
    }
  }

  return { ok: errors.length === 0, errors }
}

export interface VersionViewItem extends PromptRevisionView {
  isActive: boolean
  canRollback: boolean
}

export interface VersionView {
  items: VersionViewItem[]
  usesDefault: boolean
}

/** 把不可变 revisions 整理成新→旧视图，标出 active 与可回滚项（只列 record 内实际保留的版本） */
export function buildVersionView(
  record: PromptRecordView | null
): VersionView {
  if (!record || !record.revisions.length) {
    return { items: [], usesDefault: true }
  }
  const items: VersionViewItem[] = [...record.revisions]
    .sort((a, b) => b.v - a.v)
    .map((rev) => ({
      ...rev,
      isActive: rev.v === record.active,
      // 回滚候选：在保留窗口内（record 里有的都算）且不是当前 active
      canRollback: rev.v !== record.active
    }))
  return { items, usesDefault: false }
}

/**
 * 打开详情时编辑框的初始草稿（修 B1b 的关键，append/full 语义必须分开）：
 *   - append：编辑框只放用户自己的「补充段」（active revision.body），默认段在左侧只读对照，
 *     绝不能把生效全文（默认段+补充段）整段塞进来——否则保存时主进程再拼一次默认段会重复落库。
 *   - full / 无覆盖：编辑框就是最终全文，直接用生效正文（无覆盖时即内置默认）。
 */
export function initialDraft(
  spec: PromptSpecView,
  record: PromptRecordView | null,
  resolvedText: string
): string {
  if (spec.edit !== 'append') {
    return resolvedText
  }
  const active = record?.revisions.find((rev) => rev.v === record.active) ?? null
  // 有 append 覆盖取其补充段；没有覆盖（用默认）时补充段为空，等用户在空框里追加
  return active ? active.body : ''
}

export interface DraftDiff {
  rows: DiffRow[]
  hasChanges: boolean
}

/** 当前生效版 vs 编辑草稿的行级 diff（复用零依赖 versionDiff）；无变化时 hasChanges=false */
export function diffDraft(current: string, draft: string): DraftDiff {
  const rows = diffLines(current, draft)
  const hasChanges = rows.some((row) => row.type !== 'same')
  return { rows, hasChanges }
}

export interface SavePlanInput {
  /** 高风险确认弹窗是否已确认 */
  confirmed: boolean
  pin?: string | null
  /** 当前是否上了编辑锁 */
  locked?: boolean
  /** 内置默认正文（get 通道的 defaultBody），append 模式红线拼接校验用 */
  defaultBody?: string
}

export interface SavePlan {
  allowed: boolean
  reason?: 'RISK_NOT_CONFIRMED' | 'PIN_REQUIRED' | 'VALIDATION_FAILED'
  plan?: { id: string; mode: 'append' | 'full'; body: string; pin?: string | null }
}

/**
 * 写操作的纯函数闸门：高风险未确认拦截、上锁缺 PIN 拦截、草稿不合法拦截。
 * 通过后产出可直接交给 marketingApi().prompt.save 的计划对象（不在此发 IPC）。
 */
export function buildSavePlan(
  spec: PromptSpecView,
  body: string,
  input: SavePlanInput
): SavePlan {
  const risk = assessRisk(spec)
  if (risk.level === 'locked') {
    return { allowed: false, reason: 'VALIDATION_FAILED' }
  }
  if (risk.requireConfirm && !input.confirmed) {
    return { allowed: false, reason: 'RISK_NOT_CONFIRMED' }
  }
  if (input.locked === true && !(typeof input.pin === 'string' && input.pin.trim().length > 0)) {
    return { allowed: false, reason: 'PIN_REQUIRED' }
  }
  const mode: 'append' | 'full' = spec.edit === 'append' ? 'append' : 'full'
  const validation = validateDraft(spec, body, { mode, defaultBody: input.defaultBody ?? '' })
  if (!validation.ok) {
    return { allowed: false, reason: 'VALIDATION_FAILED' }
  }
  return {
    allowed: true,
    plan: {
      id: spec.id,
      mode,
      body: String(body),
      pin: input.locked === true ? input.pin ?? null : null
    }
  }
}

/**
 * 点击「保存为新版本」时的两段式决策（修 P0：原 requestSave 用 confirmed:false 预检，
 * 高风险在第一道 RISK_NOT_CONFIRMED 闸就被静默拦下，风险确认弹窗成了不可达死代码）。
 *
 * 这里把「弹窗之前的预检」与「风险确认」拆干净：
 *   - 预检以 confirmed:true 调 buildSavePlan，只让 PIN 缺失 / 草稿不合法生效，
 *     RISK_NOT_CONFIRMED 不应在这一阶段出现（它属于弹窗之后 doSave 的最后一道闸）；
 *   - 预检通过后，再由 assessRisk 决定高风险要先弹确认、中风险直接保存。
 * 纯函数无 Vue 依赖，可在 Node 侧 bundle 断言整条控制流，堵住字符串契约覆盖不到的回退。
 */
// block.reason 只可能是这两者：预检固定 confirmed:true，RISK_NOT_CONFIRMED 在本阶段不可能出现；
// 即便未来误传入，下面的三元也会把任何非 PIN_REQUIRED 一律兜底为 VALIDATION_FAILED，不会泄漏到 UI。
export type SaveRequestDecision =
  | { action: 'block'; reason: 'PIN_REQUIRED' | 'VALIDATION_FAILED' }
  | { action: 'confirm' }
  | { action: 'save' }

export function decideSaveRequest(
  spec: PromptSpecView,
  body: string,
  context: { locked: boolean; pin?: string | null; defaultBody?: string }
): SaveRequestDecision {
  const precheck = buildSavePlan(spec, body, {
    confirmed: true, // 预检阶段跳过风险闸；是否弹窗由下面的 assessRisk 单独决定
    pin: context.pin,
    locked: context.locked,
    defaultBody: context.defaultBody
  })
  if (!precheck.allowed) {
    return {
      action: 'block',
      reason: precheck.reason === 'PIN_REQUIRED' ? 'PIN_REQUIRED' : 'VALIDATION_FAILED'
    }
  }
  return assessRisk(spec).requireConfirm ? { action: 'confirm' } : { action: 'save' }
}
