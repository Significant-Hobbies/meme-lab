CREATE TABLE IF NOT EXISTS private_vector_pages (
  revision TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  metadata TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (revision, ordinal)
) WITHOUT ROWID;
