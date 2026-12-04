CREATE TABLE IF NOT EXISTS terminal_sessions (
  owner_id text NOT NULL,
  id text NOT NULL,
  started_at double precision NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (owner_id, id)
);
CREATE INDEX IF NOT EXISTS terminal_sessions_started ON terminal_sessions (owner_id, started_at DESC, id);

CREATE TABLE IF NOT EXISTS terminal_trades (
  owner_id text NOT NULL,
  id text NOT NULL,
  session_id text NOT NULL,
  opened_at double precision NOT NULL,
  ticket bigint NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (owner_id, id),
  FOREIGN KEY (owner_id, session_id) REFERENCES terminal_sessions (owner_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS terminal_trades_session ON terminal_trades (owner_id, session_id, opened_at, ticket, id);

CREATE TABLE IF NOT EXISTS terminal_balances (
  owner_id text NOT NULL,
  id text NOT NULL,
  session_id text NOT NULL,
  sequence bigint NOT NULL,
  trade_id text,
  payload jsonb NOT NULL,
  PRIMARY KEY (owner_id, id),
  UNIQUE (owner_id, session_id, sequence),
  UNIQUE (owner_id, trade_id),
  FOREIGN KEY (owner_id, session_id) REFERENCES terminal_sessions (owner_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS terminal_reviews (
  owner_id text NOT NULL,
  id text NOT NULL,
  session_id text NOT NULL,
  sequence bigint NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (owner_id, id),
  UNIQUE (owner_id, session_id, sequence),
  FOREIGN KEY (owner_id, session_id) REFERENCES terminal_sessions (owner_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS terminal_checkpoints (
  owner_id text NOT NULL,
  session_id text NOT NULL,
  saved_at bigint NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (owner_id, session_id),
  FOREIGN KEY (owner_id, session_id) REFERENCES terminal_sessions (owner_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS terminal_checkpoints_saved ON terminal_checkpoints (owner_id, saved_at DESC, session_id);

CREATE TABLE IF NOT EXISTS terminal_characteristics (
  owner_id text NOT NULL,
  id text NOT NULL,
  name text NOT NULL,
  created_at double precision NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (owner_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS terminal_characteristics_name ON terminal_characteristics (owner_id, lower(name));

CREATE TABLE IF NOT EXISTS terminal_photos (
  owner_id text NOT NULL,
  trade_id text NOT NULL,
  session_id text NOT NULL,
  name text NOT NULL,
  mime_type text NOT NULL,
  upload_id text NOT NULL,
  parts integer NOT NULL CHECK (parts > 0),
  complete boolean NOT NULL DEFAULT false,
  PRIMARY KEY (owner_id, trade_id),
  FOREIGN KEY (owner_id, session_id) REFERENCES terminal_sessions (owner_id, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS terminal_photo_parts (
  owner_id text NOT NULL,
  trade_id text NOT NULL,
  part integer NOT NULL CHECK (part >= 0),
  bytes bytea NOT NULL,
  PRIMARY KEY (owner_id, trade_id, part),
  FOREIGN KEY (owner_id, trade_id) REFERENCES terminal_photos (owner_id, trade_id) ON DELETE CASCADE
);
