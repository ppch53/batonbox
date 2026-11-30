CREATE TABLE IF NOT EXISTS records (
  key TEXT PRIMARY KEY NOT NULL,
  body TEXT NOT NULL CHECK (json_valid(body)),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS records_expiry ON records (json_extract(body, '$.expiresAt'));
CREATE INDEX IF NOT EXISTS records_deadline ON records (json_extract(body, '$.deadline'));
CREATE INDEX IF NOT EXISTS records_deleting ON records (key) WHERE json_extract(body, '$.state') = 'deleting';
CREATE INDEX IF NOT EXISTS records_exhausted ON records (key) WHERE json_extract(body, '$.downloads') >= json_extract(body, '$.maxDownloads');
