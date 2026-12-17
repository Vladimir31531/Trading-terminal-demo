CREATE TABLE IF NOT EXISTS terminal_session_drawings (
  owner_id text NOT NULL,
  session_id text NOT NULL,
  json text NOT NULL,
  PRIMARY KEY (owner_id, session_id),
  FOREIGN KEY (owner_id, session_id) REFERENCES terminal_sessions (owner_id, id) ON DELETE CASCADE
);
