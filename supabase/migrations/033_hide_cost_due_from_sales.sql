-- 033_hide_cost_due_from_sales.sql — run once in the live Supabase SQL Editor.
--
-- Bug hunt batch 5 (Dec 21, 2026), finding C-5 partial lockdown — Bill's
-- decision: job costs/margin (invoices.cost_of_goods) and due dates
-- (invoices.due_date) are hidden from Sales at the DATABASE level.
-- Per-invoice totals, balances, and payments stay readable (counter-
-- visible, accepted). product_costs stays open to all (Bill's Nov 19
-- override — catalog cost is not job margin).
--
-- Admin and Sales share the Postgres `authenticated` role, so a plain
-- column REVOKE would hit both and break select('*'). Mechanism:
--
--   1. invoices_read — a security-definer view returning every invoice
--      column, masking due_date to NULL for non-Admins and masking
--      cost_of_goods to NULL for non-Admins EXCEPT invoices on today's
--      End of Day sheet (collected today by a real method, billed
--      today, or added to today's sheet — America/Chicago date), which
--      keeps Bill's rule that whoever fills out End of Day sees that
--      day's per-row profit. The app reads invoices through this view.
--   2. Base-table SELECT is revoked from authenticated and re-granted
--      column-by-column for every column EXCEPT cost_of_goods and
--      due_date, so direct-API reads of those two columns (or select *)
--      are permission-denied for Sales AND Admin alike; Admin reads
--      the view and sees everything, identical to today. Legacy
--      fallback paths that select explicit safe columns keep working.
--   3. The ten invoice-returning rpc_* functions are renamed to
--      *_impl (execute revoked from authenticated) and wrapped by
--      same-signature functions that scrub cost_of_goods/due_date out
--      of the returned jsonb for non-Admins — including idempotent
--      replays, which return the stored result through the wrapper.
--   4. rpc_overdue_invoice_ids() gives Sales the overdue count/filter
--      (ids only, no dates) the Invoices list header has always shown.
--
-- Writes are untouched: RPCs and guards (029/031) operate on the base
-- table as definer; direct insert/update/delete grants + RLS are as
-- before (anon/public DML revoked for hygiene). audit_log stays
-- Admin-read; idempotency_keys stays unreachable.
--
-- Sequencing: deploy the matching app code first (it reads the view
-- with a fallback to the base table while the view does not exist),
-- then run this. After it runs, a stale cached bundle that still
-- select('*')s the base table will error until hard refresh — expected.
-- Idempotent — safe to re-run.

-- ---------------------------------------------------------------------------
-- Scrub helper: recursively null cost_of_goods + due_date on any object
-- that looks like an invoice row (has both cost_of_goods and
-- balance_due keys — vendor bills have balance_due but no
-- cost_of_goods, so AP results are untouched). No-op for Admins.
-- ---------------------------------------------------------------------------
create or replace function public.scrub_invoice_result(p jsonb)
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  v jsonb;
  k text;
  out_arr jsonb;
begin
  if p is null or public.is_admin() then
    return p;
  end if;
  if jsonb_typeof(p) = 'object' then
    v := p;
    if v ? 'cost_of_goods' and v ? 'balance_due' then
      v := jsonb_set(jsonb_set(v, '{cost_of_goods}', 'null'::jsonb),
                     '{due_date}', 'null'::jsonb);
    end if;
    for k in select jsonb_object_keys(v) loop
      v := jsonb_set(v, array[k], public.scrub_invoice_result(v -> k));
    end loop;
    return v;
  elsif jsonb_typeof(p) = 'array' then
    select coalesce(jsonb_agg(public.scrub_invoice_result(e)), '[]'::jsonb)
      into out_arr
      from jsonb_array_elements(p) e;
    return out_arr;
  end if;
  return p;
end;
$$;
revoke execute on function public.scrub_invoice_result(jsonb)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The read view. security_invoker = false (definer): runs as the view
-- owner so it can read the base table after SELECT is revoked below;
-- the WHERE clause + masking enforce who sees what. is_admin() /
-- is_active_user() read auth.uid() from the JWT claims, so they still
-- evaluate as the caller inside the view.
-- ---------------------------------------------------------------------------
create or replace view public.invoices_read
with (security_invoker = false) as
select
  id, number, previous_numbers, idempotency_key, quote_id, customer_id,
  vehicle_id, salesperson_id, salesperson_ids, created_by, status,
  issue_date,
  case when public.is_admin() then due_date end as due_date,
  po_number, payment_terms, customer_notes, internal_notes,
  customer_snapshot, vehicle_snapshot, subtotal, tax_total, total,
  labor_lump, balance_due,
  case
    when public.is_admin()
      or issue_date = (now() at time zone 'America/Chicago')::date
      or exists (
        select 1 from public.invoice_payments p
        where p.invoice_id = invoices.id
          and p.payment_date = (now() at time zone 'America/Chicago')::date
          and coalesce(p.method, '') <> 'Credit')
      or exists (
        select 1 from public.end_of_day_added a
        where a.invoice_id = invoices.id
          and a.day = (now() at time zone 'America/Chicago')::date)
    then cost_of_goods
  end as cost_of_goods,
  accounting_period_closed, void_reason, created_at, updated_by,
  updated_at, version
from public.invoices
where public.is_active_user();

revoke all on public.invoices_read from public, anon;
grant select on public.invoices_read to authenticated;

-- ---------------------------------------------------------------------------
-- Base-table grants: no table-level SELECT for anyone via the API;
-- column SELECT on everything except cost_of_goods / due_date for
-- authenticated (legacy explicit-column reads + UPDATE/DELETE WHERE
-- and RETURNING of safe columns keep working). Anon/public lose DML.
-- ---------------------------------------------------------------------------
revoke select on public.invoices from public, anon, authenticated;
grant select (
  id, number, previous_numbers, idempotency_key, quote_id, customer_id,
  vehicle_id, salesperson_id, salesperson_ids, created_by, status,
  issue_date, po_number, payment_terms, customer_notes, internal_notes,
  customer_snapshot, vehicle_snapshot, subtotal, tax_total, total,
  labor_lump, balance_due, accounting_period_closed, void_reason,
  created_at, updated_by, updated_at, version
) on public.invoices to authenticated;
revoke insert, update, delete on public.invoices from public, anon;

-- ---------------------------------------------------------------------------
-- Overdue ids for the Invoices list header count + Overdue-only filter
-- (shown to Sales since Nov 25). Ids only — no dates leave the DB.
-- ---------------------------------------------------------------------------
create or replace function public.rpc_overdue_invoice_ids()
returns uuid[]
language plpgsql stable security definer
set search_path = public
as $$
begin
  if not public.is_active_user() then
    raise exception 'Not authorized.';
  end if;
  return coalesce((
    select array_agg(id)
    from public.invoices
    where due_date < (now() at time zone 'America/Chicago')::date
      and balance_due > 0
      and status not in ('Paid', 'Void')
  ), '{}'::uuid[]);
end;
$$;
revoke execute on function public.rpc_overdue_invoice_ids() from public, anon;
grant execute on function public.rpc_overdue_invoice_ids() to authenticated;

-- ---------------------------------------------------------------------------
-- RPC wrappers: rename each invoice-returning rpc_* to *_impl (once),
-- revoke direct execute on the impl, and expose a same-signature
-- wrapper that scrubs the result for non-Admins. Signatures are
-- unchanged, so the app and PostgREST named-argument calls are
-- unaffected; idempotency/replay logic stays inside the impl and its
-- stored result is scrubbed on the way out like any other return.
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in select * from (values
    ('rpc_record_payment',    'uuid, uuid, numeric, date, text, text, text, boolean'),
    ('rpc_delete_payment',    'uuid, uuid'),
    ('rpc_receive_payment',   'uuid, uuid, numeric, date, text, text, text, boolean, jsonb'),
    ('rpc_apply_credit',      'uuid, uuid, numeric, boolean, date'),
    ('rpc_save_ticket',       'uuid, text, jsonb, jsonb, jsonb, date'),
    ('rpc_convert_quote',     'uuid, uuid, numeric, boolean, date'),
    ('rpc_bill_invoice',      'uuid, uuid, integer, date'),
    ('rpc_set_ticket_status', 'uuid, text, uuid, text, text, integer, date'),
    ('rpc_set_invoice_cost',  'uuid, uuid, numeric, integer'),
    ('rpc_import_open_invoice','uuid, jsonb')
  ) as t(fn, args) loop
    if not exists (
      select 1 from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = r.fn || '_impl'
    ) then
      execute format('alter function public.%I(%s) rename to %I',
                     r.fn, r.args, r.fn || '_impl');
    end if;
    execute format(
      'revoke execute on function public.%I(%s) from public, anon, authenticated',
      r.fn || '_impl', r.args);
  end loop;
end $$;

create or replace function public.rpc_record_payment(
  p_key uuid, p_invoice_id uuid, p_amount numeric, p_payment_date date,
  p_method text, p_reference text, p_note text, p_allow_overpay boolean)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_record_payment_impl(
  p_key, p_invoice_id, p_amount, p_payment_date, p_method, p_reference,
  p_note, p_allow_overpay)) $$;

