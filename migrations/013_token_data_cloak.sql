-- Move the data cloak policy to the downstream gateway token and remove the
-- unused per-model field. Model aliases remain routing-only.

ALTER TABLE tokens ADD COLUMN data_cloak TEXT;
ALTER TABLE models DROP COLUMN data_cloak;
