-- 图墙（/s/:slug/wall）朋友圈式图文记录：新增一张只追加的表和它自己的倒序索引。
-- 这是给已有线上库的一次性增量迁移；重复执行是安全的（IF NOT EXISTS）。
-- 新库由 schema.sql / FILES_SCHEMA 直接建好同样的结构。
CREATE TABLE IF NOT EXISTS wall_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  images TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'visible',
  author_token_hash TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS wall_posts_slug_created ON wall_posts(slug, created_at DESC, id DESC);
