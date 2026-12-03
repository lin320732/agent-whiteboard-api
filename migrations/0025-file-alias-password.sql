-- 固定短链（/s/:slug）按别名设置访问密码：只新增 4 个可空默认值列，不改动既有行。
-- 这是给已有线上库的一次性增量迁移；SQLite 没有 ADD COLUMN IF NOT EXISTS，
-- 重复执行会报 duplicate column name，可忽略（新库由 schema.sql / FILES_SCHEMA 直接建好这些列）。
ALTER TABLE file_aliases ADD COLUMN password_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE file_aliases ADD COLUMN password_salt TEXT NOT NULL DEFAULT '';
ALTER TABLE file_aliases ADD COLUMN password_iterations INTEGER NOT NULL DEFAULT 0;
ALTER TABLE file_aliases ADD COLUMN password_updated_at TEXT NOT NULL DEFAULT '';
