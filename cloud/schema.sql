-- RoScout shared player counts (Cloudflare D1).
-- Games are split into 64 buckets (universe id % 64) so one row holds ~40 games.

-- 5-minute points, one row per bucket per hour, kept for 7 days.
-- data: [{"t": 5-minute slot number, "v": {"<universeId>": players, ...}}, ...]
CREATE TABLE IF NOT EXISTS raw (
  b INTEGER NOT NULL,
  h INTEGER NOT NULL,          -- hours since 1970 (UTC)
  data TEXT NOT NULL,
  PRIMARY KEY (b, h)
) WITHOUT ROWID;

-- Hourly averages, one row per bucket per day, kept for years.
-- data: {"<universeId>": [24 hourly averages, null where nothing was recorded], ...}
CREATE TABLE IF NOT EXISTS daily (
  b INTEGER NOT NULL,
  d INTEGER NOT NULL,          -- days since 1970 (UTC)
  data TEXT NOT NULL,
  PRIMARY KEY (b, d)
) WITHOUT ROWID;

-- Small documents: top (100 most-played games), rise (growth for every game), meta (names), state
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  t INTEGER NOT NULL
) WITHOUT ROWID;
