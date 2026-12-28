# Changelog

Notable changes to atomicassets-api. This file starts at 1.7.17; the full
release history before that lives in
[GitHub Releases](https://github.com/atomicassets/atomicassets-api/releases).

Entry headings keep the `## [X.Y.Z] - YYYY-MM-DD` form. Each entry opens with a
summary line, then carries the sections that `RELEASING.md` defines, in that
order; the entry is the editorial text of the version's GitHub Release. The 1.7
maintenance line continues in `CHANGELOG.md` on the `release/1.7` branch. This
project follows semantic versioning.

## [2.9.1]

The API keeps serving when Redis is down.

### Upgrading

- `/healthc` of the API server checks only the database. It answered HTTP 500 without Redis before, which let an orchestrator stop a working server. Monitor Redis through the `eos_contract_api_redis_live` gauge. `/health` and `/alive` report a lost connection, but not a server that holds the connection open and gives no answer. `/healthc` of the filler is unchanged.
- While Redis is down or gives no answer, each API process counts the rate limit in its own memory. With several processes behind one address, a client can send up to the limit to each of them.

### Bug fixes

- A request no longer waits for a lost Redis connection or fails with it. The API answers without the response cache, counts the rate limit in memory, and returns to Redis when it is back. A Redis command of a request, or of the metrics endpoint, waits 500 ms at most, and after such a wait the API skips Redis for 5 seconds.
- A cached response is written with its expiry in one command. A failure between the two former commands left a key that never expired.
- The API subscribes again when its first subscription to the notification channel fails. Before, its websocket events stopped until a restart.

## [2.9.0]

Adds endpoints for template market depth and for the royalty collections of an account, and new filters for template statistics. Logs are now JSON, and the upgrade builds new indexes at startup.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.9.0`. The `2.9` and `latest` tags move to it. There is no stable 2.8.2; its changes are in this version.
- Runs migration `2.0.14`, which builds three GIN indexes on the AtomicMarket royalty tables. The filler runs `atomicmarket-deferred.sql` itself at startup and reads no block until the builds finish. A long transaction in the same database extends the wait. An operator runs the file by hand to build the indexes before the upgrade, to recover from an interrupted build, or on a database that holds `atomicmarket_*` tables while no reader configures the handler. After an interrupted build, run the check in `UPGRADING.md` under `Interrupting an upgrade`. (#274)
- Runs migration `2.0.15`, which builds trigram GIN indexes on the template and collection names and a hash index on the AtomicTools link key, and then drops the GIST and btree indexes they replace. Searches return the same rows. The filler reads no block until the builds finish, and the old and the new indexes take disk space together until then. See `UPGRADING.md` under `2.0.15 replaces the name and link key indexes`. (`044720d9`)
- If a manual build before the upgrade left an invalid index, the filler drops it and builds it again during the upgrade. A restart does not repeat a build that was interrupted during the upgrade itself: follow `Interrupting an upgrade` in `UPGRADING.md`. (`044720d9`)
- Logs are JSON. With `NODE_ENV=production`, stdout prints one object per line, and `logs/error.log` does so in every environment. Update log parsers, alerts and saved searches that match the former text. See `UPGRADING.md` under `Log format: JSON lines`. (#248)
- `LOG_LEVEL` applies to the production console. `warn` hides info lines, including the filler's progress lines, and `error` also hides warnings. `silent` prints nothing and also turns off `logs/error.log`. (#248)
- `ecosystem.config.cjs` sets `NODE_ENV=production` unless you export another value. Run `pm2 restart ecosystem.config.cjs --update-env` to apply it. For systemd, add `Environment=NODE_ENV=production` to each unit. (#248)
- `/atomicmarket/v1/stats/templates` honors `order` for the `sales` and `volume` sorts. A client that sends `order=asc` now gets the lowest values first, and a value other than `asc` or `desc` gets HTTP 400. (#267)
- The API gauges `eos_contract_api_pool_clients_count`, `eos_contract_api_idle_pool_clients_count` and `eos_contract_api_waiting_pool_clients_count` report the pool that serves HTTP queries. Review alerts on their values. (#270)
- With `bill_execution_time`, the execution time of a request counts toward the rate limit even if the client disconnects. (#270)
- `server.config.json` accepts an optional `large_asset_pages` block. With it, HTTP 503 is a normal answer under load and can trip alerts on the 5xx ratio. Whitelisted clients are not exempt. Without the block nothing changes. (#270)
- Names of 13 characters have a 12-character stored form in the collection, author, category and oracle pair columns, and the API returns and filters by that form. See `UPGRADING.md` under `2.9.0: stored values and skipped records`. (`c6d00eba`)
- Alert on the new counter `eos_contract_api_filler_records_skipped_total`. It counts the records the filler leaves out, by `contract` and `reason`. If a contract has no recorded ABI at or below the start block of a reader, load the ABI history before you start the filler on 2.9.0. `UPGRADING.md` has the steps under `2.9.0: stored values and skipped records`. (`c6d00eba`, `c77f40f5`)
- The upgrade does not change rows that a 2.8.2 prerelease wrote. If a symbol pair changed while one ran, compare `atomicmarket_symbol_pairs` with the chain config, and check sales from that period that are still listed or have an unexpected `final_price`. (`a98bac9f`)

### Features

- `GET /atomicmarket/v1/stats/templates/{template_id}/depth` returns the bids, the asks and the spread of a template in the settlement token `symbol`, which is required. Amounts are integer strings, and each side holds up to 1000 price levels. A larger book is sampled by rank, and the totals always cover the full book. Sales without a usable exchange rate are left out. A bundle counts once at its full price. On chains where the AtomicMarket contract is at version 2.0.0 or later, the endpoint leaves bundles out. (#265)
- `/atomicmarket/v1/stats/templates` accepts the filters `min_price`, `max_price`, `min_sales`, `max_sales`, `min_listing_count` and `max_listing_count`, and the sort values `price`, `listing_count` and `name`. The bounds are inclusive, and prices are in decimal units of the settlement symbol. A price filter or sort over a whole large market is a heavy query, so narrow it by collection or schema. (#267)
- `GET /atomicmarket/v1/royalties/accounts/{account}/collections` lists the collections whose royalty rules name an account. It takes `exclude_author`, `page` and `limit`. (#274)
- `large_asset_pages` limits how many `/atomicassets/v1/assets` pages of more than 100 assets one API process serves at a time, with the keys `active`, `queued` and `wait_ms`. A request that finds the queue full, or waits longer than `wait_ms`, gets HTTP 503 with `Retry-After: 1`. The time in the queue is not billed. (#270)
- Identical requests for an asset page that are pending at the same time share one database read, and the server skips the remaining reads after the client disconnects. (#270)
- Responses expose `Retry-After` to browser clients on other origins. (#270)
- The AtomicMarket filler follows a changed contract of a supported token, and a fork rollback restores the earlier one. (#271)
- The AtomicMarket filler records the actions `updconftoken`, `refundbal`, `freezetoken`, `deldelphi`, `regroyrecv` and `delroyrecv`. (#271, #273)

### Bug fixes

- The AtomicMarket filler follows changed and removed symbol pairs, and a fork rollback restores the earlier ones. Each sale is priced with the mapping of its own block. (#273, `a98bac9f`)
- A symbol pair whose oracle pair is not in `delphioracle_pairs` is completed from the chain, in the startup seed and on a config change. If the chain has no usable pair either, the filler logs a warning and keeps the stored mapping, or leaves out a symbol pair that has none. The filler repeats a failed read only at its next start. The limits of a resync are in `UPGRADING.md` under `Symbol pairs in a resync`. (`079af781`, `5a167298`)
- A fork rollback restores JSON lists, and catch-up saves the reader position in the transaction that stores the buffered rows. (`c6d00eba`)
- An unwritable `logs` directory or `logs/error.log`, or a full disk under it, does not stop the process. The process prints one warning, logs errors to stdout, and resumes the file when it is writable again. (#248, `2cef6f6d`)

### Other changes

- The filler counts the records it leaves out by contract and reason. An action that the recorded contract ABI does not list is counted and left out, unless the contract itself authorized it. `UPGRADING.md` lists every reason under `2.9.0: stored values and skipped records`. (`38c0ecc2`, `69602ea5`, `c6d00eba`, `c77f40f5`)
- The oracle handler stores each pair separately at startup, and logs a warning for a pair it cannot store. A median is stored when it is above zero and its pair is on chain. (`c6d00eba`)
- Pino replaces Winston as the logger. Error stacks, causes and errors nested in plain objects and arrays are kept in the log. (#248)
- ABI and code updates of contracts with no active listener are debug lines, which production does not print. A database error while storing such an update is logged at `error`. (#248)
- `/atomicmarket/v1/prices/sales/days` with one `symbol` does less work per sale. The response stays the same. (#266)
- The test suite runs on Vitest instead of Mocha, Chai and c8. Unit test files run in parallel, and integration test files run one at a time. (#249)
- `pnpm test:init-db` drops and recreates the test database, so **everything in that database is lost**. It accepts only a loopback host and a database name that starts with `test_` or `test-`, or ends in `_test` or `-test`, and it reads the `POSTGRES_TEST_*` variables, not `config/connections.config.json`. The Postgres user must be able to create databases. (#249)

## [2.8.1]

Buy offer counts and lists now agree when an asset has been burned.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.8.1`. The `2.8` and `latest` tags move to it.
- No migration or configuration change is required.

### Bug fixes

- The pending filter excludes buy offers for burned assets. The invalid filter includes them. (#268)

## [2.8.0]

Template stats gain optional listing counts and prices, deleted templates stay hidden by default, and seven runtime dependencies receive updates.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.8.0`. The `2.8` and `latest` tags move to it.
- The release has no migration.
- An operator rewrites an entry of `trust_proxy`, `ip_whitelist` or `peer_whitelist` in `server.config.json` that is an IPv4-mapped IPv6 subnet with a prefix shorter than 96, such as `::ffff:10.0.0.0/8`, or an IPv6 subnet with zero leading bits, such as `::/1`. Such an entry matched every IPv4 client before and matches none now. An IPv4 range in IPv4 notation, such as `10.0.0.0/8`, and `::ffff:10.0.0.0/104` match as before. (#242)

### Features

- Pass `include_listings=true` to `/atomicmarket/v1/stats/templates` to get `listing_count` and `lowest_listing_price` in the requested settlement currency. The price comes from the first sale in v2 ascending price order. The index can lag live exchange rates. A bundle counts once per matching template at its full price. Time filters apply only to historical sales and volume. (#251)

### Bug fixes

- `/v1/stats/templates` no longer returns a template deleted on chain. Before, the endpoint kept returning the template after its deletion, while `/v1/templates` excluded it. The new `include_deleted` parameter, `false` by default, returns the deleted templates as well. (#256)
- A boolean filter sent as a JSON boolean in a POST body now takes effect. Before, a `bool` filter read only string values, so a native `true` or `false` was dropped and the filter kept its default. (#252)
- A list endpoint now answers 400 instead of 500 when its `ids` filter, its id filter (such as `template_id` on `/v1/templates`) or its `state` filter holds a value that is not an integer. Send `ids` items with no spaces and no leading plus sign: `ids=1, 2` and `ids=+5` worked before and now get a 400. A single-object or logs route also answers 400 for an id outside the 64-bit integer range, and reads an id with leading zeros, such as `007`, as `7`. (#259)
- The template and asset id filters of the list endpoints, such as `template_id`, `template_blacklist` and `asset_id`, now answer 400 instead of 500 for an id outside the 64-bit integer range and for `null` on an id that every row has, such as `asset_id` on `/v1/transfers`. Where a row can have no id, `null` inside a list now matches the rows with one of the ids or with no id, and `null` in `template_blacklist` drops the rows with no template instead of answering with an error. Four `/v2/sales` requests that returned 200 now get a different response: `template_id=5,null` also returns the sales with template 5, `template_blacklist=null` drops the sales with no template, `template_blacklist=007` drops template 7, and a blacklist id outside the 64-bit range gets a 400. (#262)
- After a fork rollback, the filler reloads its cached AtomicAssets supported tokens, collection format and contract version from the rolled-back database. Before, a token or format added on the orphaned branch stayed in memory, and a different token added on the canonical branch was not written to `atomicassets_tokens`. (#255)
- The filler no longer stops with a duplicate key error when an AtomicMarket config change adds back a supported token or symbol pair that an earlier config change removed. The fix also covers a replay from a snapshot, where the startup seed has already written the row. The filler keeps the stored row. (#250)
- `docker-compose.yml` gives the server and the filler 60 seconds and Postgres 120 seconds to stop before Docker kills the container, where the Docker default is 10 seconds, so Postgres can finish its shutdown checkpoint. The Postgres health check gains a start period of 30 seconds. (#245)

### Security

- `body-parser` moves to 2.4.0, clearing GHSA-27r3-jxmh-p828 (CVE-2026-111181), a denial of service through trailing bytes after a compressed request body. The server mounts it ahead of every route, so a request with a compressed body reaches it on any path. (#253)
- `compression` moves to 1.8.2, clearing GHSA-vc2v-76pw-4v95 (CVE-2026-87776), a denial of service through a memory leak each time a client closes the connection during a compressed response. (#237)
- `proxy-addr` moves to 2.0.8, clearing GHSA-jqcg-44mw-7w3h (CVE-2026-90711). An IPv4-mapped IPv6 subnet with a short prefix, such as `::ffff:10.0.0.0/8`, or an IPv6 subnet with zero leading bits matched every IPv4 address, so in `trust_proxy` it let any client set its own address through `X-Forwarded-For`, and in `ip_whitelist` or `peer_whitelist` it whitelisted every IPv4 client. An IPv4 address now matches an IPv6 subnet only when the subnet is IPv4-mapped and its prefix covers the mapped marker, as in `::ffff:10.0.0.0/104`. (#242)
- `engine.io` moves to 6.6.13, clearing GHSA-v775-f652-7rv6 (CVE-2026-137200), GHSA-c8pq-854x-25q2 (CVE-2026-144306) and GHSA-2gc4-cqfq-p2gv (CVE-2026-102599), three denials of service in the Socket.IO transport of the server. (#258)
- `ws` moves to 8.23.2, clearing GHSA-37g9-w4hg-h9qr (CVE-2026-140009), a denial of service through memory exhaustion. The server uses it for the WebSocket transport of Socket.IO, and the filler for its connection to the state history node. (#258)
- `qs` moves to 6.17.2, clearing GHSA-6pq8-jhm2-2vcw (CVE-2026-110816), an uncaught `TypeError` in `qs.stringify` with the `comma` array format. The server turns on neither the extended query parser of Express nor the extended form parser, so it does not reach the package. (#258)
- `ip-address` moves to 10.7.7, clearing GHSA-rxp7-6hxx-x8q5 (CVE-2026-111997), GHSA-h3mg-xc3c-68pw (CVE-2026-101911), GHSA-j6r3-76f7-8jcv (CVE-2026-101912), GHSA-rpw4-54j3-4h4q (CVE-2026-101913) and GHSA-2vr4-cq9g-pvrc (CVE-2026-101910). Two are denials of service in IPv6 parsing, and three are errors in subnet and address-class checks. The server uses the package in its rate limiter. (#258)

### Other changes

- `body-parser` 2.4.0 also accepts a request body with `Content-Encoding: zstd` on Node.js 22.15 or later in the 22 line, and on 23.8 or later. An older Node.js keeps answering 415 for such a body, and the image runs Node.js 22. (#253)
- `pg`, the Postgres driver of the filler and the server, moves to 8.23.0, and `@atomichub/atomicassets` moves to 2.3.0. (#223, #224)
- The development toolchain takes its pending updates: `eslint`, `typescript-eslint`, `globals` and `@types/pg`. None of them ships in the image. (#217, #224, #232)
- `express-rate-limit` moves to 8.7.6 and `rate-limit-redis` to 6.0.2. The rate limiter keeps its Redis keys and counts. The store now repeats an increment only after Redis reports a missing script, so a Redis error can no longer count one request twice. (#258)
- `express` moves to 5.3.0. The `Content-Type` and `Content-Length` headers of JSON, cached and metrics responses are the same as on 5.2.1. The redirect from `/docs/swagger` to `/docs` keeps its `Location` header, and its HTML body gains a doctype, a title and a body element. (#261)
- The server uses `express.json` and `express.urlencoded` and no longer lists `body-parser` as a direct dependency. The 10 MB limits and the error responses stay the same. (#246)
- `moize` is deprecated upstream, and `micro-memoize` 5.2.1 replaces it in the list item, list ID and sale count caches. Each cache keeps its keys, size limit and lifetime, and a failed lookup is still retried on the next request. (#247)
- `iovalkey` moves to 0.4.0. The first reconnect after a lost connection now uses IPv6, and the next returns to IPv4. A host with no IPv6 address fails that one attempt, and a host with an IPv6 address that does not answer delays it by the connect timeout of 10 seconds. (#258)
- Eleven advisories in `cross-spawn`, `minimatch`, `glob`, `serialize-javascript`, `smol-toml`, `piscina`, `@xhmikosr/decompress` and `brace-expansion` are fixed in the development toolchain, and `knip` moves to 6.56.0. `mocha`, `c8` and `@swc/cli` still declare the unpatched lines of `glob` and `minimatch`, so two overrides lift those to `glob` 14 and `minimatch` 11. None of these packages ships in the image. (#258)

## [2.7.0]

Moves the update time of a trade offer when the offer turns invalid.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.7.0`. The `2.7` and `latest` tags move to it.
- The release has no migration and needs no operator action.

### Bug fixes

- `updated_at_time` and `updated_at_block` of an offer in `/v1/offers` now move to the block of the transfer or the burn of an offer asset when the offer turns invalid. Before, the offer turned invalid with no change to either value, so a reader that sorts or filters offers by update time never saw it. An offer that turns pending again after its assets return keeps the two values of the invalidation block. (#243)
- When the filler commits several blocks in one transaction during catch-up, the two values of an offer that turns invalid are those of the newest block of that transaction with an asset transfer or burn. (#243)

## [2.6.1]

Refuses an integer request parameter above the safe integer range with a 400 response.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.6.1`. The `2.6` and `latest` tags move to it.
- The release has no migration and needs no operator action.

### Bug fixes

- An integer request parameter with a value above `Number.MAX_SAFE_INTEGER` now returns 400. Before, such a value passed the validation of the template mint filters of the asset and market endpoints, the asset count filters of the market endpoints, the supply filters of `/v1/templates`, the `before` and `after` filters, the integer forms of `lower_bound` and `upper_bound`, `page`, and the `limit` of the asset sales history. The database then refused the value, and the request ended with a 500 response and a warn log line.

## [2.6.0]

Adds an effective mint filter and sort to the market listing endpoints, so a client can range over the mint of a bridged asset and of a plain asset with one parameter.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.6.0`. The `2.6` and `latest` tags move to it.
- The release has no migration and needs no operator action.

### Features

- `/v0/sales`, `/v1/sales`, `/v2/sales`, `/v1/auctions`, `/v1/buyoffers` and `/v1/template_buyoffers` accept `min_effective_mint` and `max_effective_mint`, and `/v1/sales/templates` accepts the two filters. Each is an integer from 1 up to `Number.MAX_SAFE_INTEGER`, either one alone is valid, and a minimum above the maximum returns 400. (#234)
- The effective mint of an asset is its `original_mint` from `atomicassets_original_mints` when a link row with a mint number exists, else its template mint. An asset with neither is ignored. A listing matches when at least one of its assets has an effective mint and every such asset lies in the range, so a listing of an asset with no link is still found by its template mint. (#234)
- The listing endpoints above, except `/v1/sales/templates`, accept `sort=effective_mint`, which orders by the lowest effective mint of the listing. It returns only listings where an asset has an effective mint, with or without a bound, and the matching `_count` endpoint counts the same listings. (#234)
- A request that uses `min_effective_mint`, `max_effective_mint` or `sort=effective_mint` needs `collection_name` and returns 400 without it, because without that scope each listing needs its own lookup of the link table. The `template_mint` filters and sorts keep their queries. (#234)
- A request that uses one of these three parameters also returns 400 with more than 50 collection names, counted before deduplication, because a longer list leaves the indexed filter path of `/v2/sales`. A request without these parameters accepts any number of names. (#235)
- For a listing with no linked asset, the effective mint filters and sort read the stored template mint range of the listing, the value the `template_mint` filter reads, so the cost does not grow with the asset rows of an unlinked collection. A listing with a linked asset still reads the mint of each of its assets. A listing whose stored range is not written yet reads the mint of each of its assets. On `/v2/sales` the stored range follows a change of an asset mint after the filter table refresh, as for the `template_mint` filter. (#235)

## [2.5.0]

Serves the original mint of a bridged asset, with filters, a sort and per-card totals, from a `simpleassets` handler that numbers the source assets and links each bridged asset to its source.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.5.0`. The `2.5` and `latest` tags move to it.
- The migration set moves to `2.0.13`, and the filler applies it on boot. `2.0.11` changes only a database whose reader runs the `simpleassets` handler: it adds three nullable columns, the `simpleassets_card_totals` table and the `simpleassets_assets_mint_group` index, which builds `CONCURRENTLY` while the filler's boot waits. `2.0.12` adds the new, empty `atomicassets_original_mints` table on every chain that runs the `atomicassets` handler, and `2.0.13` re-creates `atomicassets_assets_master` with one more column. Both take seconds, and `2.0.13` waits at most 5 seconds for the view lock. An operator who does not run the `simpleassets` handler needs no action. `UPGRADING.md` covers a database that holds tables of a handler no reader configures.
- The `simpleassets` handler takes four new args, all optional: `numbered_authors`, `numbered_group_fields`, `atomicassets_account` and `bridge_account`. With the defaults an existing reader numbers nothing and links nothing.

### Features

- Every asset object carries `original_mint`: a string, or null for an asset that has no link to an original and for a link whose source asset has no mint number. The `atomicassets_assets_master` view gains it as its last column. (#229)
- `/v1/assets` and `/v1/assets/_count` accept `original_mint`, `min_original_mint` and `max_original_mint`, and `/v1/assets` accepts `sort=original_mint`, which returns only assets that have an original mint, and `/v1/assets/_count` with that sort counts the same assets. Only a request that uses one of them joins the link table, so the `template_mint` filters and sorts keep their queries. (#229)
- `/v1/assets/:asset_id/stats` gains `original`: `mint`, `total_ever`, `circulation` and `burned` of the SimpleAssets card group the asset was bridged from, all strings. It is null when the asset has no link, the source asset is not indexed or has no card group, the group has no totals row, or the database holds no SimpleAssets tables. (#229)
- The `simpleassets` handler numbers the assets of each author in `numbered_authors` within a card group and keeps the total per group in `simpleassets_card_totals`. The group key is the category and the `mdata` fields that `numbered_group_fields` names. (#226)
- With `atomicassets_account` and `bridge_account` set, the `simpleassets` handler links each asset that the bridge account mints to the SimpleAssets asset its `sassets_id` names, and stores the source mint in `atomicassets_original_mints`. (#227)
- `pnpm start:import-simpleassets-snapshot` loads a one-time seed of `simpleassets_assets`, `simpleassets_card_totals` and `simpleassets_config` from JSON lines files taken at one block, and backfills the links at or below that block. It runs in one transaction, a second run with the same files changes nothing, and it refuses a stale or partial seed. The README documents the file format and the order of operations. (#227)

### Bug fixes

- Every pool that `PostgresConnection.createPool()` returns has an `error` listener. A dead idle client, for example after a database restart, now logs a `PG pool error` warning and raises no uncaught exception. (#228)
- Every `simpleassets` state change carries a block guard, so a replayed block cannot move an asset back to an older owner or older data. (#226)
- The `simpleassets` authors processor writes only the columns that `simpleassets_authors` has. It wrote two that do not exist, which stopped the reader on the first author registration. (#226)

## [2.4.1]

Takes the SHIP serialization helpers from the published package so the filler decodes with one copy of them.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.4.1`. The `2.4` and `latest` tags move to it. No migration and no configuration change.

### Other changes

- The filler's trace, row, ABI type, and decode helpers come from `@atomichub/antelope-ship-utils` 2.1.0 instead of an in-tree copy, with wrappers that keep the invalid-UTF-8 tolerance and the flat row shape. A golden test proves the package-backed helpers match the former bodies. (#214)

## [2.4.0]

Repairs the market-stats refresh, which stopped advancing behind a backlog instead of draining it, and adds an opt-in fast path for asset counts.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.4.0`. The `2.4` and `latest` tags move to it. A deployment pinned to the `2.3` tag stays on 2.3.3 and does not take this release.
- The migration set moves to `2.0.10`, and the filler applies it on boot. `2.0.10` recreates `atomicmarket_stats_markets_updates` with a dedup key, a claim token and absolute autovacuum thresholds, deduplicating and compacting whatever backlog it holds. It locks only that queue, so the API server is unaffected. The cost follows the rows that survive deduplication: 5 million of them rebuild in about 16 seconds and 20 million in about 71 seconds, and both copies exist until it commits, so budget roughly twice the queue's size on disk. `UPGRADING.md` carries the measurements and a sizing query.
- Stop the running filler before starting one on `2.0.10`. The rebuild holds the queue lock across its copy, and a filler still processing blocks holds row locks on the same queue, so an overlap fails the version on its lock timeout and the new process retries on its next boot.
- The migration does not drain the backlog. The filler drains it in bounded batches once the reader is near the chain head, so expect the queue to fall over the first hours rather than at boot. The burn-down itself needs no operator step.
- Five environment variables tune the drain, all optional: `ATOMICMARKET_STATS_MARKET_DRAIN_INTERVAL_S` (default 60), `ATOMICMARKET_STATS_MARKET_BATCH_SIZE` (default 1000), `ATOMICMARKET_STATS_MARKET_DRAIN_BUDGET_MS` (default 50000), `ATOMICMARKET_STATS_MARKET_STATEMENT_TIMEOUT_S` (default 300) and `ATOMICMARKET_STATS_MARKET_WORK_MEM_MB` (default 256). Raise the batch size to burn a large backlog down faster.
- A rollback to an earlier image keeps working. That image calls the recompute with no argument, which resolves through the parameter default and drains one batch every two minutes. The queue and triggers need no schema rollback.

### Features

- `/v1/assets/_count` can sum the `atomicassets_asset_counts` totals the filler already maintains instead of counting asset rows, through a new boolean `enable_fast_asset_counts` in the `args` of the `atomicassets` and `atomicmarket` namespaces. It defaults to `false`. Eligible filters are collection, schema and template, collection and template whitelists and blacklists, authorized collection accounts, burned state, the transferable and burnable flags, and template name `match` and `search` across both immutable and mutable template data. Every other filter, including owner, ids, data filters, bounds and the market price joins, keeps counting rows, and a filter added later does so by construction. (#203)
- The setting is opt-in because it makes those aggregate totals authoritative for a public count. The filler's trigger and its aggregation job keep them exact for ordinary writes and for fork rollback, but a restore, an import, a trigger disabled during maintenance or a bug can leave them adrift, and a total wrong that way is served with no error. Compare the two counts on your own data before enabling it; `src/scripts/recount-asset-counts.ts` reports and repairs drift. (#203)

### Bug fixes

- The market-stats refresh no longer fails with `57014`, `canceling statement due to statement timeout`, against a backlog. It ran as one unbounded statement on the runtime pool, whose 30 second `statement_timeout` is the only one PgBouncer transaction pooling lets through, and each cancellation rolled back the statement's own queue claim, so every following tick re-read the same backlog and `atomicmarket_stats_markets` stopped advancing. The recompute now claims a bounded batch per call, on the long-running pool and under a per-batch timeout, and yields to the block reader between batches. (#210)
- `atomicmarket_stats_markets_updates` deduplicates its rows. A listing written repeatedly added one queue row per write, so a hot sale could hold thousands, and the table had no autovacuum tuning to reclaim them. An auction still holds a second row for its end time, which is what makes the auction resolve once that time passes. (#210)

### Security

- `qs` moves to 6.16.0, clearing GHSA-4mjr-xmp4-gh2g, a denial of service through an attacker-controlled `isBuffer`, and GHSA-x5fp-wj9c-mxmx, an array-limit bypass through bracket-key comma parsing. It parses every query string express and body-parser hand to the read endpoints. GHSA-848j-6mx2-7j84 against `elliptic` has no patched version published and is still open. (#211)

### Other changes

- `express-rate-limit` moves to 8.6.2, which keys IPv4-in-IPv6 addresses by range rather than by notation. An IPv4-mapped address written without a dotted quad shared one bucket with its whole range, and an ordinary IPv6 address ending in a dotted quad was keyed into the bucket of the unrelated IPv4 client it appeared to name. Every notation of one address now produces one key. (#191)
- `p-queue` moves to 9.3.3, a patch on the queue the block reader draws through. (#151)
- The development toolchain takes its pending updates: eslint, mocha, c8, knip, globals, the SWC compiler and register hook, and `actions/setup-node` in CI. None of them ships in the image. (#116, #117, #121, #123, #150, #190, #192, #193)

## [2.3.3]

Readies the indexer for the AtomicMarket v2 upgrade: a legacy bundle listing touched under v2 records the contract's cancel instead of a trade.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.3.3`. The `2.3` and `latest` tags move to it.
- The server validates every `ip_whitelist` and `peer_whitelist` entry at startup and refuses to start on one that is neither an address nor a CIDR range, naming the list and the entry in the error. A malformed `ip_whitelist` entry used to be ignored silently, so check both lists before you upgrade.
- The migration set moves to `2.0.9`, and the filler applies it on boot. `2.0.8` replaces the `atomicassets_assets_master` view and builds two `CONCURRENTLY` indexes on `atomicassets_templates`, so a deployment with a large templates table stays down for the length of those builds. An interrupted build leaves an invalid index, so check `pg_index.indisvalid` for both with the query in `definitions/migrations/2.0.8/README.md`.
- `2.0.9` adds one metadata-only column, `atomicmarket_config.v2_marker_block`. On a database whose stored market version is already v2, the backfill sets it from the furthest checkpoint of a reader that stood at the chain head, and it stays null for a reader still catching up or rewound before the upgrade, and on a chain still on v1, until that reader observes the flip.
- The mutable-data repair covers the v1 asset and template endpoints, the `/v1/burns` filters and the name sort on the v1 market listings included. `/atomicmarket/v2/sales` is unchanged, so its name search and its data filters still do not see template mutable data.
- A consumer reading `data` on an asset sees keys it did not see before, wherever the template holds them mutably. The layer order is unchanged.
- `logrampayer` is stored from the first block a filler on this version reads. Blocks already indexed carry none, and only a reindex over that range backfills them.

### Bug fixes

- Asset responses carry `template.mutable_data`, `template.deleted_at_time` and `template.deleted_at_block`. All three were documented in the OpenAPI document and never populated, so `template.mutable_data` read `{}`, the merged `data` dropped every key a template holds mutably, and a template deleted on chain read the same as a live one. Every market listing carried the same gap and inherits the repair. (#204)
- The `data.*` and `template_data.*` filters, and the `match` and `search` template name filters, read `atomicassets_templates.mutable_data` alongside `immutable_data` on the template, asset and burn endpoints. A value a collection stores mutably on its templates was reachable through no filter at all. Either column satisfies a requested pair on its own, so a filter naming one immutable key and one mutable key matches. (#204)
- The per-entity `/logs` endpoints serve the AtomicAssets v2 actions the filler already stores. `/v1/templates/{collection_name}/{template_id}/logs` returns `deltemplate`, `redtemplmax` and `logsetdatatl`, `/v1/collections/{collection_name}/logs` returns `createauswap`, `acceptauswap` and `rejectauswap`, and `/v1/schemas/{collection_name}/{schema_name}/logs` returns `setschematyp`. `action_whitelist` and `action_blacklist` narrow the extended lists the same way they narrowed the old ones. (#205)
- `/v1/assets/{asset_id}/logs` serves `logrampayer`, the trace both `setrampayer` and `setlastpayer` emit inline. No handler read that trace, so a RAM payer change left no record the API could serve. The filler stores it with the asset id, the asset owner and both payers, and no column or migration carries the payer. (#205)
- The filler records the cancel a v2 contract performs on a legacy bundle listing. `purchasesale`, `auctionbid`, both auction claims and `acceptbuyo` each erase or refund such a listing, and all five used to be recorded as completed trades, so a bundle nobody could buy became a sale with a buyer and a price. A partially claimed bundle auction still records the normal claim, and a chain on a v1 contract keeps the old recording. (#206)
- An ended legacy bundle auction that nobody has claimed reports `state` 4, invalid, from `/atomicmarket/v1/auctions` instead of `state` 3, sold. That auction can never settle, because a claim on a v2 contract refunds the bid and returns the assets. An auction on a v1 contract keeps the old state. (#206)

### Other changes

- `ip_whitelist` in `server.config.json` accepts CIDR ranges as well as exact addresses, in IPv4 or IPv6 notation. The rate limiter and the response cache consult the same list. An absent `ip_whitelist` key reads as an empty list, where before it made the rate limiter throw on the first request. (#201)
- `peer_whitelist` takes the same entries and matches the TCP peer address of the connection, `req.socket.remoteAddress`, which no forwarded header can alter. A request is whitelisted when either list matches. (#201)
- The server warns at startup when `ip_whitelist` is non-empty and `trust_proxy` is `true` or a hop count. `req.ip` then derives from a forwarded header a client can supply, so a client that forges the header takes any `ip_whitelist` entry. Put directly connected callers in `peer_whitelist`. (#201)

## [2.3.2]

Closes the state_history socket on the way out of a crash, and stops a one-way database flag from putting a far-behind reader into head mode.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.3.2`. The `2.3` and `latest` tags move to it.
- The migration set is unchanged from 2.0.0, so the filler performs no database work on boot.
- A reader starts in catchup mode on every start and promotes itself to head mode on the first block that is either reversible or within twice `db_group_blocks` of the head. Every block at the chain head is reversible, so a reader genuinely at head reaches head mode on its first block, ahead of that block's commit and of its notifications. `contract_readers.live` is still written and `reconcile` still refuses a reader whose flag is set and whose row is fresh, so only the reader's processing state stopped deriving from it.

### Bug fixes

- The filler abandoned its `state_history` websocket instead of closing it when it left through `process.exit(1)`, which is the path an unhandled rejection, an uncaught exception, and both watchdog timers take. Both watchdog paths now take the graceful stop, whose close frame goes out during the pause they already had, and the crash handlers send the frame and exit on a short fixed timer. (#198)
- A reader that had once reached head started in head mode however far behind it restarted, because `contract_readers.live` goes true on that first arrival and nothing ever writes it back. The in-process promotion could not correct it, since it only fires while the state is still catchup, and the first commit rewrote the flag. Head mode costs a checkpoint write on every commit, and before 2.2.1 it published a whole backlog of trace and delta notifications from inside the commit path. (#199)

### Other changes

- `README.md` records what the filler's progress line means, so a slow catch-up can be told apart from a starved `state_history` feed without guesswork: what `DS`, `SH` and `W/s` measure, that the queue depths only discriminate while the in-flight window is larger than one, and what the throughput keys in `readers.config.json` do against the values a mainnet deployment runs. (#197)

## [2.3.1]

Re-reads the row a socket notification names until the replica the API queries has replayed the block that wrote it.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.3.1`. The `2.3` and `latest` tags move to it.
- The migration set is unchanged from 2.0.0, so the filler performs no database work on boot.
- A server that queries its primary performs one read for every action that advances the row's block column. A transfer notification published while transfers are not stored costs the full read budget on any server, and warns at most once a minute for that channel, carrying the count of batches suppressed since the previous line.

### Bug fixes

- A socket event carried the row as it stood before the action the event announced, or carried no row at all: a `purchased_sale` arrived with the sale still listed and no buyer on it, and a `new_transfer` arrived without its `transfer`. The filler publishes a notification once its write commits on the primary, so a server that queries an asynchronous replica read the row before the replica replayed that commit. Every handler now re-reads until each row reaches the block its notification names, at most five reads about 100 ms apart, and a row still behind after that is served as the replica holds it. (#195)

## [2.3.0]

Serves every float and double attribute as a JSON number, and repairs the rows that hold the string form.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.3.0`. The `2.3` and `latest` tags move to it.
- The migration set is unchanged from 2.0.0, so the filler performs no database work on boot.
- The filler repairs the existing rows itself. It works in batches, only while the reader is near chain head, and keeps its cursor in `dbinfo` under `atomicassets_float_repair:<contract>`, so a restart resumes where it stopped and a fresh install completes at once. A normal upgrade needs no operator step. [UPGRADING.md](./UPGRADING.md#230-the-float-attribute-repair) gives the state row, the log lines and the counters.
- `pnpm start:repair-float-attributes` runs the same pass to completion while the filler is live, and `--restart` discards the stored state and runs it again from the beginning. A roll forward that followed a rollback to 2.2.x needs that option once per contract: the rolled-back decoder writes strings again while the completion state still reads `done`.
- A client that reads these values with `Number()` or `parseFloat` is unaffected. A client that filters a float attribute as text moves from `data:text.<key>` to `data:number.<key>`, which is the form templates and collections always needed.
- A `float` value whose string lost digits does not come back exactly. The releases that wrote the string form decode with `@wharfkit/antelope` 1.x, whose `Float32.toString` is `toFixed(7)`, so the string kept seven decimal places rather than the seven significant digits a float32 carries and a nonzero magnitude below 1 that needed more than seven fractional decimals lost precision before it was stored. `@wharfkit/antelope` 2.x renders that wrapper as the shortest round-trip string (wharfkit/antelope `f70dadd`), so the loss is bounded to the rows the earlier decoder wrote. The repair restores the nearest float32 to the stored string, and every value at or above 1 is exact.
- A `float` or `double` attribute holding `NaN`, `Infinity` or `-Infinity` becomes JSON null under its key. JSON carries no number for a non-finite value, so null is what the decoder writes for one, and the repair puts the stored strings on the same shape. The pass counts these in `non_finite`, apart from the values its guards refuse.

### Bug fixes

- A `float` or `double` attribute that arrived through a `logmint` or `logsetdata` action payload was stored as a JSON string, while the same attribute on a template or a collection was stored as a JSON number, because that path decodes serialized bytes instead. The payload path went through a serializer that renders the wharfkit `Float32` and `Float64` wrappers with their `toJSON`, and both render as strings. The two shapes then reached every client that reads asset and template data together, and a `float` below 1 also lost precision on the way, because `Float32.toString` in `@wharfkit/antelope` 1.x is `toFixed(7)` and so keeps seven decimal places rather than seven significant digits. The decoder now yields the IEEE value as a JavaScript number, and the filler rewrites the stored strings once.

### Other changes

- The decode moves onto `@atomichub/antelope-ship-utils` 2.0.0, which renders a `float32` or `float64` as a JavaScript number, and `@atomichub/atomicassets` 2.2.0, which reads a float attribute that still arrives as a string as its number. The two together are what make the action-payload path agree with the byte path.
- Every `float32` and `float64` a table delta or a chain RPC response decodes is a number rather than a fixed-precision string. `atomicassets_collections.market_fee` and the `atomicmarket_config` fees are `double precision` columns and hold the same values as before, and a comparison of a decoded fee against a stored one now compares two numbers.

## [2.2.1]

Bounds the socket notification payload the filler publishes. Lets the 1.7.11 migration run under a role that is not the owner of the sales-filter queue table.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.2.1`. The `2.2` and `latest` tags move to it.
- No version directory is added, and the SQL of 1.7.11 itself changed. A database at 1.7.11 or later does no database work on boot.
- A database below 1.7.11 applies every pending version on its first boot on this image. [UPGRADING.md](./UPGRADING.md) gives the duration by starting version.
- The filler publishes socket notifications in a compact format that a server on an earlier version cannot read, so such a server drops every notification until it is upgraded, which is why API servers upgrade before fillers. A server on this version reads both the compact and the previous format, so it runs against a filler on either version. (#161)

### Bug fixes

- The filler serialized the whole transaction into every socket notification, so a transaction with many matching action traces reached the notification channel once per trace. A single block produced 31 MB of payload, and the WAX filler sent tens of gigabytes a day into a channel that can have no subscribers at all. A published message now carries each transaction it references once and points every notification at it by key. (#161)
- A reader that fell behind the chain head published its whole backlog of socket notifications, because the gate was a processing state that is set once and never reverts. Trace and delta notifications now go out only while the reader is within twice `db_group_blocks` of the head, the boundary at which it already commits one block at a time, and the ones collected further behind are discarded. Fork notifications are exempt, since a fork is the only rollback signal a socket client receives. (#161)
- A message on the notification channel that the API server cannot decode is logged and skipped rather than thrown out of the subscriber's message handler as an unhandled rejection. (#161)
- The 1.7.11 migration failed with `sequence must have same owner as table it is linked to` when the filler's connecting role, a superuser or a member of the owning role, was not itself the owner of `atomicmarket_sales_filters_updates`. Postgres compares the two owners by identity for `OWNED BY`, so a database created or restored under one role and migrated under another stopped at 1.7.5 on every boot. The migration now hands the new sequence to the table's owner before tying the two together. A role that cannot do that gets an error naming both roles. (#180)

### Other changes

- The filler's `/metrics` endpoint carries seven series for the notification publish path, each labelled by `filler_name` alongside `process` and `hostname`: `eos_contract_api_filler_notifications_published_total`, `eos_contract_api_filler_notification_transactions_published_total`, `eos_contract_api_filler_notification_bytes_published_total`, `eos_contract_api_filler_notification_publish_duration_seconds`, `eos_contract_api_filler_notification_batches_skipped_total`, `eos_contract_api_filler_notifications_skipped_total` and `eos_contract_api_filler_notification_publish_failures_total`. The reader runs in a forked worker, so the endpoint aggregates these over the cluster IPC, and a worker that does not answer within 5 seconds leaves the whole worker block out of that scrape. (#161)

## [2.2.0]

Moves the filler's SHIP reader onto a published package.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.2.0`. The `2.2` and `latest` tags move to it.
- The migration set is unchanged from 2.0.0, so the filler performs no database work on boot.
- A heartbeat runs every 30 seconds and the socket is torn down after 300 seconds without a message or a pong. The previous client had neither and hung on a half-open connection. (#175)
- Reconnect backoff runs 5 seconds to 60 seconds instead of a fixed 5 second retry. (#175)
- A block, trace or delta payload the node serves empty escalates to a reconnect instead of pausing the queue permanently. Empty payloads at `block_num <= 1` only warn. (#175)
- A failure on the prepare path rejects into an unhandled rejection, which the filler turns into `process.exit(1)` and a supervisor restart. The previous client paused the queue until the stall watchdog fired. (#175)
- `ship_min_block_confirmation`, `ds_ship_threads`, `ship_prefetch_blocks`, `ship_ds_queue_size` and `ship_max_blocks_queue` keep their meaning. Heartbeat and idle timeout are not configurable in `readers.config.json`. (#175)

### Other changes

- The filler's SHIP reader is the `@atomichub/antelope-ship-utils` package (repository `atomicassets/antelope-ship-utils`) rather than an in-tree client. The in-tree reader, its deserializer worker and the direct `ws` and `node-worker-threads-pool` dependencies are gone, and the block-shape types are re-exported from the package. (#175)

## [2.1.0] - 2026-08-10

Splits the Redis pub/sub subscriber onto its own optional endpoint.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.1.0`. The `2.1` and `latest` tags move to it. (#171)
- The migration set is unchanged from 2.0.0, so the filler performs no database work on boot. (#171)
- Five optional environment variables are new: `REDIS_SUB_HOST`, `REDIS_SUB_PORT`, `REDIS_SUB_USERNAME`, `REDIS_SUB_PASSWORD` and `REDIS_SUB_CONNECTION_TYPE`. Each falls back to its primary counterpart, and with `REDIS_SUB_HOST` unset both clients share one endpoint exactly as before. `104f817e`

### Features

- The pub/sub subscriber connection can point at a different Redis endpoint from the primary client. This keeps the rate limiter, response cache and health checking on a local instance while the subscriber reaches a remote one, so losing the remote endpoint costs live events rather than API health. `104f817e`

### Security

- `socket.io-parser` lifted past GHSA-2m8v-j782-fhvr. `3ca082d4`

### Other changes

- `README.md` records what each published image tag tracks. Exact version tags never move, the minor tags (`2.1`, `1.7`) follow the newest patch on their line, `latest` follows the newest stable release on the current major, and a prerelease moves neither the minor tag nor `latest`. (#158)
- `UPGRADING.md` states the upgrade duration by starting version and drops the deferred-upstream note. (#167)

## [2.0.0] - 2026-08-04

General availability of the 2.x line: AtomicAssets v2 indexing, the AtomicMarket v2 royalty read layer, and the filler and migration work that makes upgrading a populated database possible.

### Breaking changes

- `sort=ending` is gone from `/atomicmarket/v1/buyoffers` and `/atomicmarket/v1/template_buyoffers`. Both handlers accepted the value while neither had a sort column behind it, so it returned a 500 rather than a 400, and neither listing type has an expiry to order by. Auctions are unchanged. (#141)
- `ATOMICMARKET_TEMPLATE_PRICES_INTERVAL_S` is removed. The full recompute it paced no longer exists, and the four drain variables listed under Upgrading replace it. (#160)
- The filler exits on an unhandled rejection or uncaught exception, and the primary exits on an unexpected reader-worker death. It used to stay up with a dead reader and a passing health check, so expect a supervisor restart where a silent stall used to appear. Normal SIGTERM shutdown is exempt, and the API server keeps its own handlers so one stray rejection there cannot take the whole API down. (#106)
- On a v2 chain with an existing reader position and no continuity marker the filler refuses to start. This is deliberate. The recovery paths are under Upgrading. (#111)
- Custodial rentals are not in this release. The asset `holder` field, `move` and `logmove`, and `/atomicassets/v1/moves` were descoped from the v2 release train. (#84)

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:2.0.0`. The `2.0` and `latest` tags move to it. `latest` tracked the 1.7 line while 2.x was in release candidates and follows the current major from this release on, so pin an exact version in production. (#155)
- Upgrading before the chain switches to the v2 contract is safe: a v2 indexer reads a still-v1 chain and the new features stay dormant until the flip. The recommended order is the indexer first and the contract flip second, because a v2 filler subscribed for the flip records it as it happens and no gap can open. (#55)
- The filler applies these migrations in order on boot, and you do not hand-apply SQL. (#135)

| Migration | What it does |
| --- | --- |
| `2.0.0` | The AtomicAssets v2 schema. |
| `2.0.1` | Ports the partition-parallel sales-filter drain. |
| `2.0.2` | Royalty config mirrors and the payout ledger. |
| `2.0.3` | Per-contract continuity marker behind the v2 gap guard. |
| `2.0.4` | Pins `n_distinct` on `atomicmarket_buyoffers_assets.asset_id` and `atomicmarket_auctions_assets.asset_id`, then runs `ANALYZE`. Catalog only, and `RESET (n_distinct)` reverts either column. |
| `2.0.5` | Re-asserts the sliced signature of `refresh_atomicmarket_sales_filters_price`. |
| `2.0.6` | The template-price update queue, its triggers, and the batched drain. |
| `2.0.7` | Seeds the queue once at cutover, in a version of its own because `2.0.6` holds `ACCESS EXCLUSIVE` trigger locks until it commits. |

- From 1.3.x, budget hours. The chain rebuilds indexes on the largest tables in the schema: `1.3.31` builds a B-tree over `contract_traces` from nothing, since `1.3.9` had dropped that table's primary key to reclaim disk, `1.3.34` replaces that B-tree with a hash, and `2.0.1` creates an index over the partitioned sales filters. Each of those is measured in hours on a mainnet-sized chain, where `contract_traces` on WAX mainnet is roughly 2.14 billion rows across about 750 GB. (#135)
- From 1.7.x, expect seconds, because none of those index builds apply: `2.0.1`'s statement is `CREATE INDEX IF NOT EXISTS` and the 1.7 line already created that index, so what remains is catalog-only DDL plus `2.0.7`'s one-time queue seed, the only step that scales with your data. Upgrading a 2.2 TB WAX mainnet deployment from `1.7.27` ran the whole chain from `2.0.0` to `2.0.7` in 18 seconds, and a 2.5 GB chain took under half a second. The seed holds only `ACCESS SHARE`, so API readers are unaffected while it runs. (#160)
- Migrations no longer run under the runtime pool's 30 second statement timeout, which made upgrading a populated database impossible: a 1.3.x database died at `1.3.31`, and roughly thirty migrations on that path build indexes inside their transaction. They now run on their own connection with the statement timeout disabled and `lock_timeout` bounded at 60 seconds. `MIGRATION_STATEMENT_TIMEOUT_MS` sets a ceiling in milliseconds for operators who want one. (#135)
- `ATOMICMARKET_TEMPLATE_PRICES_DRAIN_INTERVAL_S` (60), `ATOMICMARKET_TEMPLATE_PRICES_BATCH_SIZE` (200) and `ATOMICMARKET_TEMPLATE_PRICES_DRAIN_BUDGET_MS` (55000) are new and replace the removed interval variable. (#160)
- `ATOMICMARKET_TEMPLATE_PRICES_STATEMENT_TIMEOUT_S` is new, default 900. (#94)
- `cache_max_value_bytes` in `server.config` is new and tunes the response-cache size cap, default unchanged at 2 MB. `ab14a208`
- If you already ran 1.x across an on-chain v2 flip, core indexing kept working but every `templates2`, `schematypes` and `authorswaps` delta was silently dropped, and `deltemplate` emits no log action, so templates deleted during the gap left stale rows that no trace replay can correct. The new `reconcile` command pages current chain state, reseeds the v2 tables, and stamps templates missing on chain as deleted at the snapshot block; it refuses to run against a reader that is not stopped, and its destructive branches abort when an enumeration returns empty against live rows. Migration `2.0.3` writes the continuity marker when the config processor observes a v2 `tokenconfigs` delta, when `reconcile` completes, or when the operator sets `accept_v2_gap`. (#111)

### Features

- AtomicAssets v2 indexing and API: mutable templates (`atomicassets_templates.mutable_data`, `deleted_at_block` and `deleted_at_time`, populated from the contract `templates2` table via `createtempl2`, `settempldata` and `deltemplate`), schema media types (`atomicassets_schemas.types` from `setschematyp`), and collection author succession (`atomicassets_collections.new_author_name` and `new_author_date`). These surface on the existing asset, template, schema and collection endpoints. (#55)
- `types` on the schema endpoints carries the media-type descriptors authored through `setschematyp` exactly as stored. `format[].mediatype` merges those descriptors with a name and type heuristic, and since `setschematyp` replaces the whole descriptor array, a client working only from the merged view writes the heuristic's guesses to chain on its first save, so read `types` when you intend to write back. An empty array means the schema has no descriptors, and the field is absent where a schema is nested inside another resource. (#126)
- AtomicMarket v2 royalty read layer: raw mirrors of the on-chain royalty config tables (`royaltyconf`, `royaltytemp`, `royaltyattr`) and an `atomicmarket_royalty_payouts` ledger fed by the settlement log actions (`logroyfound`, `logroytempl`, `logroyattr`, `logroydust`), with each payout row linked back to the sale, auction, buyoffer or template buyoffer it settled. `/atomicmarket/v1/royalties/*` serves the config mirrors, the payout ledger filterable by recipient, collection, listing, category, asset and symbol, and per-account earnings aggregates. The four listing `/logs` endpoints include the royalty log actions. (#86)
- Every listing response gains `current_collection_fee`, the collection's live `market_fee`. The v2 contract reads the fee at settlement, so the stored `collection_fee` is a listing-time snapshot and is no longer sufficient alone. (#86)
- `GET /openapi.json` serves the assembled OpenAPI 3.0 document as plain JSON, for code generation and tooling. The Swagger UI at `/docs` already embedded the document but exposed no stable URL. (#89)
- `chain_id` in the `chain` block of `GET /health`. Only the `/alive` plain-text response echoed the configured chain, so the structured endpoint that monitoring consumes carried no chain identity, leaving an instance pointed at the wrong chain with nothing to assert against. (#103)
- Author-swap participants in the `auswap` log metadata. `acceptauswap` and `rejectauswap` carry nothing but `collection_name` on chain, so a consumer of `contract_traces` could not tell who the prior author was, who the proposed author was, or who acted. `createauswap` now records `acceptance_date` when the block's `authorswaps` delta surfaces it, accept and reject record `new_author`, `prior_author` and `actor`, and fields that are not derivable are omitted. (#129)

### Bug fixes

- A database error during block processing stops the filler with the error that actually occurred. The block retry could never succeed, because traces and deltas are prepared once and consumed destructively and it re-entered with the transaction its own abort had returned to the pool, so every duplicate key, deadlock and serialization failure became a crash loop reporting an unexplained release error instead of its cause. The retry is removed rather than repaired, since restarting from the durable `contract_readers` checkpoint performs the same replay. (#134)
- Mint rows are skipped rather than rejected when a replay re-inserts them. Mints are immutable facts, so a replay conflict carries no information, and the unique `(contract, asset_id)` index used to wedge the filler on that block permanently. (#105)
- The filler refuses a fork rollback below the reversible window instead of rewinding to it, so a SHIP node restored from a stale snapshot no longer reads as a deep reorg. (#110)
- The template-price recompute raises its own per-transaction `statement_timeout` via `SET LOCAL`. A cold full recompute against an evicted cache takes 7 to 8 minutes, longer than the maintenance pool's 5 minute connection-level timeout, so without the override the job timed out and retried on every interval indefinitely after any cache-evicting restart. (#94)
- `reconcile` treats a reader row silent past the safety threshold as stopped even when its `live` flag survived. A filler that crashes or is deleted never clears that flag, and a filler refused by the v2 gap guard always dies uncleanly, so honoring a stale flag blocked the recovery the command exists for. (#131)
- The reader-worker fork uses a default `cluster` import, so `cluster.on` exists at runtime under the compiled build. (#108)
- `/v2/sales` requests that combine a main collection filter with a price, created or updated sort take the bounded GIN path. The sort column's btree streams in an order unrelated to the GIN predicate, so a sparse collection walked most of a partition before filling the `LIMIT`; that shape ran to the statement timeout and its client retries sustained an IO brownout. Forcing the bounded path took a representative query from 377 ms to 5.3 ms and the production mean for that shape from roughly 1,633 ms to 149 ms. (#101)
- Migration `2.0.4` pins `n_distinct` on `atomicmarket_buyoffers_assets.asset_id` and `atomicmarket_auctions_assets.asset_id`, correcting the cardinality estimate that sent buyoffer listings filtered by template or asset into sequential scans. Postgres sampled 69,195 distinct values on WAX mainnet against 1,468,586 actual, so it expected 154 junction rows per asset instead of 7 and priced the nested loop over the existing `asset_id` index about 21x above its true cost; forced, that nested loop runs in 52 ms against 4,854 buffers where the sequential plan takes 2,046 ms and 110,132 buffers, and measured on production after the correction the query ran in 20.7 ms and 4,789 buffers. Which plan the corrected statistics produce is a planner decision on the deployed dataset, so confirm it after upgrading with the check in `definitions/migrations/2.0.4/README.md`. (#142)
- Migration `2.0.5` re-asserts the sliced signature of `refresh_atomicmarket_sales_filters_price`. `1.7.13` changed that function from no arguments to `(slice, total_slices)`, which a signature change forces to be a drop plus create rather than a `CREATE OR REPLACE`, and a database left carrying only the no-argument form failed every tick of the bulk price refresh with `function refresh_atomicmarket_sales_filters_price(unknown, unknown) does not exist`, so that refresh never ran and `atomicmarket_sales_filters` went progressively stale for variable-price listings. Both statements are no-ops where the schema is already correct. (#149)
- Buyoffer and template-buyoffer socket notifications fire. The filler published on singular channel names while the API subscribed to plural ones, and `templateBuyofferSockets` was never registered, so those subscribers had never received an event. REST was never affected. `035f8ce2`

### Security

- The client-facing websocket transport runs on a patched `ws`. The socket.io transport terminates untrusted client connections and reached `ws` 8.18.3 through `engine.io` and `socket.io-adapter`, exposing memory-exhaustion denial of service from tiny fragments (CVE-2026-48779) and uninitialized memory disclosure (CVE-2026-45736). `qs`, reachable through express and body-parser, is patched alongside. (#112)
- Build and test toolchain advisories are cleared in dev-only transitives that no shipped image runs: archive extraction outside the target directory in `@xhmikosr/decompress` (CVE-2026-53486) and prototype-pollution RCE in `piscina` (CVE-2026-55388), both under `@swc/cli`'s binary downloader, plus CRLF injection in `form-data` via supertest and quadratic-complexity parsing in `js-yaml` via mocha. (#113)
- The `brace-expansion` denial-of-service advisory reached through `minimatch` is cleared in the dev toolchain. (#132)

### Other changes

- `update_atomicmarket_template_prices()` recomputes incrementally from a trigger-fed queue instead of rebuilding every priceable template. The full recompute was one uninterruptible statement reaching roughly two minutes on WAX mainnet, running on the filler's single long-running connection, so every run stalled block processing for its duration and the reader logged `No blocks processed` before racing back to head. The batched drain yields to the reader-lag gate between batches, and the function keeps a zero-argument call, so an image rolled back to the full recompute still runs. (#160)
- Two gauges expose the queue: `eos_contract_api_template_prices_updates_pending_count` split by lane and row kind, and `eos_contract_api_template_prices_updates_due_count`, the claimable backlog and the one worth alerting on. A healthy queue holds one armed aging row per active template indefinitely, so the pending total is a population count rather than a backlog. (#160)
- The sort hint is retired from the market list handlers. Postgres's Incremental Sort already terminates early on those tables, and forcing the hint measured 15x to 223x slower with up to three orders of magnitude more buffers touched. The shared type now documents when the hint is correct: only where the filter recheck is expensive and unordered with respect to the sort key. (#141)
- The toolchain builds on pnpm 11. pnpm's own settings move from `.npmrc` to `pnpm-workspace.yaml` in camelCase, `onlyBuiltDependencies` becomes the `allowBuilds` map, and `.npmrc` keeps registry and network configuration. Version 11 blocks exotic subdependencies and withholds freshly published releases by default. (#114)
- The express cache "skipping SET" notice for oversized responses moved from warn to debug. It is expected for large responses, the body is still served, and it was flooding operator logs. `ab14a208`
- `ecosystem.config.cjs` for PM2, plus a README section covering docker-compose, PM2 and a systemd unit, and `UPGRADING.md` carrying the upgrade path and the Postgres-version answer (no PG18 required). `b9ab03bd`
- The frozen `atomicassets` library is replaced by `@atomichub/atomicassets`, and the table-delta types are sourced from the SDK so they match what the decoder returns. (#136)

## [1.7.18] - 2026-07-09

Maintenance release on the `release/1.7` branch (no v2 code), keeping a 1.x filler alive on a chain running AtomicAssets v2 contracts.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:1.7.18`, and the `1.7` tag moves to it. If your filler is already crash-looping on the error below, swap the image and restart: it replays from its checkpoint and moves past the block. Nothing in the database needs repair. (#90)
- This release keeps a v1 indexer running against a chain on AtomicAssets v2 contracts, but it does not index the new v2 data (mutable templates, schema media types, author succession, royalty configuration). That requires the 2.0 line. (#90)

### Bug fixes

- AtomicAssets v2 contracts add a `deltemplate` action that deletes rows from the on-chain `templates` table, which was impossible when the 1.x handler was written. Fillers up to 1.7.17 treat that delta as a fatal error and crash-loop on the same block after every restart, logging `Consumer queue stopped due to an error at #<block> AtomicAssets: A template was deleted. Should not be possible by contract`. The filler now logs a warning and keeps the indexed template row instead of deleting it, because `atomicassets_assets` references templates with `ON DELETE RESTRICT` and the contract only allows deleting templates that never issued an asset, so the retained row stays accurate. (#90)

### Other changes

- CI checks run on `release/**` maintenance branches. (#90)

## [1.7.17] - 2026-06-21

Operator-focused release for self-hosting the 1.x line, converting the atomicmarket seller and buyer indexes to btree.

### Upgrading

- Image `ghcr.io/atomicassets/atomicassets-api:1.7.17`, and the `1.7` tag moves to it. (#77)
- Migration `1.7.17` swaps the `seller` and `buyer` indexes on `atomicmarket_sales`, `atomicmarket_auctions`, `atomicmarket_buyoffers` and `atomicmarket_template_buyoffers` from hash to btree, online with `CREATE INDEX CONCURRENTLY` and with no downtime to the filler or API. Postgres cannot build a hash index with parallel workers and the build is slower, which made the `seller` index the long pole of a `pg_dump` restore on large chains. Btree serves the same equality lookups and restores far faster. (#77)
- The runtime config files load from `CONFIG_DIR`, default `/home/node/app/config`, so the container and existing deployments are unchanged. Set `CONFIG_DIR=./config` to run the binaries from a local checkout. (#77)

### Features

- `docker-compose.yml` brings up the full stack (Postgres, Valkey, schema init, filler and server) for a one-command local or self-host setup. (#77)
- The README gains an explicit `pnpm build` step and clearer ordering in the Quickstart, a "Restore from a published dump" section covering the download from `backups.atomichub.io` and a restore with `pg_restore --jobs` and a raised `maintenance_work_mem`, and a Troubleshooting section. (#77)

### Bug fixes

- The server process exits on a fatal startup failure instead of staying alive but not listening, so an orchestrator restarts it until the schema is ready. (#77)
- Migration `1.3.30` no longer runs `CREATE INDEX CONCURRENTLY` on the partitioned `atomicmarket_sales_filters` parent, which Postgres rejects. The statement always errored and was skipped, so a from-scratch install now migrates in one pass. (#77)
- The example config files are renamed from `*.config.json.template` to `*.config.example.json`, so the `cp` commands in the README work as written. (#77)

### Other changes

- `pnpm start:server`, `pnpm start:filler` and the `pnpm db:*` scripts build the project automatically when `./build` is missing, so a fresh clone no longer fails with `Cannot find module '.../build/bin/filler.js'`. The `db:schema:init` and `db:migrate:up` scripts standardise on the swc build (`pnpm build`) instead of a separate `tsc` invocation. (#77)

