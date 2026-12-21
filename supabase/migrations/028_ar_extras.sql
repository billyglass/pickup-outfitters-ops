-- 028_ar_extras.sql — run once in the live Supabase SQL Editor.
--
-- AR extras (Phase 3 completion, Dec 21, 2026): payment allocations
-- across invoices, customer credits + refunds — the QuickBooks shape.
--   - invoice_payments.payment_group_id: one check split across several
--     invoices is one payment row per invoice, all sharing a group id,
--     so reconciliation can match the check to its rows.
--   - customer_credits: money the shop owes a customer — the unapplied
--     remainder of a payment (source 'unapplied') or an Admin-entered
--     credit memo (source 'credit_memo'). Available =
--     amount - amount_used - refunded_amount; voided credits are $0.
--   - credit_refunds: money handed back out of a credit. One row per
--     refund event, so the Payments tab can show refunds (money out)
--     next to payments (money in) without mixing the totals.
--
-- RLS mirrors invoice_payments (the sales counter takes the money):
-- any active user can read / insert / update credits and refunds (a
-- salesman applying a credit at the counter is recording a payment);
-- delete is Admin-only. Credit memos, refunds, and voids are
-- Admin-only in the app on top of this. This is deliberately NOT the
-- AP shape (Admin-only end to end) — credits live on the customer
-- side of the counter, same as invoice payments.
--
-- Sequencing: the code deploy that uses these tables/column must land
-- before or with this migration. Until it runs:
--   - counter payments (per-invoice recording, staged payments) keep
--     working exactly as before — those code paths never send
--     payment_group_id, so nothing about them changes;
--   - the Receive-payment flow, credits sections, and apply-credit
--     show a friendly "isn't ready yet" message instead of breaking;
--   - the Payments tab, statements, and CSV exports work as today
--     (refunds and split markers simply have nothing to show yet).
--
-- Depends on public.is_admin(), public.is_active_user(), and
-- public.audit_trigger() from schema.sql.
--
-- Idempotent — safe to re-run.

-- 1. Payment groups on invoice_payments (nullable: counter deposits,
--    staged payments, and credit applications carry no group).
alter table public.invoice_payments
  add column if not exists payment_group_id uuid;
create index if not exists invoice_payments_group_idx
  on public.invoice_payments (payment_group_id);

-- 2. Customer credits.
create table if not exists public.customer_credits (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id),
  amount numeric(12,2) not null,
  amount_used numeric(12,2) not null default 0,
  source text not null check (source in ('unapplied', 'credit_memo')),
  reference text,
  note text,
  refunded_amount numeric(12,2) not null default 0,
  voided boolean not null default false,
  created_by uuid,
  created_at timestamptz not null default now()
);
create index if not exists customer_credits_customer_idx
  on public.customer_credits (customer_id, created_at);

-- 3. Credit refunds (one row per refund event).
create table if not exists public.credit_refunds (
  id uuid primary key default gen_random_uuid(),
  credit_id uuid not null references public.customer_credits (id) on delete cascade,
  amount numeric(12,2) not null,
  refund_date date not null default CURRENT_DATE,
  method text,
  reference text,
  note text,
  recorded_by uuid,
  created_at timestamptz not null default now()
);
create index if not exists credit_refunds_credit_idx
  on public.credit_refunds (credit_id);

-- 4. RLS: same shape as invoice_payments — read/insert/update for any
--    active user, delete Admin-only.
alter table public.customer_credits enable row level security;
alter table public.credit_refunds enable row level security;

drop policy if exists "customer_credits read active" on public.customer_credits;
create policy "customer_credits read active" on public.customer_credits for select
  using (public.is_active_user());
drop policy if exists "customer_credits insert active" on public.customer_credits;
create policy "customer_credits insert active" on public.customer_credits for insert
  with check (public.is_active_user());
drop policy if exists "customer_credits update active" on public.customer_credits;
create policy "customer_credits update active" on public.customer_credits for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "customer_credits delete admin" on public.customer_credits;
create policy "customer_credits delete admin" on public.customer_credits for delete
  using (public.is_admin());

drop policy if exists "credit_refunds read active" on public.credit_refunds;
create policy "credit_refunds read active" on public.credit_refunds for select
  using (public.is_active_user());
drop policy if exists "credit_refunds insert active" on public.credit_refunds;
create policy "credit_refunds insert active" on public.credit_refunds for insert
  with check (public.is_active_user());
drop policy if exists "credit_refunds update active" on public.credit_refunds;
create policy "credit_refunds update active" on public.credit_refunds for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "credit_refunds delete admin" on public.credit_refunds;
create policy "credit_refunds delete admin" on public.credit_refunds for delete
  using (public.is_admin());

-- 5. Audit logging on both money tables, same as invoices /
--    invoice_payments / the AP tables.
drop trigger if exists z_audit_log on public.customer_credits;
create trigger z_audit_log after insert or update or delete on public.customer_credits
  for each row execute function public.audit_trigger();
drop trigger if exists z_audit_log on public.credit_refunds;
create trigger z_audit_log after insert or update or delete on public.credit_refunds
  for each row execute function public.audit_trigger();
