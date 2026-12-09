-- A team's roster as its Home publishes it (server/src/team-roster.ts). Every membership change bumps
-- roster_revision; the team Home's object records the revision its latest roster cut carries. While
-- they differ the change is retried, backing off by roster_retries until roster_retry_at: by the next
-- request that touches the team, a team page or Home opening, and the scheduled sweep.
ALTER TABLE teams ADD COLUMN roster_revision INTEGER NOT NULL DEFAULT 0 CHECK (roster_revision >= 0);
ALTER TABLE teams ADD COLUMN roster_published_revision INTEGER NOT NULL DEFAULT 0 CHECK (roster_published_revision >= 0);
ALTER TABLE teams ADD COLUMN roster_retry_at INTEGER;
ALTER TABLE teams ADD COLUMN roster_retries INTEGER NOT NULL DEFAULT 0 CHECK (roster_retries >= 0);
CREATE INDEX IF NOT EXISTS teams_roster_retry ON teams(roster_retry_at) WHERE roster_retry_at IS NOT NULL;
