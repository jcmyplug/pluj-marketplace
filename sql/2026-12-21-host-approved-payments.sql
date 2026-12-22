-- 21 Dec 2026 — counsel's second review of the Terms (Justin D. Hayes), and
-- the owner's decisions that followed. Apply after 2026-12-20-cancel-policies.sql.
--
-- Counsel: PLUJ's promises to hold funds, delay payments until the host
-- approves, or freeze them when a problem is reported could make PLUJ look
-- like the money transmitter instead of Stripe. So from now on PLUJ never
-- holds, freezes, schedules or releases booking money:
--
--   * Each listing sets a DOWN PAYMENT (0–100% of the price) and WHEN THE REST
--     IS DUE (a number of days before the event, on the event day, or after
--     the event). Both are copied onto each booking when it is made.
--   * The host is charged only when they approve a payment: the down payment
--     to secure the date, and the rest when they choose to send it. Each is a
--     separate direct charge on the vendor's own Stripe account, and Stripe
--     pays it out to the vendor on its own automatic schedule.
--   * A problem report no longer freezes anything: it tells PLUJ and the
--     vendor. PLUJ may act on the vendor's account (staff notice, suspension).
--   * Cancellations: payments not yet made are never charged; refunds follow
--     the booking's cancellation policy, from what was actually paid.
--   * PLUJ's fees: a host fee and a vendor fee, each with its own on/off
--     switch and percentage, set in Admin → Payments. Both start off.
--   * Staff notice: a short note PLUJ staff can put on a vendor, which hosts
--     see on the vendor's profile and listings before they book.
--
-- No booking has a payment plan yet (payments have never been switched on),
-- so nothing existing is converted.

-- ── 1. Listing settings: down payment and when the remaining payment is due ─────────────
alter table public.vendor_services
  add column if not exists deposit_percent  integer not null default 30,
  add column if not exists balance_due      text    not null default 'days_before',
  add column if not exists balance_due_days integer not null default 7;
alter table public.booking_requests
  add column if not exists deposit_percent  integer not null default 30,
  add column if not exists balance_due      text    not null default 'days_before',
  add column if not exists balance_due_days integer not null default 7;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'vendor_services_deposit_chk') then
    alter table public.vendor_services add constraint vendor_services_deposit_chk check (
      deposit_percent between 0 and 100
      and balance_due in ('days_before', 'event_day', 'after_event')
      and balance_due_days between 1 and 365);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'booking_requests_deposit_chk') then
    alter table public.booking_requests add constraint booking_requests_deposit_chk check (
      deposit_percent between 0 and 100
      and balance_due in ('days_before', 'event_day', 'after_event')
      and balance_due_days between 1 and 365);
  end if;
end $$;

/* A booking keeps the terms its listing had when it was made: the
   cancellation policy, the down payment and when the remaining payment is due. */
create or replace function public.booking_terms_snapshot()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare s public.vendor_services%rowtype;
begin
  if TG_OP = 'INSERT' then
    select * into s from public.vendor_services where id = new.service_id;
    new.cancel_policy    := coalesce(s.cancel_policy, 'standard');
    new.deposit_percent  := coalesce(s.deposit_percent, 30);
    new.balance_due      := coalesce(s.balance_due, 'days_before');
    new.balance_due_days := coalesce(s.balance_due_days, 7);
  else
    new.cancel_policy    := old.cancel_policy;
    new.deposit_percent  := old.deposit_percent;
    new.balance_due      := old.balance_due;
    new.balance_due_days := old.balance_due_days;
  end if;
  return new;
end $function$;
drop trigger if exists trg_booking_cancel_policy on public.booking_requests;
drop trigger if exists trg_booking_terms_snapshot on public.booking_requests;
create trigger trg_booking_terms_snapshot
  before insert or update of cancel_policy, deposit_percent, balance_due, balance_due_days on public.booking_requests
  for each row execute function public.booking_terms_snapshot();

