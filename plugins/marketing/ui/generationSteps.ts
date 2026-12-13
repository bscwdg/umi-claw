// plugins/marketing/ui/generationSteps.ts —— 生成步骤推导 + 内容「下一步」动作（纯函数，可测）
//
// 为什么单独抽：用户反馈「生成完看不清楚到哪一步、点了采用后不知道下一步点哪」。
// 步骤与下一步都是**纯展示逻辑**，抽出来才能用行为断言锁住（而不是在模板里堆 v-if）。
//
// 数据来源：三路 slot 的实时状态（streaming/done/aborted/errorCode）+ 资料包统计 + 已采用计数。
// 注意：这里描述的是**本次面板生命周期内**的进度；contentGen 被清空后 genSteps 为空，
// 落库后的历史进度请看「生成记录」（content_run / content_run_step）。

export type GenerationStepStatus = 'pending' | 'active' | 'done' | 'failed'

export interface GenerationStepView {
  key: string
  label: string
  status: GenerationStepStatus
  detail: string
}

export interface GenerationAngleLike {
  streaming: boolean
  done: boolean
  aborted: boolean
  errorCode: string | null
  text: string
}

export interface GenerationStepInput {
  angles: GenerationAngleLike[]
  knowledgeIncluded: number
  knowledgeTotal: number
  /** 资料包是否已就绪（contentGen.pack !== null）；生成失败时也不该显示「已完成」 */
  packReady: boolean
  /** 已采用为正文的版数（0/1…） */
  adoptedCount: number
  /** 是否还在流式输出 */
  streaming: boolean
  /**
   * 口吻/场景（'marketing' 或缺省=营销，旧行为逐字不变）。
   * 非营销场景不注入商家资料，"资料包"这一步改成素材口径——否则面板会说
   * 「商家资料库暂无资料（按商家画像生成）」，与用户选的「个人分享」自相矛盾。
   */
  scene?: string | null
}

/** 把一次生成拆成 4 步：资料包 → 生成 → 落库版本 → 采用 */
export function deriveGenerationSteps(input: GenerationStepInput): GenerationStepView[] {
  const angles = Array.isArray(input.angles) ? input.angles : []
  const total = angles.length
  const settled = angles.filter((a) => a.done && !a.streaming).length
  const aborted = angles.filter((a) => a.done && a.aborted).length
  const failed = angles.filter((a) => a.done && !a.aborted && Boolean(a.errorCode)).length
  // 中止的版本**不落库**（主进程 isCancelled 拦截），所以既不算成功也不算失败
  const okCount = settled - failed - aborted

  const packStatus: GenerationStepStatus = input.packReady ? 'done' : 'pending'
  const sceneMode = Boolean(input.scene && input.scene !== 'marketing')
  const packDetail = sceneMode
    ? input.packReady
      ? '场景模式：只用你填的素材（不注入商家资料）'
      : '等待素材'
    : input.knowledgeTotal > 0
      ? `资料 ${input.knowledgeIncluded}/${input.knowledgeTotal} 条注入`
      : input.packReady
        ? '商家资料库暂无资料（按商家画像生成）'
        : '等待资料包'

  let generateStatus: GenerationStepStatus = 'pending'
  let generateDetail = '等待开始'
  if (total > 0) {
    if (settled < total) {
      generateStatus = input.streaming || settled > 0 ? 'active' : 'pending'
      generateDetail = `${settled}/${total} 版已返回${input.streaming ? '（流式输出中）' : ''}`
    } else if (okCount === 0) {
      // 全部中止或全部失败：都不算「完成」，但文案要区分（中止是用户主动停的）
      generateStatus = 'failed'
      generateDetail =
        aborted === total
          ? `${total} 版已停止（用户中止，未落库）`
          : failed === total
            ? `${total} 版全部失败`
            : `${aborted} 版中止、${failed} 版失败`
    } else {
      generateStatus = 'done'
      generateDetail =
        failed > 0 || aborted > 0
          ? `${okCount}/${total} 版成功（${failed > 0 ? `${failed} 版失败` : ''}${
              failed > 0 && aborted > 0 ? '、' : ''
            }${aborted > 0 ? `${aborted} 版中止` : ''}）`
          : `${total} 版全部完成`
    }
  }

  // 落库版本：主进程在每路 stream 结束后保存 ai 版本；中止/失败不落库
  const savedStatus: GenerationStepStatus =
    okCount > 0 ? (settled >= total ? 'done' : 'active') : settled >= total && total > 0 ? 'failed' : 'pending'
  const savedDetail = total > 0 ? `已落库 ${okCount}/${total} 个 AI 版本` : '尚无版本'

  const adoptStatus: GenerationStepStatus =
    input.adoptedCount > 0 ? 'done' : savedStatus === 'done' ? 'active' : 'pending'
  const adoptDetail =
    input.adoptedCount > 0 ? `已采用 ${input.adoptedCount} 版为正文` : '点某一路的「采用为正文」'

  return [
    { key: 'pack', label: '构建资料包', status: packStatus, detail: packDetail },
    { key: 'generate', label: '生成版本', status: generateStatus, detail: generateDetail },
    { key: 'save', label: '落库版本', status: savedStatus, detail: savedDetail },
    { key: 'adopt', label: '采用为正文', status: adoptStatus, detail: adoptDetail }
  ]
}

