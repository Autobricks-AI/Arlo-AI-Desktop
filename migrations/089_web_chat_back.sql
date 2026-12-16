-- Website chat is back. Only an install that ran the first version of 087 has lost anything,
-- so everywhere else this finds the table and stops.
do $$
begin
  if to_regclass(format('%I.web_widgets', current_schema())) is not null then return; end if;

  create table web_widgets (
    id text primary key,
    workspace_id integer not null references workspaces (id) on delete cascade,
    label text not null,
    key text not null,
    created_at timestamptz not null default now()
  );
  create unique index web_widgets_key on web_widgets (key);
  create index web_widgets_workspace on web_widgets (workspace_id);
  alter table web_widgets enable row level security;
  create policy tenant_read on web_widgets for select using (workspace_id = app_workspace());
  create policy tenant_write on web_widgets using (workspace_id = app_workspace()) with check (workspace_id = app_workspace());

  -- The old chats carry the id of the widget they came in on, so each gets its widget back.
  -- Without one, Refresh in the inbox would read them as removed and delete them. The key and
  -- the name are gone for good: the tag has to be pasted again.
  insert into web_widgets (id, workspace_id, label, key)
  select distinct on (split_part(channel_ref, ':', 1))
         split_part(channel_ref, ':', 1), workspace_id, 'Website', replace(gen_random_uuid()::text, '-', '')
    from conversations where channel = 'web';

  -- And the one every new workspace starts with.
  insert into web_widgets (id, workspace_id, label, key)
  select left(replace(gen_random_uuid()::text, '-', ''), 16), w.id, 'Website', replace(gen_random_uuid()::text, '-', '')
    from workspaces w where not exists (select 1 from web_widgets x where x.workspace_id = w.id);
end $$;
