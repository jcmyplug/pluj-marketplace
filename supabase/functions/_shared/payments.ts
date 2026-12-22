/* PLUJ payments: code shared by the three edge functions
     payments            host pays a part when they approve it, vendor Stripe onboarding, admin actions
     payments-scheduler  every 10 minutes: late confirmations, cancellation refunds, reminders
     stripe-webhook      Stripe's confirmations (a Connect webhook)

   HOW MONEY MOVES (since 21 Dec 2026, after counsel's second review)
     PLUJ never holds, freezes, schedules or releases booking money. Each
     listing sets a down payment (0-100% of the price) and when the rest is
     due. The host is charged only when THEY approve a payment: the down
     payment to secure the date, and the rest when they choose to send it.
     Each is a "direct charge" on the vendor's own Stripe account, so the
     vendor is the seller, and Stripe pays it out to the vendor's bank on
     Stripe's own automatic schedule. PLUJ's fees (a host fee added to the
     host's price and a vendor fee taken from the vendor's payment, each with
     its own on/off switch and percentage in Admin -> Payments) come to PLUJ
     as Stripe "application fees". Stripe's card fee is charged to the
     vendor's account (card_fees_paid_by = 'vendor'). Vendor accounts are
     created with Stripe liable for their losses and the vendor paying
     Stripe's fees, so refunds, chargebacks and negative balances are between
     the host, the vendor and Stripe. Nothing is ever taken from PLUJ's own
     Stripe balance.

   Stripe is called through its REST API with fetch, so there is no SDK to
   keep in step. Money is in cents throughout. The database side is
   sql/2026-10-07-payments.sql and sql/2026-12-21-host-approved-payments.sql.

   Secrets (Supabase -> Edge Functions -> Secrets):
     STRIPE_SECRET_KEY   sk_test_... while testing, sk_live_... when live
   The webhook signing secret is saved in Vault by "Connect Stripe webhook"
   in Admin -> Payments; STRIPE_WEBHOOK_SECRET in the env overrides it. */

import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";

export const SITE = "https://www.pluj.us";
const STRIPE_API = "https://api.stripe.com/v1";
const STRIPE_VERSION = "2024-06-20";

// ── HTTP helpers ─────────────────────────────────────────────────────────────
/* Only the live site may call these functions from a browser (security item
   16, 15 Nov 2026; was "*"). pluj.us redirects to www.pluj.us, so every real
   page has this one origin. Stripe and the scheduler are not browsers and
   never look at these headers. */
export const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": SITE,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

/* A message that is safe and useful to show the person. */
export class PaymentsError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export class StripeError extends Error {
  status: number; code?: string; declineCode?: string; type?: string; raw: unknown;
  constructor(message: string, status: number, raw: any) {
    super(message);
    this.status = status;
    this.code = raw?.code; this.declineCode = raw?.decline_code; this.type = raw?.type;
    this.raw = raw;
  }
}