// ── 内容工作流：当前状态下「下一步该点哪」 ─────────────────────────────────────

export type ContentNextActionKey = 'submit-review' | 'approve' | 'publish' | 'restore' | 'done' | 'unknown'

export interface ContentNextAction {
  key: ContentNextActionKey
  label: string
  hint: string
}

/** 状态 → 下一步动作（与编辑弹窗里的按钮一一对应，避免用户自己找） */
export function nextContentAction(status: string | null | undefined): ContentNextAction {
  switch (String(status ?? '')) {
    case 'draft':
      return { key: 'submit-review', label: '下一步：提交审核', hint: '正文确认无误后点它，进入老板审核' }
    case 'review':
      return { key: 'approve', label: '下一步：审核通过', hint: '审核通过后即可标记发布' }
    case 'approved':
      return { key: 'publish', label: '下一步：标记已发布', hint: '发布动作由你手动完成，这里只记录结果' }
    case 'published':
      return { key: 'done', label: '已完成', hint: '发布后可补一条效果备注（三期学习标签）' }
    case 'archived':
      return { key: 'restore', label: '恢复为草稿', hint: '归档内容不参与列表默认流程' }
    default:
      return { key: 'unknown', label: '状态未知', hint: '可刷新列表后重试' }
  }
}

/** 状态 → 上一步动作（编辑弹窗「上一步」；draft/archived 没有上一步） */
export function previousContentAction(status: string | null | undefined): ContentNextAction | null {
  switch (String(status ?? '')) {
    case 'review':
      return { key: 'restore', label: '上一步：退回草稿', hint: '退回草稿后可继续改正文，再重新提交审核' }
    case 'approved':
      return { key: 'submit-review', label: '上一步：退回审核', hint: '退回审核后可重新调整正文/配图' }
    case 'published':
      return { key: 'approve', label: '上一步：退回已通过', hint: '只有发错/需要重发时才退回；发布记录会保留' }
    default:
      return null
  }
}

/** 内容状态流水线（给编辑弹窗顶部的进度条用；不包含 archived） */
export const CONTENT_WORKFLOW_STAGES = [
  { key: 'draft', label: '草稿' },
  { key: 'review', label: '审核中' },
  { key: 'approved', label: '已通过' },
  { key: 'published', label: '已发布' }
] as const

/** 当前状态在流水线里的位置（archived/未知返回 -1） */
export function contentWorkflowIndex(status: string | null | undefined): number {
  const key = String(status ?? '')
  return CONTENT_WORKFLOW_STAGES.findIndex((stage) => stage.key === key)
}
