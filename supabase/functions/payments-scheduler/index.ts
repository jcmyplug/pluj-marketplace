/* PLUJ payments scheduler. Called by pg_cron every 10 minutes
   (cron job "payments-scheduler") with the x-cron-secret header, which must
   match the PAYMENTS_CRON_SECRET in Vault.

   Since 21 Dec 2026 PLUJ never holds, schedules or releases booking money:
   the host pays each part straight to the vendor when they approve it, and
   Stripe pays vendors out on its own schedule. Each run only:
     1. records payments whose webhook hasn't arrived
     2. carries out cancellation refunds (from the vendor's Stripe account)
     3. reminds hosts when the rest of a booking is coming due */

import {
  json, db, stripe, stripeKey, markPaymentPaid, runPendingRefund, remindDue,
} from "../_shared/payments.ts";

Deno.serve(async (req) => {
  const secret = req.headers.get("x-cron-secret") || "";
  const { data: ok } = await db().rpc("payments_cron_secret_ok", { p_secret: secret });
  if (ok !== true) return json({ error: "forbidden" }, 403);

  const report = { checkouts: 0, refunds: 0, reminders: 0, errors: [] as string[] };

  if (stripeKey()) {
    // 1. Checkout sessions the webhook hasn't confirmed yet (one per part)
    const { data: open } = await db().from("booking_payments").select("id, booking_id, stripe_checkout_session_id, stripe_account_id")
      .not("stripe_checkout_session_id", "is", null).in("status", ["scheduled", "failed"])
      .gte("updated_at", new Date(Date.now() - 2 * 86400000).toISOString()).limit(75);
    for (const p of open || []) {
      if (!p.stripe_account_id) continue;
      try {
        const cs = await stripe("GET", `/checkout/sessions/${p.stripe_checkout_session_id}`, {}, undefined, p.stripe_account_id);
        if (cs.payment_status === "paid" && cs.payment_intent) {
          await markPaymentPaid(p.id, typeof cs.payment_intent === "string" ? cs.payment_intent : cs.payment_intent.id, p.stripe_account_id);
          report.checkouts++;
        }
      } catch (e) { report.errors.push(`checkout ${p.booking_id}: ${(e as Error).message}`); }
    }

    // 2. Cancellation refunds
    const { data: refunds } = await db().from("booking_payment_plans").select("*").eq("refund_state", "pending").limit(25);
    for (const plan of refunds || []) {
      try { await runPendingRefund(plan); report.refunds++; }
      catch (e) { report.errors.push(`refund ${plan.booking_id}: ${(e as Error).message}`); }
    }
  }

  // 3. Reminders (no Stripe call)
  try { report.reminders = await remindDue(); }
  catch (e) { report.errors.push(`reminders: ${(e as Error).message}`); }

  if (report.errors.length) console.error("[payments-scheduler]", report.errors);
  return json(report);
});
