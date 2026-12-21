-- 20 Dec 2026 — counsel's corrections (Justin D. Hayes, comments 16 Nov–2 Dec 2026)
-- The database side of the new terms (version 2026-12-20):
--   1. New terms version; existing accounts accept it on their next visit
--      (accept_current_terms), and a sign-up must tick Cancellations and
--      refunds as its own box (profiles.cancellations_accepted_at).
--   2. Refund schedule with no overlapping windows: 100% MORE than 7 days
--      before, 70% more than 5 and up to 7, 50% more than 3 and up to 5,
--      25% from 48 hours up to 3 days.
--   3. No late-cancellation fee (it had no amount and nothing charged it), and
--      no "replacement within one business day" promise in notifications.
--   4. Vendors declare whether their sales are subject to Texas sales tax, their
--      permit number and their last 2 years of filings (PLUJ is a marketplace
--      provider); staff can mark it checked with the Comptroller.
--   5. Every badge expires on a recorded date, so the blue Verified mark comes
--      off by itself when a license, permit or insurance lapses.
--   6. Records PLUJ must keep (tax/transaction records, terms acceptance)
--      survive account deletion for 4 years, then are deleted.

-- ── 1. Terms version and acceptance ──────────────────────────────────────
update public.platform_settings set value = '2026-12-20' where key = 'terms_version';

alter table public.profiles add column if not exists cancellations_accepted_at timestamptz;

create or replace function public.handle_new_user()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  m          jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
  requested  text  := coalesce(m->>'role', 'user');
  safe_role  text  := case when requested = 'vendor' then 'vendor' else 'user' end;
  cur_terms  text;
  v_dob      date;
  v_years    integer;
  v_travel   integer;
  v_desc     text  := left(nullif(btrim(coalesce(m->>'description', '')), ''), 1000);
  v_resp     boolean := lower(coalesce(m->>'responsibility_accepted', '')) = 'true';
  v_cancel   boolean := lower(coalesce(m->>'cancellations_accepted', '')) = 'true';
begin
  select value into cur_terms from public.platform_settings where key = 'terms_version';

  /* Unparseable is treated as absent rather than fatal: a malformed string
     should not be the reason a signup fails. The rules still apply to every
     value that IS a date. */
  begin
    v_dob := nullif(btrim(coalesce(m->>'dob', '')), '')::date;
  exception when others then
    v_dob := null;
  end;

  if v_dob is not null then
    if v_dob > current_date then
      raise exception 'Date of birth cannot be in the future.';
    end if;
    if v_dob > (current_date - interval '18 years') then
      raise exception 'You must be at least 18 years old to create an account.';
    end if;
    if v_dob < (current_date - interval '120 years') then
      raise exception 'Please enter a valid date of birth.';
    end if;
  end if;

  /* The sign-up form checks these too; these are the checks a script calling
     the signup endpoint can't skip. Every account ticks the responsibility
     box (vendors: everything they tell PLUJ is true and they are responsible
     for their posts; hosts: they will check vendors themselves before
     booking), and, since 20 Dec 2026 on counsel's advice, a separate box for
     the Cancellations and refunds policy. */
  if not v_resp then
    raise exception 'Please confirm the responsibility statement to create your account.';
  end if;
  if not v_cancel then
    raise exception 'Please accept the Cancellations and refunds policy to create your account.';
  end if;
  /* Every vendor is reviewed by hand before going live, and the review starts
     from their own description of the business. Keep 40 in step with
     VENDOR_DESC_MIN in src/PlujMarketplace.jsx. */
  if safe_role = 'vendor' and length(coalesce(v_desc, '')) < 40 then
    raise exception 'Please describe your business in at least 40 characters.';
  end if;

  insert into public.profiles (
    id, role, display_name, full_name, phone, dob,
    email_verified, phone_verified, status, geo_signal,
    terms_accepted_at, terms_version, responsibility_accepted_at, cancellations_accepted_at, lang
  ) values (
    new.id,
    safe_role,
    coalesce(m->>'display_name', m->>'full_name', split_part(new.email, '@', 1)),
    coalesce(m->>'full_name', m->>'display_name'),
    m->>'biz_phone',
    v_dob,
    false, false,
    case when safe_role = 'vendor' then 'pending' else 'active' end,
    null,
    now(),
    coalesce(cur_terms, 'unversioned'),
    case when v_resp then now() end,
    case when v_cancel then now() end,
    /* The language they signed up in, so PLUJ's emails are in it from the
       first one (31 Oct; before, everyone started as 'en'). */
    case when m->>'lang' = 'es' then 'es' else 'en' end
  );

  if safe_role = 'vendor' then
    /* Strip non-digits before casting so a vendor typing "12 years" cannot
       abort their own signup with a cast error. */
    v_years  := nullif(regexp_replace(coalesce(m->>'years_in_biz', ''), '[^0-9]', '', 'g'), '')::integer;
    v_travel := nullif(regexp_replace(coalesce(m->>'travel_miles', ''), '[^0-9]', '', 'g'), '')::integer;

    insert into public.vendor_profiles (
      id, verification_status,
      business_name, biz_legal, biz_type, biz_license, ein,
      years_in_biz, biz_phone, biz_website, managing_members,
      biz_address, biz_city, biz_state, biz_zip,
      service_areas, schedule, category, capacity,
      travel_miles, project_size, doc_file_name, market_id,
      description
    ) values (
      new.id, 'pending',
      nullif(m->>'business_name',''),
      nullif(m->>'biz_legal',''),
      nullif(m->>'biz_type',''),
      nullif(m->>'biz_license',''),
      nullif(m->>'ein',''),
      v_years,
      nullif(m->>'biz_phone',''),
      nullif(m->>'biz_website',''),
      nullif(m->>'managing_members',''),
      nullif(m->>'biz_address',''),
      nullif(m->>'biz_city',''),
      coalesce(nullif(m->>'biz_state',''), 'TX'),
      nullif(m->>'biz_zip',''),
      nullif(m->>'service_areas',''),
      nullif(m->>'schedule',''),
      nullif(m->>'category',''),
      nullif(m->>'capacity',''),
      v_travel,
      nullif(m->>'project_size',''),
      nullif(m->>'doc_file_name',''),
      coalesce(nullif(m->>'market_id',''), 'houston-tx'),
      v_desc
    )
    on conflict (id) do nothing;
  end if;

  return new;
