CREATE TABLE IF NOT EXISTS google_drive_oauth_issue (id INTEGER PRIMARY KEY CHECK(id=1), oauth_state TEXT NOT NULL, stage TEXT NOT NULL, result TEXT NOT NULL, observed_at TEXT NOT NULL);
