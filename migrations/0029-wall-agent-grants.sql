-- 图墙（/s/:slug/wall）接受白板现有 Agent 账号的令牌，并按短链白名单授权。
-- wall_agent_grants：每条短链允许哪些 principals(kind='agent') 发言；
--   can_reply=1 可读列表、可回复（必须带 parent_id）；
--   can_post=1 还可发主帖（发主帖包含回复）；没有记录就是未获准（403），不降级成匿名。
-- wall_posts.agent_principal_id：白板 Agent 令牌发布的内容归属到具体账号；用钥匙/密码发布仍为 NULL。
-- 这是给已有线上库的增量迁移；新库由 schema.sql / FILES_SCHEMA 直接建好同样的结构。
-- 幂等升级入口：node scripts/migrate-wall-agent-grants.mjs（用 --help 查看命令）。
-- 入口先用 PRAGMA table_info 检查列，再决定是否执行下面的 ALTER；始终补齐表与索引。
-- 裸 SQL 保留给确定尚未执行 0029 的一次性迁移/账本；SQLite 没有 ADD COLUMN IF NOT EXISTS，
-- 因而不要直接重跑本 SQL，也不要在 Worker 已初始化此列后直接执行它。
CREATE TABLE IF NOT EXISTS wall_agent_grants (
  slug TEXT NOT NULL,
  principal_id INTEGER NOT NULL,
  can_reply INTEGER NOT NULL DEFAULT 1,
  can_post INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY(slug, principal_id)
);
CREATE INDEX IF NOT EXISTS wall_agent_grants_principal ON wall_agent_grants(principal_id);
ALTER TABLE wall_posts ADD COLUMN agent_principal_id INTEGER;
