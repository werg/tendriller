-- The relay gateway's keys (docs/RELAY.md): one a day for each signing key, sealed under the Worker secret and
-- deleted when the day is over. And the requests it has opened, by hash, until they would be too old anyway.
CREATE TABLE relay_gateway_keys (signer TEXT NOT NULL, epoch INTEGER NOT NULL, sealed BLOB NOT NULL, PRIMARY KEY (signer, epoch)) WITHOUT ROWID;
CREATE TABLE relay_gateway_seen (id TEXT PRIMARY KEY, until INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX relay_gateway_seen_until ON relay_gateway_seen(until);
