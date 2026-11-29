// plugins/marketing/domain/priceConflict.ts —— 发布前价格一致性检查（纯函数，可测）
//
// 为什么：内容生成有硬护栏「价格只能引用商家资料」，但模型仍可能把 5999 写成 6999、
// 或从旧资料里带出一个已经不存在的价格。发布前用「正文里出现的金额」对照「价目资料里出现的金额」
// 做一次确定性检查：只提示、不拦截（老板最终决定），但把差异明确列出来。
//
// 对抗审查后的边界（v3，避免假绿/误报）：
//   - 价目表常是裸数字表格（5999 / 亲子 1999）；标题像价目/报价/收费时，裸数字也计入 known；
//   - 支持千分位、小数（5999.00 == 5999；裸小数 5999.5 不能被截成 5999）、万（1.5万 = 15000）、
//     RMB 500、区间（999-1999 元）、1 位整数（9.9元）；
//   - **折扣只看金额紧邻前缀**（减/省/立减/返现/抵扣，或「满 X 减 Y」的 Y）：
//     「原价 6999 元，立减 1000 元」里的 6999 必须照报；「优惠价 4999」也不能因为带「优惠」被跳过；
//   - 商家没有任何价目资料 → checked=false（无法判断，不制造假警告）。

export interface MoneyMention {
  /** 归一后的金额（去逗号/空格，整数去掉 .00），如 "5999" */
  amount: string
  /** 原文上下文（截 40 字），方便老板定位 */
  context: string
}

export interface PriceConflictResult {
  /** 是否真的做了对照（商家没有价目资料时为 false） */
  checked: boolean
  /** 参与对照的价目资料条数 */
  priceDocs: number
  /** 正文里出现、但价目资料里没有的金额 */
  conflicts: MoneyMention[]
}

/** 金额（含千分位/小数；最多 9 位，避免 8 位价格被截断） */
const AMOUNT = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,9}(?:\\.\\d{1,2})?)'
/** 紧邻金额的前缀（最多 4 字）出现这些词才算优惠金额；「优惠价/折扣价」是价格，不能跳过 */
const DISCOUNT_PREFIX_RE = /(减|省|立减|返现|抵扣|(?:优惠|折扣)(?!价))\s*$/
/** 「满 X 减 Y」：Y 前面紧跟「减」；X（门槛价）仍要参与对照 */
const FULL_REDUCE_RE = /满.{0,12}减\s*$/
const MONEY_PATTERNS: Array<{ re: RegExp; multiplier?: number; skipBeforeWan?: boolean }> = [
  // ¥1.5万 由「万」规则统一处理，这里跳过紧跟「万」的金额，避免同时抽到 1.5 和 15000
  { re: new RegExp('(?:¥|￥)\\s*' + AMOUNT, 'g'), skipBeforeWan: true },
  { re: new RegExp('(?:rmb|RMB)\\s*' + AMOUNT, 'g'), skipBeforeWan: true },
  { re: new RegExp(AMOUNT + '\\s*(?:元|块钱|块|人民币|rmb|RMB)', 'g'), skipBeforeWan: true },
  { re: new RegExp(AMOUNT + '\\s*万', 'g'), multiplier: 10_000 },
  // 「满 5999 减 500」的门槛价：没有货币单位，但确实是价格（减免额 500 由紧邻前缀跳过）
  { re: new RegExp('满\\s*' + AMOUNT + '\\s*(?:元)?\\s*(?=减)', 'g'), skipBeforeWan: true }
]
/** 价格区间：999-1999 元 / 999~1999 元；两端都要对照 */
const RANGE_RE = new RegExp(AMOUNT + '\\s*[-~至到—–]\\s*' + AMOUNT + '\\s*(?:元|块钱|块)', 'g')

/** 价目表裸数字（只有标题像价目时才启用，避免把日期/张数当价格） */
const BARE_AMOUNT_RE = /(\d{1,3}(?:,\d{3})+|\d{1,9})(?:\.\d{1,2})?/g

function normalizeAmount(raw: string, multiplier = 1): string {
  const cleaned = String(raw ?? '').replace(/[,，\s]/g, '')
  const value = Number(cleaned) * multiplier
  if (!Number.isFinite(value)) return ''
  const rounded = Math.round(value * 100) / 100
  return Number.isInteger(rounded) ? String(rounded) : String(rounded)
}

function contextOf(text: string, start: number, end: number): string {
  const from = Math.max(0, start - 16)
  const to = Math.min(text.length, end + 16)
  return text.slice(from, to).replace(/\s+/g, ' ').trim()
}

/** 折扣只看金额紧邻前缀，不能把整句（含「原价」）都判成优惠 */
function isDiscountAt(source: string, start: number): boolean {
  const prefix = source.slice(Math.max(0, start - 6), start).replace(/\s+/g, '')
  return DISCOUNT_PREFIX_RE.test(prefix) || FULL_REDUCE_RE.test(prefix)
}