/* When the rest of a booking is due, as the vendor's listing set it. */
create or replace function public.booking_balance_due_at(p_event_date date, p_start_time text, p_end_date date,
                                                         p_mode text, p_days integer)
 returns timestamptz
 language sql
 stable
 set search_path to 'public', 'pg_temp'
as $function$
  select case
    when p_event_date is null then null
    when p_mode = 'after_event' then public.booking_final_charge_at(p_event_date, p_end_date)   -- noon the day after
    when p_mode = 'event_day'   then public.booking_starts_at(p_event_date, p_start_time)
    else public.booking_starts_at(p_event_date, p_start_time) - make_interval(days => greatest(coalesce(p_days, 7), 1))
  end
$function$;

-- ── 2. Payment rows: a down payment and the rest ────────────────────────────
alter table public.booking_payments drop constraint if exists booking_payments_kind_check;
alter table public.booking_payments add constraint booking_payments_kind_check
  check (kind = any (array['deposit', 'balance', 'retainer', 'event_day', 'final']));   -- the last three: before 21 Dec 2026
alter table public.booking_payments add column if not exists reminded_at timestamptz;
alter table public.booking_payment_plans drop constraint if exists booking_payment_plans_status_check;
alter table public.booking_payment_plans add constraint booking_payment_plans_status_check
  check (status = any (array['active', 'paid', 'cancelled', 'on_hold', 'released']));   -- on_hold, released: before 21 Dec 2026
alter table public.booking_problems drop constraint if exists booking_problems_status_check;
alter table public.booking_problems add constraint booking_problems_status_check
  check (status = any (array['open', 'closed', 'released', 'refunded', 'partly_refunded', 'dismissed']));

-- ── 3. PLUJ's fees: two switches and two percentages (Admin → Payments) ────
insert into public.platform_settings (key, value, is_public) values
  ('host_fee_on',        'false', true),   -- PLUJ's host service fee, added to the host's price
  ('host_fee_percent',   '1',     true),
  ('vendor_fee_on',      'false', true),   -- PLUJ's vendor service fee, taken from the vendor's payment
  ('vendor_fee_percent', '3',     true)
on conflict (key) do nothing;

/* The rates in effect when a booking is confirmed apply to all its payments
   (Terms, "Fees"), so they are recorded on the booking's payments. */
alter table public.booking_payment_plans
  add column if not exists host_fee_pct   numeric not null default 0,
  add column if not exists vendor_fee_pct numeric not null default 0;
create or replace function public.pluj_fee_pct(p_who text)
 returns numeric
 language sql
 stable
 set search_path to 'public', 'pg_temp'
as $function$
  select case when coalesce((select value from public.platform_settings where key = p_who || '_fee_on'), 'false') = 'true'
              then least(greatest(coalesce(nullif((select value from public.platform_settings where key = p_who || '_fee_percent'), '')::numeric, 0), 0), 30)
              else 0 end
$function$;

-- ── 4. Creating the payments; cancellations ─────────────────────────────────
create or replace function public.payments_on_booking_change()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  plan        public.booking_payment_plans%rowtype;
  total_c     integer;
  dep_pct     integer;
  d_c         integer;
  b_c         integer;
  fees_by     text;
  bal_at      timestamptz;
  bal_txt     text;
  hrs         numeric;
  pct         numeric;
  less_fees   boolean := false;
  any_paid    boolean;
  vname       text;
  is_conf_new boolean := new.status = any (array['confirmed','accepted','approved']);
  is_conf_old boolean := old.status = any (array['confirmed','accepted','approved']);
