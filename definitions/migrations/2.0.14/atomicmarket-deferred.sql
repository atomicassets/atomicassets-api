-- 2.0.14 deferred - GIN indexes on AtomicMarket v2 royalty recipient JSONB
-- arrays. Runs OUTSIDE the migration transaction because CREATE INDEX
-- CONCURRENTLY cannot run inside one. The deferred runner strips these line
-- comments, splits the rest into statements, and runs each on its own
-- connection.
--
-- A process killed during a build leaves an INVALID index, and the runner
-- never returns to this version (UPGRADING.md, "Interrupting an upgrade").
-- Find any invalid index with
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid
-- If it lists any of:
--   atomicmarket_royalties_config_founders_gin
--   atomicmarket_royalties_templates_recipients_gin
--   atomicmarket_royalties_attributes_recipients_gin
-- drop the invalid index with DROP INDEX CONCURRENTLY <name> and then re-run
-- its CREATE INDEX CONCURRENTLY statement below. IF NOT EXISTS alone skips the
-- rebuild.
CREATE INDEX CONCURRENTLY IF NOT EXISTS atomicmarket_royalties_config_founders_gin ON atomicmarket_royalties_config USING gin (founders jsonb_path_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS atomicmarket_royalties_templates_recipients_gin ON atomicmarket_royalties_templates USING gin (recipients jsonb_path_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS atomicmarket_royalties_attributes_recipients_gin ON atomicmarket_royalties_attributes USING gin (recipients jsonb_path_ops);
