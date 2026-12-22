-- 20 Dec 2026 — owner's decisions after counsel's review:
--   1. Each listing carries a cancellation policy the vendor picks from four
--      set policies (one schedule did not fit venues booked a year ahead).
--      The policy is copied onto each booking when it is made and never
--      changes on that booking afterwards.
--   (2. "Nothing paid out before the event" was replaced on 21 Dec 2026:
--      PLUJ no longer holds or schedules payouts at all; see
--      2026-12-21-host-approved-payments.sql.)
-- Refund windows never overlap ("more than 7 days", "at least 48 hours").

alter table public.vendor_services
  add column if not exists cancel_policy text not null default 'standard';
alter table public.booking_requests
  add column if not exists cancel_policy text not null default 'standard';   -- existing bookings: the one schedule they were made under
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'vendor_services_cancel_policy_chk') then
    alter table public.vendor_services add constraint vendor_services_cancel_policy_chk
      check (cancel_policy in ('flexible', 'standard', 'strict', 'nonrefundable'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'booking_requests_cancel_policy_chk') then
    alter table public.booking_requests add constraint booking_requests_cancel_policy_chk
      check (cancel_policy in ('flexible', 'standard', 'strict', 'nonrefundable'));
  end if;
end $$;

/* Share of what is left after fees that a host gets back when THEY cancel a
   paid booking, by policy and hours before the event starts. Keep in step
   with CANCEL_POLICIES in src/PlujMarketplace.jsx and the Cancellations and
   refunds page.
     flexible        > 3 days 100%; 48 h to 3 days 50%
     standard        > 7 days 100%; > 5 to 7 days 70%; > 3 to 5 days 50%; 48 h to 3 days 25%
     strict          > 30 days 50%; 30 days or less 0%
     nonrefundable   0%
   Within 48 hours a host can't cancel a paid booking at all (payments_guard_booking). */
create or replace function public.cancel_refund_percent(p_policy text, p_hours numeric)
 returns numeric
 language sql
 immutable
 set search_path to 'public', 'pg_temp'
as $function$
  select (case
    when p_policy = 'nonrefundable' then 0
    when p_hours is null then 100
    when p_policy = 'flexible' then
      case when p_hours > 72 then 100 when p_hours >= 48 then 50 else 0 end
    when p_policy = 'strict' then
      case when p_hours > 720 then 50 else 0 end
    else
      case when p_hours > 168 then 100 when p_hours > 120 then 70 when p_hours > 72 then 50
           when p_hours >= 48 then 25 else 0 end
  end)::numeric
$function$;

/* The booking keeps the policy its listing had when it was made. */
create or replace function public.booking_cancel_policy_snapshot()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  if TG_OP = 'INSERT' then
    new.cancel_policy := coalesce((select s.cancel_policy from public.vendor_services s where s.id = new.service_id), 'standard');
  else
    new.cancel_policy := old.cancel_policy;
  end if;
  return new;
end $function$;
drop trigger if exists trg_booking_cancel_policy on public.booking_requests;
create trigger trg_booking_cancel_policy before insert or update of cancel_policy on public.booking_requests
  for each row execute function public.booking_cancel_policy_snapshot();

/* The payment function that uses cancel_refund_percent is in
   2026-12-21-host-approved-payments.sql (counsel's second review), which
   replaces payments_on_booking_change whole. Apply this file first. */
