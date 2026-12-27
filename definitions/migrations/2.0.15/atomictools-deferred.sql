-- 2.0.15 deferred - hash index on the link key in place of the btree one. Runs
-- OUTSIDE the migration transaction because CREATE INDEX CONCURRENTLY cannot
-- run inside one. A key stands for one link in practice, so the key type adds
-- nothing to the lookup and the query checks it on the row.
--
-- The runner builds an invalid index of the same name again. A process killed
-- during the build leaves an INVALID index, and the runner never returns to this
-- version (UPGRADING.md, "Interrupting an upgrade"). Drop it with DROP INDEX
-- CONCURRENTLY atomictools_links_key_data and run the whole file by hand.
CREATE INDEX CONCURRENTLY IF NOT EXISTS atomictools_links_key_data ON atomictools_links USING hash (key_data);
-- Stops the file here unless every new index is valid. The cast fails and shows
-- the text. By hand, run the file with psql -v ON_ERROR_STOP=1.
SELECT ('Index ' || name || ' is missing or invalid, see UPGRADING.md, Interrupting an upgrade')::int
FROM unnest(ARRAY['atomictools_links_key_data']) AS name
LEFT JOIN pg_index ON indexrelid = to_regclass(name)
WHERE indisvalid IS NOT TRUE;
DROP INDEX CONCURRENTLY IF EXISTS atomictools_links_key_full;