end;
$function$;

/* A user may move their own terms_version only to the CURRENT version (it
   used to accept any string), and the acceptance dates are never written by
   the user directly: accept_current_terms() does it. */
create or replace function public.guard_profile_self_update()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare cur text;
begin
  if public.is_privileged_context() then return new; end if;

  if new.role is distinct from old.role then
    raise exception 'account role is managed by PLUJ';
  end if;

  if new.status is distinct from old.status then
    if not (old.status in ('active','deactivated') and new.status in ('active','deactivated')) then
      raise exception 'account status is managed by PLUJ';
    end if;
  end if;

  if new.blocked_reason is distinct from old.blocked_reason then
    raise exception 'account status is managed by PLUJ';
  end if;

  if new.terms_version is distinct from old.terms_version then
    select value into cur from public.platform_settings where key = 'terms_version';
    if new.terms_version is distinct from cur then
      raise exception 'terms acceptance cannot be rewritten';
    end if;
    new.terms_accepted_at := now();
  elsif new.terms_accepted_at is distinct from old.terms_accepted_at then
    raise exception 'terms acceptance cannot be rewritten';
  end if;

  if new.responsibility_accepted_at is distinct from old.responsibility_accepted_at
     or new.cancellations_accepted_at is distinct from old.cancellations_accepted_at then
    raise exception 'acceptance records cannot be rewritten';
  end if;

  if new.stripe_customer_id is distinct from old.stripe_customer_id then
    raise exception 'payment settings are managed by PLUJ';
  end if;

  -- 15 Nov 2026: the address PLUJ emails, the verified flags and the sign-up
  -- date are kept in step with sign-in (auth.users) by PLUJ, not by the user.
  new.email := old.email;
  new.email_verified := old.email_verified;
  new.phone_verified := old.phone_verified;
  new.created_at := old.created_at;

  return new;
end $function$;

/* Existing accounts accept a new version here: the version they saw must be
   the current one, and they must tick Cancellations and refunds too. */
