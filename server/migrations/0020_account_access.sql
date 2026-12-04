ALTER TABLE accounts ADD COLUMN access_mode TEXT CHECK (access_mode IN ('separate', 'setting-up', 'unified'));
ALTER TABLE accounts ADD COLUMN home_setup_lease INTEGER;
