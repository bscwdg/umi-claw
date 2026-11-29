// plugins/marketing/domain/priceConflict.ts —— 发布前价格一致性检查（纯函数，可测）
//
// 为什么：内容生成有硬护栏「价格只能引用商家资料」，但模型仍可能把 5999 写成 6999、
// 或从旧资料里带出一个已经不存在的价格。发布前用「正文里出现的金额」对照「价目资料里出现的金额」
// 做一次确定性检查：只提示、不拦截（老板最终决定），但把差异明确列出来。
//
// 对抗审查后补的边界（否则会「假绿」或「误报」）：
//   - 价目表常是裸数字表格（5999 / 亲子 1999），没有「元」；标题像价目/报价/收费时，
//     裸数字也计入 known 金额（否则 checked=false 完全静默）；
//   - 支持千分位、小数（5999.00 == 5999）、万（1.5万 = 15000）、1 位整数（9.9元）；
//   - 「满 5999 减 500 元」里的 500 是优惠不是价格 → 带减/省/优惠/折扣/立减/返现/抵扣的上下文跳过；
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

const AMOUNT = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,7}(?:\\.\\d{1,2})?)'
const MONEY_PATTERNS: RegExp[] = [
  new RegExp('(?:¥|￥)\\s*' + AMOUNT, 'g'),
  new RegExp(AMOUNT + '\\s*(?:元|块钱|块|人民币|rmb|RMB)', 'g'),
  new RegExp(AMOUNT + '\\s*万', 'g')
]
/** 价目表裸数字（只有标题像价目时才启用，避免把日期/张数当价格） */
const BARE_AMOUNT_RE = /(\d{1,3}(?:,\d{3})+|\d{2,7})(?:\.\d{1,2})?/g
/** 「满 5999 减 500 元」里的 500 是优惠，不是报价 */
const DISCOUNT_HINT_RE = /(减|省|优惠|折扣|立减|返现|抵扣|满.*减)/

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

function isDiscount(context: string): boolean {
  return DISCOUNT_HINT_RE.test(context)
}

/** 抽取文本中的货币金额（去重，保留首次出现的上下文） */
export function extractMoneyMentions(text: string): MoneyMention[] {
  const source = String(text ?? '')
  const found = new Map<string, MoneyMention>()
  for (const pattern of MONEY_PATTERNS) {
    pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = pattern.exec(source)) !== null) {
      const multiplier = /\s*万/.test(match[0]) ? 10_000 : 1
      const amount = normalizeAmount(match[1], multiplier)
      if (!amount) continue
      const context = contextOf(source, match.index, match.index + match[0].length)
      if (isDiscount(context)) continue
      if (!found.has(amount)) found.set(amount, { amount, context })
    }
  }
  return [...found.values()]
}

const PRICE_DOC_HINT_RE = /(价|报价|收费|费用|套餐|套系)/

/** 价目表常见写法：裸数字（5999 / 亲子 1999）。只在标题像价目时启用 */
function extractBareAmounts(doc: { title?: string | null; content?: string | null }): string[] {
  const title = String(doc.title ?? '')
  if (!PRICE_DOC_HINT_RE.test(title)) return []
  const amounts: string[] = []
  const content = String(doc.content ?? '')
  BARE_AMOUNT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BARE_AMOUNT_RE.exec(content)) !== null) {
    const amount = normalizeAmount(match[1])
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