create or replace function public.accept_current_terms(p_version text, p_cancellations boolean)
 returns text
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare uid uuid := auth.uid(); cur text;
begin
  if uid is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  select value into cur from public.platform_settings where key = 'terms_version';
  if cur is null or p_version is distinct from cur then
    raise exception 'PLUJ''s terms changed again while you were reading. Please reload the page.';
  end if;
  if coalesce(p_cancellations, false) is not true then
    raise exception 'Please accept the Cancellations and refunds policy to continue.';
  end if;
  perform set_config('plug.self_service', 'on', true);
  update public.profiles
     set terms_version = cur, terms_accepted_at = now(), cancellations_accepted_at = now()
   where id = uid;
  if not found then raise exception 'Account not found'; end if;
  return cur;
end $function$;
revoke all on function public.accept_current_terms(text, boolean) from public, anon;
grant execute on function public.accept_current_terms(text, boolean) to authenticated;

-- ── 2. Refund windows that don't overlap ("more than 7 days") ────────────
do $$
declare d text := pg_get_functiondef('public.payments_on_booking_change'::regproc);
begin
  if position('hrs >= 168 then pct := 100' in d) = 0 then
    raise exception 'payments_on_booking_change: refund thresholds not found as expected';
  end if;
  d := replace(d, 'hrs >= 168 then pct := 100', 'hrs > 168 then pct := 100');
  d := replace(d, 'elsif hrs >= 120 then pct := 70', 'elsif hrs > 120 then pct := 70');
  d := replace(d, 'elsif hrs >= 72 then pct := 50', 'elsif hrs > 72 then pct := 50');
  execute d;
end $$;

-- ── 3. Cancellations: no fee, no one-business-day promise ────────────────
create or replace function public.handle_cancellation()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  event_ts timestamptz;
  hrs      numeric;
  by_whom  text;
  vname    text;
  cname    text;
  svc      text := coalesce(nullif(new.service_name,''), 'the service');
begin
  if new.status <> 'cancelled' or old.status = 'cancelled' then
    return new;
  end if;

  /* ── System expiry owns its own story ──────────────────────────────────
     The job has already set cancelled_by = 'system' and writes its own pair
     of notifications and emails. An unanswered request was never confirmed,
     so there is nothing to refund. */
  if coalesce(current_setting('plug.system_booking_action', true), '') = 'expire' then
    new.cancelled_by := 'system';
    new.cancelled_at := coalesce(new.cancelled_at, now());
    new.late_cancel  := false;
    new.fee_due      := false;
    new.refund_due   := false;
    return new;
  end if;

  /* Who cancelled: whoever is making the change. */
  by_whom := case when auth.uid() = new.vendor_id then 'vendor' else 'customer' end;

  /* Houston wall clock -> absolute instant. */
  event_ts := public.booking_starts_at(new.event_date, new.start_time);
  hrs := extract(epoch from (event_ts - now())) / 3600;

  new.cancelled_by := by_whom;
  new.cancelled_at := now();
  new.late_cancel  := (hrs is not null and hrs < 48);
  /* 20 Dec 2026, counsel: the "late-cancellation fee" for bookings paid
     outside PLUJ had no amount and nothing charged it, so it is gone. Paid
     bookings follow the refund schedule (payments_on_booking_change);
     unpaid ones are between host and vendor. */
  new.fee_due    := false;
  new.refund_due := (by_whom = 'vendor');

  select coalesce(nullif(business_name,''), nullif(biz_legal,''), 'The vendor')
    into vname from public.vendor_profiles where id = new.vendor_id;
  select coalesce(nullif(display_name,''), nullif(full_name,''), 'The customer')
    into cname from public.profiles where id = new.user_id;

  if by_whom = 'vendor' then
    insert into public.notifications (user_id, type, title, body, request_id)
    values (new.user_id, 'booking_cancelled',
            '❌ ' || coalesce(vname,'The vendor') || ' cancelled your booking',
            coalesce(vname,'The vendor') || ' cancelled ' || svc || ' for '
              || coalesce(new.event_date::text,'your event')
              || '. If you paid through PLUJ, you''re owed every dollar back. At no extra cost, PLUJ will work '
              || 'to send you a list of other approved pros who are free on your date, or open the booking '
              || 'and press Find a replacement to look now.',
            new.id);
  else
    insert into public.notifications (user_id, type, title, body, request_id)
    values (new.vendor_id, 'booking_cancelled',
            '❌ ' || coalesce(cname,'The customer') || ' cancelled',
            coalesce(cname,'The customer') || ' cancelled ' || svc || ' for '
              || coalesce(new.event_date::text,'the event') || '.',
            new.id);
  end if;

  return new;