// ── Database (service role: bypasses RLS, so every caller is checked here) ──
let _admin: SupabaseClient | null = null;
export function db(): SupabaseClient {
  if (!_admin) {
    _admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return _admin;
}

export async function settings(): Promise<Record<string, string>> {
  const { data } = await db().from("platform_settings").select("key, value");
  const out: Record<string, string> = {};
  for (const r of data || []) out[r.key] = r.value;
  return out;
}

export async function notify(userId: string, type: string, title: string, body: string, bookingId?: string) {
  const { error } = await db().from("notifications").insert({
    user_id: userId, type, title, body, request_id: bookingId || null,
  });
  if (error) console.warn("[payments] notify failed", error.message);
}

export async function email(to: string | null | undefined, subject: string, html: string, kind: string, ref: string) {
  if (!to || !to.includes("@")) return;
  const { error } = await db().rpc("queue_email", { p_to: to, p_subject: subject, p_html: html, p_kind: kind, p_ref: ref });
  if (error) console.warn("[payments] email failed", error.message);
}

export function esc(s: unknown): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function money(cents: number): string {
  return "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/* The same simple layout as the database emails. */
export function emailHtml(badge: string, badgeBg: string, badgeFg: string, headline: string, message: string,
                          buttonText = "Open PLUJ", buttonUrl = SITE): string {
  return '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:540px;margin:0 auto;padding:24px">'
    + `<div style="display:inline-block;padding:5px 12px;border-radius:99px;font-size:12px;font-weight:700;background:${badgeBg};color:${badgeFg}">${esc(badge)}</div>`
    + `<h2 style="margin:12px 0 6px;font-size:20px;color:#111">${esc(headline)}</h2>`
    + `<p style="margin:0 0 18px;color:#555;font-size:14px;line-height:1.6">${esc(message)}</p>`
    + `<p style="margin:0"><a href="${esc(buttonUrl)}" style="display:inline-block;padding:12px 22px;border-radius:999px;background:#FF5C28;color:#fff;font-weight:700;font-size:14px;text-decoration:none">${esc(buttonText)}</a></p>`
    + '<p style="margin:22px 0 0;color:#999;font-size:12px">Sent by PLUJ · pluj.us</p></div>';
}

export async function adminContacts(): Promise<{ user_id: string; email: string | null }[]> {
  const { data: admins } = await db().from("admin_users").select("user_id");
  const ids = (admins || []).map((a: any) => a.user_id);
  if (!ids.length) return [];
  const { data: profs } = await db().from("profiles").select("id, email").in("id", ids);
  return ids.map((id: string) => ({ user_id: id, email: (profs || []).find((p: any) => p.id === id)?.email || null }));
}

export async function tellAdmins(type: string, title: string, body: string, bookingId?: string, emailSubject?: string) {
  for (const a of await adminContacts()) {
    await notify(a.user_id, type, title, body, bookingId);
    if (emailSubject) {
      await email(a.email, emailSubject, emailHtml("Payments", "#FEF2F2", "#B91C1C", title, body, "Open Admin → Payments"),
                  type, bookingId || "");
    }
  }
}

// ── Stripe REST ──────────────────────────────────────────────────────────────
export function stripeKey(): string | null {
  const k = (Deno.env.get("STRIPE_SECRET_KEY") || "").trim();
  return /^(sk|rk)_(test|live)_/.test(k) ? k : null;
}
export function stripeMode(): "test" | "live" | null {
  const k = stripeKey();
  return k ? (k.includes("_live_") ? "live" : "test") : null;
}

/* Stripe's form encoding: a[b]=1, a[0]=x … */
function encode(params: Record<string, unknown>, prefix = ""): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item !== null && typeof item === "object") out.push(...encode(item as Record<string, unknown>, `${key}[${i}]`));
        else out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`);
      });
    } else if (typeof v === "object") {
      out.push(...encode(v as Record<string, unknown>, key));
    } else {
      out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return out;
}

/* account: a vendor's Stripe account id, to act on that account (direct
   charges, their customers, their refunds). */
export async function stripe(method: "GET" | "POST" | "DELETE", path: string,
                             params: Record<string, unknown> = {}, idempotencyKey?: string,
                             account?: string | null): Promise<any> {
  const key = stripeKey();
  if (!key) throw new PaymentsError("Stripe isn't connected to PLUJ yet. An admin needs to add the Stripe key.", 503);
  const qs = encode(params).join("&");
  const url = STRIPE_API + path + (method === "GET" && qs ? `?${qs}` : "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    "Stripe-Version": STRIPE_VERSION,
  };
  if (method !== "GET") headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  if (account) headers["Stripe-Account"] = account;
  const res = await fetch(url, { method, headers, body: method === "GET" ? undefined : qs });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = body?.error || {};
    throw new StripeError(e.message || `Stripe error ${res.status}`, res.status, e);
  }
  return body;
}

/* Stripe-Signature: t=…,v1=… — HMAC-SHA256 of "t.payload". */
export async function verifyStripeSignature(payload: string, header: string | null, secret: string,
                                            toleranceSec = 300): Promise<boolean> {
  if (!header || !secret) return false;
  let t = ""; const v1: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=");
    if (k === "t") t = v; else if (k === "v1" && v) v1.push(v);
  }
  if (!t || !v1.length) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(t)) > toleranceSec) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${payload}`)));
  const hex = Array.from(sig).map(b => b.toString(16).padStart(2, "0")).join("");
  return v1.some(candidate => {
    if (candidate.length !== hex.length) return false;
    let diff = 0;
    for (let i = 0; i < hex.length; i++) diff |= candidate.charCodeAt(i) ^ hex.charCodeAt(i);
    return diff === 0;
  });
}

