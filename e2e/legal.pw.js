/* Counsel's corrections (20 Dec 2026): what a person sees on the legal pages,
   the PDFs they can keep, and the screen that asks an existing account to
   accept the new version. */
import { test, expect } from "playwright/test";
import { readFileSync } from "node:fs";
import { mockBackend, spanish, settle, listings, VERIFIED } from "./mock.js";

const openFooter = async (page, label) => {
  await page.locator("footer button", { hasText: label }).first().click();
};

async function pdfFrom(page, buttonName) {
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: buttonName }).first().click(),
  ]);
  const path = await dl.path();
  return { name: dl.suggestedFilename(), text: readFileSync(path).toString("latin1") };
}

test("Terms: counsel's wording, the key sections in bold boxes, and a PDF in English and Spanish", async ({ page }) => {
  await mockBackend(page);
  await page.goto("/");
  await openFooter(page, /^Terms$/);
  const modal = page.locator(".modal-overlay").last();
  await expect(modal.getByRole("heading", { name: "Limitation of liability and Liquidated Damages" })).toBeVisible();
  await expect(modal).toContainText("a Texas limited liability company with its principal place of business in Houston, Texas");
  await expect(modal).toContainText("(\"Stripe\" or the \"Payment Processor\")");
  await expect(modal).toContainText("The mandatory venue for Arbitration is in Harris County, Texas.");
  await expect(modal).toContainText("within two years after it arises");
  await expect(modal).toContainText("PLUJ may also, at no extra cost and at its discretion, send you a list of vendors");
  await expect(modal).not.toContainText("within one business day");
  await expect(modal).not.toContainText("If you are a California resident");
  /* Conspicuous: risks, release, no warranty, liability, both indemnities, host checks. */
  await expect(modal.locator(".legal-strong")).toHaveCount(7);

  const en = await pdfFrom(page, /^Download PDF$/);
  expect(en.name).toMatch(/^PLUJ-Terms-of-Service.*\.pdf$/);
  expect(en.text.startsWith("%PDF-1.4")).toBe(true);
  expect(en.text).toContain("startxref");
  expect(en.text).toContain("(LIMITATION OF LIABILITY AND LIQUIDATED DAMAGES)");

  const es = await pdfFrom(page, /PDF in Spanish/);
  expect(es.name).toMatch(/^PLUJ-Terminos-de-servicio.*\.pdf$/);
  /* Windows-1252 in the PDF: ó = \363, í = \355, Ó = \323. */
  expect(es.text).toContain("Traducci\\363n de cortes\\355a");
  expect(es.text).toContain("LIMITACI\\323N DE RESPONSABILIDAD");
});

test("Cancellations: four set policies, windows that don't overlap, no late-cancellation fee (EN and ES)", async ({ page }) => {
  await mockBackend(page);
  await page.goto("/");
  await openFooter(page, /Cancellations/);
  const modal = page.locator(".modal-overlay").last();
  await expect(modal).toContainText("Each listing has a cancellation policy chosen by the vendor");
  await expect(modal).toContainText("Standard: 100% if cancelled more than 7 days before; 70% if cancelled more than 5 days and up to 7 days before");
  await expect(modal).toContainText("Strict: 50% if cancelled more than 30 days before; nothing if cancelled 30 days or less before.");
  await expect(modal).toContainText("Non-refundable: nothing once the booking is confirmed.");
  await expect(modal).toContainText("PLUJ never holds, delays, freezes or releases your money");
  await expect(modal).toContainText("You are charged only when you approve a payment in My Requests");
  await expect(modal).not.toContainText("frozen");
  await expect(modal).not.toContainText("late-cancellation fee");

  const es = await page.context().newPage();
  await spanish(es);
  await mockBackend(es);
  await es.goto("/");
  await openFooter(es, /Cancelaciones/);
  const m2 = es.locator(".modal-overlay").last();
  await expect(m2).toContainText("Estándar: 100% si cancelas más de 7 días antes");
  await expect(m2).toContainText("No reembolsable: nada una vez que la reserva está confirmada.");
  await expect(m2).not.toContainText("cancelación tardía");
  await expect(m2).not.toContainText("refunded");
});

