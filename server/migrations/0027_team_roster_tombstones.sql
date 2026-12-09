-- A deleted team whose Home has not yet published its roster log's last, empty cut
-- (server/src/team-roster.ts). Written in the batch that deletes the team; retried with the same
-- backoff as a pending roster change; removed once Home's object publishes the empty cut.
CREATE TABLE IF NOT EXISTS team_roster_tombstones (
  team_id TEXT PRIMARY KEY,
  home_tendril_id TEXT NOT NULL,
  retry_at INTEGER NOT NULL,
  retries INTEGER NOT NULL DEFAULT 0 CHECK (retries >= 0)
);
CREATE INDEX IF NOT EXISTS team_roster_tombstones_retry ON team_roster_tombstones(retry_at);
