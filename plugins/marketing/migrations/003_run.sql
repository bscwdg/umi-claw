-- 003_run.sql —— 生成任务的落库与续跑（F1 地基）
--
-- 为什么需要这两张表：内容生成是一条活着的 SSE 流，窗口关掉或应用退出后，内存里的
-- genTaskId / 三路流全部消失。用户既看不到「刚才生成过」，也无法从中断处继续。
--
-- 与既有表的分工（避免第二真相源）：
--   contents.status / content_versions 负责「结果与审核态」；
--   content_run.cursor_json 只存「可重放的最小游标」（平台/选题/内容 id 等），
--   正文与审核结论仍归 content_versions / contents.status，不在这里重复存。
--
-- 状态机：running → (waiting | done | failed | cancelled)；waiting --resume--> running
--   waiting = 停在等人工（pending_json 记录在等什么）；running 且无 pending 时被重启扫到 → failed
--
-- 白名单约束（kernel/pluginSchema.ts）：只允许 CREATE TABLE / CREATE INDEX / ALTER TABLE ADD COLUMN。

CREATE TABLE content_run (
    run_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,                -- 硬规则 9：每行显式归属 Project
    kind TEXT NOT NULL,                      -- 任务类型（post / shooting_script / …，由调用方约定）
    status TEXT NOT NULL,                    -- running / waiting / done / failed / cancelled
    stage TEXT NOT NULL,                     -- 当前步骤名（失败时即「死在哪个阶段」）
    pending_json TEXT,                       -- 在等人工时写入（判别联合），NULL = 没在等
    cursor_json TEXT NOT NULL,               -- 可重放的最小游标（JSON 字符串，worker 只收标量）
    schema_version INTEGER NOT NULL DEFAULT 1,
    error_code TEXT,                         -- 失败/中断的错误码（只取 services/errors.ts 既有码）
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE content_run_step (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,                    -- 步序（0 起，连续）
    name TEXT NOT NULL,
    status TEXT NOT NULL,                    -- running / ok / failed
    duration_ms INTEGER,
    input_tokens INTEGER,
    output_tokens INTEGER,
    model TEXT,
    error_code TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, seq)
);

CREATE INDEX idx_content_run_project ON content_run(project_id, created_at);
CREATE INDEX idx_content_run_status ON content_run(status);
CREATE INDEX idx_content_run_step_run ON content_run_step(run_id, seq);
