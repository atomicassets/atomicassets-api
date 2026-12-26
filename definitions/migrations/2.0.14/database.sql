/*
  2.0.14 - GIN indexes for royalty recipient collection lookups

  Adds deferred CONCURRENTLY GIN (jsonb_path_ops) indexes on the three
  AtomicMarket v2 royalty rule tables so /v1/royalties/accounts/:account/collections
  serves recipient lookups without scanning full rule tables. The indexes run in
  atomicmarket-deferred.sql outside this transaction; database.sql only advances
  the schema version so installs without the atomicmarket handler stay clean.
*/

UPDATE dbinfo SET "value" = '2.0.14' WHERE name = 'version';