// ── Payment bookkeeping ──────────────────────────────────────────────────────
export const KIND_LABEL: Record<string, string> = {
  deposit: "Down payment", balance: "Remaining payment",
  retainer: "First part", event_day: "Second part", final: "Final part",   // before 21 Dec 2026
};

/* Everything the host is charged for one part. */
export function chargedCents(p: any): number {
  return p.amount_cents + (p.host_fee_cents || 0) + (p.host_service_fee_cents || 0);
}

/* What the vendor received for one part: what was charged for it, less
   Stripe's fee and PLUJ's fees on it, less anything refunded or disputed. */
export function netCents(p: any): number {
  return Math.max(0, chargedCents(p) - (p.stripe_fee_cents || 0) - (p.platform_fee_cents || 0)
                     - (p.refunded_cents || 0) - (p.disputed_cents || 0));
}

/* The host's payment of ONE part succeeded on the vendor's account: mark that
   part paid, with Stripe's fee and PLUJ's fee on it. Safe to call more than
   once (the webhook, the return page and the scheduler can all see it). */
export async function markPaymentPaid(paymentId: string, paymentIntentId: string, account: string) {
  const pi = await stripe("GET", `/payment_intents/${paymentIntentId}`,
                          { expand: ["latest_charge.balance_transaction"] }, undefined, account);
  if (pi.status !== "succeeded") return pi;

  const { data: row } = await db().from("booking_payments").select("*").eq("id", paymentId).maybeSingle();
  const bookingId = row?.booking_id || pi.metadata?.booking_id || "?";
  /* 15 Nov 2026 security review: a correctly signed event is not enough on
     its own. The money has to have landed on THIS booking's vendor account,
     for THIS part, in full. Anything else is recorded for the admins and
     nothing is marked paid. */
  const { data: planRow } = await db().from("booking_payment_plans")
    .select("vendor_id, currency, stripe_account_id").eq("booking_id", bookingId).maybeSingle();
  const { data: vendorRow } = planRow
    ? await db().from("vendor_profiles").select("stripe_account_id").eq("id", planRow.vendor_id).maybeSingle()
    : { data: null };
  const expectedAccount = planRow?.stripe_account_id || vendorRow?.stripe_account_id || null;
  const refuse = async (why: string) => {
    await tellAdmins("payment_problem", "⚠️ A payment did not match its booking",
      `Stripe reported payment ${pi.id} for booking ${bookingId}, but ${why}. Nothing was marked paid. Check it in Stripe and Admin → Payments.`,
      bookingId);
    return pi;
  };
  if (!row) return refuse("PLUJ has no such payment on the booking");
  if (row.status === "paid") return pi;
  if (!planRow) return refuse("the booking has no payments set up");
  if (!expectedAccount || expectedAccount !== account) return refuse("it arrived on a different Stripe account than the vendor's");
  if (pi.metadata?.booking_id && pi.metadata.booking_id !== bookingId) return refuse("Stripe has it recorded against another booking");
  if (pi.metadata?.payment_id && pi.metadata.payment_id !== paymentId) return refuse("Stripe has it recorded against another payment");
  if (planRow.currency && pi.currency && String(pi.currency).toLowerCase() !== String(planRow.currency).toLowerCase()) {
    return refuse(`it was in ${pi.currency}, not ${planRow.currency}`);
  }
  if ((pi.amount_received || 0) < chargedCents(row)) {
    return refuse(`Stripe received ${money(pi.amount_received || 0)} and the payment is ${money(chargedCents(row))}`);
  }

  const charge = pi.latest_charge || {};
  const details: any[] = charge.balance_transaction?.fee_details || [];
  const stripeFee = details.filter((d: any) => d.type === "stripe_fee").reduce((n: number, d: any) => n + (d.amount || 0), 0);
  const paidAt = new Date((charge.created || pi.created) * 1000).toISOString();
  await db().from("booking_payments").update({
    status: "paid", paid_at: paidAt, stripe_payment_intent_id: pi.id, stripe_charge_id: charge.id || null,
    stripe_account_id: account, stripe_fee_cents: stripeFee, platform_fee_cents: pi.application_fee_amount || 0,
    last_error: null, next_attempt_at: null, updated_at: new Date().toISOString(),
  }).eq("id", paymentId).neq("status", "paid");

  const { data: rows } = await db().from("booking_payments").select("status").eq("booking_id", bookingId);
  const allPaid = (rows || []).every((r: any) => r.status === "paid" || r.status === "cancelled");
  await db().from("booking_requests").update({ payment_status: allPaid ? "paid_in_full" : "deposit_paid",
    ...(allPaid ? { paid_at: new Date().toISOString() } : {}) }).eq("id", bookingId);
  if (allPaid) {
    await db().from("booking_payment_plans").update({ status: "paid", updated_at: new Date().toISOString() })
      .eq("booking_id", bookingId).eq("status", "active");
  }

  const { data: plan } = await db().from("booking_payment_plans").select("*").eq("booking_id", bookingId).single();
  const { data: booking } = await db().from("booking_requests").select("id, service_name, event_date").eq("id", bookingId).single();
  if (plan) {
    const svc = booking?.service_name || "your booking";
    const what = row.kind === "deposit" ? "the down payment" : "the remaining payment";
    await notify(plan.vendor_id, "payment_received", row.kind === "deposit" ? "✅ Down payment received" : "✅ Payment received",
      `The host sent ${what}, ${money(row.amount_cents)}, for ${svc} on ${booking?.event_date || "the event date"}. `
      + "It is in your Stripe account now, less Stripe's fee and any PLUJ fee, and Stripe pays it out to your bank on its usual schedule.",
      bookingId);
    await notify(plan.host_id, "payment_received", row.kind === "deposit" ? "✅ Down payment sent — your date is secured" : "✅ Payment sent",
      `You sent ${money(chargedCents(row))} to the vendor for ${svc}. It went through Stripe straight to the vendor's own Stripe account; PLUJ never holds it.`
      + (allPaid ? " Nothing more is due on this booking." : " You send the remaining payment only when you approve it."),
      bookingId);
  }
  return pi;
}

