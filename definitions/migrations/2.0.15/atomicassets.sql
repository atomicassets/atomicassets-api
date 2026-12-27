-- 2.0.15 - a handler set up after this version replays 1.3.7, which creates the
-- GIST indexes, and never runs a deferred file. Its tables are empty at that
-- point, so the indexes are exchanged here, whatever state an earlier build
-- left them in. A table with rows is left to atomicassets-deferred.sql.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM atomicassets_templates) THEN
        DROP INDEX IF EXISTS atomicassets_templates_name_gin;
        CREATE INDEX atomicassets_templates_name_gin ON atomicassets_templates USING gin ((immutable_data->>'name') gin_trgm_ops);
        DROP INDEX IF EXISTS atomicassets_templates_mutable_name_gin;
        CREATE INDEX atomicassets_templates_mutable_name_gin ON atomicassets_templates USING gin ((mutable_data->>'name') gin_trgm_ops);
        DROP INDEX IF EXISTS atomicassets_templates_name;
        DROP INDEX IF EXISTS atomicassets_templates_mutable_name;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM atomicassets_collections) THEN
        DROP INDEX IF EXISTS atomicassets_collections_name_gin;
        CREATE INDEX atomicassets_collections_name_gin ON atomicassets_collections USING gin ((collection_name || ' ' || COALESCE(data->>'name', '')) gin_trgm_ops);
        DROP INDEX IF EXISTS atomicassets_collections_name;
    END IF;
END $$;
