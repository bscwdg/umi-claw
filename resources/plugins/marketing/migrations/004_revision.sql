-- 004_revision.sql —— M1 修订记账（驳回次数由主进程记，客户端不传序号）

-- 为什么需要这一列：修订上限必须是**服务端记账**，不能由渲染端按「ai 版本数」推导——
-- 一次图文生成会并行落 3 条 source=ai 版本，用行数会让「首轮生成完」就顶到上限；
-- 而客户端传来的 revision 也不可信（永远传 1 就能无限重写、模型费用不受控）。
-- 语义：该内容累计被「驳回并按意见重写」的次数（0 = 从未驳回）；上限见 CONTENT_MAX_REVISIONS。

ALTER TABLE contents ADD COLUMN revision_count INTEGER NOT NULL DEFAULT 0;