begin
  select * into plan from public.booking_payment_plans where booking_id = new.id;

  if is_conf_new and not is_conf_old then
    bal_at := greatest(public.booking_balance_due_at(new.event_date, new.start_time, new.end_date,
                                                     new.balance_due, new.balance_due_days), now());
    if plan.booking_id is null then
      if not public.payments_enabled() then return new; end if;

      fees_by := coalesce((select value from public.platform_settings where key = 'card_fees_paid_by'), 'vendor');
      total_c := round(new.total_price * 100)::integer;
      dep_pct := least(greatest(coalesce(new.deposit_percent, 30), 0), 100);
      d_c := round(total_c * dep_pct / 100.0)::integer;
      b_c := total_c - d_c;

      insert into public.booking_payment_plans (booking_id, host_id, vendor_id, total_cents, card_fees_paid_by,
                                                vendor_accepted_at, vendor_completed_before, host_fee_pct, vendor_fee_pct)
      values (new.id, new.user_id, new.vendor_id, total_c, fees_by,
              case when new.payment_terms_accepted then now() end, 0,
              public.pluj_fee_pct('host'), public.pluj_fee_pct('vendor'));

      if d_c > 0 then
        insert into public.booking_payments (booking_id, kind, percent, amount_cents, host_fee_cents, due_at)
        values (new.id, 'deposit', dep_pct, d_c, case when fees_by = 'host' then public.host_card_fee_cents(d_c) else 0 end, now());
      end if;
      if b_c > 0 then
        insert into public.booking_payments (booking_id, kind, percent, amount_cents, host_fee_cents, due_at)
        values (new.id, 'balance', 100 - dep_pct, b_c, case when fees_by = 'host' then public.host_card_fee_cents(b_c) else 0 end, bal_at);
      end if;

      select coalesce(nullif(business_name,''), nullif(biz_legal,''), 'Your vendor')
        into vname from public.vendor_profiles where id = new.vendor_id;
      bal_txt := case new.balance_due
                   when 'after_event' then 'after the event'
                   when 'event_day'   then 'on the event day'
                   else 'by ' || to_char(bal_at at time zone 'America/Chicago', 'Mon FMDD, YYYY') end;
      if d_c > 0 then
        insert into public.notifications (user_id, type, title, body, request_id)
        values (new.user_id, 'payment_due', '💳 Approve your down payment to ' || coalesce(vname, 'your vendor'),
                coalesce(vname, 'Your vendor') || ' confirmed. To secure your date, approve the down payment of $'
                  || to_char(d_c / 100.0, 'FM999,999,990.00') || ' in My Requests. It goes through Stripe straight to the vendor; PLUJ never holds it.'
                  || case when b_c > 0 then ' The remaining payment, $' || to_char(b_c / 100.0, 'FM999,999,990.00') || ', is due ' || bal_txt
                                             || ', and you send it only when you approve it.' else '' end,
                new.id);
      else
        insert into public.notifications (user_id, type, title, body, request_id)
        values (new.user_id, 'payment_due', '✅ ' || coalesce(vname, 'Your vendor') || ' confirmed your booking',
                coalesce(vname, 'Your vendor') || ' confirmed with no down payment. The full $'
                  || to_char(b_c / 100.0, 'FM999,999,990.00') || ' is due ' || bal_txt
                  || '. You send it through Stripe straight to the vendor, only when you approve it.',
                new.id);
      end if;
    else
      /* Confirmed again after a change of date or details: the rest is due on
         the new schedule. */
      update public.booking_payment_plans
         set status = case when status in ('cancelled', 'paid') then status else 'active' end, updated_at = now()
       where booking_id = new.id;
      update public.booking_payments set due_at = bal_at, reminded_at = null, updated_at = now()
       where booking_id = new.id and kind = 'balance' and status in ('scheduled', 'failed');
    end if;
    return new;
  end if;

  if plan.booking_id is not null and plan.status <> 'cancelled'
     and new.status = any (array['cancelled','canceled','declined','rejected'])
     and not (old.status = any (array['cancelled','canceled','declined','rejected'])) then

    -- Payments the host has not made are never charged.
    update public.booking_payments set status = 'cancelled', updated_at = now()
     where booking_id = new.id and status in ('scheduled','failed');

    if new.status = 'cancelled' and coalesce(new.cancelled_by, '') = 'customer' then
      /* Host cancels: the booking's own policy says what share of the price
         the host gets back; the vendor keeps the rest of the price out of
         what was paid (runPendingRefund in supabase/functions/_shared/payments.ts).
         Card fees and PLUJ's fees on what was paid are not refunded. */
      hrs := extract(epoch from (public.booking_starts_at(new.event_date, new.start_time) - now())) / 3600.0;
      less_fees := true;
      pct := public.cancel_refund_percent(new.cancel_policy, hrs);
    else
      pct := 100;   -- the vendor (or PLUJ) cancelled: the host gets back everything they paid
    end if;

    select exists (select 1 from public.booking_payments where booking_id = new.id and status = 'paid') into any_paid;

    update public.booking_payment_plans
       set status = 'cancelled', cancelled_by = coalesce(new.cancelled_by, new.status),
           refund_percent = pct, refund_less_fees = less_fees,
           refund_state = case when any_paid and pct > 0 then 'pending' else 'none' end,
           updated_at = now()
     where booking_id = new.id;
  end if;

  return new;
