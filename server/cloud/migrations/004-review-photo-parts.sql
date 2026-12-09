CREATE TABLE IF NOT EXISTS terminal_review_photo_parts (
  owner_id text NOT NULL,
  trade_id text NOT NULL,
  upload_id text NOT NULL,
  part integer NOT NULL CHECK (part >= 0),
  parts integer NOT NULL CHECK (parts > 0 AND parts <= 1000 AND part < parts),
  name text NOT NULL,
  mime_type text NOT NULL,
  bytes bytea NOT NULL,
  PRIMARY KEY (owner_id, trade_id, upload_id, part),
  FOREIGN KEY (owner_id, trade_id) REFERENCES terminal_trades (owner_id, id) ON DELETE CASCADE
);
