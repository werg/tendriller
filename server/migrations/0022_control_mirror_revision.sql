-- One monotonic revision covers the entire independently derived control mirror.
-- Old requests may complete after a new revision or a Durable Object restart.
ALTER TABLE tendrils ADD COLUMN control_mirror_revision INTEGER NOT NULL DEFAULT 0
  CHECK (control_mirror_revision >= 0);