end $function$;

/* Confirming with payments on needs a Stripe account that can take card
   payments. Payouts are Stripe's own automatic ones (no lock any more). */
create or replace function public.payments_guard_booking()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  confirming boolean := new.status = any (array['confirmed','accepted','approved'])
                        and not (old.status = any (array['confirmed','accepted','approved']));
begin
  if confirming and public.payments_enabled()
     and not exists (select 1 from public.booking_payment_plans where booking_id = new.id) then
    if new.event_date is null then
      raise exception 'This request has no event date, so it cannot be confirmed with payment. Ask the host to add the date.';
    end if;
    if coalesce(new.total_price, 0) < 10 then
      raise exception 'Enter the total price for this booking (at least $10) before confirming it.';
    end if;
    if not public.is_privileged_context() then
      if not coalesce((select stripe_charges_enabled from public.vendor_profiles where id = new.vendor_id), false) then
        raise exception 'Set up payments with Stripe (in your dashboard) before confirming bookings. Hosts send their payments straight to your Stripe account.';
      end if;
      if not coalesce(new.payment_terms_accepted, false) then
        raise exception 'Tick the box to accept the payment terms before confirming.';
      end if;
    end if;
    new.payment_status := 'awaiting';   -- allowed values: not_required, awaiting, deposit_paid, paid_in_full, refunded
  end if;

  /* A host can't cancel a paid booking within 48 hours of the event. */
  if new.status = 'cancelled' and old.status <> 'cancelled'
     and not public.is_privileged_context()
     and coalesce(new.cancelled_by, '') = 'customer'
     and exists (select 1 from public.booking_payments where booking_id = new.id and status = 'paid')
     and public.booking_starts_at(new.event_date, new.start_time) - now() < interval '48 hours' then
    raise exception 'This booking can''t be cancelled within 48 hours of the event. Message the vendor, or use Report a problem if something is wrong.';
  end if;

  if new.total_price is distinct from old.total_price
     and exists (select 1 from public.booking_payment_plans where booking_id = new.id)
     and not public.is_privileged_context() then
    raise exception 'The price of a booking with payments can''t be changed. Contact PLUJ.';
  end if;
  return new;
end $function$;