/* PLUJ's service fees (21 Dec 2026): two switches and two percentages in
   platform_settings, set in Admin -> Payments. The host fee is added to the
   host's price (inside the one price they see); the vendor fee is taken from
   the vendor's payment. Both are collected as Stripe application fees, which
   Stripe doesn't return on refunds unless asked to. */
function pctSetting(s: Record<string, string>, on: string, pct: string): number {
  if (String(s[on]) !== "true") return 0;
  const n = Number(s[pct]);
  return Number.isFinite(n) && n > 0 && n <= 30 ? n : 0;
}
export function vendorFeePercent(s: Record<string, string>): number {
  return pctSetting(s, "vendor_fee_on", "vendor_fee_percent");
}
export function hostFeePercent(s: Record<string, string>): number {
  return pctSetting(s, "host_fee_on", "host_fee_percent");
}

/* Right before the host pays one part: work out (and save) the host's fee on
   it, and PLUJ's application fee, at the rates recorded on the booking when
   it was confirmed (Terms, "Fees": later changes don't touch it). One price:
   the host's fee is worked out on the booking's whole base, the same way the
   site shows it (allIn in PlujMarketplace.jsx), and shared across the parts,
   so the parts add up to the displayed price to the cent. */
export async function prepareCharge(row: any, allRows: any[], plan: any): Promise<{ total: number; appFee: number; base: number; hostFees: number; service: number }> {
  const s = await settings();
  const hostPct = plan && plan.host_fee_pct != null ? Number(plan.host_fee_pct) : hostFeePercent(s);
  const vendorPct = plan && plan.vendor_fee_pct != null ? Number(plan.vendor_fee_pct) : vendorFeePercent(s);
  const live = allRows.filter((r: any) => r.status !== "cancelled");
  const baseSum = live.reduce((n: number, r: any) => n + r.amount_cents, 0);
  const svcTotal = Math.round(baseSum * hostPct / 100);
  const others = live.filter((r: any) => r.id !== row.id);
  const isLast = others.every((r: any) => r.status === "paid");
  const svc = isLast
    ? Math.max(0, svcTotal - others.reduce((n: number, r: any) => n + (r.host_service_fee_cents || 0), 0))
    : Math.round(svcTotal * row.amount_cents / (baseSum || 1));
  if (svc !== (row.host_service_fee_cents || 0)) {
    await db().from("booking_payments").update({ host_service_fee_cents: svc }).eq("id", row.id);
    row.host_service_fee_cents = svc;
  }
  const appFee = svc + Math.round(row.amount_cents * vendorPct / 100);
  return { total: chargedCents(row), appFee, base: row.amount_cents, hostFees: row.host_fee_cents || 0, service: svc };
}

