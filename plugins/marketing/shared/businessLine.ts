// plugins/marketing/shared/businessLine.ts —— 业务线推导（纯数据 + 纯函数，主进程/渲染进程共用）
//
// 为什么放 shared：分镜脚本生成在主进程用 derivation 决定 prompt 口径
// （domain/shootingScript.ts），UI 也要在表单上展示「按商家资料推出来的行业口径」。
// 此前两边各留了一份正则副本，加一个新业态必然只改一边——UI 显示的预选和主进程
// 实际用的口径就会漂。这里只放纯数据+纯函数，不 import electron。
//
// 业务线是 **prompt 模板档位**，不是「行业列表」：只有摄影/服饰/AI 三套人工写好的
// 业态说明，其余行业没有模板（业务线=通用），行业原文由 businessLineText 直接喂给模型。

export const BUSINESS_LINES = ['photography', 'fashion', 'ai'] as const
export type BusinessLine = (typeof BUSINESS_LINES)[number]

export const BUSINESS_LINE_LABELS: Record<BusinessLine, string> = {
  photography: '摄影',
  fashion: '服饰',
  ai: 'AI/知识'
}

/**
 * 从 project.industry 推导业务线（产品原则「他填过的，AI 必须用上」）。
 * 顺序与 industryPresets 一致：**具体行业优先于 AI**——「AI 摄影」按摄影、「AI 教育」不硬套 AI；
 * 只有纯 AI/知识服务（AI 教学、大模型咨询）才落到 ai；其余/空 → null（通用模板，绝不默认摄影）。
 */
export function deriveBusinessLine(industry: unknown): BusinessLine | null {
  const s = String(industry ?? '')
  if (!s) return null
  if (/摄|婚纱|写真|照相/.test(s)) return 'photography'
  // 面料与 industryPresets 服饰组关键词对齐：否则「纺织面料批发」预设词落服饰、业务线却落通用
  if (/服装|服饰|女装|男装|童装|穿搭|鞋包|箱包|配饰|面料/.test(s)) return 'fashion'
  // 餐饮/教育/美业没有对应业务线 → 通用；不能因为行业名里带 AI 就硬套 AI 业务线
  if (
    /餐|饮|咖啡|茶|烘焙|甜品|小吃|火锅|教育|培训|课程|学校|辅导|考试|考研|考公|美容|美业|美甲|美睫|美发|皮肤|健身|养生|医美/.test(
      s
    )
  ) {
    return null
  }
  if (/人工智能|大模型|智能体|科技|软件|互联网|知识|自媒体|数字化|自动化/.test(s)) return 'ai'
  // 裸 AI 必须是独立词片段：email/detail/training/retail 里的 ai 是字母片段不是 AI 业务
  // （词边界口径与 industryPresets.resolveIndustryPresets 同源，避免两页判定相反）
  if (/(^|[^a-z])ai([^a-z]|$)/i.test(s)) return 'ai'
  return null
}
