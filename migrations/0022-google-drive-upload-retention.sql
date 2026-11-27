ALTER TABLE google_drive_uploads ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS google_drive_uploads_expiration ON google_drive_uploads(expires_at);
