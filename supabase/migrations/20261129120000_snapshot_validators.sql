-- ADR-028: a nightly Truth in Savings PDF is asked for with the validators of its last snapshot,
-- so an unchanged PDF answers 304 and is not downloaded again.
alter table raw_snapshots
  add column if not exists etag text,
  add column if not exists last_modified text;
