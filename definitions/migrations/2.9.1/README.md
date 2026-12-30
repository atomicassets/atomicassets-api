# Compact template listings

Apply migration 2.9.1 before deploying the new API and filler. Existing sales filters remain authoritative. The migration adds three tables for sale/template memberships, winners with counts, and pending changes. The winner key includes the market, asset contract, settlement symbol and template. The existing `dbinfo` table holds the backfill cursor and readiness flag under `atomicmarket_template_listings`. The deferred SQL builds a covering index on live templates concurrently. If interrupted, check `pg_index.indisvalid` for `atomicassets_templates_live_collection` before retrying the deferred statement. Drop an invalid index concurrently first.

The filler schedules `update_atomicmarket_template_listings` every two seconds. It defers while the reader catches up, uses one maintenance connection and yields between transactions. Each invocation of the SQL function scans up to 1,000 indexed sales during the initial pass or consumes up to 1,000 pending keys afterward when called by the filler. The worker compares live and stored rows for the batch, including the sale's conversion inputs. It deletes only obsolete rows and inserts only new or changed rows. A changed price can replace the winner even when the count stays the same. Unchanged winners keep their existing row. Memberships, winners, counts, cursor and queue acknowledgements commit together. A transaction advisory lock serializes workers across filler instances. Direct SQL calls default to 500.

```sql
SELECT value::jsonb AS progress, updated FROM dbinfo WHERE name = 'atomicmarket_template_listings';
SELECT EXISTS (SELECT FROM atomicmarket_template_listing_updates) AS has_backlog,
       EXISTS (SELECT FROM atomicmarket_template_listing_updates WHERE id = 0) AS overflow;
SELECT pg_size_pretty(pg_total_relation_size('atomicmarket_template_listings')) AS memberships,
       pg_size_pretty(pg_total_relation_size('atomicmarket_template_listing_winners')) AS winners;
```

## Queue capacity and recovery

The triggers skip updates that leave all listing inputs unchanged and sales that remain inactive. Repeated changes to a sale and its listed filter share a key. Pending offers use their own contract and offer ID. Each key type has a partial unique index so a sale never needs an offer index entry and vice versa. The revision is the writing transaction ID. The worker only removes keys whose revision still matches its claim and skips keys locked by writers. It resolves offers against sales when processing the batch. The slot number is reusable and carries no commit ordering.

The queue has 1,000,000 numbered slots plus a reserved overflow row. Each insertion attempt advances a cycling identity sequence, including duplicates and rolled-back attempts. If an unrelated pending key still occupies a requested slot, the trigger records overflow at ID zero. This can happen before all slots are occupied. The limit bounds live rows. PostgreSQL still needs space for indexes, dead tuples and WAL.

While the overflow row exists, the API uses live queries even if the previous scan was ready. The worker discards superseded keys in bounded batches. It removes the signal and starts a repair in the same transaction. The repair walks both listed filters and existing memberships so sales that disappeared during overflow are removed. Recovery compares every visited membership but only rewrites differences. New writes behind the cursor stay queued. No operator reset is needed. Large markets may exceed the normal query timeout during repair.

The cursor covers all markets in contract and sale ID order. While `ready` is false, the two broad sorts still use live sales and can time out on large markets. Once the scan finishes, updates that committed behind the cursor remain in the queue. Reads use stored counts and winners for unaffected templates. In the same snapshot, they correct the affected counts and compare fresh sales with the best remaining membership. The API applies current oracle rates after selecting the indexed winner. A growing queue increases read cost. Check worker errors and reader lag before increasing the rate of writes.

Never truncate the pending queue as a catch-up shortcut. If an import bypassed source triggers, stop compact reads and restart the scan. Coordinate the reset with the filler using its transaction lock. The following resets derived rows for **all markets** and retains queued changes.

```sql
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('update_atomicmarket_template_listings'));
UPDATE dbinfo
SET value = '{"ready":false,"market_contract":"","sale_id":-1}', updated = extract(epoch FROM now())::bigint
WHERE name = 'atomicmarket_template_listings';
DELETE FROM atomicmarket_template_listing_winners;
DELETE FROM atomicmarket_template_listings;
COMMIT;
```

For a rollback, deploy the earlier API first. Keep the new filler draining while the triggers are installed. An older filler alone will leave new events unprocessed. Analyze both derived tables after a large backfill and monitor vacuum progress as updates accumulate.
