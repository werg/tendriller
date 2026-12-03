-- Mirror public-read flags on tendrils so the edge Worker can serve immutable
-- public snapshots, public fact packs, and public CAS straight from edge cache / R2
-- without waking the Durable Object.

ALTER TABLE tendrils ADD COLUMN open_readers INTEGER NOT NULL DEFAULT 0 CHECK (open_readers IN (0, 1));
ALTER TABLE tendrils ADD COLUMN private_log INTEGER NOT NULL DEFAULT 1 CHECK (private_log IN (0, 1));
