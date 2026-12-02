-- Additive schema for allowlisted public file short-link aliases (/s/:slug) and latest-upload lookup index.
CREATE TABLE IF NOT EXISTS file_aliases (slug TEXT PRIMARY KEY, file_id TEXT, filename_prefix TEXT NOT NULL DEFAULT '', filename_suffix TEXT NOT NULL DEFAULT '', task_id INTEGER, scope TEXT NOT NULL DEFAULT '', rewrite_for_cn INTEGER NOT NULL DEFAULT 1, created_by INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS file_aliases_updated ON file_aliases(updated_at DESC, slug ASC);
CREATE INDEX IF NOT EXISTS stored_files_created ON stored_files(created_at DESC);
