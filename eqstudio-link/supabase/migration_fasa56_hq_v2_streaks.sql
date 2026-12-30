-- eqstudio.link — Fasa 56: Growth HQ V2 Enhancements
-- Adds hidden_official_files array on hq_settings so Founder can remove/restore pre-bundled official vault files.
-- Safe to run multiple times (idempotent).

alter table public.hq_settings
  add column if not exists hidden_official_files jsonb not null default '[]'::jsonb;

update public.hq_settings
set
  sprint_title = 'Sprint 1 — First 7 Days',
  announcement = 'Week 1 focus: 10+ active studios via clean Global SaaS positioning + Live Demo (no password DMs).'
where id = 'sprint_current'
  and announcement like 'Fokus minggu pertama:%';
