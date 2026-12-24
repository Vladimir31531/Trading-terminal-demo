ALTER TABLE terminal_preferences
  ADD COLUMN IF NOT EXISTS trade_volumes jsonb NOT NULL DEFAULT '{}'::jsonb;
