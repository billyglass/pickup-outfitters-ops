-- 034_money_lifecycle_highs.sql — run once in the live Supabase SQL Editor.
--
-- Bug hunt batch 6a (Dec 21, 2026): H-3, H-4, H-15, H-19 server side.
--   H-15: issuing a Draft with payments derives Partially Paid / Paid
--         WITH the billing date stamped (invoice_dates_on_save learns
--         Paid; rpc_set_ticket_status derives from payments).
--   H-3:  rpc_void_invoice — voiding a Paid/Partially Paid invoice
--         moves the paid amount to customer credit in the same
--         transaction (one credit per original payment, so collected
--         money keeps its original day/method; Credit-method payments
--         restore as credit memos). A plain status flip to Void with
--         payments is refused. Walk-in with payments and no customer
--         record is blocked.
--   H-19: rpc_convert_quote gains p_expected_version — converting a
--         quote edited since the user looked conflicts instead of
--         silently converting the newer version. Already-converted
--         replays still return the existing invoice. Complete & bill
--         on an already-converted invoice derives status from any
--         payments and never re-bills a Billed/Paid invoice.
--   H-4:  payment/refund date column defaults use the America/Chicago
--         shop date, not UTC CURRENT_DATE.
--
-- Sequencing: deploy the matching app code first (it falls back to
-- legacy paths while these signatures are missing), then run this.
-- Idempotent — safe to re-run. The batch-5 scrub wrappers are
-- preserved: impl functions stay execute-revoked, wrappers scrub.

-- ---------------------------------------------------------------------------
-- H-4: shop-date defaults.
-- ---------------------------------------------------------------------------
alter table public.invoice_payments
  alter column payment_date set default ((now() at time zone 'America/Chicago')::date);
alter table public.credit_refunds
  alter column refund_date set default ((now() at time zone 'America/Chicago')::date);

-- ---------------------------------------------------------------------------
-- H-15: invoice_dates_on_save — Draft -> Paid also stamps billing date.
-- ---------------------------------------------------------------------------
create or replace function public.invoice_dates_on_save(
  p_is_new boolean, p_current_status text, p_current_issue date,
  p_current_due date, p_current_terms text, p_new_status text,
  p_new_terms text, p_today date)
returns table (issue_date date, due_date date)
language plpgsql immutable
set search_path = public
as $$
declare
  v_due date;
begin
  if p_is_new then
    return query select null::date, null::date;
    return;
  end if;
  if p_current_status = 'Draft' and p_new_status in ('Issued', 'Billed', 'Partially Paid', 'Paid') then
    v_due := case
      when lower(btrim(coalesce(p_new_terms, ''))) = 'cod' then null
      else p_today + public.terms_days(p_new_terms) end;
    return query select p_today, v_due;
    return;
  end if;
  if p_new_status = 'Draft' then
    return query select p_current_issue, null::date;
    return;
  end if;
  if coalesce(p_new_terms, '') <> coalesce(p_current_terms, '') then
    v_due := case
      when p_current_issue is null then null
      when lower(btrim(coalesce(p_new_terms, ''))) = 'cod' then null
      else p_current_issue + public.terms_days(p_new_terms) end;
    return query select p_current_issue, v_due;
    return;
  end if;
  return query select p_current_issue, p_current_due;
end;
$$;
revoke execute on function public.invoice_dates_on_save(boolean, text, date, date, text, text, text, date)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- H-15/H-3: rpc_set_ticket_status_impl — issuing derives from payments;
-- a plain Void flip with payments is refused (use rpc_void_invoice).
-- ---------------------------------------------------------------------------
create or replace function public.rpc_set_ticket_status_impl(
  p_key uuid, p_kind text, p_ticket_id uuid, p_status text,
  p_void_reason text, p_expected_version integer, p_today date)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_quote public.quotes%rowtype;
  v_invoice public.invoices%rowtype;
  v_dates record;
  v_issue date;
  v_due date;
  v_status text := p_status;
  v_balance numeric;
  v_paid numeric;
  v_derived record;
  v_result jsonb;
