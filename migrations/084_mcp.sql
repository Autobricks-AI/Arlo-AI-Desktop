-- Signing a coding agent in over MCP. See src/server/mcpauth.ts.
--
-- An agent's access is a row in `sessions`, like a browser's, so the two rules that already
-- protect that table cover it for nothing: changing the password deletes every row, and the
-- sweep clears the expired ones. `client` is the agent's name, and NULL is a browser. It is
-- also the wall between them: a cookie only ever matches NULL and a bearer token never does.
alter table sessions add column if not exists client text;

-- Two short-lived things an agent is handed, both stored as a hash of the secret:
--   'code'    an authorization code, spent once to get a token
--   'upload'  an address files can be posted to, good for a few minutes
--
-- No row-level security, like the other identity tables: both are looked up before there is
-- a workspace to scope to, and looking one up is what says which workspace it is.
create table if not exists mcp_tickets (
  hash         text primary key,
  kind         text not null check (kind in ('code', 'upload')),
  user_id      integer not null references users (id) on delete cascade,
  workspace_id integer not null references workspaces (id) on delete cascade,
  data         jsonb not null default '{}'::jsonb,
  expires_at   timestamptz not null
);
