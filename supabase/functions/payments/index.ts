/* PLUJ payments: what signed-in people ask for.
   POST { action, ... } with the person's Supabase session token.

   Since 21 Dec 2026 the host is charged only when they approve a payment:
   the down payment to secure the date, then the rest when they choose to
   send it. Each is a direct charge on the vendor's own Stripe account, and
   Stripe pays it out to the vendor on its own schedule. PLUJ holds, freezes
   and releases nothing (see _shared/payments.ts).

   anyone    status
   host      pay { booking_id, payment_id, accept_terms }  → Stripe Checkout URL for that one part
             checkout_return { booking_id }     → records a finished Checkout
                                                  even if the webhook is late
   vendor    vendor_connect                     → Stripe onboarding URL
             vendor_refresh                     → account flags from Stripe
             vendor_dashboard                   → Stripe Dashboard URL
   admin     admin_refund   { booking_id, amount_cents?, note }
                                                → refund from the vendor's Stripe account, only on the
                                                  vendor's written instruction or to correct a payment error
             admin_close    { problem_id, note } → close a problem report
             admin_retry    { booking_id }      → retry a failed cancellation refund now
             admin_connect_webhook

   "Report a problem" is a database function (report_booking_problem). */

import {
  CORS, json, PaymentsError, StripeError, db, settings, stripe, stripeKey, stripeMode, notify, money, SITE,
  refreshVendorAccount, runPendingRefund, markPaymentPaid, prepareCharge, chargedCents,
  vendorAccount, KIND_LABEL,
} from "../_shared/payments.ts";

const ALLOWED_RETURN = /^https:\/\/(www\.pluj\.us|pluj\.us|pluj-marketplace(-[a-z0-9-]+)?\.vercel\.app)$/;

function returnBase(req: Request): string {
  const o = req.headers.get("origin") || "";
  return ALLOWED_RETURN.test(o) ? o : SITE;
}

