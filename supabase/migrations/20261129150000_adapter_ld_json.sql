-- Plan 8.5: `ld_json` adapters read offers from the page's JSON-LD blocks (EverBank, Bread).
alter table adapter_configs drop constraint if exists adapter_configs_kind_check;
alter table adapter_configs
  add constraint adapter_configs_kind_check check (kind in ('html_table', 'ld_json'));