-- ── 5. Nothing to release any more ──────────────────────────────────────────
create or replace function public.approve_payment_release(p_booking_id text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  raise exception 'Payments go straight to the vendor when you send them, so there is nothing to release. Send the remaining payment from My Requests when you approve it.';
end $function$;

-- ── 6. Report a problem: tells PLUJ and the vendor; freezes nothing ────────
create or replace function public.report_booking_problem(p_booking_id text, p_kind text, p_details text)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  b     public.booking_requests%rowtype;
  pid   uuid;
  vname text;
  hname text;
  a     record;
begin
  select * into b from public.booking_requests where id = p_booking_id;
  if b.id is null or b.user_id is distinct from auth.uid() then
    raise exception 'Only the host of this booking can report a problem with it.';
  end if;
  if not (b.status = any (array['confirmed','accepted','approved','completed','cancelled'])) then
    raise exception 'You can report a problem once the vendor has confirmed the booking. Until then, message the vendor.';
  end if;
  if p_kind not in ('no_show','not_as_described','scam','other') then
    raise exception 'Choose what went wrong.';
  end if;
  if length(btrim(coalesce(p_details, ''))) < 10 then
    raise exception 'Tell us what happened (at least 10 characters).';
  end if;
  if exists (select 1 from public.booking_problems where booking_id = p_booking_id and status = 'open') then
    raise exception 'You already reported a problem with this booking. PLUJ is looking at it.';
  end if;

  insert into public.booking_problems (booking_id, reporter_id, kind, details)
  values (p_booking_id, auth.uid(), p_kind, left(btrim(p_details), 2000))
  returning id into pid;

  select coalesce(nullif(business_name,''), nullif(biz_legal,''), 'the vendor') into vname
    from public.vendor_profiles where id = b.vendor_id;
  select coalesce(nullif(display_name,''), nullif(full_name,''), 'The host') into hname
    from public.profiles where id = b.user_id;

  insert into public.notifications (user_id, type, title, body, request_id)
  values (b.vendor_id, 'payment_problem', '⚠️ A host reported a problem',
          hname || ' reported a problem with ' || coalesce(nullif(b.service_name,''), 'your booking')
            || '. Please reply to them in Messages. PLUJ may review it and contact you.',
          b.id);

  for a in
    select au.user_id, coalesce(nullif(btrim(p.email), ''), u.email) as email
      from public.admin_users au
      left join public.profiles p on p.id = au.user_id
      left join auth.users u on u.id = au.user_id
  loop
    insert into public.notifications (user_id, type, title, body, request_id)
    values (a.user_id, 'payment_problem', '🚩 Problem reported',
            hname || ' reported a problem with ' || vname || ' (booking ' || b.id || '). Review it in Admin → Payments.',
            b.id);
    if a.email like '%@%' then
      perform public.queue_email(a.email,
        'Problem reported: ' || vname,
        '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:540px;margin:0 auto;padding:24px">'
        || '<div style="display:inline-block;padding:5px 12px;border-radius:99px;font-size:12px;font-weight:700;background:#FEF2F2;color:#B91C1C">Problem reported</div>'
        || '<h2 style="margin:12px 0 6px;font-size:20px;color:#111">' || public.email_html_escape(hname) || ' reported a problem</h2>'
        || '<p style="margin:0 0 12px;color:#555;font-size:14px;line-height:1.6">Booking ' || public.email_html_escape(b.id)
        || ' with ' || public.email_html_escape(vname) || '. PLUJ does not hold or decide payments. If the claim is credible, act on the vendor promptly: a staff notice hosts see before booking, suspension or removal.</p>'
        || '<p style="margin:0 0 18px;padding:12px 14px;background:#F9FAFB;border-radius:10px;color:#111;font-size:14px;line-height:1.6;white-space:pre-wrap">'
        || public.email_html_escape(left(btrim(p_details), 2000)) || '</p>'
        || '<p style="margin:0"><a href="https://www.pluj.us/" style="display:inline-block;padding:12px 22px;border-radius:999px;background:#FF5C28;color:#fff;font-weight:700;font-size:14px;text-decoration:none">Open Admin → Payments</a></p>'
        || '<p style="margin:22px 0 0;color:#999;font-size:12px">Sent by PLUJ · pluj.us</p></div>',
        'payment_problem', pid::text);
    end if;
  end loop;

  return pid;
end $function$;

-- ── 7. Staff notice on a vendor, shown to hosts before they book ──────────
alter table public.vendor_profiles
  add column if not exists public_notice    text,
  add column if not exists public_notice_at timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'vendor_profiles_public_notice_len') then
    alter table public.vendor_profiles add constraint vendor_profiles_public_notice_len
      check (public_notice is null or length(public_notice) <= 300);
  end if;