create or replace function public.rpc_delete_payment(
  p_key uuid, p_payment_id uuid)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_delete_payment_impl(
  p_key, p_payment_id)) $$;

create or replace function public.rpc_receive_payment(
  p_key uuid, p_customer_id uuid, p_amount numeric, p_payment_date date,
  p_method text, p_reference text, p_note text, p_allow_overpay boolean,
  p_allocations jsonb)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_receive_payment_impl(
  p_key, p_customer_id, p_amount, p_payment_date, p_method, p_reference,
  p_note, p_allow_overpay, p_allocations)) $$;

create or replace function public.rpc_apply_credit(
  p_key uuid, p_invoice_id uuid, p_amount numeric,
  p_allow_overpay boolean, p_today date)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_apply_credit_impl(
  p_key, p_invoice_id, p_amount, p_allow_overpay, p_today)) $$;

create or replace function public.rpc_save_ticket(
  p_key uuid, p_kind text, p_ticket jsonb, p_lines jsonb,
  p_staged_payments jsonb, p_today date)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_save_ticket_impl(
  p_key, p_kind, p_ticket, p_lines, p_staged_payments, p_today)) $$;

create or replace function public.rpc_convert_quote(
  p_key uuid, p_quote_id uuid, p_tax_rate numeric, p_bill boolean,
  p_today date)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_convert_quote_impl(
  p_key, p_quote_id, p_tax_rate, p_bill, p_today)) $$;

