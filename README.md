# atomicassets-api

An indexer and HTTP API for
[AtomicAssets](https://github.com/pinknetworkx/atomicassets-contract),
[AtomicMarket](https://github.com/pinknetworkx/atomicmarket-contract),
[AtomicTools](https://github.com/pinknetworkx/atomictools-contract), and
related on-chain contracts on Antelope (formerly EOSIO) chains.

This codebase is a continuation of `eosio-contract-api` originally built by
[Pink Network](https://pink.gg) and is now maintained by the AtomicAssets
community. See [NOTICE](./NOTICE) for the project's lineage.

> **AtomicAssets v2 support is released.** The 2.x line indexes and serves
> mutable templates, schema media types, collection author succession, and the
> AtomicMarket royalty read layer. Moving an existing indexer, including one still
> on the original `eosio-contract-api`? See [UPGRADING.md](./UPGRADING.md). Short
> version: no Postgres 18 needed, and you can upgrade before the chain switches to
> the v2 contract. The 1.7 line stays available for deploys that are not ready.

## What it does

- Subscribes to a State History Plugin (SHIP) endpoint and indexes blocks
  into PostgreSQL in real time.
- Exposes a REST API documented via OpenAPI / Swagger at `/docs` covering:
  AtomicAssets (NFTs, templates, schemas, collections), AtomicMarket
  (sales, auctions, buy offers), AtomicTools (link claims), and curated
  collection lists.
- Indexes AtomicHub-specific contracts when enabled in the reader config:
  AtomicPacks (`atomicpacksx` for pack templates, claims, and reveal results)
  and AtomicDrops (`atomicdropsx` for drop templates and claims). Enable per
  chain by adding the relevant entries to `readers.config.json`:

      { "handler": "atomicpacksx",
        "args": { "atomicpacksx_account": "atomicpacksx", "store_logs": true } }
      { "handler": "atomicdropsx",
        "args": { "atomicdropsx_account": "atomicdropsx", "store_logs": true } }
- Indexes SimpleAssets (`simpleassets`) assets, transfers, and authors when a
  reader configures it. The chain must have the SimpleAssets contract deployed
  on the configured account, or the filler stops at startup. Give it a reader
  entry of its own, with the other reader keys as in
  `config/readers.config.example.json`, so it keeps its own cursor:

      { "name": "simpleassets-1",
        "contracts": [
          { "handler": "simpleassets",
            "args": { "simpleassets_account": "simpleassets", "store_transfers": true,
                      "numbered_authors": ["gpk.topps"],
                      "numbered_group_fields": ["cardid", "quality", "variant"],
                      "atomicassets_account": "atomicassets",
                      "bridge_account": "atomicbridge" } } ] }

  `numbered_authors` lists the authors whose creates get a `mint_number`, the
  ordinal of the asset within its card group. `numbered_group_fields` lists the
  mutable data fields that, after the create's category, form the card group.
  `mint_group` stores the group as a JSON array of strings: the category, then
  each listed field's value, with a missing field as `""`. For example
  `["series1","1","common","base"]`. Readers must match that exact form.
  Numbering counts from the totals in `simpleassets_card_totals` and applies
  only to creates above `simpleassets_config.bootstrap_baseline_block`. While
  that block is unset, no asset gets a number. Both arguments default to empty.

  `bridge_account` names the account that mints an AtomicAssets copy of a
  SimpleAssets asset on `atomicassets_account`. Set both or neither. With them
  set, the reader also reads that contract's `logmint` actions. A mint by
  `bridge_account` whose immutable data holds `sassets_id` gets a row in
  `atomicassets_original_mints` that links the new asset to the SimpleAssets
  asset and copies its `mint_number`. A SimpleAssets asset with no number
  gives a link with a null `original_mint` and a warning in the log. Mints by
  other accounts get no link. The link table belongs to the `atomicassets`
  handler, so the filler stops at startup when `bridge_account` is set on a
  database without it. `delete_data` on this reader deletes its links too.

  To number an author's existing cards, import a snapshot taken at block S,
  then start the reader entry at S+1. Creates at or below
  `bootstrap_baseline_block` get no number, so a start at or below S leaves
  those creates unnumbered, and a start above S+1 skips creates the totals
  never count. The import reads one file per table, each in JSON lines: one
  JSON object per line, with keys equal to the ECA column names.

  | File | Columns |
  | --- | --- |
  | assets | `contract`, `asset_id`, `author`, `category`, `owner`, `mutable_data`, `immutable_data`, `transferred_at_block`, `transferred_at_time`, `updated_at_time`, `minted_at_block`, `minted_at_time`, `mint_number`, `mint_group`; optional `burned_by_account`, `burned_at_block`, `burned_at_time`, `updated_at_block` |
  | card totals | `contract`, `author`, `mint_group`, `total_ever` |
  | config | `contract`, `version`; optional `bootstrap_baseline_block` |

  Every row in a file has the same keys. A key that is not a column of the
  table, or a missing key that the table above does not mark optional, stops
  the import. `mutable_data` and `immutable_data` are JSON
  objects or JSON text. `mint_group` is the JSON array text described above.
  A bigint above 2^53 - 1 must be a quoted string, because a JSON number that
  large loses precision, and the import refuses one written as a number.
  `mint_number` and `mint_group` are null for an unnumbered author. The
  config file holds one row. The import sets `bootstrap_baseline_block` and
  every imported asset's `updated_at_block` to S, whatever the files hold, so
  a trace from before S that the reader replays leaves the imported rows
  alone. Run it with the reader stopped:

      pnpm start:import-simpleassets-snapshot --snapshot-block S \
        --assets assets.jsonl --card-totals card_totals.jsonl --config config.jsonl

  It takes the accounts from the `simpleassets` entry in `readers.config.json`.
  Pass `--simpleassets-account` when more than one entry exists. It commits
  in one transaction, and a second run with the same files changes nothing.
  It refuses to run when the reader that holds that entry has processed a
  block above S, or when `simpleassets_assets` already holds an asset of the
  contract minted above S: the creates and transfers after S would then be
  lost, and a second import cannot repair them. Before the first import
  commits, it also refuses when `simpleassets_assets` or
  `simpleassets_card_totals` holds any row of the contract, because the
  import keeps a stored row over the snapshot's. A reader that has not
  processed a block yet stores block 0, which passes.
  With `bridge_account` set, it also links the bridge mints at or below S that
  this database already holds. It finds the one reader in `readers.config.json`
  that runs the `atomicassets` handler on `atomicassets_account`, and it stops
  when there is none or more than one. It refuses to run when that reader's
  `contract_readers` row is missing or stands below S, when
  `atomicassets_original_mints` already holds links above S, or when
  `bootstrap_baseline_block` already holds a block other than S. It also
  stops when one reader runs both handlers, because the import needs a
  separate simpleassets reader that starts at S+1.
- Streams live updates via WebSockets (Socket.IO) for sales, transfers,
  and trades.
- Ships a Prometheus metrics endpoint for monitoring filler health.

## Supported chains

The service is chain-agnostic and works against any Antelope chain that has
the AtomicAssets contract suite deployed. The maintainers run it in
production against:

- WAX mainnet and testnet
- EOS mainnet
- Proton (XPR Network) mainnet and testnet

## Quickstart

You will need:

- Node.js 26 (see [`.nvmrc`](./.nvmrc))
- The pnpm version pinned in [`package.json`](./package.json)
- PostgreSQL 14+
- Redis or Valkey 7+
- A SHIP endpoint for the chain you want to index

**1. Clone, install, and build.**

```sh
git clone https://github.com/atomicassets/atomicassets-api.git
cd atomicassets-api
npm install --prefix "$HOME/.local/share/atomicassets-api" --no-save "$(node -p 'require("./package.json").packageManager')"
export PATH="$HOME/.local/share/atomicassets-api/node_modules/.bin:$PATH"
pnpm install --frozen-lockfile
pnpm build          # compile TypeScript to ./build (required before the start scripts)
```

The `build` step is not optional: `pnpm start:filler` and `pnpm start:server`
run the compiled output in `./build`, which is not committed to the repo. (The
`pnpm start:*` and `pnpm db:*` scripts will build automatically if `./build` is
missing, but running `pnpm build` once up front makes the first run obvious.)

**2. Create the database** that `connections.config.json` points at (the schema
step below creates the tables, not the database itself):

```sh
createdb atomicassets   # or: psql -c 'CREATE DATABASE atomicassets;'
```

**3. Copy the example configs and edit them for your environment.** At minimum
set the Postgres credentials, the Redis/Valkey host, and the chain's RPC + SHIP
endpoints in `connections.config.json`.

```sh
cp config/connections.config.example.json config/connections.config.json
cp config/server.config.example.json     config/server.config.json
cp config/readers.config.example.json    config/readers.config.json
```

**4. Initialise the schema, then start the filler and server.** The filler
writes blocks into Postgres; the server reads from Postgres and answers the API.
They are independent processes, but the server needs the schema to exist first,
so run `db:schema:init` before either.

When running outside the container, point `CONFIG_DIR` at your `config/`
directory; otherwise the binaries look in the image's `/home/node/app/config`.

```sh
export CONFIG_DIR="$PWD/config"
pnpm db:schema:init
pnpm start:filler
```

Open a second terminal in the repository root. Set both environment
variables in that shell before starting the server.

```sh
export PATH="$HOME/.local/share/atomicassets-api/node_modules/.bin:$PATH"
export CONFIG_DIR="$PWD/config"
pnpm start:server
```

The API will be available on port 9000 by default with Swagger UI at
[http://localhost:9000/docs](http://localhost:9000/docs).

A fresh filler syncs from the chain's genesis (or the `start_block` in
`readers.config.json`), which can take a long time on mainnet. To skip the
initial sync, restore a published database dump first. See
[Restore from a published dump](#restore-from-a-published-dump).

### Docker

A standalone container image is published on every push to `main`:

```sh
docker pull ghcr.io/atomicassets/atomicassets-api:main
```

You can also build locally:

```sh
docker build -t atomicassets-api:local .
```

The image entrypoint runs the API server. The filler is a separate process; run
it from the same image with `command: node build/bin/filler.js`.

#### docker-compose

`docker-compose.yml` brings up the full stack (Postgres, Valkey, the filler,
and the server) sharing your `config/` directory:

```sh
cp config/connections.config.example.json config/connections.config.json
cp config/server.config.example.json     config/server.config.json
cp config/readers.config.example.json    config/readers.config.json
# point connections.config.json at the compose service names:
#   postgres host -> "postgres", redis host -> "valkey"
docker compose up -d
```

The server is published on port 9000. The filler and server share the
`config/` bind mount, so edit the configs on the host and restart the
services to pick up changes.

### Keeping it running in production

`pnpm start:filler` / `pnpm start:server` run in the foreground and stop when you
disconnect. For an always-on deployment, supervise both processes so they restart
on crash and after a reboot. Any of the following work; pick one.

**docker-compose (recommended).** The services above set `restart: unless-stopped`,
so `docker compose up -d` already gives you supervised, reboot-surviving filler and
server. Nothing else to configure.

**PM2.** A ready-made `ecosystem.config.cjs` is included (filler + server). Build
first, since PM2 runs `node build/...` directly and does not trigger the `prestart*`
hooks:

```sh
pnpm install && pnpm build
pnpm db:schema:init            # once, before the first start
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup        # survive reboots
pm2 logs                       # follow both processes
```

Override `CONFIG_DIR`, `NODE_ENV`, `FILLER_MAX_MEMORY`, or `SERVER_MAX_MEMORY` by
exporting them before `pm2 start`. `NODE_ENV` defaults to `production`, which
selects JSON logs and keeps stack traces out of HTTP error responses. For a
process that already runs, restart from the file:
`pm2 restart ecosystem.config.cjs --update-env`. `pm2 restart all` keeps the
values from the earlier start.

**systemd.** One unit per process. Build once (`pnpm build`), then create
`/etc/systemd/system/atomicassets-filler.service`:

```ini
[Unit]
Description=atomicassets-api filler
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=simple
User=atomicassets
WorkingDirectory=/opt/atomicassets-api
Environment=CONFIG_DIR=/opt/atomicassets-api/config
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --enable-source-maps build/bin/filler.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Copy it to `atomicassets-server.service` with `ExecStart=… build/bin/server.js`,
then:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now atomicassets-filler atomicassets-server
journalctl -u atomicassets-filler -f
```

## Configuration

Three JSON files in `config/` drive runtime behaviour:

- `connections.config.json`: Postgres, Redis, RPC endpoints, SHIP endpoint.
- `readers.config.json`: which chains the filler will index, contract
  filters, start block, and dataset selection.
- `server.config.json`: HTTP server port, rate limits, CORS, cache
  policies, provider name and URL displayed in `/docs`. Its `ip_whitelist`
  and `peer_whitelist` entries are exact addresses or CIDR ranges, and a
  listed client skips the rate limit and the response cache. `ip_whitelist`
  matches `req.ip`, which follows `trust_proxy` and may come from a forwarded
  header. `peer_whitelist` matches the TCP peer address of the connection,
  which no forwarded header can alter.

See `config/*.example.json` for working starting values. They are examples
rather than a complete reference: `IReaderConfig` and its siblings in
`src/types/config.ts` carry keys the example files leave out, among them
`ship_max_blocks_queue`, `delete_data` and `list_polls`.

### Large asset pages

`server.config.json` accepts an optional `large_asset_pages` block that limits
how many `/atomicassets/v1/assets` pages of more than 100 assets one API process
serves at a time. It does not limit `/atomicmarket/v1/assets`. Without the block
there is no limit and no request waits. All three keys are required, and an
invalid value stops the server at startup:

```json
"large_asset_pages": {
  "active": 2,
  "queued": 8,
  "wait_ms": 5000
}
```

- `active`: pages served at the same time, at least 1.
- `queued`: requests that may wait for a slot. With 0, a request over
  `active` gets HTTP 503 immediately.
- `wait_ms`: the longest wait for a slot, from 1 to 2147483647 milliseconds. It
  also limits how long a client that reads slowly holds a slot after the server
  has produced the response. The download continues without the slot, so memory
  use can exceed `active` pages while such clients read.

A request that finds the queue full, or waits longer than `wait_ms`, gets HTTP
503 with `Retry-After: 1`. Clients in `ip_whitelist` and `peer_whitelist` are
not exempt. Cached responses, counts and pages of 100 assets or fewer never
wait. With `bill_execution_time`, the time in the queue is not billed.

### Asset counts

The `atomicassets` and `atomicmarket` namespaces accept an optional boolean
`enable_fast_asset_counts` in their `args` in `server.config.json`. It defaults
to `false`. With it set to `true`, eligible `/v1/assets/_count` requests sum the
existing `atomicassets_asset_counts` totals maintained by the filler instead of
counting asset rows.

It is opt-in because it makes those totals authoritative for a public count.
The filler's trigger and its aggregation job keep them exact for ordinary
writes and for fork rollback, but a restore, an import, a trigger disabled
during maintenance or a bug can leave them adrift, and a total that is wrong
that way is served with no error. Compare the two counts on your own data
before enabling it:

```
GET /atomicassets/v1/assets/_count?collection_name=<a large collection>
```

with the setting off and then on. `src/scripts/recount-asset-counts.ts` reports
and repairs drift.

The fast path supports collection, schema and template filters, collection
and template whitelists/blacklists, authorized collection accounts, burned
state, transferable/burnable flags, and template name `match`/`search` across
both immutable and mutable template data. Numeric zero in a template ID or
template whitelist uses raw counting; `template_id=null` still selects assets
without a template. Asset-level filters such as owner, IDs, data filters and
bounds, and market price joins, also retain raw counting.

If aggregate totals drift after you enable it, set
`"enable_fast_asset_counts": false` in the affected namespace's `args` and
restart the API process. Set it in both namespaces if both are exposed. No
image rebuild, filler restart or new migration is needed for this setting. Existing cached responses can remain
until their configured `cache_life` expires. Raw counts can be slower or time
out on large datasets; disabling fast counts does not repair aggregate totals
or change other endpoints that already use them.

Use `/atomicassets/v1/assets/_count` for AtomicAssets counts. The listing endpoint
also accepts `count=true` and returns the count as a decimal string in `data`.

### Filler throughput

`readers.config.json` ships conservative values. A filler catching up from a
published dump or from a long outage needs larger ones. These keys decide the
ingestion rate; the table compares each shipped value with the one the WAX
mainnet deployment runs.

| Key | Example | WAX mainnet | What it controls |
| --- | --- | --- | --- |
| `db_group_blocks` | `10` | `500` | Blocks per database transaction. Grouping applies only to an irreversible block while the reader is at least twice this many blocks behind head. A reversible block commits on its own whatever the distance, and so does every block once the reader is inside that distance. |
| `ship_prefetch_blocks` | `50` | `1000` | Becomes SHIP's `max_messages_in_flight`. The node stops sending after this many unacknowledged blocks, so it caps how deep the pipeline runs. |
| `ship_min_block_confirmation` | `30` | `30` | Blocks the client accumulates before acknowledging them. Keep it at or below `ship_prefetch_blocks`. |
| `ship_ds_queue_size` | `20` | `20` | Blocks allowed between deserialization and the database stage. |
| `ds_ship_threads` | `4` | core count | Worker threads for SHIP-level deserialization. Zero or absent runs deserialization on the filler's own event loop. |

Never remove `ship_ds_queue_size`. An absent key leaves the semaphore without a
limit, every acquire parks forever, and the reader wedges before its first block.
The log shows `No blocks processed` every five seconds until the stall timeout
exits the process and the supervisor restarts it into the same wedge.

A larger `db_group_blocks` writes more WAL per transaction, so raise
`max_wal_size` with it or Postgres checkpoints often enough to cancel the gain.
Set `PGSSLMODE=disable` when the database is local, because the client defaults
to `prefer` and negotiates TLS on a loopback connection otherwise.

## Restore from a published dump

Syncing a chain from genesis takes a long time. To start from a recent snapshot
instead, restore a published PostgreSQL dump, then let the filler catch up the
remaining blocks from SHIP.

Browse **[backups.atomichub.io](https://backups.atomichub.io)** to pick a chain
and download the latest dump, or script it against the JSON index. Each dump is a
`pg_dump` **directory-format** archive bundled into one store-only tar
(`<database>.dir.tar`), downloaded through the site's `/download` endpoint.

```sh
BASE=https://backups.atomichub.io
CHAIN=wax-mainnet              # or wax-testnet, eos-mainnet, proton-mainnet, ...

# 1. Resolve the latest dump's download path, artifact name, and checksum.
read URL ART SHA < <(curl -fsSL "$BASE/api/backups.json" | python3 -c '
import sys, json
chain = "'"$CHAIN"'"
net = next(n for n in json.load(sys.stdin)["networks"] if n["network"]["chain"] == chain)
d = net["db"]["latest"]
print(d["url"], d["artifact"], d["sha256"])')

# 2. Download (a plain GET; supports resume) and verify the checksum.
curl -fSL -o "$ART" "$BASE$URL"
echo "$SHA  $ART" | sha256sum -c -

# 3. Unpack the bundle (the .dir files are already zstd-compressed).
tar -xf "$ART"                 # -> <database>.dir/  (a pg_dump directory archive)

# 4. Create the target database (see Quickstart step 2), matching the name in
#    connections.config.json.
createdb atomicassets

# 5. Restore. One job per core, and raise maintenance memory so index builds
#    run in parallel and finish quickly.
PGOPTIONS='-c maintenance_work_mem=2GB -c max_parallel_maintenance_workers=4' \
  pg_restore \
    --dbname=atomicassets \
    --no-owner --no-acl \
    --jobs="$(nproc)" \
    "${ART%.tar}"              # the unpacked <database>.dir directory
```

Notes:

- `--jobs` parallelises both the data load and the index builds. The atomicmarket
  `seller` / `buyer` indexes are btree (since 1.7.17), so they build in parallel;
  on a dump predating 1.7.17 those were hash indexes that build single-threaded
  and dominate restore time.
- `maintenance_work_mem` is the single biggest lever for index build speed. The
  default (64 MB) is far too low for these tables; 1 to 2 GB is reasonable on a
  host with several GB of RAM.
- After the restore, run `pnpm db:migrate:up` once to apply any schema
  migrations newer than the dump, then start the filler. It resumes from the
  last block in the dump and catches up to the chain head.

## Troubleshooting

**`Error: Cannot find module '.../build/bin/filler.js'`**. The project has not
been compiled. Run `pnpm build` (which emits `./build`), then retry
`pnpm start:filler`. `./build` is intentionally not committed.

**The server exits immediately on startup.** The schema has not been
initialised. Run `pnpm db:schema:init` against the database in
`connections.config.json` before starting the server, and make sure the
database itself exists (`createdb`).

**`cp: config/*.example.json: No such file or directory`**. Run the copy
commands from the repository root; the example files live in `config/`.

**`sequence must have same owner as table it is linked to` during `Upgrade to 1.7.11`**.
The filler connects as a role that is not the owner of
`atomicmarket_sales_filters_updates`, and the image predates 2.2.1. Compare the
table owner with `postgres.user` in `connections.config.json`:

```sql
SELECT pg_get_userbyid(relowner) AS table_owner
FROM pg_class WHERE oid = 'atomicmarket_sales_filters_updates'::regclass;
```

Either move to image 2.2.1 or later, or, as a superuser, create the sequence
under the table owner before the next start. The migration then adopts it:

```sql
CREATE SEQUENCE atomicmarket_sales_filters_updates_seq;
ALTER SEQUENCE atomicmarket_sales_filters_updates_seq OWNER TO <table_owner>;
```

**Index creation runs for hours during a dump restore.** See
[Restore from a published dump](#restore-from-a-published-dump). Restore with
`--jobs` and a raised `maintenance_work_mem`, and use a dump from 1.7.17 or
later (btree seller/buyer indexes).

**The filler exits at `COMMIT` with `23503` on
`atomicassets_assets_schemas_fkey`, `atomicassets_assets_collections_fkey`, or
`atomicassets_assets_templates_fkey`.** Every restart replays the same block
range and fails identically. The check could not find a parent row in
`atomicassets_schemas`, `atomicassets_collections`, or
`atomicassets_templates`. Either that row was never indexed, or it is present
and the lookup cannot see it, and those two causes need different repairs.

Settle which one first. The constraint resolves its parent through a unique
index, so an index that has lost the entry fails the check while ordinary
queries still return the row. Check the index itself, passing `heapallindexed`
so the check also reports heap rows the index no longer points at:

```sql
CREATE EXTENSION IF NOT EXISTS amcheck;
SELECT bt_index_check('atomicassets_schemas_pkey'::regclass, true);
```

An error there names the damage. `item order invariant violated` means the
entries are stored out of sort order, so lookups binary-search past rows that
exist. A plain `SELECT` cannot stand in for this check, because the planner may
answer it from a sequential scan or a different index and return the row either
way.

A lost entry on `character varying` keys usually means collation. Their btrees
order by the collation of the key columns, and moving a data directory onto a
base image with a different glibc or ICU invalidates that order silently.
PostgreSQL 15 and later record the version the database was built with:

```sql
SELECT datcollversion,
       pg_database_collation_actual_version(oid) AS actual_version
FROM pg_database WHERE datname = current_database();
```

Differing versions mean every text index in the database is suspect, not only
this one. PostgreSQL 14 does not record this, so on 14 treat a base-image
change as reason enough to reindex. Repair with
`REINDEX DATABASE CONCURRENTLY <database>`, then, on 15 and later,
`ALTER DATABASE <database> REFRESH COLLATION VERSION`. Refreshing first clears
the warning without repairing anything.

Reindexing one index unwedges the filler, but stop only there if the collation
is unchanged. Rebuilding concurrently needs room for a second copy of each
index and leaves invalid `_ccnew` indexes to drop if a run fails. System
catalogs are separate: they need `REINDEX SYSTEM <database>`, which cannot run
concurrently. Read a failure of the form
`could not create unique index ... Key ... is duplicated` as data damage rather
than a reindex problem: the broken ordering also let the uniqueness check pass
rows it should have rejected, and those duplicates have to go before the index
can be rebuilt.

When the index is sound, the parent row really is missing. The rest of this
entry covers that case.

These constraints are added `NOT VALID`, so the scan that would report existing
violations never runs. Later statements that write those rows are still checked,
and because the constraints are `DEFERRABLE INITIALLY DEFERRED`, that check
lands at `COMMIT` and fails the whole block group. An orphaned asset therefore
stays silent until a later block writes it, which is often a sale or a transfer
of an asset minted long before.

Compare the parent tables against a complete database for the same chain, such
as a public API for that chain. The numbers below mean nothing in isolation, so
run each query on both databases:

```sql
SELECT count(*) FROM atomicassets_schemas;

SELECT (created_at_block / 10000000) * 10000000 AS block_bucket, count(*)
FROM atomicassets_schemas GROUP BY 1 ORDER BY 1;
```

Equal counts do not prove the parent row is present, since one absence can hide
behind an unrelated extra row, but a bucket that falls short of the complete
database shows which stretch of history this database never received. Full
buckets missing only a handful of individual rows mean it was seeded from an
incomplete source. How far the filler has ingested is a separate question,
answered by `SELECT name, block_num FROM contract_readers;`, not by the newest
row in a parent table. Scope any orphan scan to one collection, because
`atomicassets_assets` holds hundreds of millions of rows on a busy chain.

Copying the missing parent rows from a complete database clears the current
block, but the next absent row wedges the filler the same way. Restoring a
published dump is the durable fix. See
[Restore from a published dump](#restore-from-a-published-dump).
`pnpm start:reconcile` seeds v2 contract state and template deletions and does
not rebuild base rows.

**The filler ingests at the chain's own block rate while it is far behind
head.** CPU sits near idle and restarting changes nothing. Nothing in the filler
throttles the rate, so the filler is waiting on something. The progress line says
what.

```
Reader atomic-1 - Progress: 451800000 / 452500000 (12.34%) Speed: 2.0 B/s 118 W/s [DS:0|SH:0|JQ:0] (Syncs in 1000 hours)
```

`W/s` counts database write operations, not blocks. `DS` counts blocks waiting on
the database stage and `SH` counts SHIP messages received but not started. Both
exclude the item running, and both stages run one at a time.

That last detail bounds the reading. With `ship_prefetch_blocks` set to 1 the
node never has a second block outstanding, so both counters sit at zero whatever
the cause. Take the live window from the `Requesting ship blocks` line at startup
before you trust a pair of zeros.

So a filler that is itself the bottleneck backs up, showing `DS` close to
`ship_ds_queue_size` and `SH` holding the remainder of the
`ship_prefetch_blocks` window. Both at zero means the node is not filling that
window and the filler is idle. That reading, not the block rate, decides where to
look.

The estimate is not itself a fault signal. It models the chain producing two
blocks per second while you sync, so an average below that prints
`(Syncs never)` and an average barely above it prints an enormous hour count.

With `DS` and `SH` both high and `W/s` low, the filler is waiting on something
other than the database. Redis is the first place to look, because head mode
publishes notifications from inside the commit path, and deserialization is the
second: it runs on the reader's own thread for contract traces and rows, so it
shows as one thread pinned while the deserializer workers idle.

A reader from before 2.3.2 could also be stuck in head mode while far behind,
because it derived that state from `contract_readers.live`, which is set on the
first arrival at head and never written back. From 2.3.2 a reader always starts
in catch-up mode and promotes itself on the first block that is either reversible
or within twice `db_group_blocks` of the head, so no flag needs clearing.

With `DS` and `SH` both high and `W/s` high, the database write path is the
limit. Raise `db_group_blocks` and `max_wal_size` together. See
[Filler throughput](#filler-throughput).

With both at zero, the SHIP node is the limit. One node fault is already ruled
out by steady progress: a range below the node's state-history retention floor
produces a reconnect loop, not slow progress. Confirm it with a log search for
`does not contain` and `Empty block #`.

The other is not ruled out by anything the filler prints. The blocks-behind
figure comes from the head the node reports over the same socket, which is the
node's own view of itself. A node that is replaying or lagging reports a stale
local head and still feeds the filler steadily. Compare that head against a
trusted source for the chain before concluding the node's chain state is
current.

Isolate the node by pointing the filler at a different one. `CHAIN_SHIP`
overrides the endpoint in `connections.config.json`, and the reader resumes from
its own checkpoint, so the swap costs nothing and reverses cleanly. A rate that
jumps against another node settles it. When the rate holds, measure disk service
time on the node's state-history volume and check whether the same process also
carries p2p sync and API traffic.

## Logging

Pino writes newline-delimited JSON to stdout when `NODE_ENV=production`.
Other environments use readable `pino-pretty` output, which can span several
lines per record, with colors only on a TTY.

| Setup | stdout format |
| --- | --- |
| Container image, `docker-compose.yml` | JSON; the image sets `NODE_ENV=production` |
| `ecosystem.config.cjs` (PM2) | JSON, unless you export another `NODE_ENV` |
| systemd unit from this README | JSON, from its `Environment=NODE_ENV=production` line |
| `pnpm start:*`, `pnpm dev:*`, `pnpm db:*`, or `node build/bin/*.js` from a shell | Pretty text, unless you export `NODE_ENV=production` |

JSON records include `level` as a word (`debug`, `info`, `warn`, `error`),
`time` in epoch milliseconds, `pid`, `hostname`, and `msg`.
Additional call arguments live under `metadata` (an array for multiple
arguments); Error arguments also populate `err` with message, stack, cause,
and custom fields. Errors inside SQL/event metadata retain their details too.

`LOG_LEVEL` defaults to `info`. Development accepts `debug` for per-action/row
details. Production never prints debug lines, even with `LOG_LEVEL=debug`. The
production console obeys the stricter settings: `warn` hides info lines,
including the filler's progress lines, and `error` also hides warnings.
`silent` disables stdout and the error file. Legacy `silly` enables debug in
development; `verbose` and `http` retain info/warn/error output without enabling
debug. Invalid level names fall back to `info`.

Errors also append as JSON to `./logs/error.log` in every environment. The
directory is created if needed. Writes to the error file are synchronous, so a
command line tool that exits right after an error still has it in the file.

The error file is best effort. When it cannot be created, opened or written,
for example because another user owns it or the disk is full, the process keeps
running, prints one `Cannot write` warning per process to stdout, and logs
errors to stdout only. Each later error tries the file again, so it resumes
without a restart. Errors logged in between are not added to the file.

[Log format: JSON lines](UPGRADING.md#log-format-json-lines) in `UPGRADING.md`
describes the fields of a record.

ABI and code updates are info lines for a contract that an active handler listens
to, and debug lines for every other contract. During catch-up, a listener that
runs only at the chain head is not active. The filler stores the updates in both
cases.

For a serialization/dispatch microbenchmark, run:

```sh
node --require @swc-node/register scripts/benchmark-logger.cjs
```

It uses counting sinks, excluding disk/terminal I/O, pretty printing, SHIP and
database work. Its results do not measure indexing throughput.

## Development

```sh
pnpm build         # compile TypeScript to ./build
pnpm check-types   # type-only check (no emit)
pnpm test          # run the unit test suite (Vitest)
pnpm lint          # ESLint
pnpm dev:server    # rebuild + run server with --trace-warnings
pnpm dev:filler    # rebuild + run filler with --trace-warnings
```

Integration tests use only a dedicated local test database (Postgres 14+), plus
a local Redis/Valkey instance. They never read operator connection configs.
The Postgres user must be able to create databases. Set the connection, then run
either command, in any order and as often as you like:

```sh
export POSTGRES_TEST_HOST=127.0.0.1
export POSTGRES_TEST_PORT=5432
export POSTGRES_TEST_USER=root
export POSTGRES_TEST_PASSWORD=testpassword
export POSTGRES_TEST_DATABASE=test_atomicassets
export REDIS_TEST_HOST=127.0.0.1
export REDIS_TEST_PORT=6379
export PGSSLMODE=disable
pnpm test:integration:ci # initialize schema, then run integration tests
pnpm test:e2e:ci         # initialize schema, then run unit + integration tests
```

Initialization (`pnpm test:init-db`, the first step of each command above) drops
and recreates the selected database, then applies all migrations. **Everything in
that database is lost.** The host must be a loopback address and the database name
must start with `test_` / `test-` or end in `_test` / `-test`. Remote hosts and
operator config fallbacks are refused. A forwarded port also counts as loopback,
so do not point these variables at a tunnel. Initialization fails while another
session is connected to the database.

`pnpm test:integration` runs against an already initialized test database and
fails when prerequisites are missing. `pnpm test:watch` (also `dev:test:watch`)
watches unit tests. `pnpm test:coverage` produces unit coverage in `coverage/`
(text, HTML, LCOV and JSON); `pnpm test:coverage:ci` initializes the database
and covers both projects. `pnpm test:e2e` runs the unit and integration suites
together. No suite uses a live chain.

Vitest gives each test file its own process. Unit files run in parallel, so they
must not share files, ports or other outside state. Integration files share one
database and run one at a time. Keep transaction tests sequential: `txit` shares
one PostgreSQL client and always rolls back after each test, including
initialization or assertion failures. A fake Sinon clock must leave `nextTick`
real, or the test worker can hang; lint checks options that are written in the
call. Spies and stubs use Sinon. The production build is CommonJS, compiled with
SWC, and `test:init-db` runs through `@swc-node/register`.


## Releases

This project uses semantic versioning. Tagged releases are published to
[GitHub Releases](https://github.com/atomicassets/atomicassets-api/releases)
and the corresponding container image tags are pushed to GHCR.
[RELEASING.md](./RELEASING.md) covers how a release is cut and what its notes
carry, and [CHANGELOG.md](./CHANGELOG.md) is where the notes of each release are
written.

Two lines are published in parallel, so pick the tag that matches how much you
want moving under you. Everything below lives at
`ghcr.io/atomicassets/atomicassets-api`.

| Tag | Line | Moves? | What it tracks |
| --- | --- | --- | --- |
| `2.0.0` | 2.x | Never | One exact release. Pin an exact tag in production. |
| `2.0` | 2.x | Yes | The newest patch in the 2.0 minor. |
| `latest` | 2.x | Yes | The newest stable release on the current major. Convenient for a first look, wrong for a production pin. |
| `1.7.25` | 1.7 | Never | One exact release on the maintenance line. |
| `1.7` | 1.7 | Yes | The newest patch on the maintenance line, for deploys not yet ready for v2. |

The two lines differ in how their git tags are written: 2.x releases are tagged
`2.0.0` and 1.7 releases `v1.7.25`. The image tag drops the `v` either way, so
git `v1.7.25` publishes image `1.7.25`. Release candidates are published as
`2.0.0-rcN`; being prereleases they never move `2.0` or `latest`, so you have to
ask for one by name.

The codebase carries the full release history from the upstream
`pinknetworkx/eosio-contract-api` project (`v1.0.0-rc1` through `v1.3.21`)
plus all subsequent work done while it lived inside the atomichub monorepo.

## Contributing

Issues and pull requests are welcome. See
[CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, commit
conventions, and the PR review process. Security reports go through
[SECURITY.md](./SECURITY.md).

## License

MIT. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

## Acknowledgments

- [Pink Network](https://pink.gg) and Spielworks Markets GmbH built the
  original `eosio-contract-api` and the AtomicAssets / AtomicMarket /
  AtomicTools contract suites that this service indexes.
- The AtomicHub team and FACINGS for carrying the codebase forward and
  running it at scale across multiple Antelope chains.
- Everyone who has filed issues, opened PRs, and run nodes against this
  indexer.
