-- Fasa 54: Referral Tracking (?ref=<code_name>) with Lifetime Attribution Lock
-- Safe to run multiple times (idempotent).

alter table public.profiles
  add column if not exists referred_by text,
  add column if not exists referred_at timestamptz;

create index if not exists idx_profiles_referred_by
  on public.profiles (referred_by)
  where referred_by is not null;

comment on column public.profiles.referred_by is 'Sanitized referral code from ?ref= captured at signup (lifetime lock).';
comment on column public.profiles.referred_at is 'Timestamp when the referral attribution was first recorded.';