begin
  perform public.require_active_user();
  v_replay := public.idem_claim(p_key, 'set_ticket_status', md5(
    coalesce(p_kind, '') || '|' || coalesce(p_ticket_id::text, '')
    || '|' || coalesce(p_status, '') || '|' || coalesce(p_void_reason, '')
    || '|' || coalesce(p_expected_version::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  if p_kind = 'quote' then
    select * into v_quote from public.quotes where id = p_ticket_id for update;
    if not found then
      raise exception 'Quote not found.';
    end if;
    if p_expected_version is not null
       and v_quote.version is distinct from p_expected_version then
      raise exception 'VERSION_CONFLICT:Status change conflict — reload and try again.';
    end if;
    update public.quotes set status = p_status
     where id = p_ticket_id
     returning * into v_quote;
    v_result := to_jsonb(v_quote);
  elsif p_kind = 'invoice' then
    select * into v_invoice from public.invoices
     where id = p_ticket_id for update;
    if not found then
      raise exception 'Invoice not found.';
    end if;
    if p_expected_version is not null
       and v_invoice.version is distinct from p_expected_version then
      raise exception 'VERSION_CONFLICT:Status change conflict — reload and try again.';
    end if;
    v_balance := v_invoice.balance_due;
    if p_status = 'Void' then
      select coalesce(sum(amount), 0) into v_paid
        from public.invoice_payments where invoice_id = p_ticket_id;
      if round(v_paid, 2) > 0 then
        raise exception 'This invoice has $% in payments — void it from the Invoices list so the paid amount moves to customer credit instead of being stranded.',
          public.money_text(v_paid);
      end if;
    end if;
    if p_status = 'Billed' then
      -- H-15: one derivation — partial payment issues as Partially
      -- Paid, paid-in-full as Paid, both with the billing date.
      select coalesce(sum(amount), 0) into v_paid
        from public.invoice_payments where invoice_id = p_ticket_id;
      select * into v_derived from public.derive_invoice_balance(
        v_invoice.total, v_paid, 'Billed', true);
      v_status := v_derived.status;
      v_balance := v_derived.balance_due;
      select * into v_dates from public.invoice_dates_on_save(
        false, v_invoice.status, v_invoice.issue_date, v_invoice.due_date,
        v_invoice.payment_terms, v_status, v_invoice.payment_terms,
        coalesce(p_today, (now() at time zone 'America/Chicago')::date));
      v_issue := v_dates.issue_date;
      v_due := v_dates.due_date;
    else
      v_issue := v_invoice.issue_date;
      v_due := v_invoice.due_date;
    end if;
    update public.invoices set
      status = v_status,
      balance_due = case when v_status = 'Paid' and p_status = 'Paid'
                         then 0 else v_balance end,
      issue_date = v_issue,
      due_date = v_due,
      void_reason = coalesce(p_void_reason, void_reason)
    where id = p_ticket_id
    returning * into v_invoice;
    v_result := to_jsonb(v_invoice);
  else
    raise exception 'Unknown ticket kind.';
  end if;
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;
revoke execute on function public.rpc_set_ticket_status_impl(uuid, text, uuid, text, text, integer, date)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- H-19: rpc_convert_quote gains p_expected_version. Drop the old
-- 5-argument wrapper + impl, create the 6-argument impl + scrub
-- wrapper. Re-running drops only the old signature (already gone).
-- ---------------------------------------------------------------------------
drop function if exists public.rpc_convert_quote(uuid, uuid, numeric, boolean, date);
drop function if exists public.rpc_convert_quote_impl(uuid, uuid, numeric, boolean, date);

create or replace function public.rpc_convert_quote_impl(
  p_key uuid, p_quote_id uuid, p_tax_rate numeric, p_bill boolean,
  p_today date, p_expected_version integer default null)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_quote public.quotes%rowtype;
  v_invoice public.invoices%rowtype;
  v_vehicle_id uuid;
  v_snapshot jsonb;
  v_salespeople uuid[];
  v_subtotal numeric;
  v_labor_lines numeric;
  v_tax numeric;
  v_total numeric;
  v_paid numeric;
  v_derived record;
  v_dates record;
  v_result jsonb;
begin
  perform public.require_active_user();
  v_replay := public.idem_claim(p_key, 'convert_quote', md5(
    coalesce(p_quote_id::text, '') || '|' || coalesce(p_tax_rate::text, '')
    || '|' || coalesce(p_bill::text, '')
    || '|' || coalesce(p_expected_version::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  select * into v_quote from public.quotes where id = p_quote_id for update;
  if not found then
    raise exception 'Quote not found.';
  end if;
  if v_quote.converted_invoice_id is not null then
    select * into v_invoice from public.invoices
     where id = v_quote.converted_invoice_id for update;
  else
    select * into v_invoice from public.invoices
     where idempotency_key = 'convert:' || p_quote_id::text for update;
    if found then
      update public.quotes set converted_invoice_id = v_invoice.id
       where id = p_quote_id;
    end if;
  end if;
  if v_invoice.id is null then
    -- H-19: the quote must be the version the user was looking at.
    if p_expected_version is not null
       and v_quote.version is distinct from p_expected_version then
      raise exception 'VERSION_CONFLICT:This quote was changed since you opened it — the list has been refreshed. Review the current quote, then convert again.';
    end if;
    if v_quote.status <> 'Open' then
      raise exception 'Only an Open quote can be converted — reopen it first. The list has been refreshed.';
    end if;
    select coalesce(sum(round(quantity * unit_price, 2)), 0),
           coalesce(sum(round(labor_amount, 2)), 0),
           coalesce(sum(case when taxable
             then round(round(quantity * unit_price, 2)
                        * coalesce(p_tax_rate, 0), 2)
             else 0 end), 0)
      into v_subtotal, v_labor_lines, v_tax
      from public.quote_lines where quote_id = p_quote_id;
    v_total := round(v_subtotal + v_tax + v_labor_lines
                     + round(coalesce(v_quote.labor_lump, 0), 2), 2);
    v_vehicle_id := public.upsert_vehicle_from_ticket(
      v_quote.customer_id, v_quote.vehicle_snapshot);
    v_vehicle_id := coalesce(v_vehicle_id, v_quote.vehicle_id);
    v_snapshot := public.vehicle_snapshot_jsonb(
      v_quote.vehicle_snapshot, v_vehicle_id);
    v_salespeople := coalesce(v_quote.salesperson_ids, '{}');
    if coalesce(array_length(v_salespeople, 1), 0) = 0
       and auth.uid() is not null then
      v_salespeople := array[auth.uid()];
    end if;
    insert into public.invoices
      (number, idempotency_key, quote_id, customer_id, vehicle_id,
       salesperson_ids, created_by, status, issue_date, due_date,
       po_number, payment_terms, customer_notes, internal_notes,
       customer_snapshot, vehicle_snapshot, labor_lump, subtotal,
       tax_total, total, balance_due)
    values
      (public.next_invoice_number(), 'convert:' || p_quote_id::text,
       p_quote_id, v_quote.customer_id, v_vehicle_id, v_salespeople,
       auth.uid(), 'Draft', null, null, v_quote.po_number,
       coalesce(nullif(v_quote.payment_terms, ''), 'COD'),
       v_quote.customer_notes, v_quote.internal_notes,
       v_quote.customer_snapshot, v_snapshot,
       round(coalesce(v_quote.labor_lump, 0), 2),
       round(v_subtotal, 2), round(v_tax, 2), v_total, v_total)
    returning * into v_invoice;
    -- H-2: copy meaningful lines only — a priced blank-description
    -- line copies; a truly empty line does not.
    insert into public.invoice_lines
      (invoice_id, product_id, part_number, description, quantity,
       unit_price, labor_amount, discount, taxable, line_kind,
       line_total, sort_order)
    select v_invoice.id, null, part_number, description, quantity,
           unit_price, labor_amount, 0, taxable, 'part',
           round(quantity * unit_price, 2),
           (row_number() over (order by sort_order) - 1)::integer
      from public.quote_lines
     where quote_id = p_quote_id
       and (btrim(coalesce(description, '')) <> ''
            or btrim(coalesce(part_number, '')) <> ''
            or round(quantity * unit_price, 2) <> 0
            or round(labor_amount, 2) <> 0);
    update public.quotes set converted_invoice_id = v_invoice.id
     where id = p_quote_id;
  end if;
  if coalesce(p_bill, false)
     and v_invoice.status in ('Draft', 'Issued', 'Partially Paid') then
    -- H-15: billing derives from payments already on the invoice and
    -- stamps the billing date; a Billed/Paid invoice is never re-billed.
    select coalesce(sum(amount), 0) into v_paid
      from public.invoice_payments where invoice_id = v_invoice.id;
    select * into v_derived from public.derive_invoice_balance(
      v_invoice.total, v_paid, 'Billed', true);
    select * into v_dates from public.invoice_dates_on_save(
      false, v_invoice.status, v_invoice.issue_date, v_invoice.due_date,
      v_invoice.payment_terms, v_derived.status, v_invoice.payment_terms,
      coalesce(p_today, (now() at time zone 'America/Chicago')::date));
    update public.invoices set
      status = v_derived.status,
      balance_due = v_derived.balance_due,
      issue_date = v_dates.issue_date,
      due_date = v_dates.due_date
    where id = v_invoice.id
    returning * into v_invoice;
  end if;
  v_result := to_jsonb(v_invoice);
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;
revoke execute on function public.rpc_convert_quote_impl(uuid, uuid, numeric, boolean, date, integer)
  from public, anon, authenticated;

create or replace function public.rpc_convert_quote(
  p_key uuid, p_quote_id uuid, p_tax_rate numeric, p_bill boolean,
  p_today date, p_expected_version integer default null)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_convert_quote_impl(
  p_key, p_quote_id, p_tax_rate, p_bill, p_today, p_expected_version)) $$;
revoke execute on function public.rpc_convert_quote(uuid, uuid, numeric, boolean, date, integer)
  from public, anon;
grant execute on function public.rpc_convert_quote(uuid, uuid, numeric, boolean, date, integer)
  to authenticated;

-- ---------------------------------------------------------------------------
-- H-3: rpc_void_invoice — Admin-only, atomic, idempotent. Paid money
-- moves to customer credit (one credit per payment); never stranded.
-- ---------------------------------------------------------------------------
create or replace function public.rpc_void_invoice_impl(
  p_key uuid, p_invoice_id uuid, p_void_reason text,
  p_expected_version integer)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_invoice public.invoices%rowtype;
  v_paid numeric;
  v_credits jsonb := '[]'::jsonb;
  v_result jsonb;
begin
  perform public.require_admin('Only an Admin can void an invoice.');
  v_replay := public.idem_claim(p_key, 'void_invoice', md5(
    coalesce(p_invoice_id::text, '') || '|' || coalesce(p_void_reason, '')
    || '|' || coalesce(p_expected_version::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  select * into v_invoice from public.invoices
   where id = p_invoice_id for update;
  if not found then
    raise exception 'Invoice not found.';
  end if;
  if v_invoice.status = 'Void' then
    v_result := jsonb_build_object(
      'invoice', to_jsonb(v_invoice), 'credits', '[]'::jsonb,
      'paidMoved', 0);
    perform public.idem_store(p_key, v_result);
    return v_result;
  end if;
  if p_expected_version is not null
     and v_invoice.version is distinct from p_expected_version then
    raise exception 'VERSION_CONFLICT:Void conflict — this invoice changed since you opened it. Reload and try again.';
  end if;
  select coalesce(sum(amount), 0) into v_paid
    from public.invoice_payments where invoice_id = p_invoice_id;
  v_paid := round(v_paid, 2);
  if v_paid > 0 and v_invoice.customer_id is null then
    raise exception 'This walk-in invoice has $% in payments and no customer record to credit. Save the walk-in as a customer first, or delete/refund the payments, then void.',
      public.money_text(v_paid);
  end if;
  if v_paid > 0 then
    with inserted as (
      insert into public.customer_credits
        (customer_id, amount, amount_used, source, reference, note,
         refunded_amount, voided, payment_group_id, payment_date,
         method, created_by)
      select
        v_invoice.customer_id,
        round(p.amount, 2),
        0,
        case when lower(btrim(coalesce(p.method, ''))) = 'credit'
             then 'credit_memo' else 'unapplied' end,
        'Void ' || v_invoice.number,
        'Moved from voided invoice ' || v_invoice.number ||
          case when nullif(btrim(coalesce(p_void_reason, '')), '') is not null
               then ' — ' || btrim(p_void_reason) else '' end,
        0,
        false,
        case when lower(btrim(coalesce(p.method, ''))) = 'credit'
             then null else p.payment_group_id end,
        case when lower(btrim(coalesce(p.method, ''))) = 'credit'
             then null else p.payment_date end,
        case when lower(btrim(coalesce(p.method, ''))) = 'credit'
             then null else coalesce(nullif(p.method, ''), 'Cash') end,
        auth.uid()
      from public.invoice_payments p
      where p.invoice_id = p_invoice_id and round(p.amount, 2) > 0
      returning *
    )
    select coalesce(jsonb_agg(to_jsonb(i) order by i.created_at), '[]'::jsonb)
      into v_credits from inserted i;
  end if;
  update public.invoices set
    status = 'Void',
    void_reason = nullif(btrim(coalesce(p_void_reason, '')), '')
  where id = p_invoice_id
  returning * into v_invoice;
  v_result := jsonb_build_object(
    'invoice', to_jsonb(v_invoice), 'credits', v_credits,
    'paidMoved', v_paid);
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;
revoke execute on function public.rpc_void_invoice_impl(uuid, uuid, text, integer)
  from public, anon, authenticated;

create or replace function public.rpc_void_invoice(
  p_key uuid, p_invoice_id uuid, p_void_reason text,
  p_expected_version integer)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_void_invoice_impl(
  p_key, p_invoice_id, p_void_reason, p_expected_version)) $$;
revoke execute on function public.rpc_void_invoice(uuid, uuid, text, integer)
  from public, anon;
grant execute on function public.rpc_void_invoice(uuid, uuid, text, integer)
  to authenticated;
