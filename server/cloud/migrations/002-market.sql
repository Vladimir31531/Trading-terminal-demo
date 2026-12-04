CREATE TABLE IF NOT EXISTS market_datasets (
  owner_id text NOT NULL,
  id text NOT NULL,
  instrument_id text NOT NULL,
  expected_dataset_id text,
  ticker text NOT NULL,
  file_name text NOT NULL,
  file_size double precision NOT NULL CHECK (file_size > 0),
  point_size double precision NOT NULL CHECK (point_size > 0),
  created_at double precision NOT NULL,
  status text NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'ready')),
  next_sequence integer NOT NULL DEFAULT 0 CHECK (next_sequence >= 0),
  row_count integer NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  first_time double precision,
  last_time double precision,
  price_precision integer NOT NULL DEFAULT 0 CHECK (price_precision BETWEEN 0 AND 8),
  PRIMARY KEY (owner_id, id)
);

CREATE TABLE IF NOT EXISTS market_instruments (
  owner_id text NOT NULL,
  id text NOT NULL,
  dataset_id text NOT NULL,
  ticker text NOT NULL,
  point_size double precision NOT NULL CHECK (point_size > 0),
  created_at double precision NOT NULL,
  PRIMARY KEY (owner_id, id),
  UNIQUE (owner_id, dataset_id),
  FOREIGN KEY (owner_id, dataset_id) REFERENCES market_datasets(owner_id, id)
);

CREATE TABLE IF NOT EXISTS market_second_chunks (
  owner_id text NOT NULL,
  dataset_id text NOT NULL,
  sequence integer NOT NULL CHECK (sequence >= 0),
  first_time double precision NOT NULL,
  last_time double precision NOT NULL,
  row_count integer NOT NULL CHECK (row_count BETWEEN 1 AND 8192),
  content_hash text NOT NULL,
  data bytea NOT NULL,
  PRIMARY KEY (owner_id, dataset_id, sequence),
  FOREIGN KEY (owner_id, dataset_id) REFERENCES market_datasets(owner_id, id) ON DELETE CASCADE,
  CHECK (last_time >= first_time)
);
CREATE INDEX IF NOT EXISTS market_second_chunks_seek
  ON market_second_chunks (owner_id, dataset_id, last_time);

CREATE TABLE IF NOT EXISTS market_candles (
  owner_id text NOT NULL,
  dataset_id text NOT NULL,
  timeframe text NOT NULL CHECK (timeframe IN ('1m', '5m', '15m', '30m', '1H', '4h', '1D', '1W', '1M')),
  time double precision NOT NULL,
  open double precision NOT NULL,
  high double precision NOT NULL,
  low double precision NOT NULL,
  close double precision NOT NULL,
  PRIMARY KEY (owner_id, dataset_id, timeframe, time),
  FOREIGN KEY (owner_id, dataset_id) REFERENCES market_datasets(owner_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS market_drawings (
  owner_id text NOT NULL,
  instrument_id text NOT NULL,
  json text NOT NULL,
  PRIMARY KEY (owner_id, instrument_id),
  FOREIGN KEY (owner_id, instrument_id) REFERENCES market_instruments(owner_id, id) ON DELETE CASCADE
);
