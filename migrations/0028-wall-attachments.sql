-- 图墙附件与按短链签发的 Agent 钥匙。
-- attachments：JSON 数组，{kind:'file', id, filename, content_type, size} 或 {kind:'link', url, title}；
--              文件本身仍存 R2，stored_files.scope='wall'，与图片同一套能力地址。
-- author_kind：'human' | 'agent'，区分本人发帖与拿钥匙的助手发布，页面据此显示「助手」徽标。
-- 这是给已有线上库的增量迁移；新库由 schema.sql / FILES_SCHEMA 直接建好同样的结构。
-- 幂等升级入口：node scripts/migrate-wall-attachments.mjs（用 --help 查看命令）。
-- 入口先用 PRAGMA table_info 分别检查两列，只补缺列；始终补齐钥匙表与索引。
-- 裸 SQL 保留给确定两列均不存在、已完成 0026–0027 的一次性迁移/账本。
-- SQLite 没有 ADD COLUMN IF NOT EXISTS，不要直接重跑本 SQL，
-- 也不要在初始化或部分升级已有任一列后执行；错误不应被忽略。
ALTER TABLE wall_posts ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
ALTER TABLE wall_posts ADD COLUMN author_kind TEXT NOT NULL DEFAULT 'human';
CREATE TABLE IF NOT EXISTS wall_agent_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  scopes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT NOT NULL DEFAULT '',
  last_used_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS wall_agent_keys_slug ON wall_agent_keys(slug);
CREATE INDEX IF NOT EXISTS wall_agent_keys_hash ON wall_agent_keys(key_hash);