end $$;

/* Only PLUJ staff can set or clear it; it is dated whenever it changes. */
create or replace function public.guard_vendor_public_notice()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  if TG_OP = 'INSERT' then
    if not (public.is_privileged_context() or public.is_admin()) then
      new.public_notice := null; new.public_notice_at := null;
    end if;
    return new;
  end if;
  if new.public_notice is distinct from old.public_notice then
    if not (public.is_privileged_context() or public.is_admin()) then
      new.public_notice := old.public_notice; new.public_notice_at := old.public_notice_at;
    else
      new.public_notice := nullif(btrim(coalesce(new.public_notice, '')), '');
      new.public_notice_at := case when new.public_notice is null then null else now() end;
    end if;
  else
    new.public_notice_at := old.public_notice_at;
  end if;
  return new;
end $function$;
drop trigger if exists trg_guard_vendor_public_notice on public.vendor_profiles;
create trigger trg_guard_vendor_public_notice before insert or update on public.vendor_profiles
  for each row execute function public.guard_vendor_public_notice();

/* Hosts see the notice wherever the vendor is shown (added as the last column). */
create or replace view public.vendor_public as
 SELECT id,
    business_name,
    biz_legal,
    biz_website,
    category,
    subcategory,
    service_type,
    description,
    price_value,
    capacity,
    project_size,
    photos,
    event_types,
    service_categories,
    years_in_biz,
    travel_miles,
    service_areas,
    schedule,
    biz_city,
    biz_state,
    photo_count,
    verification_status,
    created_at,
        CASE
            WHEN (category = 'places'::text) THEN biz_address
            ELSE NULL::text
        END AS biz_address,
        CASE
            WHEN (category = 'places'::text) THEN biz_zip
            ELSE NULL::text
        END AS biz_zip,
    ((COALESCE(btrim(biz_legal), ''::text) <> ''::text) AND (length(regexp_replace(COALESCE(ein, ''::text), '\D'::text, ''::text, 'g'::text)) = 9) AND (COALESCE(btrim(biz_address), ''::text) <> ''::text) AND (COALESCE(btrim(managing_members), ''::text) <> ''::text)) AS legal_on_file,
    (COALESCE(btrim(biz_license), ''::text) <> ''::text) AS license_on_file,
    verified_at,
    ((coi_checked_at IS NOT NULL) AND (coi_expires_on >= CURRENT_DATE)) AS coi_checked,
        CASE
            WHEN ((coi_checked_at IS NOT NULL) AND (coi_expires_on >= CURRENT_DATE)) THEN coi_expires_on
            ELSE NULL::date
        END AS coi_valid_until,
    ((dshs_checked_at IS NOT NULL) AND (dshs_valid_until >= CURRENT_DATE)) AS dshs_checked,
    ((tabc_checked_at IS NOT NULL) AND (tabc_valid_until >= CURRENT_DATE)) AS tabc_checked,
    languages,
    ((license_checked_at IS NOT NULL) AND (COALESCE(btrim(biz_license), ''::text) <> ''::text) AND (license_valid_until >= CURRENT_DATE)) AS license_checked,
    public_notice,
    public_notice_at
   FROM vendor_profiles
  WHERE ((verification_status = 'approved'::text) AND (cardinality(vendor_missing_items(vendor_profiles.*)) = 0));

-- The new Terms version (2026-12-21) is switched on by
-- 2026-12-21-terms-version.sql, once the site that shows those Terms is live.

-- ── 8. Instant booking no longer needs locked payouts ───────────────────────
/* With payments on, instant booking used to require the vendor's Stripe
   payouts to be locked (manual). Payouts are Stripe's own automatic ones now,
   so only the ability to take card payments is checked. */
do $$
declare f text; d text;
  needle text := ' and coalesce(vp.stripe_payouts_locked, false)';
