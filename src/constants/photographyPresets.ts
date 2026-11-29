/**
 * 摄影行业首套预设（Commit 04，历史保留）
 *
 * 只做「点一下就能填」的快捷筹码，**不替老板做决定**：填进去的还是可编辑的文本。
 * 注意：营销插件的商家大脑已改为按 project.industry 自适应
 * （plugins/marketing/ui/industryPresets.ts）；本文件仅保留给 SDK 兼容导出，
 * 新代码不要直接用它当全行业预设。
 */

/** @deprecated 营销插件已改用 plugins/marketing/ui/industryPresets.ts；保留仅为 SDK 兼容 */
export const PHOTOGRAPHY_INDUSTRY = '摄影'

/** 商家定位候选（业务定位，不是营销口号） */
/** @deprecated 营销插件已改用 plugins/marketing/ui/industryPresets.ts；保留仅为 SDK 兼容 */
export const BUSINESS_POSITIONING_PRESETS = [
  '婚纱摄影',
  '个人写真',
  '亲子儿童摄影',
  '证件照 / 形象照',
  '商业产品摄影',
  '旅拍跟拍'
]

/** 目标客群候选 */
/** @deprecated 营销插件已改用 plugins/marketing/ui/industryPresets.ts；保留仅为 SDK 兼容 */
export const BUSINESS_TARGET_CUSTOMER_PRESETS = [
  '备婚新人',
  '年轻女性',
  '宝妈亲子家庭',
  '职场人士',
  '中小企业主',
  '在校学生'
]

/** 沟通语气候选（影响 AI 写文案的口吻） */
/** @deprecated 营销插件已改用 plugins/marketing/ui/industryPresets.ts；保留仅为 SDK 兼容 */
export const BUSINESS_TONE_PRESETS = [
  '温暖亲切',
  '专业高端',
  '活泼有趣',
  '简洁克制',
  '文艺清新'
]

/** 关注词「行业预设词」——摄影店常用关注点，一键补齐 */
/** @deprecated 营销插件已改用 plugins/marketing/ui/industryPresets.ts；保留仅为 SDK 兼容 */
export const WATCHLIST_INDUSTRY_PRESETS = [
  '婚纱摄影',
  '写真',
  '亲子照',
  '证件照',
  '旅拍',
  '毕业照',
  '孕妇照',
  '全家福',
  '产品摄影',
  '修图'
]

/** 字段中文标签（与 businesses 表字段一一对应） */
export const BUSINESS_FIELD_LABELS: Record<string, string> = {
  name: '商家名称',
  brand: '品牌名',
  city: '城市',
  address: '门店地址',
  phone: '联系电话',
  positioning: '业务定位',
  target_customer: '目标客群',
  tone: '沟通语气'
}

/** 关注词分类标签（type 列） */
export const WATCHLIST_TYPE_LABELS: Record<string, string> = {
  industry: '行业',
  product: '产品',
  audience: '人群',
  region: '地域'
}
