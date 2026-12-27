-- 2.0.15 deferred - trigram GIN indexes on the template and collection names in
-- place of the GIST ones. Runs OUTSIDE the migration transaction because
-- CREATE INDEX CONCURRENTLY cannot run inside one. The deferred runner strips
-- these line comments, splits the rest into statements, and runs each on its
-- own connection.
--
-- Every new index is built before the one it replaces is dropped, so name
-- searches have an index throughout. The expressions are the ones the queries
-- of earlier releases use, so those are served as well.
--
-- The runner builds an invalid index of the same name again. A process killed
-- during a build leaves an INVALID index, and the runner never returns to this
-- version (UPGRADING.md, "Interrupting an upgrade"). Drop the invalid index
-- with DROP INDEX CONCURRENTLY <name> and run the whole file by hand. IF NOT
-- EXISTS alone skips the rebuild.
CREATE INDEX CONCURRENTLY IF NOT EXISTS atomicassets_templates_name_gin ON atomicassets_templates USING gin ((immutable_data->>'name') gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS atomicassets_templates_mutable_name_gin ON atomicassets_templates USING gin ((mutable_data->>'name') gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS atomicassets_collections_name_gin ON atomicassets_collections USING gin ((collection_name || ' ' || COALESCE(data->>'name', '')) gin_trgm_ops);
-- Stops the file here unless every new index is valid. The cast fails and shows
-- the text. By hand, run the file with psql -v ON_ERROR_STOP=1.
SELECT ('Index ' || name || ' is missing or invalid, see UPGRADING.md, Interrupting an upgrade')::int
FROM unnest(ARRAY[
  'atomicassets_templates_name_gin',
  'atomicassets_templates_mutable_name_gin',
  'atomicassets_collections_name_gin'
]) AS name
LEFT JOIN pg_index ON indexrelid = to_regclass(name)
WHERE indisvalid IS NOT TRUE;
DROP INDEX CONCURRENTLY IF EXISTS atomicassets_templates_name;
DROP INDEX CONCURRENTLY IF EXISTS atomicassets_templates_mutable_name;
DROP INDEX CONCURRENTLY IF EXISTS atomicassets_collections_name;
