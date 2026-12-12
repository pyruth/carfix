-- Place names the service desk teaches the assistant ("Halasuru is in
-- Indiranagar"). Anyone on the desk can teach one; it is used on calls once a
-- desk lead approves it. A name a lead turns down stays here, marked
-- rejectedAt in data. The server reads the table on start (server/sync.js) and
-- upserts a row on every change. Until this is applied the server starts
-- without taught names and logs a warning.

create table if not exists public.area_aliases (
  key        text primary key,          -- the name, lower case, letters and digits only
  data       jsonb not null default '{}'::jsonb,  -- {alias, area, zone, city, by, at, approvedBy, approvedAt, rejectedBy, rejectedAt}
  created_at timestamptz not null default now()
);

-- Only the server (secret key) reads and writes it; no policies for anon or authenticated users.
alter table public.area_aliases enable row level security;
