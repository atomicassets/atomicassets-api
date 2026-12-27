/*
  2.0.15 - trigram and hash indexes for names and link keys

  A trigram GIN index keeps each trigram of a name as its own key, and a hash
  index keeps a hash of the link key. They serve the same queries as the
  indexes they replace and take less space. The deferred files build each new
  index before they drop the old one. The handler files make the same change at
  once where the table is still empty.
*/

UPDATE dbinfo SET "value" = '2.0.15' WHERE name = 'version';
