-- The address this Arlo is reached at, set in Settings. See src/server/address.ts.
--
-- It was only ever PUBLIC_URL in the settings file, which still counts where this is null. On
-- the workspace because there is one of each, and a save in Settings reaches every process.
alter table workspaces add column if not exists public_url text;
