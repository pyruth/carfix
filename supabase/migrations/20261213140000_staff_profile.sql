-- A desk person's languages, desk-lead flag and shift, on their staff row.
--   {"speaks": ["ta", "kn", "en"], "lead": true, "shift": "On till 9 pm"}
-- speaks: language ids in the order they are best at (en hi kn ta te ml ur).
-- A caller waiting for a person is offered first to someone free who speaks
-- their language (server/team.js); a desk lead approves place names the desk
-- teaches the assistant. Mechanics leave it empty. scripts/setup-staff.js
-- fills it for the six desk people. Until this is applied, desk people sign in
-- as before and use the built-in defaults for the six names.

alter table public.staff add column if not exists profile jsonb not null default '{}'::jsonb;
