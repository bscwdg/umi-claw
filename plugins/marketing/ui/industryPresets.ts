// plugins/marketing/ui/industryPresets.ts —— 按 project.industry 自适应的商家大脑预设词
//
// 为什么要有它：宿主 `src/constants/photographyPresets.ts` 是摄影行业首套预设，
// BusinessBrain 之前不分行业直接用它，导致「AI 工作室」的老板看到婚纱/写真/证件照，
// 关注词也和自己的生意无关。预设词只是「点一下就能填」的筹码，必须跟着商家行业走：
//   - 命中已知行业 → 用该行业的词；
//   - 行业留空/不认识 → 用通用词（不冒充某个行业）；
//   - 老板仍可自由编辑，不替老板做决定。

export interface IndustryPresetGroup {
  /** 命中的行业组（用于 UI 说明，如「AI/科技」） */
  label: string
  positioning: string[]
  targetCustomer: string[]
  tone: string[]
  watchlist: string[]
}

const TONE_PRESETS = ['温暖亲切', '专业高端', '活泼有趣', '简洁克制', '文艺清新']

const AI_GROUP: IndustryPresetGroup = {
  label: 'AI / 科技 / 知识',
  positioning: [
    'AI 工具教学',
    '企业 AI 落地咨询',
    'AI 内容生产',
    '大模型应用开发',
    'AI 培训课程',
    '智能体 / 工作流定制'
  ],
  targetCustomer: ['职场人 / 打工人', '中小企业主', '内容创作者', '学生 / 转行者', '企业管理者', '自由职业者'],
  tone: TONE_PRESETS,
  watchlist: [
    'AI 工具',
    '大模型',
    '提示词工程',
    '智能体',
    '降本增效',
    '内容自动化',
    'AI 教学',
    '职场效率',
    '知识付费',
    '数字化转型'
  ]
}

const PHOTO_GROUP: IndustryPresetGroup = {
  label: '摄影',
  positioning: ['婚纱摄影', '个人写真', '亲子儿童摄影', '证件照 / 形象照', '商业产品摄影', '旅拍跟拍'],
  targetCustomer: ['备婚新人', '年轻女性', '宝妈亲子家庭', '职场人士', '中小企业主', '在校学生'],
  tone: TONE_PRESETS,
  watchlist: ['婚纱摄影', '写真', '亲子照', '证件照', '旅拍', '毕业照', '孕妇照', '全家福', '产品摄影', '修图']
}

const FASHION_GROUP: IndustryPresetGroup = {
  label: '服饰 / 穿搭',
  positioning: ['女装零售', '男装定制', '童装', '配饰 / 鞋包', '穿搭博主', '线上店铺'],
  targetCustomer: ['18-30 岁女性', '职场女性', '宝妈', '学生', '微胖人群', '送礼人群'],
  tone: TONE_PRESETS,
  watchlist: ['女装', '穿搭', '新款上新', '显瘦', '通勤穿搭', '面料', '版型', '搭配', '尺码', '换季']
}

const FOOD_GROUP: IndustryPresetGroup = {
  label: '餐饮 / 本地生活',
  positioning: ['堂食门店', '外卖档口', '聚会宴请', '咖啡 / 茶饮', '烘焙甜品', '连锁加盟'],
  targetCustomer: ['周边上班族', '家庭客', '年轻情侣', '学生党', '游客', '附近居民'],
  tone: TONE_PRESETS,
  watchlist: ['门店活动', '新品菜单', '外卖平台', '本地生活', '团购套餐', '客单价', '翻台率', '口碑评价', '食安合规', '同城探店']
}

const EDUCATION_GROUP: IndustryPresetGroup = {
  label: '教育 / 培训',
  positioning: ['K12 辅导', '成人技能培训', '语言培训', '考公考研', '兴趣课程', '企业内训'],
  targetCustomer: ['学生家长', '在校学生', '职场提升人群', '转行人群', '企业 HR', '考公考研人'],
  tone: TONE_PRESETS,
  watchlist: ['招生', '课程体系', '师资', '学习效果', '家长口碑', '政策合规', '续费', '试听课', '升学率', '线上课程']
}

const BEAUTY_GROUP: IndustryPresetGroup = {
  label: '美业 / 健康',
  positioning: ['皮肤管理', '美甲美睫', '美发造型', '轻医美', '健身私教', '养生调理'],
  targetCustomer: ['年轻女性', '职场女性', '宝妈', '健身人群', '轻熟龄客群', '学生党'],
  tone: TONE_PRESETS,
  watchlist: ['门店活动', '项目价格', '会员卡', '复购', '效果对比', '卫生合规', '同城探店', '技师水平', '预约排期', '客诉']
}

/** 通用组：行业留空/不认识时的诚实兜底（不假装是某个行业） */
const GENERIC_GROUP: IndustryPresetGroup = {
  label: '通用',
  positioning: ['主营产品 / 服务', '特色体验', '本地口碑店', '线上服务', '企业 / 个人客户'],
  targetCustomer: ['本地客户', '年轻客群', '企业客户', '学生群体', '宝妈家庭', '自由职业者'],
  tone: TONE_PRESETS,
  watchlist: ['行业趋势', '竞品动态', '目标客群', '本地市场', '政策法规', '成本控制', '内容营销', '新品发布', '客户口碑', '线上获客']
}

// 顺序很重要：具体行业优先于「AI/科技」——「AI 摄影」「AI 教育」应按摄影/教育分组，
// 只有纯 AI/知识服务（AI 教学、大模型咨询）才落到 AI 组。
const GROUPS: Array<{ keywords: string[]; group: IndustryPresetGroup }> = [
  { keywords: ['摄影', '婚纱', '写真', '照相'], group: PHOTO_GROUP },
  { keywords: ['服装', '服饰', '女装', '男装', '童装', '穿搭', '鞋包', '箱包', '配饰', '面料'], group: FASHION_GROUP },
  { keywords: ['教育', '培训', '课程', '学校', '辅导', '考试', '考研', '考公'], group: EDUCATION_GROUP },
  { keywords: ['餐', '饮', '咖啡', '茶', '烘焙', '甜品', '小吃', '火锅'], group: FOOD_GROUP },
  { keywords: ['美容', '美业', '美甲', '美睫', '美发', '皮肤', '健身', '养生', '医美'], group: BEAUTY_GROUP },
  { keywords: ['ai', '人工智能', '大模型', '智能体', '科技', '软件', '互联网', '知识', '自媒体', '数字化', '自动化'], group: AI_GROUP }
]

/** 按行业文本选预设组；空/不认识 → 通用组（永不默认摄影） */
export function resolveIndustryPresets(industry: string | null | undefined): IndustryPresetGroup {
  const text = String(industry ?? '').trim().toLowerCase()
  if (!text) return GENERIC_GROUP
  for (const item of GROUPS) {
    const matched = item.keywords.some((keyword) => {
      if (keyword === 'ai') return /(^|[^a-z])ai([^a-z]|$)/i.test(text)
      return text.includes(keyword)
    })
    if (matched) return item.group
  }
  return GENERIC_GROUP
}

/** 稳定性：给测试与 UI 用的分组名（摄影组不再被当作默认） */
export const INDUSTRY_PRESET_LABELS = [
  AI_GROUP.label,
  PHOTO_GROUP.label,
  FASHION_GROUP.label,
  FOOD_GROUP.label,
  EDUCATION_GROUP.label,
  BEAUTY_GROUP.label,
  GENERIC_GROUP.label
] as const
