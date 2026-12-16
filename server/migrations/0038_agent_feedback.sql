-- Stashed agent & CLI bug/DX feedback reports for the Tendriller admin dashboard tendril.
CREATE TABLE IF NOT EXISTS agent_feedback (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  tool TEXT,
  command TEXT,
  page TEXT,
  error_code TEXT,
  repro TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  surface TEXT NOT NULL,
  author TEXT,
  context_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolution_note TEXT
);

CREATE INDEX IF NOT EXISTS idx_agent_feedback_status_created ON agent_feedback(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_feedback_kind_severity ON agent_feedback(kind, severity, created_at DESC);
