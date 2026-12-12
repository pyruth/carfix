-- The service desk's settings, one row per key (today: key 'desk' with
-- {"minNoticeMinutes": 90}). The server reads the table on start
-- (server/sync.js) and writes a row whenever the desk changes a setting.
-- Until this is applied the server starts with the defaults and logs a warning.

create table if not exists public.settings (
  key        text primary key,
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Only the server (secret key) reads and writes it; no policies for anon or authenticated users.
alter table public.settings enable row level security;