/* Bring a vendor's Stripe flags up to date (from Stripe, or from an
   account.updated event). */
export async function saveVendorAccountFlags(vendorId: string, acct: any) {
  const flags = {
    stripe_details_submitted: !!acct.details_submitted,
    stripe_charges_enabled:   !!acct.charges_enabled,
    stripe_transfers_enabled: !!acct.charges_enabled,
    stripe_payouts_enabled:   !!acct.payouts_enabled,
    stripe_payouts_locked:    acct.settings?.payouts?.schedule?.interval === "manual",
    stripe_updated_at: new Date().toISOString(),
  };
  await db().from("vendor_profiles").update(flags).eq("id", vendorId);
  return { details_submitted: flags.stripe_details_submitted, charges_enabled: flags.stripe_charges_enabled,
           payouts_enabled: flags.stripe_payouts_enabled };
}

/* Stripe pays vendors out on its own automatic schedule. An account that
   still has the manual schedule PLUJ used before 21 Dec 2026 is switched
   back to Stripe's daily automatic payouts. */
export async function refreshVendorAccount(vendorId: string, accountId: string) {
  let acct = await stripe("GET", `/accounts/${accountId}`);
  if (acct.settings?.payouts?.schedule?.interval === "manual") {
    try { acct = await stripe("POST", `/accounts/${accountId}`, { settings: { payouts: { schedule: { interval: "daily" } } } }); }
    catch (e) { console.warn("[payments] could not turn automatic payouts back on", (e as Error).message); }
  }
  return saveVendorAccountFlags(vendorId, acct);
}

/* The vendor's Stripe account, and whether it can take card payments. */
export async function vendorAccount(vendorId: string): Promise<{ id: string | null; ready: boolean; name: string }> {
  const { data: vp } = await db().from("vendor_profiles")
    .select("stripe_account_id, stripe_charges_enabled, business_name, biz_legal").eq("id", vendorId).single();
  let ready = !!vp?.stripe_charges_enabled;
  if (vp?.stripe_account_id && !ready) {
    try { const f = await refreshVendorAccount(vendorId, vp.stripe_account_id); ready = f.charges_enabled; }
    catch { /* keep false */ }
  }
  return { id: vp?.stripe_account_id || null, ready, name: vp?.business_name || vp?.biz_legal || "your vendor" };
}

/* Refund what the cancellation rules say, from the vendor's Stripe account,
   for what the host actually paid. When the vendor (or PLUJ) cancelled, the
   host gets back everything they paid, PLUJ's fees included. When the HOST
   cancelled, the booking's policy says what share of the price they get
   back: the vendor keeps the rest of the price out of what was paid, and the
   card fee and PLUJ's fees on what was paid are not refunded. Payments the
   host had not made are never charged. Called by the scheduler for plans
   with refund_state = 'pending'. */
