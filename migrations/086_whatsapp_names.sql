-- Who is speaking in a WhatsApp group, and what the group is called.
-- See "who is who" in src/server/channels/whatsapp.ts.

-- Only a group message needs these: in any other chat the sender is the chat.
alter table messages add column if not exists sender_jid  text;
alter table messages add column if not exists sender_name text;

alter table conversations add column if not exists is_group      boolean not null default false;
alter table conversations add column if not exists group_subject text;

-- Groups filed before this were filed as one person, so each was named after whoever spoke
-- first, and waited on somebody because no chatbot had answered it.
update conversations
   set is_group = true,
       status = case when status = 'human' and assignee is null then 'bot' else status end
 where channel = 'whatsapp' and (channel_ref like '%@g.us' or channel_ref like '%@newsletter');

-- That name goes, unless a person typed it. WhatsApp says the real one when it next connects.
update customers c
   set name = null, first_name = null, last_name = null
  from customer_identities i
 where i.customer_id = c.id and i.channel = 'whatsapp'
   and (i.external_id like '%@g.us' or i.external_id like '%@newsletter')
   and not exists (
     select 1 from contact_log l
      where l.customer_id = c.id and l.field in ('name', 'first_name', 'last_name')
   );

-- kie.ai was on the list of model providers in test builds and is not any more. A chatbot on
-- one of its models goes back to the workspace's default.
update bots set model = null where model like 'kie:%';
update workspaces set llm_providers = llm_providers - 'kie';