end;
$function$;

create or replace function public.replacement_followup()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  a      record;
  vname  text;
  due    text;
begin
  if not (new.status = 'cancelled' and old.status = any (array['confirmed','accepted','approved'])
          and coalesce(new.cancelled_by, '') = 'vendor') then
    return new;
  end if;
  select coalesce(nullif(business_name,''), nullif(biz_legal,''), 'A vendor') into vname
    from public.vendor_profiles where id = new.vendor_id;
  /* Staff's own target, not a promise to the host (counsel, Dec 2026). */
  due := to_char(
           case extract(isodow from (now() at time zone 'America/Chicago'))::int
             when 5 then (now() at time zone 'America/Chicago') + interval '3 days'
             when 6 then (now() at time zone 'America/Chicago') + interval '2 days'
             else (now() at time zone 'America/Chicago') + interval '1 day' end,
           'Dy Mon DD');
  for a in
    select au.user_id, coalesce(nullif(p.email,''), u.email) as email
      from public.admin_users au
      left join public.profiles p on p.id = au.user_id
      left join auth.users u on u.id = au.user_id
  loop
    insert into public.notifications (user_id, type, title, body, request_id)
    values (a.user_id, 'replacement_needed', '🔁 Send the host other vendors (aim: ' || due || ')',
            vname || ' cancelled ' || coalesce(nullif(new.service_name,''), 'a booking') || ' for '
              || coalesce(to_char(new.event_date, 'Mon DD, YYYY'), 'an event')
              || ' (booking ' || new.id || '). PLUJ''s commitment in the Terms: at no extra cost, work to send the host a list of vendors for the same service, date and area. Aim to send it by ' || due || '.',
            new.id);
    if a.email is not null then
      begin
        perform public.queue_email(a.email,
          'Send the host other vendors (aim: ' || due || ') — ' || new.id,
          '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:540px;margin:0 auto;padding:24px">'
          || '<h2 style="margin:0 0 8px;font-size:20px;color:#111">' || public.email_html_escape(vname) || ' cancelled a confirmed booking</h2>'
          || '<p style="margin:0 0 12px;color:#333;font-size:14px;line-height:1.6">Booking ' || public.email_html_escape(new.id)
          || ', ' || public.email_html_escape(coalesce(new.service_name, '')) || ', '
          || public.email_html_escape(coalesce(to_char(new.event_date, 'Mon DD, YYYY'), '')) || ', '
          || public.email_html_escape(coalesce(new.guests, '')) || ' guests, '
          || public.email_html_escape(coalesce(new.city, '')) || '.</p>'
          || '<p style="margin:0 0 12px;color:#333;font-size:14px;line-height:1.6">PLUJ''s commitment in the Terms: at no extra cost, work to send the host a list of vendors for the same service, free on that date and covering that area. Aim to send it by <b>'
          || due || '</b>. It is not a promise that a replacement will be found.</p>'
          || '<p style="margin:22px 0 0;color:#999;font-size:12px">Sent by PLUJ · pluj.us</p></div>',
          'replacement_needed', new.id);
      exception when others then
        raise warning '[replacement_followup] email to admin failed: %', sqlerrm;
      end;
    end if;
  end loop;
  return new;
exception when others then
  raise warning '[replacement_followup] booking %: %', new.id, sqlerrm;
  return new;
end $function$;