async function whoIs(req: Request) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data, error } = await db().auth.getUser(token);
  if (error || !data?.user) throw new PaymentsError("Please sign in again.", 401);
  const uid = data.user.id;
  const { data: prof } = await db().from("profiles").select("id, role, email, full_name, display_name, stripe_customer_id").eq("id", uid).single();
  const { data: adm } = await db().from("admin_users").select("user_id").eq("user_id", uid).maybeSingle();
  return { uid, email: data.user.email || prof?.email || null, profile: prof, isAdmin: !!adm };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const me = await whoIs(req);
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");

    switch (action) {
      case "status": {
        const s = await settings();
        const { data: wh } = me.isAdmin ? await db().rpc("stripe_webhook_secret") : { data: null };
        return json({
          configured: !!stripeKey(), mode: stripeMode(),
          payments_enabled: s.payments_enabled === "true",
          webhook_connected: me.isAdmin ? !!wh : undefined,
        });
      }

      // ── Host pays one part, when they approve it ────────────────────────
      case "pay": {
        const bookingId = body.booking_id;
        const { data: plan } = await db().from("booking_payment_plans").select("*").eq("booking_id", bookingId).single();
        if (!plan || plan.host_id !== me.uid) throw new PaymentsError("Only the host of this booking can pay it.", 403);
        if (plan.status === "cancelled") throw new PaymentsError("This booking was cancelled.");
        if (body.accept_terms !== true) {
          throw new PaymentsError("Please tick the box to approve this payment before paying.");
        }
        const { data: all } = await db().from("booking_payments").select("*").eq("booking_id", bookingId).order("due_at");
        const rows = all || [];
        const deposit = rows.find((r: any) => r.kind === "deposit");
        const row = body.payment_id ? rows.find((r: any) => r.id === body.payment_id)
                                    : rows.find((r: any) => r.status === "scheduled" || r.status === "failed");
        if (!row) throw new PaymentsError("Nothing is due on this booking.");
        if (row.status === "paid") throw new PaymentsError("That payment is already made.");
        if (!["scheduled", "failed"].includes(row.status)) throw new PaymentsError("That payment can't be made now.");
        if (row.kind === "balance" && deposit && deposit.status !== "paid") {
          throw new PaymentsError("Send the down payment first.");
        }
        const { data: booking } = await db().from("booking_requests")
          .select("id, status, service_name, event_date, vendor_id").eq("id", bookingId).single();
        if (!booking || !["confirmed", "accepted", "approved", "completed"].includes(booking.status)) {
          throw new PaymentsError("The vendor needs to confirm this booking before you can pay.");
        }
        const acct = await vendorAccount(booking.vendor_id);
        if (!acct.id || !acct.ready) {
          await notify(booking.vendor_id, "payout_setup", "💳 Finish your Stripe setup so the host can pay",
            "A host is trying to pay you, but your Stripe account isn't ready to take payments through PLUJ yet. Open your dashboard and press Finish Stripe setup.",
            bookingId);
          throw new PaymentsError("The vendor's Stripe account isn't ready to take payments yet. We've told them; try again later.");
        }
        const vendorName = acct.name;
        const c = await prepareCharge(row, rows, plan);
        const now = new Date().toISOString();
        // The host's approval of this payment: evidence if they later dispute the charge.
        await db().from("booking_payment_plans").update({ host_accepted_at: now,
          host_accept_agent: (req.headers.get("user-agent") || "").slice(0, 300), updated_at: now }).eq("booking_id", bookingId);

        const base = returnBase(req);
        /* One price: the part and PLUJ's host fee are ONE line, the amount the
           host was shown. Spanish when the host browses in Spanish. */
        const es = String(body.lang || "") === "es";
        const part = row.kind === "deposit" ? (es ? "anticipo" : "down payment") : (es ? "pago restante" : "remaining payment");
        const lineItems: any[] = [{
          quantity: 1,
          price_data: {
            currency: plan.currency || "usd", unit_amount: c.base + c.service,
            product_data: es
              ? { name: `${booking.service_name || "Reserva"} con ${vendorName}: ${part}`,
                  description: `Evento el ${booking.event_date}. Un solo precio${c.service > 0 ? ", incluye la tarifa de servicio de PLUJ" : ""}. `
                    + "Va directo a la cuenta de Stripe del proveedor; PLUJ nunca lo guarda." }
              : { name: `${booking.service_name || "Booking"} with ${vendorName}: ${part}`,
                  description: `Event on ${booking.event_date}. One price${c.service > 0 ? ", includes PLUJ's service fee" : ""}. `
                    + "Goes straight to the vendor's own Stripe account; PLUJ never holds it." },
          },
        }];
        // Only when an admin has set card fees to be paid by hosts (off by default).
        if (c.hostFees > 0) {
          lineItems.push({ quantity: 1, price_data: { currency: plan.currency || "usd", unit_amount: c.hostFees,
            product_data: { name: es ? "Cargo por procesamiento de tarjeta" : "Card processing fee" } } });
        }
        const session = await stripe("POST", "/checkout/sessions", {
          mode: "payment", client_reference_id: bookingId, customer_email: me.email || undefined,
          locale: es ? "es" : "auto",
          payment_method_types: ["card"],
          line_items: lineItems,
          payment_intent_data: {
            application_fee_amount: c.appFee > 0 && c.appFee < c.total ? c.appFee : undefined,
            description: `PLUJ booking ${bookingId}: ${KIND_LABEL[row.kind] || row.kind}`,
            metadata: { booking_id: bookingId, payment_id: row.id, kind: row.kind, host_approved_at: now },
          },
          metadata: { booking_id: bookingId, payment_id: row.id, kind: row.kind },
          success_url: `${base}/?payment=success&booking=${encodeURIComponent(bookingId)}`,
          cancel_url: `${base}/?payment=cancelled&booking=${encodeURIComponent(bookingId)}`,
        }, `pluj-checkout-${row.id}-${now}`, acct.id);
        await db().from("booking_payments").update({ stripe_checkout_session_id: session.id, stripe_account_id: acct.id, updated_at: now })
          .eq("id", row.id);
        await db().from("booking_payment_plans").update({ stripe_account_id: acct.id }).eq("booking_id", bookingId).is("stripe_account_id", null);
        return json({ url: session.url });
      }

      case "checkout_return": {
        const { data: plan } = await db().from("booking_payment_plans").select("host_id").eq("booking_id", body.booking_id).single();
        if (!plan || plan.host_id !== me.uid) throw new PaymentsError("Booking not found.", 404);
        const { data: pays } = await db().from("booking_payments").select("id, status, stripe_checkout_session_id, stripe_account_id")
          .eq("booking_id", body.booking_id).not("stripe_checkout_session_id", "is", null).in("status", ["scheduled", "failed"]);
        let paid = 0;
        for (const p of pays || []) {
          if (!p.stripe_account_id) continue;
          const cs = await stripe("GET", `/checkout/sessions/${p.stripe_checkout_session_id}`, {}, undefined, p.stripe_account_id);
          if (cs.payment_status === "paid" && cs.payment_intent) {
            const pi = await markPaymentPaid(p.id, typeof cs.payment_intent === "string" ? cs.payment_intent : cs.payment_intent.id,
                                             p.stripe_account_id);
            if (pi?.status === "succeeded") paid++;
          }
        }
        return json({ ok: true, paid });
      }

      /* ── Vendor: their own Stripe account ─────────────────────────────
         Created so that Stripe, not PLUJ, is responsible for the account's
         losses (refunds and chargebacks it can't cover), and the vendor pays
         Stripe's fees. Stripe pays it out on its own automatic schedule;
         PLUJ never controls payouts (21 Dec 2026). */
      case "vendor_connect":
      case "vendor_refresh":
      case "vendor_dashboard": {
        const { data: vp } = await db().from("vendor_profiles")
          .select("id, business_name, biz_website, stripe_account_id").eq("id", me.uid).single();
        if (!vp) throw new PaymentsError("Only vendors can set up Stripe payments.", 403);
        let acct = vp.stripe_account_id;

        if (action === "vendor_refresh") {
          if (!acct) return json({ connected: false });
          return json({ connected: true, ...(await refreshVendorAccount(me.uid, acct)) });
        }
        if (action === "vendor_dashboard") {
          if (!acct) throw new PaymentsError("Set up payments with Stripe first.");
          return json({ url: "https://dashboard.stripe.com/" });
        }

        if (!acct) {
          const site = (vp.biz_website || "").trim();
          const a = await stripe("POST", "/accounts", {
            country: "US", email: me.email || undefined,
            controller: {
              losses: { payments: "stripe" },          // Stripe, not PLUJ, covers losses on this account
              fees: { payer: "account" },              // the vendor pays Stripe's fees
              requirement_collection: "stripe",
              stripe_dashboard: { type: "full" },      // the vendor handles refunds and disputes themselves
            },
            capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
            business_profile: {
              name: vp.business_name || undefined,
              url: /^https?:\/\//i.test(site) ? site : undefined,
              product_description: "Event services booked through PLUJ (pluj.us).",
            },
            metadata: { pluj_vendor_id: me.uid },
          }, `pluj-account-${me.uid}`);
          acct = a.id;
          await db().from("vendor_profiles").update({ stripe_account_id: acct, stripe_updated_at: new Date().toISOString() }).eq("id", me.uid);
        }
        const base = returnBase(req);
        const link = await stripe("POST", "/account_links", {
          account: acct, type: "account_onboarding",
          refresh_url: `${base}/?stripe=refresh`, return_url: `${base}/?stripe=return`,
        });
        return json({ url: link.url });
      }
    }

    // ── Admin ─────────────────────────────────────────────────────────────
    if (!action.startsWith("admin_")) throw new PaymentsError("Unknown action.");
    if (!me.isAdmin) throw new PaymentsError("Admins only.", 403);
    const now = new Date().toISOString();

    switch (action) {
      case "admin_refund": {
        /* Only on the vendor's written instruction, or to correct a payment
           error. PLUJ does not decide disputes between hosts and vendors. */
        if (!String(body.note || "").trim()) throw new PaymentsError("Say why (the vendor's instruction, or the payment error).");
        const { data: plan } = await db().from("booking_payment_plans").select("*").eq("booking_id", body.booking_id).single();
        if (!plan) throw new PaymentsError("No payments on this booking.");
        const { data: pays } = await db().from("booking_payments").select("*")
          .eq("booking_id", body.booking_id).eq("status", "paid").order("due_at", { ascending: false });
        const refundable = (pays || []).reduce((n: number, p: any) => n + chargedCents(p) - (p.refunded_cents || 0), 0);
        let left = body.amount_cents == null ? refundable : Math.min(Number(body.amount_cents), refundable);
        if (!(left > 0)) throw new PaymentsError("There is nothing left to refund.");
        let refunded = 0;
        for (const p of pays || []) {
          if (left <= 0) break;
          const charged = chargedCents(p) - (p.refunded_cents || 0);
          const take = Math.min(charged, left);
          if (take <= 0 || !p.stripe_payment_intent_id || !p.stripe_account_id) continue;
          await stripe("POST", "/refunds", { payment_intent: p.stripe_payment_intent_id, amount: take,
            metadata: { booking_id: body.booking_id, payment_id: p.id, reason: "admin refund" } },
            `pluj-adminrefund-${p.id}-${p.refunded_cents}-${take}`, p.stripe_account_id);
          await db().from("booking_payments").update({ refunded_cents: (p.refunded_cents || 0) + take, updated_at: now }).eq("id", p.id);
          left -= take; refunded += take;
        }
        if (refunded >= refundable) await db().from("booking_requests").update({ payment_status: "refunded" }).eq("id", body.booking_id);
        await notify(plan.host_id, "payment_refunded", "↩️ Refund on its way",
          `${money(refunded)} was refunded to your card for booking ${body.booking_id}. Banks usually show it within 5–10 business days.`
          + ` Note from PLUJ: ${body.note}`, body.booking_id);
        await notify(plan.vendor_id, "payment_refunded", "Refund issued to the host",
          `${money(refunded)} was refunded to the host from your Stripe account for booking ${body.booking_id}.`
          + ` Note from PLUJ: ${body.note}`, body.booking_id);
        return json({ ok: true, refunded_cents: refunded });
      }

      case "admin_close":
      case "admin_dismiss": {
        const { data: pr } = await db().from("booking_problems").update({ status: "closed",
          resolution_note: body.note || null, resolved_by: me.uid, resolved_at: now }).eq("id", body.problem_id).select().single();
        if (pr) {
          await notify(pr.reporter_id, "payment_problem", "Your report was reviewed",
            "PLUJ reviewed the problem you reported and closed it." + (body.note ? ` Note from PLUJ: ${body.note}` : ""), pr.booking_id);
        }
        return json({ ok: true });
      }

      case "admin_retry": {
        const { data: plan } = await db().from("booking_payment_plans").select("*").eq("booking_id", body.booking_id).single();
        if (!plan) throw new PaymentsError("No payments on this booking.");
        if (plan.refund_state !== "failed" && plan.refund_state !== "pending") throw new PaymentsError("No refund is waiting on this booking.");
        await db().from("booking_payment_plans").update({ refund_state: "pending" }).eq("booking_id", body.booking_id);
        const refunded = await runPendingRefund({ ...plan, refund_state: "pending" });
        return json({ ok: true, refunded_cents: refunded });
      }

      case "admin_connect_webhook": {
        const url = `${Deno.env.get("SUPABASE_URL")}/functions/v1/stripe-webhook`;
        const existing = await stripe("GET", "/webhook_endpoints", { limit: 100 });
        if ((existing.data || []).some((w: any) => w.url === url)) {
          const { data: secret } = await db().rpc("stripe_webhook_secret");
          if (secret) return json({ ok: true, already: true });
          throw new PaymentsError("A PLUJ webhook already exists in Stripe but its secret isn't saved here. "
            + "Delete it in Stripe → Developers → Webhooks, then press Connect again.");
        }
        // connect: true — the payments happen on vendors' accounts.
        const wh = await stripe("POST", "/webhook_endpoints", {
          url, description: "PLUJ payments (pluj.us)", connect: true,
          enabled_events: [
            "checkout.session.completed", "payment_intent.succeeded", "payment_intent.payment_failed",
            "charge.refunded", "charge.dispute.created", "charge.dispute.closed", "account.updated",
          ],
        });
        const { error } = await db().rpc("save_stripe_webhook_secret", { p_secret: wh.secret });
        if (error) throw new PaymentsError("Webhook created in Stripe but its secret couldn't be saved: " + error.message, 500);
        return json({ ok: true });
      }
    }
    throw new PaymentsError("Unknown action.");
  } catch (e) {
    if (e instanceof PaymentsError) return json({ error: e.message }, e.status);
    if (e instanceof StripeError) {
      /* Stripe's own wording stays in the function log; the browser gets a
         plain message (15 Nov 2026 security review: raw provider errors
         can describe accounts and internals to whoever is calling). */
      console.error("[payments] Stripe error", e.status, e.message);
      return json({ error: "The payment service could not complete this. Please try again in a minute, or write to info@pluj.us if it keeps happening." }, 502);
    }
    console.error("[payments] unexpected", e);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
});
