-- 20 Dec 2026 — owner's decisions after counsel's review:
--   1. Each listing carries a cancellation policy the vendor picks from four
--      set policies (one schedule did not fit venues booked a year ahead).
--      The policy is copied onto each booking when it is made and never
--      changes on that booking afterwards.
--   2. Nothing is paid out to a vendor before the event, so when a vendor
--      cancels, the host's full refund is always still in the vendor's Stripe
--      balance. The first part now waits until noon the day after the event,
--      with the second.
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

/* Payouts: nothing before the event; refunds: the booking's policy. */
do $$
declare
  d text := pg_get_functiondef('public.payments_on_booking_change'::regproc);
  first_line text := 'ret_at := greatest(public.booking_starts_at(new.event_date, new.start_time) - interval ''7 days'', now());  -- first part: a week before';
  fin_line   text := 'fin_at := public.booking_release_at(new.event_date, new.end_date);';
  chain text := E'if hrs is null or hrs > 168 then pct := 100;\n      elsif hrs > 120 then pct := 70;\n      elsif hrs > 72 then pct := 50;\n      elsif hrs >= 48 then pct := 25;\n      else pct := 0;\n      end if;';
begin
  if position(first_line in d) = 0 then raise exception 'payments_on_booking_change: first-part line not found'; end if;
  if position(chain in d) = 0 then raise exception 'payments_on_booking_change: refund schedule not found'; end if;
  d := replace(d, first_line, 'ret_at := null;  -- set below: nothing is released before the event (20 Dec 2026)');
  d := replace(d, fin_line, fin_line || E'\n    ret_at := ev_at;  -- first part waits for the day after the event, with the second');
  d := replace(d, chain, 'pct := public.cancel_refund_percent(new.cancel_policy, hrs);  -- the policy recorded with this booking');
  execute d;
end $$;
