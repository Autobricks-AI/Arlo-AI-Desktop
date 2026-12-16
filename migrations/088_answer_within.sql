-- Arlo runs on a computer that gets closed, so messages are waiting when it opens again.
--
-- `answer_within` is how old a message may be, in minutes, for the chatbot to still reply to it.
-- Anything older goes to a person. Three hours is careful on purpose: a reply nobody expects any
-- more cannot be taken back, and a chat left to a person costs a moment.
--
-- `answering` is set while a reply is being written. One still set at the next start was cut off
-- when Arlo closed, and is taken up again under the same rule.
alter table bots add column if not exists answer_within integer not null default 180;
alter table conversations add column if not exists answering boolean not null default false;
