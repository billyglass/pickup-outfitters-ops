-- 032_reconciliation_honesty.sql — run once in the live Supabase SQL Editor.
--
-- Bug hunt batch 4 (Dec 21, 2026), findings C-9 + H-24: "Collected"
-- now follows one rule everywhere (money actually received: real
-- payments + unapplied remainders - refunds; credit applications and
-- Void-invoice payments never count), and the split-payment marker
-- names the FULL check. Both need the unapplied remainder credit to
-- know which check it came from and when/how the money arrived:
--
--   customer_credits.payment_group_id — the split group (H-24)
--   customer_credits.payment_date     — date the money was received
--   customer_credits.method           — how it arrived (Cash/Check/…)
--
-- rpc_receive_payment stamps all three on the remainder credit; the
-- credit guard freezes them for non-Admins like every other credit
-- field. Credit memos leave all three null — a memo was never
-- received money. No backfill: legacy remainder credits have nulls
-- and the app falls back to their group's payment rows, then to
-- created_at / 'Other'.
--
-- Sequencing: deploy the matching app code first or with this
-- migration. Reads use select('*') and tolerate the columns being
-- absent; the RPC signature is unchanged, so the pre-032 RPC keeps
-- working in the window (remainders written then are legacy rows).
-- Idempotent — safe to re-run.

alter table public.customer_credits
  add column if not exists payment_group_id uuid;
alter table public.customer_credits
  add column if not exists payment_date date;
alter table public.customer_credits
  add column if not exists method text;

create index if not exists customer_credits_group_idx
  on public.customer_credits (payment_group_id);

create or replace function public.customer_credit_guard()
returns trigger
language plpgsql security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and auth.uid() is not null then
    new.created_by := auth.uid();
  end if;
  if auth.uid() is null or public.is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    raise exception 'Only an Admin can create customer credit';
  end if;
  if old.id is distinct from new.id
     or old.customer_id is distinct from new.customer_id
     or old.amount is distinct from new.amount
     or old.source is distinct from new.source
     or old.reference is distinct from new.reference
     or old.note is distinct from new.note
     or old.refunded_amount is distinct from new.refunded_amount
     or old.voided is distinct from new.voided
     or old.payment_group_id is distinct from new.payment_group_id
     or old.payment_date is distinct from new.payment_date
     or old.method is distinct from new.method
     or old.created_by is distinct from new.created_by
     or old.created_at is distinct from new.created_at then
    raise exception 'Only an Admin can change a customer credit; applying credit only spends it';
  end if;
  if new.amount_used < old.amount_used then
    raise exception 'Spent credit cannot be un-spent except by an Admin';
  end if;
  if new.amount_used > new.amount - new.refunded_amount + 0.005 then
    raise exception 'Credit cannot be spent past what is available';
  end if;
  if old.voided and new.amount_used is distinct from old.amount_used then
    raise exception 'A voided credit cannot be spent';
  end if;
  return new;
end;
$$;

drop trigger if exists customer_credit_guard on public.customer_credits;
create trigger customer_credit_guard before insert or update on public.customer_credits
  for each row execute function public.customer_credit_guard();

create or replace function public.rpc_receive_payment(
  p_key uuid, p_customer_id uuid, p_amount numeric, p_payment_date date,
  p_method text, p_reference text, p_note text, p_allow_overpay boolean,
  p_allocations jsonb)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_total numeric := round(coalesce(p_amount, 0), 2);
  v_alloc record;
  v_inv public.invoices%rowtype;
  v_invalid text;
  v_allocated numeric := 0;
  v_remainder numeric;
  v_group uuid := gen_random_uuid();
  v_payments jsonb := '[]'::jsonb;
  v_invoices jsonb := '[]'::jsonb;
  v_credit public.customer_credits%rowtype;
  v_payment public.invoice_payments%rowtype;
  v_result jsonb;
