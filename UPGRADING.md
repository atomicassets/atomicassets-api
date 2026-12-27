# Upgrading to AtomicAssets v2

For self-hosted operators moving an existing indexer to the 2.x line, including
anyone still running the original `pinknetworkx/eosio-contract-api`.

## Before you start

**You do not need Postgres 18.** The v2 schema uses nothing newer than what
`eosio-contract-api` already required. See [Postgres](#postgres).

**Upgrade before the chain flips to the v2 contract, not after.** A v2 indexer
reads a still-v1 chain correctly and its new handlers stay dormant until the
contract changes on chain. A v2 filler that is subscribed when the flip happens
records it as it occurs, so no gap can open. Upgrading afterwards needs a
recovery step: see
[Upgrading after the contracts are already live](#upgrading-after-the-contracts-are-already-live).

**You do not hand-apply SQL.** Point the filler at the v2 image and it runs every
pending migration in order, from a 1.3.x schema through to the current 2.0.x.
The one exception is a database seeded at `2.0.0-rc1` through `2.0.0-rc3`,
which needs a one-time cleanup before `2.0.8`. See
[Removing release-candidate leftovers](#removing-release-candidate-leftovers).

**How long it takes depends entirely on the version you start from**, by orders
of magnitude. See [How long it takes](#how-long-it-takes) before choosing a
window.

If you are already crash-looping on `AtomicAssets: A template was deleted`, your
indexer predates 1.7.18 and has hit a v2 `deltemplate` on chain. Upgrading the
image recovers in place with no database repair. See
[Compatibility](#compatibility).

## What changes

The on-chain AtomicAssets v2 contract is an additive upgrade, so existing tables
keep their layout and existing clients are unaffected. The indexer gains support
for mutable templates, including template deletion and max-supply reduction;
schema media types; and collection author succession.

It also gains an AtomicMarket royalty read layer: raw mirrors of the AtomicMarket
v2 royalty config tables, and a per-recipient settled-payout ledger fed by the
`logroy*` settlement actions, served under `/atomicmarket/v1/royalties/*`.
Listing responses gain `current_collection_fee`, the collection's live
`market_fee`, while the stored `collection_fee` remains the listing-time
snapshot.

One caveat on royalties: the indexer records `logroy*` traces only from blocks it
processes while subscribed. Deploy this version before royalty configs go live on
a chain, or replay from the AtomicMarket v2 deployment block to capture earlier
settlements.

## Postgres

There is no Postgres 18 requirement. We run 18 internally by choice, not
constraint.

PostgreSQL 14 or newer is recommended. In practice the minimum is whatever you
already run: `eosio-contract-api` documented 13 or newer, and the v2 schema uses
nothing beyond those releases. CI runs the integration suite on every major
from 14 through 18, and the bundled `docker-compose.yml` runs 16. If you are on
13 and want a supported line, a minor bump to 14 is enough.

## Upgrade

1. Pull `ghcr.io/atomicassets/atomicassets-api:2.0`. In production, pin the exact
   patch you tested rather than the moving `2.0` tag. The README's
   [Releases](./README.md#releases) section records what each tag tracks.
2. Stop the filler. Leave the server running if you want to keep serving reads.
3. Start the filler on the v2 image. It runs all pending migrations before it
   begins reading.
4. Restart the server on the v2 image so it can serve the new fields and the
   `/atomicmarket/v1/royalties/*` endpoints.
5. Verify: `dbinfo` reports a 2.0.x version, the filler is advancing, and
   `GET /atomicmarket/v1/royalties/payouts` responds.

All of this can be done while the chain is still on the v1 contracts. The new
tables stay empty until the contracts are upgraded on chain.

## How long it takes

### From 1.7.x, seconds through 2.0.7

None of the heavy index builds apply. `2.0.1`'s statement is
`CREATE INDEX IF NOT EXISTS` and the 1.7 line already created that index, so it
is a no-op. What remains is catalog-only DDL plus `2.0.7`'s one-time queue seed,
the only step that scales with your data, and it holds only `ACCESS SHARE` so
readers are unaffected while it runs.

Measured upgrading from `1.7.27`:

| Database size | Whole 2.0.0 to 2.0.7 chain |
| --- | --- |
| 2.2 TB | 18 seconds |
| 19 GB | under half a second |
| 2.5 GB | under half a second |

### 2.0.8 adds two index builds

`2.0.8` breaks the pattern above, so budget for it separately. It builds a GIN
index and a trigram GIST index over `atomicassets_templates`, both scanning the
whole table. They run `CONCURRENTLY` from the deferred file, so they take no
lock that blocks reads or writes, but `runMigrations` awaits the deferred lane
with `statement_timeout` at its zero default: the filler's boot blocks until
both finish, however long that is. The API server is unaffected and keeps
serving throughout.

A database seeded at `2.0.0-rc1` through `2.0.0-rc3` cannot enter this version
until its rental leftovers are gone. See
[Removing release-candidate leftovers](#removing-release-candidate-leftovers).

Pre-building both `CONCURRENTLY` before the upgrade removes that wait, the same
optimisation the migration headers below describe. The statements are in
`definitions/migrations/2.0.8/atomicassets-deferred.sql`, and the version's
`IF NOT EXISTS` guards then find them already built.

### 2.0.9 sets the legacy bundle marker

The migration is instant, and it marks a deployment that is already at the
head of a v2 chain. On such a chain, rewind a reader after this upgrade rather
than before it: the migration reads the stored reader row, and a rewound row
would place the marker below the flip.

### 2.0.10 rebuilds the market-stats queue

The migration recreates `atomicmarket_stats_markets_updates`, deduplicating and
compacting whatever backlog it holds. It scales with the queue alone and with no
other table. The `ACCESS EXCLUSIVE` lock it takes covers that queue, which
nothing but the filler reads or writes, so the API server is unaffected.

What drives the time is the number of rows that survive deduplication, not the
number the queue holds, because those are the rows the rebuild writes and
indexes. Measured on Postgres 14 with the queue on local SSD:

| Queued rows | Rows after dedup | Rebuild |
| --- | --- | --- |
| 1,000,000 | 100,000 | under 1 second |
| 1,000,000 | 1,000,000 | 3 seconds |
| 5,000,000 | 500,000 | 3 seconds |
| 5,000,000 | 5,000,000 | 16 seconds |
| 20,000,000 | 20,000,000 | 71 seconds |

A heap bloated by rows the old queue deleted without vacuuming adds only its
scan: 1,000,000 live rows inside a 651 MB heap rebuilt in 3 seconds and came
back as 129 MB.

Budget disk for both copies. The rebuild holds the old table and the new one
until it commits, and the new one is larger per row, because `fillfactor` 70
leaves free space for the in-page updates the queue now makes and the unique
index is new. The 20,000,000 row case above went from 1347 MB to 2666 MB, so
peak usage was about 4 GB.

Run the sizing query below before the upgrade. It gives both numbers the table
is indexed by.

Stop the running filler before starting one on this version. The rebuild holds
that lock from before its copy until it commits, and a filler still processing
blocks holds row locks on the same queue for the length of one recompute. An
overlap fails the version on the 5 second `lock_timeout` rather than losing an
enqueue, and the new process retries on its next boot, so the failure resolves
itself once the old process exits. A deployment that rolls one filler pod into
another should let the old pod exit first.

The migration does not drain the backlog. The filler drains it in bounded batches
once the reader is near the chain head, at up to `ATOMICMARKET_STATS_MARKET_BATCH_SIZE`
rows per batch, looping for `ATOMICMARKET_STATS_MARKET_DRAIN_BUDGET_MS` on a 60
second cadence and yielding whenever the reader falls behind. How long a backlog
takes therefore depends on what one batch costs against your data, which has not
been measured on a mainnet-sized database; watch the queue count rather than
predicting it, and raise the batch size if the burn-down is slower than you want.
The sizing query:

```sql
SELECT count(*) AS queued,
       count(DISTINCT (market_contract, listing_type, listing_id, refresh_at)) AS after_dedup
FROM atomicmarket_stats_markets_updates;
```

### 2.0.11 adds simpleassets mint numbering

A chain that runs no `simpleassets` handler needs no action. The version only
advances `dbinfo` there.

A chain that runs the handler gets three nullable columns, which are
catalog-only changes, and the new `simpleassets_card_totals` table. It also
gets the `simpleassets_assets_mint_group` index, which the deferred file builds
`CONCURRENTLY`. That build scans the whole of `simpleassets_assets`, and the
filler's boot blocks until it finishes, as with `2.0.8`. The API server keeps
serving throughout. Pre-build the index with the statement in
`definitions/migrations/2.0.11/simpleassets-deferred.sql` to remove the wait.

A database can hold `simpleassets_*` tables from an earlier deployment while
no reader configures the handler. Such a database never gets the `2.0.11`
columns: the version's handler file runs only for configured handlers, and
handler setup creates nothing while `simpleassets_config` exists. Before you
add the handler there, back up the data you need, then drop
`simpleassets_transfers_assets`, `simpleassets_transfers`,
`simpleassets_assets`, `simpleassets_authors` and `simpleassets_config`. The
handler then creates them at the current schema.

### 2.0.12 adds the bridge link table

A chain that runs the `atomicassets` handler gets the new, empty
`atomicassets_original_mints` table and its index. The migration locks no
existing table and takes seconds. No action is needed. A chain without that
handler only advances `dbinfo`.

A database can hold `atomicassets_*` tables while no reader configures the
handler. Such a database never gets the `2.0.12` table: the version's handler
file runs only for configured handlers, and handler setup creates nothing
while `atomicassets_config` exists. A `simpleassets` reader with
`bridge_account` set then stops at startup. Before you add the handler there
or set `bridge_account`, apply
`definitions/migrations/2.0.12/atomicassets.sql` by hand. It is idempotent.

### 2.0.13 adds original_mint to the asset master view

`atomicassets_assets_master` gains `original_mint` as its last column, through
a left join on the `2.0.12` link table. The version re-creates the view with
`CREATE OR REPLACE`, which takes seconds and waits at most 5 seconds for the
view lock. A version that cannot take it within that time fails and retries on
the next boot. No action is needed. A database that holds `atomicassets_*`
tables but configures no `atomicassets` reader never gets the view column. To
serve `original_mint` from such a database, run this block once from the
repository root, in one transaction that gives up on a held view lock after 5
seconds:

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
\i definitions/migrations/2.0.13/atomicassets.sql
\i definitions/views/atomicassets_assets_master.sql
COMMIT;
```

Run it with `psql <your connection options> -X -v ON_ERROR_STOP=1 -f` and the
file you saved the block in. The table statements are idempotent.

### 2.0.14 adds royalty recipient GIN indexes

A chain that runs no `atomicmarket` handler needs no action. The version only
advances `dbinfo` there.

A chain that runs the handler builds three `jsonb_path_ops` GIN indexes in
`definitions/migrations/2.0.14/atomicmarket-deferred.sql` (`CONCURRENTLY`,
outside the migration transaction) on `atomicmarket_royalties_config(founders)`,
`atomicmarket_royalties_templates(recipients)`, and
`atomicmarket_royalties_attributes(recipients)` to back
`/v1/royalties/accounts/:account/collections`. The API server keeps serving
throughout, and on chains without populated v2 royalty rules the builds take
milliseconds. The filler runs the file itself at startup and reads no block until
the builds finish. Each build also waits for older transactions in the same
database, so a dump or another long transaction extends the wait. Pre-build them
with the statements in
`definitions/migrations/2.0.14/atomicmarket-deferred.sql` to remove boot wait
on populated chains.

A database that holds `atomicmarket_*` tables while no reader configures the
handler never runs `atomicmarket-deferred.sql`. Before adding an `atomicmarket`
reader there, run the three `CREATE INDEX CONCURRENTLY IF NOT EXISTS`
statements from `definitions/migrations/2.0.14/atomicmarket-deferred.sql` by
hand.

### 2.0.15 replaces the name and link key indexes

A chain that runs neither the `atomicassets` nor the `atomictools` handler
needs no action. The version only advances `dbinfo` there.

The version changes the index types on the template and collection names and on
the AtomicTools link key. The new types keep trigrams or a hash and take less
space. It builds these indexes and then drops the ones they replace:

| New index | Type | Replaces |
| --- | --- | --- |
| `atomicassets_templates_name_gin` | trigram GIN | `atomicassets_templates_name` |
| `atomicassets_templates_mutable_name_gin` | trigram GIN | `atomicassets_templates_mutable_name` |
| `atomicassets_collections_name_gin` | trigram GIN | `atomicassets_collections_name` |
| `atomictools_links_key_data` | hash | `atomictools_links_key_full` |

The statements are in `atomicassets-deferred.sql` and `atomictools-deferred.sql`
of `definitions/migrations/2.0.15` (`CONCURRENTLY`, outside the migration
transaction). The API server keeps serving throughout, and the filler's boot
waits for the builds. On 5 million generated templates with names of 28
characters on average, 1 GB of `shared_buffers` and 64 MB of
`maintenance_work_mem`, the two template indexes took 151 seconds on
Postgres 14 and 107 seconds on Postgres 18. They used 264 MB where the GIST
indexes used 982 MB. Until the old indexes are dropped, both take disk space.

To remove the boot wait, run the `CREATE INDEX` statements before the upgrade, from
the file of each handler you run. Then check the indexes of those handlers:

```sql
SELECT name, i.indisvalid
FROM unnest(ARRAY[
  'atomicassets_templates_name_gin',
  'atomicassets_templates_mutable_name_gin',
  'atomicassets_collections_name_gin',
  'atomictools_links_key_data'
]) AS name
LEFT JOIN pg_index i ON i.indexrelid = to_regclass(name)
WHERE i.indisvalid IS NOT TRUE;
```

No rows means that all of them exist and are valid. A row with no value is an
index that does not exist. Build it, or ignore the row if the database has no
tables of that handler. A row with `f` is an invalid index: drop it with `DROP
INDEX CONCURRENTLY` and build it again. If you start the upgrade with an invalid
index left from this manual build, the filler drops it and builds it again, and
the boot waits for that build. An old index is dropped only after its file finds
every new index valid.

Name searches and link key filters return the same rows. Release 2.8.1 uses the
new indexes as they are, so going back to it needs no index work.

If the process is killed during the upgrade build, the old indexes stay in use
and a restart does not repeat the build. Wait until
`pg_stat_progress_create_index` lists no build for this database. Then run the
check above, drop each invalid index, and run the whole deferred file by hand as
"Interrupting an upgrade" describes. Keep `ON_ERROR_STOP=1`: it stops the file
before the `DROP` statements when a new index is missing or invalid.

A database can hold `atomicassets_*` or `atomictools_*` tables while no reader
configures the handler. Such a database never runs the deferred file. Before
you add the handler there, run its deferred file by hand in the same way.

### From 1.3.x, hours

The chain rebuilds indexes on the largest tables in the schema. The heaviest are
`1.3.31`, which builds a B-tree over `contract_traces` from nothing because
`1.3.9` had dropped that table's primary key to reclaim disk; `1.3.34`, which
replaces that B-tree with a hash; and `2.0.1` on the partitioned
`atomicmarket_sales_filters`. On a mainnet-sized chain each is measured in hours.
For scale, `contract_traces` on WAX mainnet is roughly 2.14 billion rows across
about 750 GB.

That pair is also the disk spike. The B-tree runs about 81 GB and the hash that
replaces it 30 to 50 GB, and both exist at once during the changeover. Check free
space before starting.

### Timeouts and pre-building

Migrations run with `statement_timeout` disabled so a long build finishes rather
than being cancelled part way, while `lock_timeout` stays bounded so a migration
blocked behind another session fails rather than waiting indefinitely.
`MIGRATION_STATEMENT_TIMEOUT_MS` imposes a ceiling in milliseconds. Treat it as a
default rather than a guarantee: `1.6.4`, `1.7.11`, `1.7.12`, `2.0.1`, `2.0.6`,
`2.0.7`, `2.0.8` and `2.0.10` each disable the statement timeout for their own
transaction, so no ceiling applies while those run.

Several migrations carry a header describing how to pre-build their indexes
`CONCURRENTLY` ahead of the upgrade: `1.3.31`, `1.3.32`, `1.3.34`, `1.7.17` and
`2.0.1`. Doing so shortens the window in which the filler is down. It is an
optimisation, not a prerequisite. Some of those headers also claim the deferred
runner enforces a one-hour cap. It does not.

## Interrupting an upgrade

Each version's schema changes and its `dbinfo` bump commit together, so an
upgrade killed between versions resumes at the next one and repeats nothing.

Deferred SQL is the exception. `CREATE INDEX CONCURRENTLY` cannot run inside a
transaction, so those statements run after their own version has committed and
advanced `dbinfo`. A process killed during one, or a statement that fails, can
leave an invalid index behind, and the statements after it never run. Because
`dbinfo` has moved past that version the runner never returns to it. Restarting
the filler will not build what is missing, whatever the deferred files say about
re-runs being idempotent.

Recovery is manual. PostgreSQL can still be running the interrupted build, so
wait until `pg_stat_progress_create_index` lists no build for this database.
Then check every index that the `*-deferred.sql` files of that version create. A
list of invalid indexes alone is not enough, because an index that was never
created does not appear in it. For `2.0.14`:

```sql
SELECT name, i.indisvalid
FROM unnest(ARRAY[
  'atomicmarket_royalties_config_founders_gin',
  'atomicmarket_royalties_templates_recipients_gin',
  'atomicmarket_royalties_attributes_recipients_gin'
]) AS name
LEFT JOIN pg_index i ON i.indexrelid = to_regclass(name)
WHERE i.indisvalid IS NOT TRUE;
```

No rows means that all of them exist and are valid. A row with `f` is an invalid
index: drop it with `DROP INDEX CONCURRENTLY`. A row with no value is an index
that does not exist. Then run the whole deferred file again, outside a
transaction:

```sh
psql <your connection options> -X -v ON_ERROR_STOP=1 \
  -f definitions/migrations/2.0.14/atomicmarket-deferred.sql
```

Repeat the check afterwards. Prefer letting a deferred phase finish.

## Coming from `pinknetworkx/eosio-contract-api`

This project is the continued line of `eosio-contract-api`. The legacy repository
is archived; its final release, `v1.3.25`, adds the same `deltemplate` fix
described under [Compatibility](#compatibility) plus non-schema changes, so its
migration path is identical to a 1.3.24 deploy's.

The database lineage is shared, so there is no re-sync and no schema rewrite. The
migration runner walks your current `dbinfo` version forward through every
release in order, applying only the steps newer than what you have. To switch,
change your image to `ghcr.io/atomicassets/atomicassets-api:2.0` and start the
filler.

Notable steps an older deploy will cross:

- AtomicMarket seller and buyer indexes rebuilt from hash to btree (`1.7.17`).
  Sizable on a large mainnet but they run online.
- A one-time converge of the legacy `atomicassets_transfers` primary key
  (`1.7.12`).
- The v2 schema (`2.0.0`), the partition-parallel sales-filter drain (`2.0.1`),
  and the AtomicMarket royalty tables (`2.0.2`).
- The v2 continuity marker (`2.0.3`). If your chain has already switched to the
  v2 contracts and this reader carries a position from before the switch, a
  startup guard refuses to start. Read
  [Upgrading after the contracts are already live](#upgrading-after-the-contracts-are-already-live)
  first.
- Two catalog-only steps that rewrite no data: `n_distinct` overrides on the
  market junction tables (`2.0.4`) and a re-assert of the sliced price-refresh
  function signature (`2.0.5`), a no-op where your schema is already correct.

## Upgrading after the contracts are already live

A 1.x filler that ran across the on-chain flip to v2 missed something. It kept
indexing ownership, mints, transfers, offers and sales correctly, but it never
subscribed to the new v2 tables (`templates2`, `schematypes`, `authorswaps`), so
mutable template data, schema media types and pending author-succession changes
from that window are absent from your database.

A template deleted on chain during the gap is the worse case: `deltemplate` emits
no log action, so the row stays permanently stale and no replay can recover it,
however far back you rewind.

Because of this, the 2.0 filler refuses to start against a contract when all
three hold: the chain's `tokenconfigs` reports v2 or later, the reader already
has a stored position, and no v2-continuity marker exists for the contract. A
fresh sync is unaffected, since it proves the marker itself the moment its live
reader observes the flip. The guard's error names the recovery paths below.

Pick one, in order of data correctness.

**Restore a published dump.** Recommended. A database restored from
[backups.atomichub.io](https://backups.atomichub.io) was indexed by a 2.0 filler
that ran across the flip, so it carries none of the gap: deletion blocks are
exact, gap-period log rows are present, and the continuity marker is already set,
so the guard passes with no extra step. See
[Restore from a published dump](README.md#restore-from-a-published-dump).

**Run `reconcile`.** The fallback when a dump restore is not an option, such as
when no published dump exists for your chain, your reader config indexes
contracts the published database does not, or you cannot replace your database
wholesale.

Stop the filler and run `pnpm start:reconcile`, or `pnpm dev:reconcile` from a
checkout. It reads your `connections.config.json` and `readers.config.json`, and
refuses to run against a reader that is still live or was updated in the last 60
seconds. For each configured atomicassets contract it seeds current on-chain
state for `templates2`, `schematypes` and `authorswaps`, diffs on-chain
`templates` against your database to catch anything deleted during the gap, and
records the continuity marker. It is safe to re-run. Restart the filler when it
finishes.

Two skews are permanent and `reconcile` cannot fix them: templates deleted during
the gap are stamped at the reconcile run's snapshot block rather than their true
deletion block, and log and history rows from the gap stay missing.

**Rewind and replay.** The only path that recovers exact history rather than
current-state snapshots, including exact deletion timestamps. It requires a SHIP
node retaining history back to the v2 flip block. Rewind this reader's stored
position to at or before that block, set `accept_v2_gap: true` in its entry in
`readers.config.json`, and restart. The replay heals the missing v2 data by
re-processing the flip and everything after it. The override is needed only
because the guard cannot distinguish a deliberate rewind from an unhealed gap at
startup. This path is not automated.

**Accept the gap.** Set `accept_v2_gap: true` alone and restart. The filler
starts and records the marker at its current block without repairing anything.
Mutable-template, media-type and author-succession data from before that point
stays whatever it was, and any template deleted during the gap stays wrongly
listed as live. Reasonable only if that data does not matter to your deployment.

## Compatibility

A v2 indexer on a v1 chain is safe; the new handlers stay dormant.

A v1 indexer at 1.7.18 or later, or 1.3.25 of the legacy repository, keeps
running on a v2 chain. It indexes ownership, mints, transfers, offers and sales
as before and ignores the new v2 actions and tables. It will not carry
mutable-template, media-type, author-succession or royalty data until you upgrade
to 2.x.

A v1 indexer older than 1.7.18 on a v2 chain crashes the first time a template is
deleted on chain. AtomicAssets v2 adds `deltemplate`, and older fillers treat the
resulting table delta as fatal:

```
Consumer queue stopped due to an error at #<block> AtomicAssets: A template was deleted. Should not be possible by contract
```

It then hits the same block after every restart, producing a crash loop. Nothing
in the database is damaged. Upgrade the image to `1.7.18`, which stays on v1 and
is patched, or to `2.0` for full v2 data. Either replays from the last checkpoint
and moves past the block.

Operators can upgrade on their own schedule, but should move to at least the
patched v1 release before the chain they index switches to the v2 contract.

## Fresh install

If you are standing up a new indexer rather than upgrading, do not sync from
genesis. Start from `docker-compose.yml` and restore a published database dump
first. See [Restore from a published dump](README.md#restore-from-a-published-dump)
and [Keeping it running in production](README.md#keeping-it-running-in-production).

## 2.3.0: the float attribute repair

2.3.0 changes how the filler decodes `float` and `double` attribute values out of
the `logmint` and `logsetdata` action payloads. Earlier releases stored those
values as JSON strings, while the same attribute reached the database as a JSON
number whenever it arrived through a template or a collection, which is decoded
from serialized bytes. From 2.3.0 both paths agree and every endpoint serves a
JSON number.

Rows written before the upgrade still hold the string form, so the filler
rewrites them itself. A normal upgrade needs no operator step.

### What the filler does

The `repair_atomicassets_float_attributes` job runs every 15 seconds at the
lowest job priority. Each tick rewrites at most 20 batches of 500 assets with a
250ms pause between batches, and only while the reader is near chain head: it
yields through the same gate the mint and price drains use, so a filler catching
up does no repair work. A fresh install finds nothing and finishes on its first
tick.

Each repaired asset also lands in the sales-filter queue through the existing
per-row trigger on `atomicassets_assets`, so the market filter rows pick up the
number form on their own. Expect `atomicmarket_sales_filters_updates` to grow
while the pass runs, and the filler's own drain to work it off.

Progress lives in the `dbinfo` table, one row per contract:

```sql
SELECT "value" FROM dbinfo WHERE name = 'atomicassets_float_repair:atomicassets';
```

The value is JSON. `status` reads `running` or `done`. `collection_name`,
`schema_name` and `asset_id` are the cursor the next batch resumes from.
`rewritten` counts assets written, `rejected` counts values the guards refused to
convert, and `non_finite` counts values rewritten to JSON null. All three
counters are cumulative over the pass.

A slice that writes anything logs one line:

```
AtomicAssets float repair: rewrote 500 assets and left 0 values unconverted for atomicassets
```

and the pass logs its completion once:

```
AtomicAssets float repair: pass complete for atomicassets (84213 assets rewritten, 4 values rejected, 2 non-finite values nulled, 1204338 assets scanned)
```

### Running it by hand

The same pass runs to completion from the command line with
`pnpm start:repair-float-attributes`, or `node ./build/bin/repair-float-attributes.js`
inside the image. It reads your `connections.config.json` and
`readers.config.json` and repairs every atomicassets contract they configure.

It is safe to run while the filler is live. Both sides take one advisory key per
batch, so whichever holds it does the work and the other ends its slice and
resumes afterwards. A run that ends on the lock says so, exits non-zero, and is
re-run.

Add `--restart` to discard the stored state and run a full pass again:

```
pnpm start:repair-float-attributes -- --restart
```

### After a rollback

Rolling back to 2.2.x restores the string-emitting decoder, and every asset that
release writes holds strings again. The stored state still reads `done`, so a
filler rolled forward afterwards will not revisit those rows on its own. Run the
command with `--restart` once after any roll forward that followed a rollback.

### What the repair cannot recover

Some `float` values lost information before they were ever stored. The releases
that wrote the string form decode with `@wharfkit/antelope` 1.x, whose
`Float32.toString` is `toFixed(7)`, so the string kept seven decimal places
rather than the seven significant digits a float32 carries and a nonzero
magnitude below 1 that needed more than seven fractional decimals was already
truncated. `@wharfkit/antelope` 2.x renders the same wrapper as the shortest
round-trip string (wharfkit/antelope `f70dadd`), so the loss is bounded to the
rows the earlier decoder wrote. The repair restores the nearest float32 to the
stored string, which is the exact chain value wherever the string kept full
precision, and within a few float32 steps of it where the string did not.
Recovering the exact value there needs a re-read of the on-chain bytes.

A `NaN`, `Infinity` or `-Infinity` string becomes JSON null under its key, and
each one is counted in `non_finite` rather than in `rejected`. JSON carries no
number for a non-finite value, so null is what the decoder writes for one, and
the repair puts the stored strings on the same shape.

A value the guards refuse keeps exactly the value it had and is counted in
`rejected`. That covers text, an empty string, and a magnitude above or below
what the value's own format can hold.

## 2.9.0: stored values and skipped records

2.9.0 stores some chain values in another form and counts the records it leaves
out. Rows written before the upgrade keep their values.

**Names of 13 characters.** A collection name, a pending collection author
(`new_author_name`), a SimpleAssets author or category, or an oracle pair name
of 13 characters is stored and returned in a 12-character form: the first 11
characters, then one character between U+4E00 and U+4FFF that stands for the
last two. Filters of type name accept that form. The 13-character form matches
no row. Names of up to 12 characters do not change.

**Skipped records.** `eos_contract_api_filler_records_skipped_total` counts the
traces and rows the filler does not process, by `contract` and `reason`:

| Reason | Record |
| --- | --- |
| `unlisted_action` | An action that the recorded contract ABI does not list, unless the contract itself authorized it |
| `unlisted_action_current_abi` | The same for a contract without a recorded ABI, compared with the current ABI of the node |
| `unauthorized_log` | A contract log action without the authorization of the contract |
| `undecodable_row` | A row of the oracle `pairs` table that its ABI does not decode |

The log carries at most one warning a minute per contract and reason. If the
count grows for a contract you index, find the reason in the table, because
those records are not in the database. A replay with an ABI that lists the
action stores it.

An ABI is recorded in `contract_abis` once the filler has seen it on chain. A
contract without a recorded ABI is read with the current ABI of the node, and a
block before the first recorded ABI is read with that later one. A later
recorded ABI does not show which actions the contract had at the block, so the
filler leaves no action out because of it.

Every contract a reader indexes needs a recorded ABI at or below the start block
of that reader. Put your contract accounts in the list of this query. It shows
the first recorded block of each:

```sql
SELECT account, MIN(block_num) FROM contract_abis
WHERE account IN ('atomicassets', 'atomicmarket') GROUP BY account;
```

If a contract that existed at the start block has no row, or its first block is
above the start block, load the ABI history from a Hyperion endpoint of the same
chain, then start the filler:

```sh
HYPERION=https://<your Hyperion endpoint> pnpm start:abiscan
```

The command keeps the rows that are already there. Inside the image, run
`node ./build/bin/abiscan.js`. If `unlisted_action_current_abi` grew before you
loaded the history, replay the reader from its start block.

### Symbol pairs in a resync

The filler prices each sale with the symbol pair mapping of its own block. Three
cases in a resync use another mapping:

- A sale up to and including the block of the first config change of the replay
  uses the mapping seeded from the chain head, because an empty database holds no
  earlier one.
- A purchase that executes after a mapping change inside the same block uses the
  earlier mapping, because the config row shows only the state at the end of the
  block.
- A mapping to an oracle pair that no longer exists on chain cannot be stored.
  Sales settled through it use the stored mapping. Without one they stay listed
  with no final price, and the filler logs a warning.

The filler reads a missing oracle pair from the `pairs` table of the oracle
contract, so a resync needs an oracle contract that has this table. The filler
logs a failed read with its error and does not try again while it runs. Restart
the filler to repeat the read.

### Coming from a 2.8.2 prerelease

The upgrade does not repair rows that a prerelease wrote. If a symbol pair
changed while one ran, compare `atomicmarket_symbol_pairs` with the chain
config, and check sales from that period that are still listed or have an
unexpected `final_price`. A resync into an empty database writes these rows
again, within the limits under "Symbol pairs in a resync".

## Log format: JSON lines

Applies when you move from a release that logs colored text, such as
`<timestamp> [PID:<pid>] [info] : <message> {...}`, to one that logs JSON. No
migration or configuration file changes. Check your log parsers, alerts and
saved searches before the upgrade, because a pattern that no longer matches
fails silently.

**One JSON object per line.** With `NODE_ENV=production`, stdout prints one
object per line. `logs/error.log` does so in every environment, and holds errors
only:

```json
{"level":"error","time":1767225600000,"pid":1,"hostname":"filler","err":{"type":"Error","message":"connection lost","stack":"Error: connection lost\n    at ..."},"metadata":{"reader":"atomic-1"},"msg":"Error while processing data"}
```

| Field | Content |
| --- | --- |
| `level` | The level as a word: `debug`, `info`, `warn` or `error` |
| `time` | Epoch milliseconds, not a formatted date |
| `pid`, `hostname` | The process, in place of `[PID:<pid>]` |
| `msg` | The message text |
| `err` | An error passed to the call: type, message, stack and custom fields |
| `metadata` | The other arguments after the message |

An existing `logs/error.log` is appended to, so it holds old text lines above the
JSON lines. Rotate it before the upgrade if a tool parses the whole file.

**Escaped text.** Quotes, backslashes and line breaks inside a message are JSON
escaped. A search for a plain phrase still matches the raw line. A pattern that
contains a quote or a line break, the bracketed level, or `[PID:` needs a change.

**`LOG_LEVEL` now applies to the production console.** Earlier releases printed
info, warnings and errors in production whatever the setting. Now `warn` hides
info lines, `error` also hides warnings, and `silent` prints nothing and writes
no error file. The filler's progress lines are info lines, so at `warn` a quiet
log does not mean that the filler has stalled. Set `LOG_LEVEL=info`, or remove
it, to keep the earlier output. Level names outside the known set mean `info`.

**Fewer lines for contracts you do not index.** ABI and code updates of a
contract with no active listener are debug lines now, and production never
prints debug lines. The filler still stores these updates.

**New error lines for failed ABI and code writes.** A database error while the
filler stores an ABI or code update was logged at info as already in cache. Only
a real duplicate is treated that way now. Any other database error is logged at
`error`, and the filler continues as before. An alert that counts errors can
fire on a fault that was hidden until now.

**The log directory.** Keep `logs/` under the working directory writable by the
service user, including a `logs/error.log` that a command run as root created.
An unwritable directory or file, or a full disk, does not stop the process: it
prints one `Cannot write` warning. Errors always go to stdout, and the file gets
them again once it is writable.

**`NODE_ENV` decides the stdout format.** The container image sets
`NODE_ENV=production`. `ecosystem.config.cjs` and the systemd unit in the README
now set it too. Without it, stdout is pretty text that can span several lines per
record, which a line-based collector splits. For an existing setup:

- PM2: run `pm2 restart ecosystem.config.cjs --update-env`. A plain restart keeps
  the old environment.
- systemd: add `Environment=NODE_ENV=production` to each unit, then run
  `sudo systemctl daemon-reload` and restart both services.

`NODE_ENV=production` also makes the API server leave stack traces out of the
HTTP error responses that Express generates, and it turns debug lines off. To see
debug lines, set `NODE_ENV=development` and `LOG_LEVEL=debug`.

## Removing release-candidate leftovers

Applies only to databases that ran `2.0.0-rc1` through `2.0.0-rc3`. Those
candidates included a custodial-rental feature, an asset `holder` column and
`atomicassets_moves` tables, that was descoped before release. The migration
runner never revisits an applied version, so the rental schema survives the
upgrade.

Run the cleanup below before you upgrade to `2.3.3` or later. Migration
`2.0.8` replaces `atomicassets_assets_master` with `CREATE OR REPLACE VIEW`,
and Postgres refuses that statement when the new definition drops a column. A
view that still lists `holder` fails the version with
`42P16 cannot drop columns from view`, the transaction rolls back, `dbinfo`
stays at `2.0.7`, and the filler crash-loops on every boot. Releases below
`2.3.3` never rewrote the view, so the leftovers only showed as a stale
`"holder"` field in asset API responses.

Check whether your database is affected:

```sql
SELECT column_name FROM information_schema.columns
 WHERE table_name = 'atomicassets_assets_master'
 ORDER BY ordinal_position;
```

A trailing `holder` row means the cleanup is required. Without that row the
block below is a no-op and you can skip it.

If the filler is already crash-looping on `2.0.8`, stop it first so its retries
do not queue behind the locks, run the block, then start it again. The next
boot applies `2.0.8` and `2.0.9` normally.

Run the block once from the repository root of your checkout, as the role that
owns the views. The `\i` paths are psql meta-commands relative to that root. Pick a quiet window: the `DROP COLUMN` takes an
access-exclusive lock on `atomicassets_assets`, and the dropped views are
unavailable, until the transaction commits.

```sql
BEGIN;
DROP VIEW IF EXISTS atomicmarket_assets_master;
DROP VIEW IF EXISTS atomicassets_assets_master;
DROP VIEW IF EXISTS atomicassets_moves_master;
DROP TABLE IF EXISTS atomicassets_moves_assets;
DROP TABLE IF EXISTS atomicassets_moves;
ALTER TABLE atomicassets_assets DROP COLUMN IF EXISTS holder;
\i definitions/views/atomicassets_assets_master.pre-original-mint.sql
\i definitions/views/atomicmarket_assets_master.sql
COMMIT;
```

```
psql <your connection options> -X -v ON_ERROR_STOP=1 -f cleanup.sql
```

`atomicmarket_assets_master` is dropped first only because it selects from
`atomicassets_assets_master`, which cannot lose its `holder` output column in
place. The two `\i` lines re-create the views that must survive;
`atomicassets_moves_master` belongs to the removed rental schema and stays
dropped. Dropping the `holder` column also drops its index if you ran the
rc-era deferred index script.

Everything is guarded with `IF EXISTS` and wrapped in one transaction, and
`ON_ERROR_STOP` makes psql exit at the first error, so a partial run leaves no
half-state and the block is a no-op on a database that never ran an early
candidate. If you paste it into an interactive session instead, issue `ROLLBACK;`
yourself after any error, since an aborted transaction holds its locks until you
do.
