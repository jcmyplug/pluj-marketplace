/* ─── THINGS THAT MUST AGREE ACROSS FILES ───────────────────────────────────
   31 Oct 2026: the site sent three analytics events the database's check
   constraint had never listed, and every one was refused and lost without
   anyone noticing. These tests compare the two sides as text, so the next
   mismatch fails here instead of in production.
────────────────────────────────────────────────────────────────────────────── */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (p) => readFileSync(join(root, p), "utf8");

describe("analytics events", () => {
  it("every event the site sends is allowed by app_events_known_event", () => {
    const src = ["src/PlujMarketplace.jsx", ...readdirSync(join(root, "src/dashboards")).map((f) => "src/dashboards/" + f)]
      .map(read).join("\n");
    const sent = [...new Set([...src.matchAll(/track\("([a-z_]+)"/g)].map((m) => m[1]))].sort();
    /* The newest SQL file that (re)defines the constraint is the truth. */
    const files = readdirSync(join(root, "sql")).filter((f) => f.endsWith(".sql")).sort();
    let allowed = null;
    for (const f of files) {
      const m = [...read("sql/" + f).matchAll(/constraint app_events_known_event check \(event = any \(array\[([^\]]+)\]/g)].pop();
      if (m) allowed = [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
    }
    expect(allowed, "no SQL file defines app_events_known_event").not.toBeNull();
    expect(sent.filter((e) => !allowed.includes(e))).toEqual([]);
  });
});

describe("service icons", () => {
  it("every service (subcategory) has its own icon, and every icon exists", () => {
    const s = read("src/PlujMarketplace.jsx");
    const paths = s.slice(s.indexOf("const ICON_PATHS = {"), s.indexOf("export const CAT_ICON"));
    const icons = new Set([...paths.matchAll(/^ {2}([A-Za-z0-9]+):/gm)].map((m) => m[1]));
    const map = s.slice(s.indexOf("export const SUB_ICON = {"), s.indexOf("export function subIcon"));
    const pairs = [...map.matchAll(/"?([a-z0-9-]+)"?:"([A-Za-z0-9]+)"/g)].map((m) => [m[1], m[2]]);
    const subsSrc = s.slice(s.indexOf("const FOOD_SUBS"), s.indexOf("export const CAT_SUBS"));
    const subs = [...subsSrc.matchAll(/\{ id:"([a-z0-9-]+)", *l:"/g)].map((m) => m[1]);
    const mapped = new Set(pairs.map(([k]) => k));
    expect(subs.filter((id) => !mapped.has(id))).toEqual([]);
    expect(pairs.filter(([, v]) => !icons.has(v)).map(([k, v]) => `${k} -> ${v}`)).toEqual([]);
  });
});

describe("Spanish dictionary", () => {
  const dict = JSON.parse(read("src/i18n-es.json"));
  it("templates keep their placeholders", () => {
    const bad = Object.entries(dict.templates).filter(([en, es]) => {
      const a = new Set([...en.matchAll(/\{#?(\d+)\}/g)].map((m) => m[1]));
      const b = new Set([...es.matchAll(/\{(\d+)\}/g)].map((m) => m[1]));
      return a.size !== b.size || [...a].some((x) => !b.has(x));
    });
    expect(bad).toEqual([]);
  });
  it("no entry is empty or left in English", () => {
    const bad = Object.entries(dict.exact).filter(([en, es]) => !es.trim()
      || (en.length > 25 && es === en && !/PLUJ|Stripe|Instagram|@|http/.test(en)));
    expect(bad).toEqual([]);
  });
});

/* Counsel (Dec 2026): "all material terms ... in Spanish in the same manner
   they are provided in English", and the English and Spanish must match.
   Every paragraph and heading of the four legal pages, their plain-words
   summaries and the "What changed" list must have its Spanish, or the
   Spanish reader silently gets English (or nothing they can rely on). */
describe("legal pages in Spanish", () => {
  const src = read("src/PlujMarketplace.jsx");
  const dict = JSON.parse(read("src/i18n-es.json")).exact;
  const block = (start, end) => {
    const i = src.indexOf(start);
    expect(i, start).toBeGreaterThan(-1);
    return src.slice(i, src.indexOf(end, i));
  };
  const strings = (text) => [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`));
  const docs = ["Terms", "Privacy", "Cancellations and refunds", "Marketplace rules"];

  it("every heading and paragraph of the four legal pages has Spanish", () => {
    const info = block("const INFO_CONTENT = {", "\n};\n");
    const missing = [];
    for (const doc of docs) {
      expect(info.includes(`  "${doc}": [`), doc).toBe(true);
      const rows = [...info.slice(info.indexOf(`  "${doc}": [`)).split("\n  ],")[0].matchAll(/^    \[("(?:[^"\\]|\\.)*"), ("(?:[^"\\]|\\.)*")\],$/gm)];
      expect(rows.length, doc).toBeGreaterThan(5);
      for (const r of rows) for (const s of [JSON.parse(r[1]), JSON.parse(r[2])]) if (!dict[s]) missing.push(s.slice(0, 80));
    }
    expect(missing).toEqual([]);
  });

  it("the plain-words summaries and the 'What changed' list have Spanish", () => {
    const list = [...strings(block("const LEGAL_SUMMARY = {", "\n};\n")), ...strings(block("const TERMS_CHANGES = [", "\n];\n"))]
      .filter((s) => !docs.includes(s));
    expect(list.length).toBeGreaterThan(20);
    expect(list.filter((s) => !dict[s])).toEqual([]);
  });

  it("the conspicuous sections exist on the Terms page", () => {
    const set = strings(block("export const LEGAL_CONSPICUOUS = new Set([", "]);"));
    expect(set.length).toBe(7);
    for (const h of set) expect(src.includes(`    [${JSON.stringify(h)}, `), h).toBe(true);
  });
});

/* The four cancellation policies (20 Dec 2026) exist in three places: the
   app (CANCEL_POLICIES), the database check constraints and refund function,
   and the Cancellations and refunds page. */
describe("cancellation policies", () => {
  it("the app and the database list the same policies", () => {
    const src = read("src/PlujMarketplace.jsx");
    const ids = JSON.parse(src.match(/export const CANCEL_POLICY_IDS = (\[[^\]]+\])/)[1]);
    const sql = read("sql/2026-12-20-cancel-policies.sql");
    const chk = [...sql.matchAll(/check \(cancel_policy in \(([^)]+)\)\)/g)].map((m) => m[1].split(",").map((x) => x.trim().replace(/'/g, "")));
    expect(chk.length).toBe(2);
    for (const c of chk) expect(c).toEqual(ids);
    for (const id of ids) expect(src.includes(`${id}:`), id).toBe(true);
  });

  /* 21 Dec 2026: when the rest is due, per listing. */
  it("the app and the database allow the same 'rest is due' choices", () => {
    const src = read("src/PlujMarketplace.jsx");
    const ids = JSON.parse(src.match(/export const BALANCE_DUE_IDS = (\[[^\]]+\])/)[1]);
    const sql = read("sql/2026-12-21-host-approved-payments.sql");
    const chk = [...sql.matchAll(/balance_due in \(([^)]+)\)/g)].map((m) => m[1].split(",").map((x) => x.trim().replace(/'/g, "")));
    expect(chk.length).toBe(2);
    for (const c of chk) expect(c).toEqual(ids);
  });
});

/* Counsel, 21 Dec 2026: PLUJ must not hold, freeze, schedule or release
   booking money. Nothing on the legal pages may say it does. */
describe("PLUJ is a directory, not a party to the deal", () => {
  /* Owner, 22 Dec 2026: no wording may make PLUJ responsible for a booking,
     a payment or the contract between host and vendor. */
  it("the legal pages, home page and booking screens promise nothing about a booking", () => {
    const files = ["src/PlujMarketplace.jsx", "src/dashboards/VendorDashboard.jsx"].map(read).join("\n");
    for (const bad of ["PLUJ will work to", "PLUJ will also work to", "We'll work to send you other pros", "We work to send you other pros",
                       "commitments to hosts", "PLUJ reviews every report", "part of the agreement between PLUJ, the host and the vendor",
                       "chargebacks, account suspension", "PLUJ only confirms instantly", "real people at PLUJ help"]) {
      expect(files.includes(bad), bad).toBe(false);
    }
  });
});

describe("PLUJ never holds or releases booking money", () => {
  it("the legal pages don't describe holds, freezes or payout schedules", () => {
    const src = read("src/PlujMarketplace.jsx");
    const legal = src.slice(src.indexOf("const LEGAL_SUMMARY = {"), src.indexOf("export function TermsUpdateScreen"));
    for (const bad of ["is frozen", "are frozen", "stays locked", "locked in", "Payout schedule", "released in parts",
                       "out of your payouts", "PLUJ instructs the Payment Processor",
                       /* his "remaining payment" for "rest", and no required contact with PLUJ between users */
                       "the rest is due", "then the rest", "Contact the vendor first, and let us know"]) {
      expect(legal.includes(bad), bad).toBe(false);
    }
  });
});