-- ── 4 & 5. Vendor sales-tax declaration; badges that expire ─────────────
alter table public.vendor_profiles
  add column if not exists sales_tax_status     text,
  add column if not exists sales_tax_permit     text,
  add column if not exists sales_tax_history    text,
  add column if not exists sales_tax_declared_at timestamptz,
  add column if not exists sales_tax_checked_at timestamptz,
  add column if not exists license_valid_until  date,
  add column if not exists dshs_valid_until     date,
  add column if not exists tabc_valid_until     date;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'vendor_profiles_sales_tax_status_chk') then
    alter table public.vendor_profiles add constraint vendor_profiles_sales_tax_status_chk
      check (sales_tax_status is null or sales_tax_status in ('taxable', 'partly', 'not_taxable'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'vendor_profiles_sales_tax_len_chk') then
    alter table public.vendor_profiles add constraint vendor_profiles_sales_tax_len_chk
      check (length(coalesce(sales_tax_permit, '')) <= 40 and length(coalesce(sales_tax_history, '')) <= 1000);
  end if;
end $$;

create or replace function public.guard_vendor_checks()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  /* The vendor's own declaration is dated whenever it changes: the record
     the sales-tax clawback in the Terms relies on. */
  if TG_OP = 'INSERT' then
    if new.sales_tax_status is not null then new.sales_tax_declared_at := now(); end if;
  elsif (new.sales_tax_status, new.sales_tax_permit, new.sales_tax_history)
        is distinct from (old.sales_tax_status, old.sales_tax_permit, old.sales_tax_history) then
    new.sales_tax_declared_at := now();
  end if;

  if public.is_privileged_context() then return new; end if;
  if TG_OP = 'INSERT' then
    new.coi_checked_at := null; new.dshs_checked_at := null; new.tabc_checked_at := null;
    new.license_checked_at := null; new.sales_tax_checked_at := null;
    new.license_valid_until := null; new.dshs_valid_until := null; new.tabc_valid_until := null;
    return new;
  end if;
  new.coi_checked_at := old.coi_checked_at;
  new.dshs_checked_at := old.dshs_checked_at;
  new.tabc_checked_at := old.tabc_checked_at;
  new.license_checked_at := old.license_checked_at;
  new.sales_tax_checked_at := old.sales_tax_checked_at;
  new.license_valid_until := old.license_valid_until;
  new.dshs_valid_until := old.dshs_valid_until;
  new.tabc_valid_until := old.tabc_valid_until;
  if (new.coi_insurer, new.coi_expires_on) is distinct from (old.coi_insurer, old.coi_expires_on) then
    new.coi_checked_at := null;
  end if;
  if new.dshs_permit is distinct from old.dshs_permit then
    new.dshs_checked_at := null; new.dshs_valid_until := null;
  end if;
  if new.tabc_permit is distinct from old.tabc_permit then
    new.tabc_checked_at := null; new.tabc_valid_until := null;
  end if;
  if new.biz_license is distinct from old.biz_license then
    new.license_checked_at := null; new.license_valid_until := null;
  end if;
  if (new.sales_tax_status, new.sales_tax_permit, new.sales_tax_history)
     is distinct from (old.sales_tax_status, old.sales_tax_permit, old.sales_tax_history) then
    new.sales_tax_checked_at := null;
  end if;
  return new;
end $function$;

/* Sales tax details join the legal information a vendor must complete before
   their profile and listings show. */
create or replace function public.vendor_missing_items(v vendor_profiles)
 returns text[]
 language sql
 immutable
 set search_path to 'public', 'pg_temp'
as $function$
  select array_remove(array[
    case when coalesce(btrim(v.biz_legal), '') = '' then 'legal business name' end,
    case when coalesce(btrim(v.biz_type), '') = '' then 'business type' end,
    case when length(regexp_replace(coalesce(v.ein, ''), '\D', '', 'g')) <> 9 then 'EIN (9 digits)' end,
    case when coalesce(btrim(v.managing_members), '') = '' then 'owner / managing members' end,
    case when coalesce(btrim(v.biz_address), '') = '' then 'street address' end,
    case when coalesce(btrim(v.biz_city), '') = '' then 'city' end,
    case when coalesce(btrim(v.biz_state), '') = '' then 'state' end,
    case when coalesce(btrim(v.biz_zip), '') !~ '^\d{5}(-\d{4})?$' then 'ZIP code' end,
    case when length(regexp_replace(coalesce(v.biz_phone, ''), '\D', '', 'g')) < 10 then 'business phone' end,
    case when coalesce(v.sales_tax_status, '') not in ('taxable', 'partly', 'not_taxable') then 'whether your sales are subject to Texas sales tax' end,
    case when v.sales_tax_status in ('taxable', 'partly') and coalesce(btrim(v.sales_tax_permit), '') = '' then 'Texas sales tax permit number' end,
    case when length(btrim(coalesce(v.sales_tax_history, ''))) < 10 then 'your sales tax filings for the past 2 years' end
  ], null)
$function$;

/* Badges come off on the recorded expiry date (insurance already did). */
create or replace view public.vendor_public as
 SELECT id, business_name, biz_legal, biz_website, category, subcategory, service_type, description,
    price_value, capacity, project_size, photos, event_types, service_categories, years_in_biz,
    travel_miles, service_areas, schedule, biz_city, biz_state, photo_count, verification_status, created_at,
    CASE WHEN (category = 'places'::text) THEN biz_address ELSE NULL::text END AS biz_address,
    CASE WHEN (category = 'places'::text) THEN biz_zip ELSE NULL::text END AS biz_zip,
    ((COALESCE(btrim(biz_legal), ''::text) <> ''::text)
      AND (length(regexp_replace(COALESCE(ein, ''::text), '\D'::text, ''::text, 'g'::text)) = 9)
      AND (COALESCE(btrim(biz_address), ''::text) <> ''::text)
      AND (COALESCE(btrim(managing_members), ''::text) <> ''::text)) AS legal_on_file,
    (COALESCE(btrim(biz_license), ''::text) <> ''::text) AS license_on_file,
    verified_at,
    ((coi_checked_at IS NOT NULL) AND (coi_expires_on >= CURRENT_DATE)) AS coi_checked,
    CASE WHEN ((coi_checked_at IS NOT NULL) AND (coi_expires_on >= CURRENT_DATE)) THEN coi_expires_on ELSE NULL::date END AS coi_valid_until,
    ((dshs_checked_at IS NOT NULL) AND (dshs_valid_until >= CURRENT_DATE)) AS dshs_checked,
    ((tabc_checked_at IS NOT NULL) AND (tabc_valid_until >= CURRENT_DATE)) AS tabc_checked,
    languages,
    ((license_checked_at IS NOT NULL) AND (COALESCE(btrim(biz_license), ''::text) <> ''::text)
      AND (license_valid_until >= CURRENT_DATE)) AS license_checked
   FROM vendor_profiles
  WHERE ((verification_status = 'approved'::text) AND (cardinality(vendor_missing_items(vendor_profiles.*)) = 0));

-- ── 6. Records kept after deletion, for 4 years ──────────────────────────
create table if not exists public.legal_records (
  id           bigint generated always as identity primary key,
  kind         text not null check (kind in ('terms_acceptance', 'transaction')),
  user_id      uuid,          -- no foreign key on purpose: survives account deletion
  booking_id   text,
  ref          text,          -- booking_payments.id for transactions
  data         jsonb not null,
  created_at   timestamptz not null default now(),
  delete_after date          -- acceptance: set when the account is deleted
);
create unique index if not exists legal_records_tx_ref on public.legal_records (ref) where kind = 'transaction';
create index if not exists legal_records_user on public.legal_records (user_id);
alter table public.legal_records enable row level security;
revoke all on public.legal_records from anon, authenticated;
grant select on public.legal_records to authenticated;
drop policy if exists legal_records_admin_read on public.legal_records;
create policy legal_records_admin_read on public.legal_records for select to authenticated
  using ((select public.is_admin()));

create or replace function public.legal_record_acceptance()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  if TG_OP = 'UPDATE'
     and new.terms_version is not distinct from old.terms_version
     and new.terms_accepted_at is not distinct from old.terms_accepted_at
     and new.cancellations_accepted_at is not distinct from old.cancellations_accepted_at then
    return new;
  end if;
  insert into public.legal_records (kind, user_id, data)
  values ('terms_acceptance', new.id, jsonb_build_object(
    'terms_version', new.terms_version, 'terms_accepted_at', new.terms_accepted_at,
    'cancellations_accepted_at', new.cancellations_accepted_at,
    'responsibility_accepted_at', new.responsibility_accepted_at,
    'role', new.role, 'email', new.email, 'name', coalesce(new.full_name, new.display_name),
    'lang', new.lang));
  return new;
exception when others then
  raise warning '[legal_record_acceptance] %: %', new.id, sqlerrm;
  return new;
end $function$;
drop trigger if exists trg_legal_record_acceptance on public.profiles;
create trigger trg_legal_record_acceptance after insert or update of terms_version, terms_accepted_at, cancellations_accepted_at
  on public.profiles for each row execute function public.legal_record_acceptance();

create or replace function public.legal_record_on_profile_delete()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  update public.legal_records set delete_after = (current_date + interval '4 years')::date
   where user_id = old.id and kind = 'terms_acceptance' and delete_after is null;
  return old;
end $function$;
drop trigger if exists trg_legal_record_on_profile_delete on public.profiles;
create trigger trg_legal_record_on_profile_delete before delete on public.profiles
  for each row execute function public.legal_record_on_profile_delete();

create or replace function public.legal_record_transaction()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare plan jsonb; v jsonb;
begin
  select to_jsonb(pp) into plan from public.booking_payment_plans pp where pp.booking_id = new.booking_id;
  select jsonb_build_object('biz_legal', vp.biz_legal, 'ein', vp.ein, 'biz_address', vp.biz_address,
           'biz_city', vp.biz_city, 'biz_state', vp.biz_state, 'biz_zip', vp.biz_zip,
           'sales_tax_status', vp.sales_tax_status, 'sales_tax_permit', vp.sales_tax_permit)
    into v from public.vendor_profiles vp where vp.id = (plan->>'vendor_id')::uuid;
  insert into public.legal_records (kind, user_id, booking_id, ref, data, delete_after)
  values ('transaction', (plan->>'host_id')::uuid, new.booking_id, new.id::text,
          jsonb_build_object('payment', to_jsonb(new), 'plan', plan, 'vendor', v,
            'booking', (select jsonb_build_object('event_date', b.event_date, 'city', b.city,
                          'service_name', b.service_name) from public.booking_requests b where b.id = new.booking_id)),
          (coalesce(new.paid_at, new.created_at, now()) + interval '4 years')::date)
  on conflict (ref) where kind = 'transaction' do update
     set data = excluded.data, delete_after = excluded.delete_after;
  return new;
exception when others then
  raise warning '[legal_record_transaction] %: %', new.id, sqlerrm;
  return new;
end $function$;
drop trigger if exists trg_legal_record_transaction on public.booking_payments;
create trigger trg_legal_record_transaction after insert or update on public.booking_payments
  for each row execute function public.legal_record_transaction();

-- The acceptances already on file.
insert into public.legal_records (kind, user_id, data)
select 'terms_acceptance', p.id, jsonb_build_object(
    'terms_version', p.terms_version, 'terms_accepted_at', p.terms_accepted_at,
    'cancellations_accepted_at', p.cancellations_accepted_at,
    'responsibility_accepted_at', p.responsibility_accepted_at,
    'role', p.role, 'email', p.email, 'name', coalesce(p.full_name, p.display_name), 'lang', p.lang,
    'backfilled', true)
  from public.profiles p
 where not exists (select 1 from public.legal_records r where r.user_id = p.id and r.kind = 'terms_acceptance');

create or replace function public.run_retention_cleanup()
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare n_notif int; n_err int; n_rate int; n_codes int; n_outbox int; n_events int; n_legal int;
begin
  delete from public.notifications where created_at < now() - interval '90 days';
  get diagnostics n_notif = row_count;

  delete from public.error_events where last_seen < now() - interval '90 days';
  get diagnostics n_err = row_count;

  /* rate_limits has last_attempt_at, not created_at. A row still inside its
     lock is kept, so clearing old rows never lifts a lock early. */
  delete from public.rate_limits
   where coalesce(last_attempt_at, '-infinity') < now() - interval '24 hours'
     and (locked_until is null or locked_until < now());
  get diagnostics n_rate = row_count;

  delete from public.verify_codes where created_at < now() - interval '1 hour';
  get diagnostics n_codes = row_count;

  delete from public.email_outbox
   where status = 'sent' and sent_at < now() - interval '30 days';
  get diagnostics n_outbox = row_count;

  delete from public.app_events where created_at < now() - interval '90 days';
  get diagnostics n_events = row_count;

  /* Privacy Policy, "How long we keep things": tax/transaction records 4
     years after the transaction, acceptance records 4 years after the
     account is deleted. */
  delete from public.legal_records where delete_after is not null and delete_after < current_date;
  get diagnostics n_legal = row_count;

  return jsonb_build_object(
    'ran_at', now(), 'notifications', n_notif, 'error_events', n_err,
    'rate_limits', n_rate, 'verify_codes', n_codes, 'email_outbox_sent', n_outbox,
    'app_events', n_events, 'legal_records', n_legal);
end $function$;
