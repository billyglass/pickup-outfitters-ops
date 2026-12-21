-- 030_credit_payment_link.sql — run once in the live Supabase SQL Editor.
--
-- Bug hunt batch 2 (Dec 21, 2026), finding C-6: deleting a "Credit"
-- payment destroyed the credit. The payment row carried no link to the
-- customer_credits row it spent, so delete recomputed the invoice but
-- never restored amount_used — the customer's money vanished from both
-- sides. This migration adds the link:
--
--   invoice_payments.credit_id -> customer_credits(id), nullable.
--
-- From the matching app deploy on, applying credit writes ONE payment
-- row per credit portion (an application spanning two credits is two
-- rows), each stamped with its credit_id, so deleting a portion
-- restores exactly that credit's amount_used. Every other payment
-- (cash/check/card, allocations, staged, imports) leaves it null.
--
-- No backfill: Credit payments written before this migration have no
-- link and cannot be auto-restored on delete — the app warns in the
-- delete confirm for those. (At migration time the credits table was
-- empty, so there should be none.)
--
-- No ON DELETE action on the FK: a credit with applied payments cannot
-- be deleted out from under them. The app voids credits, never deletes
-- them, so this only blocks manual dashboard deletes.
--
-- Sequencing: deploy the matching app code first or with this
-- migration, then run this immediately after. In the window between
-- deploy and this migration, applyCredit's insert fails on the unknown
-- column and the app retries once without credit_id (flagging it in
-- the UI), so applying credit keeps working; those rows are legacy
-- rows for delete purposes. Reads use select('*') and tolerate the
-- column being absent either way.
--
-- Idempotent — safe to re-run. Depends on public.customer_credits
-- (migration 028).

alter table public.invoice_payments
  add column if not exists credit_id uuid references public.customer_credits (id);

create index if not exists invoice_payments_credit_idx
  on public.invoice_payments (credit_id);