begin
  foreach f in array array['public.instant_book(text)', 'public.instant_book_confirm(uuid)'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position(needle in d) = 0 then raise exception '%: payouts check not found', f; end if;
    execute replace(d, needle, '');
  end loop;
end $$;

-- ── 9. Problem reports and staff notices are kept as records ───────────────
/* Counsel, 21 Dec 2026: lawyers for hosts are likely to ask for what PLUJ
   has on a vendor. A report (and what PLUJ did about it) and every staff
   notice are copied into legal_records and kept 4 years, so deleting a
   booking or an account doesn't erase them. Privacy Policy, "How long we
   keep things", says so. */
alter table public.legal_records drop constraint if exists legal_records_kind_check;
alter table public.legal_records add constraint legal_records_kind_check
  check (kind = any (array['terms_acceptance', 'transaction', 'problem_report', 'staff_notice']));
create unique index if not exists legal_records_problem_ref on public.legal_records (ref) where kind = 'problem_report';

create or replace function public.legal_record_problem()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  insert into public.legal_records (kind, user_id, booking_id, ref, data, delete_after)
  values ('problem_report', new.reporter_id, new.booking_id, new.id::text,
          jsonb_build_object('report', to_jsonb(new),
            'booking', (select jsonb_build_object('vendor_id', b.vendor_id, 'event_date', b.event_date,
                                                  'service_name', b.service_name, 'status', b.status)
                          from public.booking_requests b where b.id = new.booking_id),
            'vendor', (select jsonb_build_object('business_name', vp.business_name, 'biz_legal', vp.biz_legal)
                         from public.vendor_profiles vp
                        where vp.id = (select vendor_id from public.booking_requests where id = new.booking_id))),
          (new.created_at + interval '4 years')::date)
  on conflict (ref) where kind = 'problem_report' do update set data = excluded.data;
  return new;
exception when others then
  raise warning '[legal_record_problem] %: %', new.id, sqlerrm;
  return new;
end $function$;
drop trigger if exists trg_legal_record_problem on public.booking_problems;
create trigger trg_legal_record_problem after insert or update on public.booking_problems
  for each row execute function public.legal_record_problem();

create or replace function public.legal_record_staff_notice()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  if new.public_notice is distinct from old.public_notice then
    insert into public.legal_records (kind, user_id, ref, data, delete_after)
    values ('staff_notice', new.id, new.id::text || ':' || extract(epoch from clock_timestamp())::text,
            jsonb_build_object('vendor_id', new.id, 'business_name', new.business_name,
                               'notice', new.public_notice, 'previous', old.public_notice, 'by', auth.uid(), 'at', now()),
            (now() + interval '4 years')::date);
  end if;
  return new;
exception when others then
  raise warning '[legal_record_staff_notice] %: %', new.id, sqlerrm;
  return new;
end $function$;
drop trigger if exists trg_legal_record_staff_notice on public.vendor_profiles;
create trigger trg_legal_record_staff_notice after update of public_notice on public.vendor_profiles
  for each row execute function public.legal_record_staff_notice();

-- ── 10. A vendor's cancellation notice promises nothing on PLUJ's behalf ───
/* Owner, 22 Dec 2026: PLUJ works like a directory and is not responsible for
   the booking. The host's notice when a vendor cancels said PLUJ "will work
   to send you a list of other approved pros"; now PLUJ "may also send" one.
   Only the wording changes. If the text has already changed, this says so
   and leaves the function alone. */
do $$
declare d text;
  n1 text := 'At no extra cost, PLUJ will work ''';
  n2 text := '''to send you a list of other approved pros who are free on your date, or open the booking ''';
begin
  d := pg_get_functiondef('public.handle_cancellation()'::regprocedure);
  if position(n1 in d) = 0 or position(n2 in d) = 0 then
    raise notice 'handle_cancellation: vendor-cancel wording not found, left as it is';
  else
    d := replace(d, n1, 'PLUJ may also ''');
    d := replace(d, n2, '''send you a list of other approved pros who are free on your date, at no extra cost. Open the booking ''');
    execute d;
  end if;
end $$;
