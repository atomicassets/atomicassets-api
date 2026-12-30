-- Ranking checks collection eligibility for every listed template. Keep the
-- potentially large index build outside the trigger installation transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS atomicassets_templates_live_collection
    ON atomicassets_templates (contract, template_id) INCLUDE (collection_name)
    WHERE deleted_at_block IS NULL;
