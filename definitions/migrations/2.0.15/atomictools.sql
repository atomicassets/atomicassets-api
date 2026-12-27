-- 2.0.15 - a handler set up after this version replays 1.2.5, which creates the
-- btree index, and never runs a deferred file. Its table is empty at that
-- point, so the index is exchanged here, whatever state an earlier build left
-- it in. A table with rows is left to atomictools-deferred.sql.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM atomictools_links) THEN
        DROP INDEX IF EXISTS atomictools_links_key_data;
        CREATE INDEX atomictools_links_key_data ON atomictools_links USING hash (key_data);
        DROP INDEX IF EXISTS atomictools_links_key_full;
    END IF;
END $$;
