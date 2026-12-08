-- Native data cloak: per-model configuration and telemetry counts.

ALTER TABLE models ADD COLUMN data_cloak TEXT;
ALTER TABLE telemetry ADD COLUMN data_cloak_count INTEGER;
ALTER TABLE telemetry ADD COLUMN data_cloak_categories TEXT;