export async function runPendingRefund(plan: any) {
  const { data: pays } = await db().from("booking_payments").select("*")
    .eq("booking_id", plan.booking_id).eq("status", "paid").order("due_at", { ascending: false });
  const rows = pays || [];
  const left = (p: any) => chargedCents(p) - (p.refunded_cents || 0);
  let want: number;
  if (!plan.refund_less_fees) {
    want = rows.reduce((n: number, p: any) => n + left(p), 0);
  } else {
    const keep = Math.round((plan.total_cents || 0) * (100 - Number(plan.refund_percent || 0)) / 100);
    const net = rows.reduce((n: number, p: any) => n + left(p) - (p.stripe_fee_cents || 0) - (p.platform_fee_cents || 0), 0);
    want = Math.max(0, Math.min(net - keep, rows.reduce((n: number, p: any) => n + left(p), 0)));
  }
  let total = 0;
  try {
    for (const p of rows) {
      if (want <= 0) break;
      const take = Math.min(want, left(p));
      if (take <= 0 || !p.stripe_payment_intent_id || !p.stripe_account_id) continue;
      await stripe("POST", "/refunds", { payment_intent: p.stripe_payment_intent_id, amount: take,
        ...(plan.refund_less_fees ? {} : { refund_application_fee: true }),
        metadata: { booking_id: plan.booking_id, payment_id: p.id, reason: "cancellation" } },
        `pluj-refund-${p.id}-${take}`, p.stripe_account_id);
      await db().from("booking_payments").update({ refunded_cents: (p.refunded_cents || 0) + take,
        updated_at: new Date().toISOString() }).eq("id", p.id);
      want -= take; total += take;
    }
    await db().from("booking_payment_plans").update({ refund_state: "done", last_error: null,
      updated_at: new Date().toISOString() }).eq("booking_id", plan.booking_id);
    if (total > 0) {
      await db().from("booking_requests").update({ payment_status: "refunded" }).eq("id", plan.booking_id);
      await notify(plan.host_id, "payment_refunded", "↩️ Refund on its way",
        `${money(total)} was refunded to your card for your cancelled booking. Banks usually show it within 5–10 business days.`,
        plan.booking_id);
      await notify(plan.vendor_id, "payment_refunded", "↩️ Refund sent to the host",
        `${money(total)} was refunded to the host from your Stripe account for the cancelled booking, under its cancellation policy.`,
        plan.booking_id);
    }
  } catch (e) {
    await db().from("booking_payment_plans").update({ refund_state: "failed", last_error: (e as Error).message,
      updated_at: new Date().toISOString() }).eq("booking_id", plan.booking_id);
    await tellAdmins("payment_problem", "⚠️ A refund failed",
      `The cancellation refund for booking ${plan.booking_id} failed: ${(e as Error).message}. `
      + "It comes from the vendor's Stripe account; retry from Admin → Payments, or ask the vendor to refund it in their Stripe dashboard.",
      plan.booking_id, "A PLUJ refund failed");
  }
  return total;
}

/* A reminder to the host when the rest of a booking is coming due (3 days
   before its due date, or straight away if it is closer), once. PLUJ only
   reminds; the host decides when to send it. */
export async function remindDue(): Promise<number> {
  const soon = new Date(Date.now() + 3 * 86400000).toISOString();
  const { data: due } = await db().from("booking_payments")
    .select("id, booking_id, amount_cents, host_fee_cents, host_service_fee_cents, due_at, kind")
    .eq("kind", "balance").eq("status", "scheduled").is("reminded_at", null).lte("due_at", soon).limit(100);
  let n = 0;
  for (const p of due || []) {
    const { data: plan } = await db().from("booking_payment_plans").select("host_id, status").eq("booking_id", p.booking_id).maybeSingle();
    await db().from("booking_payments").update({ reminded_at: new Date().toISOString() }).eq("id", p.id);
    if (!plan || plan.status === "cancelled") continue;
    const { data: b } = await db().from("booking_requests").select("service_name, balance_due").eq("id", p.booking_id).maybeSingle();
    const when = b?.balance_due === "after_event" ? "after the event" : "by " + new Date(p.due_at)
      .toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", year: "numeric" });
    await notify(plan.host_id, "payment_due", "💳 Your remaining payment is coming due",
      `The remaining payment for ${b?.service_name || "your booking"}, ${money(chargedCents(p))}, is due ${when} under the vendor's terms. `
      + "Send it from My Requests when you approve it; it goes through Stripe straight to the vendor.", p.booking_id);
    n++;
  }
  return n;
}
