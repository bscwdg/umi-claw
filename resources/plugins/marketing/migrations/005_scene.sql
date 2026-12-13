-- 005_scene.sql —— 内容场景(口吻) + 用户素材

-- 为什么要加 scene：内容中心原来只有营销口吻（护栏写死「商家资料（唯一事实来源）」）。
-- scene 让一条内容记住它按哪种口吻生成；旧行由 DEFAULT 'marketing' 自动回填，
-- 保证不传场景的老调用方读到营销、行为零回退。
--
-- 为什么要加 materials：非营销场景（分享/公告/科普）不注入商家资料，用户手填的
-- 「素材/要点」是唯一事实来源，必须随行持久化（生成、重写、重试都要用同一份）。

ALTER TABLE contents ADD COLUMN scene TEXT NOT NULL DEFAULT 'marketing';
ALTER TABLE contents ADD COLUMN materials TEXT;