begin
  perform public.require_admin('Only an Admin can receive a customer payment.');
  v_replay := public.idem_claim(p_key, 'receive_payment', md5(
    coalesce(p_customer_id::text, '') || '|' || coalesce(p_amount::text, '')
    || '|' || coalesce(p_payment_date::text, '') || '|' || coalesce(p_method, '')
    || '|' || coalesce(p_reference, '') || '|' || coalesce(p_note, '')
    || '|' || coalesce(p_allow_overpay::text, '')
    || '|' || coalesce(p_allocations::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  if not (v_total > 0) then
    raise exception 'Enter a payment amount greater than $0.';
  end if;
  -- Allocation shape validation (mirrors the store, H-1).
  if exists (
    select 1 from jsonb_array_elements(coalesce(p_allocations, '[]'::jsonb)) a
     where not (round(coalesce((a ->> 'amount')::numeric, 0), 2) > 0)) then
    raise exception 'Every allocation must be greater than $0.';
  end if;
  if exists (
    select 1 from jsonb_array_elements(coalesce(p_allocations, '[]'::jsonb)) a
     where nullif(a ->> 'invoice_id', '') is null) then
    raise exception 'One of the allocations does not name an invoice.';
  end if;
  if exists (
    select 1 from jsonb_array_elements(coalesce(p_allocations, '[]'::jsonb)) a
     group by a ->> 'invoice_id' having count(*) > 1) then
    raise exception 'The same invoice is allocated twice — combine it into one amount.';
  end if;
  select coalesce(sum(round((a ->> 'amount')::numeric, 2)), 0) into v_allocated
    from jsonb_array_elements(coalesce(p_allocations, '[]'::jsonb)) a;
  if v_allocated > v_total then
    raise exception 'Allocations add up to more than the payment — reduce an allocation or raise the payment amount.';
  end if;
  v_remainder := round(v_total - v_allocated, 2);
  -- Validate + lock every target invoice first (id order, so two
  -- concurrent receives cannot deadlock), then write.
  for v_alloc in
    select (a ->> 'invoice_id')::uuid as invoice_id,
           round((a ->> 'amount')::numeric, 2) as amount
      from jsonb_array_elements(coalesce(p_allocations, '[]'::jsonb)) a
     order by 1
  loop
    select * into v_inv from public.invoices
     where id = v_alloc.invoice_id for update;
    if not found then
      raise exception 'One of the allocated invoices was not found.';
    end if;
    if v_inv.customer_id is distinct from p_customer_id then
      raise exception '% belongs to a different customer — allocations can only go to this customer''s invoices.',
        coalesce(nullif(v_inv.number, ''), 'One allocated invoice');
    end if;
    if v_inv.status not in ('Issued', 'Billed', 'Partially Paid') then
      raise exception '% is % — payments can only be allocated to open invoices.',
        coalesce(nullif(v_inv.number, ''), 'One allocated invoice'),
        case when v_inv.status = 'Issued' then 'Open' else v_inv.status end;
    end if;
    v_invalid := public.validate_payment_target(
      v_inv.number, v_inv.status, v_inv.balance_due, v_inv.total,
      v_alloc.amount, p_allow_overpay, 'payment');
    if v_invalid is not null then
      raise exception '%', v_invalid;
    end if;
  end loop;
  for v_alloc in
    select (a ->> 'invoice_id')::uuid as invoice_id,
           round((a ->> 'amount')::numeric, 2) as amount
      from jsonb_array_elements(coalesce(p_allocations, '[]'::jsonb)) a
  loop
    insert into public.invoice_payments
      (invoice_id, amount, payment_date, method, reference, note,
       payment_group_id, created_by)
    values
      (v_alloc.invoice_id, v_alloc.amount,
       coalesce(p_payment_date, current_date),
       coalesce(nullif(p_method, ''), 'Cash'),
       nullif(btrim(coalesce(p_reference, '')), ''),
       nullif(btrim(coalesce(p_note, '')), ''),
       v_group, auth.uid())
    returning * into v_payment;
    v_payments := v_payments || to_jsonb(v_payment);
  end loop;
  if v_remainder > 0 then
    -- Bug hunt batch 4 (H-24/C-9): the remainder credit carries the
    -- split group id plus the date/method the money was received, so
    -- the full check can be named and the remainder counts as
    -- collected on the right day under the right method.
    insert into public.customer_credits
      (customer_id, amount, source, reference, note,
       payment_group_id, payment_date, method, created_by)
    values
      (p_customer_id, v_remainder, 'unapplied',
       nullif(btrim(coalesce(p_reference, '')), ''),
       nullif(btrim(coalesce(p_note, '')), ''),
       v_group,
       coalesce(p_payment_date, current_date),
       coalesce(nullif(p_method, ''), 'Cash'),
       auth.uid())
    returning * into v_credit;
  end if;
  for v_alloc in
    select (a ->> 'invoice_id')::uuid as invoice_id
      from jsonb_array_elements(coalesce(p_allocations, '[]'::jsonb)) a
  loop
    v_inv := public.recompute_invoice(v_alloc.invoice_id);
    v_invoices := v_invoices || to_jsonb(v_inv);
  end loop;
  v_result := jsonb_build_object(
    'payments', v_payments,
    'credit', case when v_remainder > 0 then to_jsonb(v_credit) else null end,
    'invoices', v_invoices,
    'remainder', v_remainder);
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;
