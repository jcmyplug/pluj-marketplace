-- 20 Dec 2026 — the nightly self-test needs one public vendor as a fixture.
-- Since counsel's sales-tax requirement, a vendor is public only once they
-- have declared their Texas sales tax details, and none has yet. Until one
-- has, the self-test borrows the first approved vendor whose only missing
-- items are the sales-tax ones and declares test details for it. The whole
-- self-test runs inside a block that is rolled back, so nothing is kept.
do $$
declare d text; anchor text := 'select v.id into v_pub from public.vendor_profiles v';
begin
  d := pg_get_functiondef('public.selftest_run'::regproc);
  if position(anchor in d) = 0 then raise exception 'selftest_run: fixture query not found'; end if;
  if position('selftest-sales-tax' in d) > 0 then return; end if;   -- already patched
  d := replace(d, anchor,
    '/* selftest-sales-tax: borrow a vendor if none has declared yet (rolled back). */
    if not exists (select 1 from public.vendor_profiles v where public.vendor_is_public(v.id)) then
      update public.vendor_profiles v
         set sales_tax_status = ''not_taxable'', sales_tax_history = ''selftest: no permit, sales not taxable''
       where v.id = (select x.id from public.vendor_profiles x
                      where x.verification_status = ''approved''
                        and public.vendor_missing_items(x) <@ array[''whether your sales are subject to Texas sales tax'',
                              ''Texas sales tax permit number'', ''your sales tax filings for the past 2 years'']
                      order by x.created_at limit 1);
    end if;
    ' || anchor);
  execute d;
end $$;