/** 抽取文本中的货币金额（去重，保留首次出现的上下文） */
export function extractMoneyMentions(text: string): MoneyMention[] {
  const source = String(text ?? '')
  const found = new Map<string, MoneyMention>()
  // 区间价先抽（999-1999 元）：两端都算价格，避免只抓到 1999
  RANGE_RE.lastIndex = 0
  let rangeMatch: RegExpExecArray | null
  while ((rangeMatch = RANGE_RE.exec(source)) !== null) {
    for (const raw of [rangeMatch[1], rangeMatch[2]]) {
      const amount = normalizeAmount(raw)
      if (amount && !found.has(amount)) {
        found.set(amount, { amount, context: contextOf(source, rangeMatch.index, rangeMatch.index + rangeMatch[0].length) })
      }
    }
  }
  for (const { re, multiplier = 1, skipBeforeWan } of MONEY_PATTERNS) {
    re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = re.exec(source)) !== null) {
      const rest = source.slice(match.index + match[0].length)
      if (skipBeforeWan && /^\s*万/.test(rest)) continue
      const amount = normalizeAmount(match[0].replace(/(?:¥|￥|rmb|RMB|元|块钱|块|人民币|万|满)/g, ''), multiplier)
      if (!amount) continue
      if (isDiscountAt(source, match.index)) continue
      const context = contextOf(source, match.index, match.index + match[0].length)
      if (!found.has(amount)) found.set(amount, { amount, context })
    }
  }
  return [...found.values()]
}

const PRICE_DOC_HINT_RE = /(价|报价|收费|费用|套餐|套系)/

/** 价目表常见写法：裸数字（5999 / 亲子 1999 / 5999.5）。只在标题像价目时启用 */
function extractBareAmounts(doc: { title?: string | null; content?: string | null }): string[] {
  const title = String(doc.title ?? '')
  if (!PRICE_DOC_HINT_RE.test(title)) return []
  const amounts: string[] = []
  const content = String(doc.content ?? '')
  BARE_AMOUNT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BARE_AMOUNT_RE.exec(content)) !== null) {
    // match[0] 可能带小数（5999.5），不能只用整数部分（否则正文 5999.5 会被误报）
    const amount = normalizeAmount(match[0])
    if (amount) amounts.push(amount)
  }
  return amounts
}

/**
 * 对照正文与价目资料：
 * - 正文金额不在任何价目资料中 → conflict；
 * - 价目资料里没有任何金额（checked=false）→ 不报（避免把「没导入价目」误报成价格错）。
 */
export function checkPriceConflicts(
  content: string,
  priceDocs: Array<{ title?: string | null; content?: string | null }>
): PriceConflictResult {
  const docs = Array.isArray(priceDocs) ? priceDocs : []
  const known = new Set<string>()
  for (const doc of docs) {
    for (const mention of extractMoneyMentions(String(doc?.content ?? ''))) known.add(mention.amount)
    for (const mention of extractMoneyMentions(String(doc?.title ?? ''))) known.add(mention.amount)
    for (const amount of extractBareAmounts(doc)) known.add(amount)
  }
  if (docs.length === 0 || known.size === 0) {
    return { checked: false, priceDocs: docs.length, conflicts: [] }
  }
  const conflicts = extractMoneyMentions(content).filter((mention) => !known.has(mention.amount))
  return { checked: true, priceDocs: docs.length, conflicts }
}

// ── 发布前提示策略（纯函数，供 UI 单测；避免把判断逻辑埋进 .vue） ─────────────

export interface PriceConflictPrompt {
  /** 是否需要弹提示（差异存在且本次内容还没提示过） */
  warn: boolean
  /** 提示文案（warn=false 时为空） */
  message: string
  /** 本次内容的签名（标题+正文）；带着它下次点击可放行 */
  signature: string
}

/**
 * UI 用：同一份「标题+正文」第一次点发布 → warn=true；老板再点一次 → warn=false（放行）。
 * 只改标题也要重新提示（签名包含标题）。
 */
export function priceConflictPrompt(options: {
  contentId: string
  title: string | null | undefined
  content: string
  result: PriceConflictResult
  lastSignature: string
}): PriceConflictPrompt {
  const signature = `${options.contentId}:${String(options.title ?? '')}\n${String(options.content ?? '')}`
  if (!options.result.checked || options.result.conflicts.length === 0) {
    return { warn: false, message: '', signature }
  }
  if (options.lastSignature === signature) {
    return { warn: false, message: '', signature }
  }
  const list = options.result.conflicts
    .map((item) => `${item.amount} 元`)
    .slice(0, 5)
    .join('、')
  return {
    warn: true,
    message: `价格核对：正文里的 ${list} 未在价目资料中找到（再点一次「标记发布」可继续）`,
    signature
  }
}
