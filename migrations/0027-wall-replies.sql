-- 图墙回复（只允许一级）：回复就是同一张 wall_posts 表里 parent_id 指向主帖的记录。
-- 主帖 parent_id=0；回复的 parent_id 必须指向同 slug、parent_id=0、status='visible' 的主帖。
-- 这是给已有线上库的增量迁移；新库由 schema.sql / FILES_SCHEMA 直接建好 parent_id 与索引。
-- SQLite 没有 ADD COLUMN IF NOT EXISTS（与 0025 同口径）：首次执行新增列；
-- 重复执行时 ALTER 只会报 duplicate column name，不改动任何数据，可忽略。
-- 下面的索引用 IF NOT EXISTS，首次执行成功后就已存在，重跑无需再建。
ALTER TABLE wall_posts ADD COLUMN parent_id INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS wall_posts_slug_parent_created ON wall_posts(slug, parent_id, created_at ASC, id ASC);
