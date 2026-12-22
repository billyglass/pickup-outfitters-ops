-- 037_convert_open_invoice.sql — run once in the live Supabase SQL Editor.
--
-- Bug hunt H-16 (Bill's decision, Dec 21, 2026): plain quote Convert
-- makes an OPEN invoice (DB status 'Issued', displays "Open"), not a
-- Draft. Draft means still being written; a converted quote is a won
-- job and belongs in receivables ("Not yet billed") right away. The
-- billing date / due date stay null until Complete & bill, which is
-- unchanged: convert + bill stamps the billing date and lands
-- Billed (Partially Paid / Paid derived from any payments).
--
-- $0 rule: the insert status is derived exactly like new-invoice
-- creation (derive_invoice_balance(total, 0, 'Issued', false)), so a
-- $0/negative quote converts to Paid — nothing owed, no billing date
-- — instead of sitting Open forever.
--
-- invoice_guard rider: Sales may INSERT status 'Paid' only when
-- total <= 0 (nothing owed; null dates and balance = total still
-- enforced), and the UPDATE Paid check now accepts payments covering
-- the total at any sign. Without this, Sales converting (or creating)
-- a $0 invoice derived Paid and the guard rejected the insert.
--
-- invoice_dates_on_save rider: entering Billed from an unbilled Open
-- invoice stamps the billing date (convert + bill previously relied
-- on the Draft -> Billed stamp). Issued -> Partially Paid (deposit)
-- still does not start the terms clock.
--
-- Already-converted Draft invoices in live data are NOT rewritten.
-- Sequencing: deploy the matching app code first, then run this.
-- Until it runs, RPC conversion still creates a Draft (legacy/local
-- paths already create Open); conversion itself never breaks.
-- Idempotent — safe to re-run. Scrub wrapper preserved.

create or replace function public.invoice_guard()
returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  v_paid numeric;
  v_expected_due date;
begin
  if auth.uid() is not null then
    if tg_op = 'INSERT' then
      new.created_by := auth.uid();
    end if;
  end if;
  if auth.uid() is not null then
    -- M-20: a walk-in (no customer record) is always COD with no due
    -- date, whoever writes it.
    if new.customer_id is null then
      new.payment_terms := 'COD';
      new.due_date := null;
    end if;
    -- M-9: cost changes only through rpc_set_invoice_cost (End of
    -- Day), which sets app.cost_write for its transaction. Direct
    -- PATCH by Sales OR Admin is refused.
    if coalesce(current_setting('app.cost_write', true), '') <> '1' then
      if tg_op = 'INSERT' and new.cost_of_goods is not null then
        raise exception 'Job cost is entered on the End of Day sheet, not on the invoice';
      end if;
      if tg_op = 'UPDATE'
         and old.cost_of_goods is distinct from new.cost_of_goods then
        raise exception 'Job cost is entered on the End of Day sheet, not on the invoice';
      end if;
    end if;
  end if;
  if auth.uid() is null or public.is_admin() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    -- H-16: 'Paid' is also allowed when nothing is owed (total <= 0,
    -- e.g. a $0 quote converted or created by Sales derives Paid) —
    -- there is no money to protect. The date/balance checks below
    -- still apply, so a Paid insert must have null dates and
    -- balance = total.
    if new.status not in ('Draft', 'Issued')
       and not (new.status = 'Paid' and new.total <= 0) then
      raise exception 'Only an Admin can create an invoice in status %', new.status;
    end if;
    if new.issue_date is not null or new.due_date is not null then
      raise exception 'A new invoice has no billing or due date until it is billed';
    end if;
    if abs(new.balance_due - new.total) > 0.005 then
      raise exception 'A new invoice balance must equal its total';
    end if;
    if coalesce(array_length(new.previous_numbers, 1), 0) > 0
       or new.void_reason is not null
       or new.accounting_period_closed
       or new.cost_of_goods is not null then
      raise exception 'Only an Admin can set previous numbers, void/closed state, or cost on a new invoice';
    end if;
    return new;
  end if;

  -- UPDATE, non-Admin.
  if old.status in ('Paid', 'Void') or old.accounting_period_closed then
    raise exception 'Paid, void, or closed-period invoices can only be changed by an Admin';
  end if;
  if old.id is distinct from new.id
     or old.number is distinct from new.number
     or old.previous_numbers is distinct from new.previous_numbers
     or old.idempotency_key is distinct from new.idempotency_key
     or old.quote_id is distinct from new.quote_id
     or old.created_by is distinct from new.created_by
     or old.created_at is distinct from new.created_at
     or old.accounting_period_closed is distinct from new.accounting_period_closed
     or old.void_reason is distinct from new.void_reason then
    raise exception 'Only an Admin can change an invoice number, previous numbers, or void/closed state';
  end if;
  if old.salesperson_ids is distinct from new.salesperson_ids and old.status <> 'Draft' then
    raise exception 'Salespeople can only be changed by an Admin once an invoice leaves Draft';
  end if;
  if old.customer_id is distinct from new.customer_id
     and old.status <> 'Draft'
     and not (old.customer_id is null and new.customer_id is not null) then
    raise exception 'The customer can only be changed by an Admin once an invoice leaves Draft';
  end if;
  if new.status is distinct from old.status then
    if not (
      (old.status = 'Draft'          and new.status in ('Billed', 'Partially Paid', 'Paid')) or
      (old.status = 'Issued'         and new.status in ('Billed', 'Partially Paid', 'Paid')) or
      (old.status = 'Billed'         and new.status in ('Partially Paid', 'Paid')) or
      (old.status = 'Partially Paid' and new.status in ('Paid', 'Billed'))
    ) then
      raise exception 'Only an Admin can move an invoice from % to %', old.status, new.status;
    end if;
  end if;
  if old.issue_date is distinct from new.issue_date then
    if old.status not in ('Draft', 'Issued', 'Partially Paid')
       or new.issue_date is null
       or new.issue_date not in (current_date, current_date - 1) then
      raise exception 'The billing date can only be stamped to today by Complete & bill';
    end if;
  end if;
  if old.due_date is distinct from new.due_date then
    v_expected_due := case
      when new.status = 'Draft' then null
      when lower(btrim(coalesce(new.payment_terms, ''))) = 'cod' then null
      when new.issue_date is null then null
      else new.issue_date + public.terms_days(new.payment_terms)
    end;
    if new.due_date is distinct from v_expected_due then
      raise exception 'The due date must follow the billing date and terms';
    end if;
  end if;
  if old.total is distinct from new.total
     or old.balance_due is distinct from new.balance_due
     or old.status is distinct from new.status then
    select coalesce(sum(amount), 0) into v_paid
      from public.invoice_payments where invoice_id = old.id;
    if abs(new.balance_due - (new.total - v_paid)) > 0.005 then
      raise exception 'Invoice balance must equal total minus payments';
    end if;
    if new.status = 'Paid' and v_paid < new.total - 0.005 then
      raise exception 'An invoice can only become Paid when payments cover the total';
    end if;
    if new.status = 'Partially Paid' and not (v_paid > 0) then
      raise exception 'An invoice can only become Partially Paid when a payment exists';
    end if;
  end if;
  return new;
end;
$$;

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
  -- H-16: a converted invoice is Open (Issued) with no billing date;
  -- billing it is the billing moment and stamps the dates, same as
  -- issuing a Draft. Narrow on purpose: Issued -> Partially Paid (a
  -- deposit) does NOT start the terms clock.
  if (p_current_status = 'Draft' and p_new_status in ('Issued', 'Billed', 'Partially Paid', 'Paid'))
     or (p_current_status = 'Issued' and p_new_status = 'Billed' and p_current_issue is null) then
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
    -- M-16: no stale vehicle_id fallback on conversion.
    v_snapshot := public.vehicle_snapshot_jsonb(
      v_quote.vehicle_snapshot, v_vehicle_id);
    v_salespeople := coalesce(v_quote.salesperson_ids, '{}');
    if coalesce(array_length(v_salespeople, 1), 0) = 0
       and auth.uid() is not null then
      v_salespeople := array[auth.uid()];
    end if;
    -- H-16 (Bill, Dec 21): plain Convert makes an OPEN invoice
    -- ('Issued'), not a Draft — a won job is tracked in receivables
    -- right away. Derived like new-invoice creation, so a $0 quote
    -- converts to Paid (nothing owed) instead of sitting Open.
    -- Complete & bill below still stamps the billing date and lands
    -- Billed/Partially Paid/Paid exactly as before.
    select * into v_derived from public.derive_invoice_balance(
      v_total, 0, 'Issued', false);
    insert into public.invoices
      (number, idempotency_key, quote_id, customer_id, vehicle_id,
       salesperson_ids, created_by, status, issue_date, due_date,
       po_number, payment_terms, customer_notes, internal_notes,
       customer_snapshot, vehicle_snapshot, labor_lump, subtotal,
       tax_total, total, balance_due)
    values
      (public.next_invoice_number(), 'convert:' || p_quote_id::text,
       p_quote_id, v_quote.customer_id, v_vehicle_id, v_salespeople,
       auth.uid(), v_derived.status, null, null, v_quote.po_number,
       case when v_quote.customer_id is null then 'COD'
       else coalesce(nullif(v_quote.payment_terms, ''), 'COD') end,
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
