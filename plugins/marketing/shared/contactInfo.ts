// plugins/marketing/shared/contactInfo.ts —— 联系方式确定性脱敏（内容生成/分镜用）
//
// 为什么需要：LLM 护栏只是「尽量不写」，知识库里的价目表/门店介绍、上一版正文可能带电话/地址；
// 内容生成在渲染 Context Pack 之后、发请求之前做一次确定性脱敏，才是可验收的兜底。
//
// 边界：只处理**明显的联系方式形态**，不猜地址（无标签的地址无法可靠识别，交护栏）；
// 保留行数/结构（替换为占位符），避免把整段知识删空或改乱排版。

// 手机号允许平台常见的分段写法（138-0013-8000 / 138 0013 8000）；URL 里的数字段不替换
const MOBILE_RE = /(?<![/\w])1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g
// 400/800 热线也是平台文案常见联系方式
const HOTLINE_RE = /(?<![/\w])(?:400|800)[\s-]?\d{3}[\s-]?\d{4}(?!\d)/g
const LANDLINE_RE = /(?<![/\w])0\d{2,3}[-— ]?\d{7,8}(?!\d)/g
// 微信/QQ 必须带冒号或空白，避免把 VXLAN2024 这类单词误伤；「微信号/QQ号」是常见写法
const WECHAT_RE = /(微信号|微信|wechat|vx|qq号|qq)(?:[:：]\s*|\s+)[A-Za-z0-9_-]{5,}/gi
// 地址前缀放宽到：行首、句读（。；;，,、：:）、换行、缩进/空格、列表横杠；
// 终止符包含逗号 → 「地址：…，营业时间…」不会吞掉营业时间。
const ADDRESS_LINE_RE =
  /(^|[。；;，,、：:\n]|[\s-]+)(地址|门店地址|公司地址|详细地址|联系地址)\s*[:：][^。；;，,\n]*/gim

/** 把明显联系方式替换成占位符；无匹配原样返回（性能敏感：每次生成只跑一次） */
export function redactContactInfo(text: string): string {
  const value = typeof text === 'string' ? text : ''
  if (!value) return value
  return value
    .replace(MOBILE_RE, '[手机号已隐藏]')
    .replace(HOTLINE_RE, '[电话已隐藏]')
    .replace(LANDLINE_RE, '[电话已隐藏]')
    .replace(WECHAT_RE, (_match, label: string) => `${label}：[已隐藏]`)
    .replace(
      ADDRESS_LINE_RE,
      (_match, prefix: string, label: string) => `${prefix}${label}：[地址已隐藏]`
    )
}
