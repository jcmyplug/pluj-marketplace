-- 21 Dec 2026 — run AFTER the site with Terms version 2026-12-21 is live:
-- everyone is then asked to accept the new version before using PLUJ again.
update public.platform_settings set value = '2026-12-21' where key = 'terms_version';