test("Privacy: attempts to comply with Texas law without being bound by it (EN and ES)", async ({ page }) => {
  await mockBackend(page);
  await page.goto("/");
  await openFooter(page, /^Privacy$/);
  const modal = page.locator(".modal-overlay").last();
  await expect(modal).toContainText("PLUJ is not subject to the Act and does not agree to be bound by it");
  await expect(modal).toContainText("we will unsubscribe your address from receiving further emails");
  await expect(modal).not.toContainText("California law");

  const es = await page.context().newPage();
  await spanish(es);
  await mockBackend(es);
  await es.goto("/");
  await openFooter(es, /^Privacidad$/);
  const m2 = es.locator(".modal-overlay").last();
  await expect(m2).toContainText("PLUJ no está sujeta a la Ley y no acepta quedar obligada por ella");
  await expect(m2).not.toContainText("We do not");
});

/* ── Accepting a new version ─────────────────────────────────────────── */
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (sub) => `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, role: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

async function signedInOnOldTerms(page) {
  const token = jwt("u1");
  const rpc = [];
  await mockBackend(page);
  await page.route("**/rest/v1/**", (route) => {
    const url = route.request().url();
    if (url.includes("/platform_settings")) {
      return route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify([{ key: "terms_version", value: "2026-12-20" }, { key: "contact_email", value: "info@pluj.us" }]) });
    }
    if (url.includes("/rpc/accept_current_terms")) {
      rpc.push(route.request().postDataJSON());
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify("2026-12-20") });
    }
    if (url.includes("/profiles") && (route.request().headers()["authorization"] || "").includes(token)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        id: "u1", role: "user", status: "active", full_name: "Ana Host", display_name: "Ana",
        created_at: "2026-10-01T00:00:00Z", terms_version: "2026-10-31" }) });
    }
    return route.fallback();
  });
  await page.route("**/auth/v1/user**", (route) => route.fulfill({ status: 200, contentType: "application/json",
    body: JSON.stringify({ id: "u1", email: "ana@example.com" }) }));
  await page.addInitScript((t) => {
    try { localStorage.setItem("pluj_session", JSON.stringify({ access_token: t, refresh_token: "r1", user: { id: "u1" } })); }
    catch { /* private mode */ }
  }, token);
  return rpc;
}

test("an account on an older version must accept the new terms, with both boxes, before using PLUJ", async ({ page }) => {
  const rpc = await signedInOnOldTerms(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "We've updated PLUJ's terms" })).toBeVisible();
  await expect(page.getByText("What changed")).toBeVisible();
  /* Nothing else is reachable meanwhile. */
  await expect(page.locator(".home-hero")).toHaveCount(0);

  const accept = page.getByRole("button", { name: "Accept and continue" });
  await accept.click();
  await expect(page.getByText("Scroll to the end of the terms above to accept.").first()).toBeVisible();
  const box = page.locator('[role="document"]');
  await expect(box).toContainText("If you cancel a confirmed booking");
  await box.evaluate((el) => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll")); });
  await accept.click();
  await expect(page.getByText("Please tick both boxes to continue.")).toBeVisible();
  /* Click the box's title: the links inside the box open the full pages. */
  await page.getByText("I accept PLUJ's updated terms", { exact: true }).click();
  await page.getByText("I accept the Cancellations and refunds policy", { exact: true }).click();
  await accept.click();
  await expect.poll(() => rpc.length).toBe(1);
  expect(rpc[0]).toEqual({ p_version: "2026-12-20", p_cancellations: true });
  await expect(page.getByRole("heading", { name: "We've updated PLUJ's terms" })).toHaveCount(0);
});

test("the new-terms screen is in Spanish for a Spanish speaker", async ({ page }) => {
  await spanish(page);
  await signedInOnOldTerms(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Actualizamos los términos de PLUJ" })).toBeVisible();
  await settle(page, 600);
  const screen = page.locator('[role="dialog"]');
  await expect(screen).toContainText("Qué cambió");
  await expect(screen).toContainText("Aceptar y continuar");
  for (const en of ["What changed", "Accept and continue", "Keep a copy", "I accept", "Payment Processor"]) {
    await expect(screen).not.toContainText(en);
  }
});

test("a listing shows its cancellation policy before booking (EN and ES)", async ({ page }) => {
  const services = listings(1, VERIFIED, { cancel_policy: "strict", deposit_percent: 40, balance_due: "days_before", balance_due_days: 10 });
  await mockBackend(page, { services });
  await page.goto("/vendor/svc_aaaaaaaa-0000-0000-0000-000000000000");
  await expect(page.getByText("Cancellation policy: Strict").first()).toBeVisible();
  await expect(page.getByText("50% back more than 30 days before the event; nothing within 30 days.").first()).toBeVisible();
  /* 21 Dec 2026: the vendor's payment terms are shown before booking too. */
  await expect(page.getByText("40% down payment to secure your date; the remaining payment is due 10 days before the event.").first()).toBeVisible();

  const es = await page.context().newPage();
  await spanish(es);
  await mockBackend(es, { services });
  await es.goto("/vendor/svc_aaaaaaaa-0000-0000-0000-000000000000");
  await expect(es.getByText(/Política de cancelación:\s*Estricta/).first()).toBeVisible();
  await expect(es.getByText("Recibes el 50% más de 30 días antes del evento; nada dentro de los 30 días previos.").first()).toBeVisible();
  await expect(es.getByText("Anticipo del 40% para asegurar tu fecha; el pago restante vence 10 días antes del evento.").first()).toBeVisible();
});

/* Counsel, 21 Dec 2026: act on credible complaints and make the action
   visible to hosts before they book. */
test("a PLUJ staff notice on a vendor shows on the listing before booking", async ({ page }) => {
  const noticed = { ...VERIFIED, public_notice: "PLUJ is reviewing a complaint about this vendor." };
  const services = listings(1, noticed);
  await mockBackend(page, { services, vendors: [noticed] });
  await page.goto("/vendor/svc_aaaaaaaa-0000-0000-0000-000000000000");
  await expect(page.getByText("Notice from PLUJ").first()).toBeVisible();
  await expect(page.getByText("PLUJ is reviewing a complaint about this vendor.").first()).toBeVisible();
});

/* Counsel's second review (21 Dec 2026): pre-suit notice only for claims
   against PLUJ, his arbitration wording, and nothing about PLUJ holding,
   freezing or releasing money. */
test("Terms: counsel's 21 Dec wording, and PLUJ never holds or releases money (EN and ES)", async ({ page }) => {
  await mockBackend(page);
  await page.goto("/");
  await openFooter(page, /^Terms$/);
  const modal = page.locator(".modal-overlay").last();
  await expect(modal).toContainText("Before starting arbitration or any legal proceeding against PLUJ, you agree to contact us at info@pluj.us");
  await expect(modal).toContainText("you do not need to contact PLUJ before bringing a claim against another user");
  /* 22 Dec 2026: PLUJ works like a directory; the deal is only between host
     and vendor, who each report problems and review each other; that is not
     a condition for a claim, and PLUJ isn't responsible for helping. */
  await expect(modal).toContainText("PLUJ works like a directory for events");
  await expect(modal).toContainText("the other is responsible for telling PLUJ what happened");
  await expect(modal).toContainText("PLUJ may help at its discretion, but PLUJ is not responsible for helping");
  await expect(modal).toContainText("Telling PLUJ is not a condition for bringing a claim against the other user");
  await expect(modal).toContainText("Booking and payment tools for hosts");
  await expect(modal).not.toContainText("commitments to hosts");
  await expect(modal).not.toContainText("PLUJ will work to");
  await expect(modal).not.toContainText("PLUJ reviews every report");
  await expect(modal).toContainText("they are handled under the terms of this section.");
  await expect(modal).toContainText("you may choose to bring it in court according to applicable law.");
  await expect(modal).toContainText("claims for injunctive relief and sexual assault and/or sexual harassment claims");
  await expect(modal).toContainText("Vendors listed on our Marketplace authorize PLUJ to process those refunds on their behalf; each refund is the vendor's, not PLUJ's.");
  await expect(modal).toContainText("PLUJ does not receive, hold, delay, freeze or release booking money");
  await expect(modal).not.toContainText("Payout schedule");
  await expect(modal).not.toContainText("is then frozen");
  await expect(modal).not.toContainText("Ending Forced Arbitration");

  const es = await page.context().newPage();
  await spanish(es);
  await mockBackend(es);
  await es.goto("/");
  await openFooter(es, /^Términos$/);
  const m2 = es.locator(".modal-overlay").last();
  await expect(m2).toContainText("Antes de iniciar un arbitraje o cualquier procedimiento legal contra PLUJ");
  await expect(m2).toContainText("Cuándo se hacen los pagos");
  await expect(m2).toContainText("PLUJ funciona como un directorio de eventos");
  await expect(m2).toContainText("el otro es responsable de avisarle a PLUJ lo que pasó");
  await expect(m2).toContainText("Avisarle a PLUJ no es una condición para presentar una reclamación contra el otro usuario");
  await expect(m2).not.toContainText("under the terms of this section");
});
