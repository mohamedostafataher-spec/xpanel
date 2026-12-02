create table if not exists xpanel_kv (k text primary key, v jsonb not null);
alter table xpanel_kv enable row level security; -- only service key (server side) can read/write
