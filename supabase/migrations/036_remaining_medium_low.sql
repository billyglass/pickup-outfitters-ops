-- 036_remaining_medium_low.sql — run once in the live Supabase SQL Editor.
--
-- Bug hunt batch 6d (Dec 21, 2026), findings M-10 + L-1.
--
-- M-10 (profiles exposure): every active user could read every profile
-- row whole — email, MFA status, and chat_seen_at (when each person
-- last read the shop chat) included. Sales only need id + name + role
-- + active for the salesperson picker, filters, and chat authors.
-- Same mechanism as batch 5 (migration 033):
--
--   1. profiles_read — security-definer view returning every profile
--      column, masking email / mfa_enrolled / chat_seen_at to NULL
--      unless the caller is Admin or it is their own row. The app
--      reads the profiles list and its own profile through this view
--      (own chat_seen_at drives the chat dot; own mfa_enrolled drives
--      the Admin MFA reminder — both keep working).
--   2. Base-table SELECT revoked from authenticated and re-granted
--      column-by-column for id, name, role, active, created_at,
--      updated_at only, so direct-API reads of the masked columns
--      (or select *) are permission-denied for Sales AND Admin alike;
--      Admin reads the view and sees everything, as today.
--
-- The M-10 scaffolding tables (payments, payment_allocations,
-- attachments, installer_job_links) are deliberately LEFT IN PLACE:
-- installer_job_links is the planned bridge to the Installer Job
-- Tracker. They already sit behind RLS with no app reads; dropping
-- them would only foreclose that integration.
--
-- L-1 (policy alignment):
--   * quotes delete: Admin could delete a CONVERTED quote, orphaning
--     its invoice's quote_id history. Now Admin + not converted
--     (matches the app's delete guard).
--   * product_costs delete: Admin-only while products delete is any
--     active user (Bill's Nov 19 decision) — the FK cascade already
--     deleted costs with the product, so the stricter policy only
--     lied. Aligned to any active user.
--
-- Writes are untouched. Sequencing: deploy the matching app code
-- first (it reads profiles_read with a fallback to the base table
-- while the view does not exist), then run this. Idempotent — safe
-- to re-run.

-- ---------------------------------------------------------------------------
-- profiles_read view (M-10)
-- ---------------------------------------------------------------------------
create or replace view public.profiles_read
with (security_invoker = false) as
select
  id,
  name,
  case when public.is_admin() or id = auth.uid() then email end as email,
  role,
  active,
  case when public.is_admin() or id = auth.uid() then mfa_enrolled end as mfa_enrolled,
  case when public.is_admin() or id = auth.uid() then chat_seen_at end as chat_seen_at,
  created_at,
  updated_at
from public.profiles
where public.is_active_user() or id = auth.uid();

revoke all on public.profiles_read from public, anon;
grant select on public.profiles_read to authenticated;

-- Base table: column-level SELECT for the safe columns only.
revoke select on public.profiles from public, anon, authenticated;
grant select (id, name, role, active, created_at, updated_at)
  on public.profiles to authenticated;

-- ---------------------------------------------------------------------------
-- L-1 policy alignment
-- ---------------------------------------------------------------------------
drop policy if exists "quotes delete admin" on public.quotes;
create policy "quotes delete admin" on public.quotes for delete
  using (public.is_admin() and converted_invoice_id is null);

drop policy if exists "product_costs delete admin" on public.product_costs;
drop policy if exists "product_costs delete active" on public.product_costs;
create policy "product_costs delete active" on public.product_costs for delete
  using (public.is_active_user());
