// tools/eval/prompts/barrel.ts —— P2-0 提示词快照的唯一打包入口
//
// 只 re-export「纯静态、无运行期 ContextPack 依赖（A 类）」的提示词源，
// 供 export-prompts.mjs 用 esbuild bundle 后在纯 Node 调用，避免脚本直接碰 TS 路径别名。
// B 类（依赖 ContextPack 的 buildPromptSnapshot/buildSystemPrompt/qa/report/hotScore）
// 走固定 fixture 实例化，在后续批次接入，不放进本 barrel。

// marketing：注册表 9 条提示词（纯函数、零副作用，含 resolvePrompt/PROMPT_IDS）
export {
  PROMPT_IDS,
  PROMPT_SPECS,
  resolvePrompt,
  computePromptHash
} from '../../../plugins/marketing/domain/promptRegistry'

// marketing：资料分析消息（A 类纯函数，仅吃 {title,type,content}）
export { buildAnalysisMessages } from '../../../plugins/marketing/domain/knowledgeAnalysis'

// marketing：提示词优化消息（system 锁输出协议；用固定 spec 样例快照其静态 system 段）
export { buildOptimizeMessages } from '../../../plugins/marketing/domain/promptOptimizer'

// work：工具箱 6 个静态模板 + 工具元数据
export { TOOL_IDS, TOOLS, buildToolSystemPrompt } from '../../../plugins/work/domain/toolManager'

// work：当日总结提示词（A 类，仅吃 date 字符串）
export { buildSummaryPrompt } from '../../../plugins/work/domain/openclawSummaryManager'
