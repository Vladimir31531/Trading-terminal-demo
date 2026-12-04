CREATE TABLE IF NOT EXISTS terminal_preferences (
  owner_id text PRIMARY KEY,
  time_zone text NOT NULL DEFAULT 'Europe/Chisinau',
  point_values jsonb NOT NULL DEFAULT '{}'::jsonb
);
