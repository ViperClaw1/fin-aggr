-- ADR-028 (plan 8.10): the Truth in Savings PDF the onboarding proposal read, kept in `raw`
-- next to the page snapshot, so a reviewer and a re-check see the same bytes.
alter table adapter_configs
  add column if not exists pdf_snapshot_id bigint references raw_snapshots (id);
