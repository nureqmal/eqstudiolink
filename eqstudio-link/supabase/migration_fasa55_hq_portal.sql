-- eqstudio.link — Fasa 55: Internal Growth HQ Portal (eqstudio.link/hq)
-- Private team portal for Founder (Eqmal) & Growth Partners (Marwan, Hafiz).
-- Includes individual username/password auth, live Outreach CRM, dynamic Material Vault uploads,
-- Daily Scorecard, Sprint Settings, and Voice of Market feedback log.
-- Safe to run multiple times (idempotent).

-- 1. Team Members (Individual Login Accounts)
create table if not exists public.hq_members (
  username text primary key,
  display_name text not null,
  role text not null default 'partner' check (role in ('founder', 'partner')),
  cluster_name text not null default 'Belum Dipilih',
  ref_code text,
  rakan_dashboard_url text,
  password_salt text not null,
  password_hash text not null,
  must_change_password boolean not null default true,
  daily_outreach_target int not null default 6,
  weekly_content_target int not null default 3,
  created_at timestamptz not null default now()
);

-- Seed initial team accounts (passwords stored as salted SHA-256 hex, never plaintext)
-- Initial login credentials (change anytime inside HQ > Akaun):
--   eqmal  / Eqmal#2026
--   marwan / Marwan#2026
--   hafiz  / Hafiz#2026
insert into public.hq_members
  (username, display_name, role, cluster_name, ref_code, rakan_dashboard_url, password_salt, password_hash, must_change_password, daily_outreach_target, weekly_content_target)
values
  ('eqmal',  'Eqmal',  'founder', 'Produk, Brand & Closing', 'eqmal', null,
   'eq-salt-91a4', '0f864d733baf6972c173e070289a56f14b491564a4fe4988c3f7a0f1b4262940', false, 3, 2),
  ('marwan', 'Marwan', 'partner', 'Kluster 1: Kecantikan & Salon', 'marwan', 'https://eqstudio.link/rakan.html?code=marwan&k=7820e9f92bbf1ec1',
   'mw-salt-73c8', 'ac156745f554519049c19687779509d3e2f92cb83c989c5d5568e595d49e82aa', true, 6, 3),
  ('hafiz',  'Hafiz',  'partner', 'Kluster 2: Servis Bandar & Tiket Tinggi', 'hafiz', 'https://eqstudio.link/rakan.html?code=hafiz&k=65e5be81e88aa8b5',
   'hf-salt-52e1', '3d736b4931c8bbd5da62bdcb7eafbe2d178a787ee5b739549f13abecc46936d9', true, 6, 3)
on conflict (username) do nothing;

-- 2. Sprint Settings & Team Announcement
create table if not exists public.hq_settings (
  id text primary key default 'sprint_current',
  sprint_title text not null default 'Sprint 1 — 7 Hari Pertama',
  target_signups int not null default 10,
  sprint_start date not null default current_date,
  sprint_end date not null default (current_date + interval '7 days')::date,
  announcement text not null default 'Fokus minggu pertama: 10+ studio aktif melalui pendekatan Global SaaS + Live Demo tanpa password.',
  updated_at timestamptz not null default now()
);

insert into public.hq_settings (id) values ('sprint_current') on conflict (id) do nothing;

-- 3. Shared Outreach CRM (Replaces messy Google Sheets + Auto Duplicate Check)
create table if not exists public.hq_outreach (
  id uuid primary key default gen_random_uuid(),
  studio_name text not null,
  studio_name_norm text not null,
  niche text not null default 'Nail / Lash / Hair',
  channel text not null default 'IG DM',
  contact_link text,
  owner_username text not null references public.hq_members(username) on delete cascade,
  status text not null default 'dihubungi' check (status in ('dihubungi', 'balas', 'berminat', 'daftar', 'kiv')),
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_hq_outreach_norm on public.hq_outreach (studio_name_norm);
create index if not exists idx_hq_outreach_owner on public.hq_outreach (owner_username, created_at desc);

-- 4. Dynamic Uploaded Promotional Materials (Images, Videos, PDFs, Docs)
create table if not exists public.hq_materials (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  category text not null default 'poster' check (category in ('video', 'poster', 'skrip', 'dokumen')),
  description text,
  file_url text not null,
  storage_path text not null,
  mime_type text,
  file_size bigint,
  uploaded_by text not null references public.hq_members(username) on delete cascade,
  created_at timestamptz not null default now()
);

create index if not exists idx_hq_materials_created on public.hq_materials (created_at desc);

-- 5. Voice of Market (Objections, Prospect Questions, Ideas & Wins)
create table if not exists public.hq_feedback (
  id uuid primary key default gen_random_uuid(),
  author_username text not null references public.hq_members(username) on delete cascade,
  tag text not null default 'bantahan' check (tag in ('bantahan', 'soalan', 'idea', 'kemenangan')),
  content text not null,
  resolved boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_hq_feedback_created on public.hq_feedback (created_at desc);

-- 6. Daily Scorecard Habits per Member per Day
create table if not exists public.hq_daily_logs (
  id uuid primary key default gen_random_uuid(),
  username text not null references public.hq_members(username) on delete cascade,
  log_date date not null default current_date,
  done_outreach boolean not null default false,
  done_content boolean not null default false,
  done_crm boolean not null default false,
  updated_at timestamptz not null default now(),
  unique (username, log_date)
);

-- Strict RLS: Lock down ALL hq_* tables from public anon access.
-- Only server-side Cloudflare Pages Function (/api/hq using service_role) can access them.
alter table public.hq_members enable row level security;
alter table public.hq_settings enable row level security;
alter table public.hq_outreach enable row level security;
alter table public.hq_materials enable row level security;
alter table public.hq_feedback enable row level security;
alter table public.hq_daily_logs enable row level security;

-- 7. Supabase Storage Bucket for Team Uploaded Materials (25MB max per file)
insert into storage.buckets (id, name, public, file_size_limit)
values ('hq-materials', 'hq-materials', true, 26214400)
on conflict (id) do update set public = true, file_size_limit = 26214400;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects' and policyname = 'hq_materials_public_read'
  ) then
    create policy "hq_materials_public_read" on storage.objects
      for select using (bucket_id = 'hq-materials');
  end if;
end $$;
