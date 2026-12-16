-- More than one company's models. See src/server/providers.ts.
--
-- One object, keyed by provider: {"openai": {"key": "enc:...", "on": true, "model": "..."}}.
-- Autobricks keeps its key in `autobricks_key_enc`, where every install already has it, and
-- uses this only for the switch and the model. Which provider answers by default is
-- `llm_provider`, which has been here since the first migration.
alter table workspaces add column if not exists llm_providers jsonb not null default '{}'::jsonb;