create or replace function public.rpc_bill_invoice(
  p_key uuid, p_invoice_id uuid, p_expected_version integer, p_today date)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_bill_invoice_impl(
  p_key, p_invoice_id, p_expected_version, p_today)) $$;

create or replace function public.rpc_set_ticket_status(
  p_key uuid, p_kind text, p_ticket_id uuid, p_status text,
  p_void_reason text, p_expected_version integer, p_today date)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_set_ticket_status_impl(
  p_key, p_kind, p_ticket_id, p_status, p_void_reason,
  p_expected_version, p_today)) $$;

create or replace function public.rpc_set_invoice_cost(
  p_key uuid, p_invoice_id uuid, p_cost numeric,
  p_expected_version integer)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_set_invoice_cost_impl(
  p_key, p_invoice_id, p_cost, p_expected_version)) $$;

create or replace function public.rpc_import_open_invoice(
  p_key uuid, p_row jsonb)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_import_open_invoice_impl(
  p_key, p_row)) $$;

revoke execute on function public.rpc_record_payment(uuid, uuid, numeric, date, text, text, text, boolean) from public, anon;
revoke execute on function public.rpc_delete_payment(uuid, uuid) from public, anon;
revoke execute on function public.rpc_receive_payment(uuid, uuid, numeric, date, text, text, text, boolean, jsonb) from public, anon;
revoke execute on function public.rpc_apply_credit(uuid, uuid, numeric, boolean, date) from public, anon;
revoke execute on function public.rpc_save_ticket(uuid, text, jsonb, jsonb, jsonb, date) from public, anon;
revoke execute on function public.rpc_convert_quote(uuid, uuid, numeric, boolean, date) from public, anon;
revoke execute on function public.rpc_bill_invoice(uuid, uuid, integer, date) from public, anon;
revoke execute on function public.rpc_set_ticket_status(uuid, text, uuid, text, text, integer, date) from public, anon;
revoke execute on function public.rpc_set_invoice_cost(uuid, uuid, numeric, integer) from public, anon;
revoke execute on function public.rpc_import_open_invoice(uuid, jsonb) from public, anon;

grant execute on function public.rpc_record_payment(uuid, uuid, numeric, date, text, text, text, boolean) to authenticated;
grant execute on function public.rpc_delete_payment(uuid, uuid) to authenticated;
grant execute on function public.rpc_receive_payment(uuid, uuid, numeric, date, text, text, text, boolean, jsonb) to authenticated;
grant execute on function public.rpc_apply_credit(uuid, uuid, numeric, boolean, date) to authenticated;
grant execute on function public.rpc_save_ticket(uuid, text, jsonb, jsonb, jsonb, date) to authenticated;
grant execute on function public.rpc_convert_quote(uuid, uuid, numeric, boolean, date) to authenticated;
grant execute on function public.rpc_bill_invoice(uuid, uuid, integer, date) to authenticated;
grant execute on function public.rpc_set_ticket_status(uuid, text, uuid, text, text, integer, date) to authenticated;
grant execute on function public.rpc_set_invoice_cost(uuid, uuid, numeric, integer) to authenticated;
grant execute on function public.rpc_import_open_invoice(uuid, jsonb) to authenticated;
