-- 031_atomic_money_flows.sql — run once in the live Supabase SQL Editor.
--
-- Bug hunt batch 3 (Dec 21, 2026), findings C-7 + C-8 + rider H-6:
-- every multi-write money flow becomes ONE database transaction via a
-- SECURITY DEFINER RPC, with a client-generated idempotency key so a
-- retry after a failure/timeout returns the original result instead of
-- duplicating money. Flows: record/delete payment, receive payment
-- (allocations + remainder credit), apply credit, refund credit, save
-- ticket (header + lines + vehicle upsert + staged payments on a new
-- invoice + quote revision), convert quote (optionally bill in the
-- same step), bill invoice, set ticket status, set invoice cost,
-- AP save/record/delete bill payment, delete bill, and one
-- open-balance import row.
--
-- How it works:
--   - idempotency_keys: one row per user action. The RPC claims the
--     key first (insert ... on conflict do nothing — a concurrent
--     duplicate blocks on the PK until the first transaction commits,
--     then replays its stored result). The result is stored in the
--     SAME transaction as the writes, so a committed action always
--     has its result and a rolled-back action leaves no key behind
--     (a retry after a real failure re-executes cleanly). The payload
--     hash guards against a key being reused for a different payload.
--     RLS enabled with NO policies and no grants: only the definer
--     RPCs touch this table.
--   - Each RPC validates permissions inside (is_active_user /
--     is_admin as the flow requires) because SECURITY DEFINER bypasses
--     RLS — the RPC is the gate. The batch-1 guard triggers remain a
--     backstop: auth.uid() reads the JWT claims, which persist inside
--     SECURITY DEFINER functions, so guards still evaluate as the
--     caller (verified in embedded-Postgres tests).
--   - Rows are locked FOR UPDATE before validation/derivation, so
--     concurrent flows serialize instead of read-check-write racing.
--     Balance/status derivation mirrors deriveInvoiceBalance /
--     deriveBillBalance in the app; validation messages mirror
--     validatePaymentTarget and the store's existing errors.
--   - H-6: save/bill/void/status/cost/bill-save take the caller's
--     expected version and raise VERSION_CONFLICT instead of silently
--     overwriting a row that changed since the user looked at it.
--
-- Sequencing: deploy the matching app code first, then run this
-- immediately after. In the window between deploy and this migration,
-- PostgREST answers PGRST202 (function not found) and the app falls
-- back to the legacy multi-write paths with a console warning — money
-- flows never break, they just aren't atomic yet.
--
-- Idempotent — safe to re-run. Depends on migrations 027/028/029/030
-- (AP tables, credits, guard triggers, credit_id) and schema.sql
-- helpers is_admin() / is_active_user() / terms_days() /
-- next_invoice_number() / next_quote_number().

-- ---------------------------------------------------------------------------
-- Idempotency keys
-- ---------------------------------------------------------------------------
create table if not exists public.idempotency_keys (
  key uuid primary key,
  flow text not null,
  payload_hash text,
  result jsonb,
  created_by uuid,
  created_at timestamptz not null default now()
);
alter table public.idempotency_keys enable row level security;
revoke all on public.idempotency_keys from public, anon, authenticated;

-- Claim a key: returns the stored result on replay, null to proceed.
-- A null key means "no idempotency requested" (direct API callers).
create or replace function public.idem_claim(p_key uuid, p_flow text, p_hash text)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_inserted boolean;
  v_row public.idempotency_keys%rowtype;
begin
  if p_key is null then
    return null;
  end if;
  insert into public.idempotency_keys (key, flow, payload_hash, created_by)
  values (p_key, p_flow, p_hash, auth.uid())
  on conflict (key) do nothing
  returning true into v_inserted;
  if v_inserted then
    return null;
  end if;
  select * into v_row from public.idempotency_keys where key = p_key;
  if v_row.flow <> p_flow
     or v_row.payload_hash is distinct from p_hash
     or v_row.created_by is distinct from auth.uid() then
    raise exception 'This action key was already used for a different action — reload and try again.';
  end if;
  if v_row.result is null then
    raise exception 'This action is already being processed — wait a moment, then check before retrying.';
  end if;
  return v_row.result;
end;
$$;

create or replace function public.idem_store(p_key uuid, p_result jsonb)
returns void
language plpgsql security definer
set search_path = public
as $$
begin
  if p_key is not null then
    update public.idempotency_keys set result = p_result where key = p_key;
  end if;
end;
$$;

create or replace function public.require_active_user()
returns void
language plpgsql security definer
set search_path = public
as $$
begin
  if not public.is_active_user() then
    raise exception 'Not an active user';
  end if;
end;
$$;

create or replace function public.require_admin(p_message text)
returns void
language plpgsql security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception '%', p_message;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Derivation + validation mirrors (tickets.js / arExtras.js / ap.js).
-- Keep these in lockstep with the JS helpers — the app still derives
-- for display and for the legacy fallback paths.
-- ---------------------------------------------------------------------------

-- deriveInvoiceBalance: Draft/Void untouched; live statuses follow the
-- payments ($0/negative totals derive Paid — bug hunt M-1).
create or replace function public.derive_invoice_balance(
  p_total numeric, p_paid numeric, p_status text, p_billed boolean)
returns table (balance_due numeric, status text)
language sql immutable
set search_path = public
as $$
  select round(coalesce(p_total, 0), 2) - round(coalesce(p_paid, 0), 2),
    case
      when p_status in ('Issued', 'Billed', 'Partially Paid', 'Paid') then
        case
          when round(coalesce(p_paid, 0), 2) >= round(coalesce(p_total, 0), 2) then 'Paid'
          when round(coalesce(p_paid, 0), 2) > 0 then 'Partially Paid'
          when p_billed then 'Billed'
          else 'Issued'
        end
      else p_status
    end;
$$;

-- deriveBillBalance: Void untouched.
create or replace function public.derive_bill_balance(
  p_amount numeric, p_paid numeric, p_status text)
returns table (balance_due numeric, status text)
language sql immutable
set search_path = public
as $$
  select round(coalesce(p_amount, 0), 2) - round(coalesce(p_paid, 0), 2),
    case
      when p_status = 'Void' then 'Void'
      when round(coalesce(p_amount, 0), 2) > 0
       and round(coalesce(p_paid, 0), 2) >= round(coalesce(p_amount, 0), 2) then 'Paid'
      when round(coalesce(p_paid, 0), 2) > 0 then 'Partially Paid'
      else 'Open'
    end;
$$;

-- money() display format for error messages: 1,234.56
create or replace function public.money_text(p_amount numeric)
returns text
language sql immutable
set search_path = public
as $$
  select to_char(round(coalesce(p_amount, 0), 2), 'FM999,999,990.00');
$$;

-- validatePaymentTarget: returns the plain-language error, or null.
create or replace function public.validate_payment_target(
  p_number text, p_status text, p_balance_due numeric, p_total numeric,
  p_amount numeric, p_allow_overpay boolean, p_kind text)
returns text
language plpgsql immutable
set search_path = public
as $$
declare
  v_amt numeric := round(coalesce(p_amount, 0), 2);
  v_balance numeric := coalesce(p_balance_due, p_total, 0);
  v_name text := coalesce(nullif(p_number, ''), 'This invoice');
begin
  if not (v_amt > 0) then
    return case when p_kind = 'credit'
      then 'Enter a credit amount greater than $0.'
      else 'Enter a payment amount greater than $0.' end;
  end if;
  if p_status = 'Void' then
    return case when p_kind = 'credit'
      then v_name || ' is void — credit cannot be applied to it.'
      else v_name || ' is void — payments cannot be recorded on it.' end;
  end if;
  if p_status = 'Paid' and not coalesce(p_allow_overpay, false) then
    return case when p_kind = 'credit'
      then v_name || ' is already paid in full — there is no balance to apply credit to.'
      else v_name || ' is already paid in full — payments cannot be recorded on it. Delete a payment first if a correction is needed.' end;
  end if;
  if v_amt > v_balance and not coalesce(p_allow_overpay, false) then
    return case when p_kind = 'credit'
      then 'That is $' || public.money_text(v_amt - v_balance)
           || ' more than the balance due of $' || public.money_text(v_balance)
           || ' on ' || v_name
           || ' — the extra credit would be trapped on this invoice. Confirm the overpayment to apply it anyway.'
      else 'That is $' || public.money_text(v_amt - v_balance)
           || ' more than the balance due of $' || public.money_text(v_balance)
           || ' on ' || v_name
           || '. Confirm the overpayment to record it anyway.' end;
  end if;
  return null;
end;
$$;

-- Recompute one invoice's balance/status from its payments. Locks the
-- invoice row; returns the updated row. The invoice_guard trigger
-- still fires on the update and evaluates as the caller.
create or replace function public.recompute_invoice(p_invoice_id uuid)
returns public.invoices
language plpgsql security definer
set search_path = public
as $$
declare
  v_inv public.invoices%rowtype;
  v_paid numeric;
  v_derived record;
begin
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'Invoice not found.';
  end if;
  select coalesce(sum(amount), 0) into v_paid
    from public.invoice_payments where invoice_id = p_invoice_id;
  select * into v_derived from public.derive_invoice_balance(
    v_inv.total, v_paid, v_inv.status,
    v_inv.status = 'Billed' or v_inv.issue_date is not null);
  update public.invoices
     set balance_due = v_derived.balance_due, status = v_derived.status
   where id = p_invoice_id
   returning * into v_inv;
  return v_inv;
end;
$$;

create or replace function public.recompute_bill(p_bill_id uuid)
returns public.vendor_bills
language plpgsql security definer
set search_path = public
as $$
declare
  v_bill public.vendor_bills%rowtype;
  v_paid numeric;
  v_derived record;
begin
  select * into v_bill from public.vendor_bills where id = p_bill_id for update;
  if not found then
    raise exception 'Bill not found.';
  end if;
  select coalesce(sum(amount), 0) into v_paid
    from public.bill_payments where bill_id = p_bill_id;
  select * into v_derived from public.derive_bill_balance(
    v_bill.amount, v_paid, v_bill.status);
  update public.vendor_bills
     set balance_due = v_derived.balance_due, status = v_derived.status
   where id = p_bill_id
   returning * into v_bill;
  return v_bill;
end;
$$;

-- invoiceDatesOnSave mirror (tickets.js): the store owns issue/due
-- dates; creation is not billing; COD has no due date.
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
  if p_current_status = 'Draft' and p_new_status in ('Issued', 'Billed', 'Partially Paid') then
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

-- invoiceBillingDates mirror: billing re-stamps issue = today.
create or replace function public.invoice_billing_dates(p_terms text, p_today date)
returns table (issue_date date, due_date date)
language sql immutable
set search_path = public
as $$
  select p_today,
    case when lower(btrim(coalesce(p_terms, ''))) = 'cod' then null
         else p_today + public.terms_days(p_terms) end;
$$;

-- ---------------------------------------------------------------------------
-- Vehicle upsert from a ticket (resolveVehicleUpsert mirror). Returns
-- the linked vehicle id, or null when the ticket has no VIN.
-- ---------------------------------------------------------------------------
create or replace function public.normalize_vin(p_vin text)
returns text
language sql immutable
set search_path = public
as $$
  select upper(regexp_replace(coalesce(p_vin, ''), '[^A-Za-z0-9]', '', 'g'));
$$;

create or replace function public.upsert_vehicle_from_ticket(
  p_customer_id uuid, p_snapshot jsonb)
returns uuid
language plpgsql security definer
set search_path = public
as $$
declare
  v_vin text := public.normalize_vin(
    coalesce(nullif(p_snapshot ->> 'vin', ''), p_snapshot ->> 'vin_normalized', ''));
  v_year text := nullif(btrim(coalesce(p_snapshot ->> 'year', '')), '');
  v_make text := nullif(btrim(coalesce(p_snapshot ->> 'make', '')), '');
  v_model text := nullif(btrim(coalesce(p_snapshot ->> 'model', '')), '');
  v_bed text := nullif(btrim(coalesce(p_snapshot ->> 'bed_size', '')), '');
  v_fleet text := nullif(btrim(coalesce(p_snapshot ->> 'fleet_unit', '')), '');
  v_color text := nullif(btrim(coalesce(p_snapshot ->> 'color', '')), '');
  v_existing public.vehicles%rowtype;
begin
  if v_vin = '' then
    return null;
  end if;
  select * into v_existing from public.vehicles
   where vin_normalized = v_vin
   order by (customer_id is not distinct from p_customer_id) desc, created_at asc
   limit 1
   for update;
  if not found then
    insert into public.vehicles
      (customer_id, vin, year, make, model, bed_size, fleet_unit, color)
    values
      (p_customer_id, v_vin,
       case when v_year is null then null else v_year::numeric::integer end,
       v_make, v_model, v_bed, v_fleet, v_color)
    returning id into v_existing.id;
    return v_existing.id;
  end if;
  -- Merge: non-blank ticket values overwrite, blanks never erase.
  update public.vehicles set
    year = coalesce(case when v_year is null then null
                         else v_year::numeric::integer end, year),
    make = coalesce(v_make, make),
    model = coalesce(v_model, model),
    bed_size = coalesce(v_bed, bed_size),
    fleet_unit = coalesce(v_fleet, fleet_unit),
    color = coalesce(v_color, color)
  where id = v_existing.id
    and (year is distinct from coalesce(
           case when v_year is null then null else v_year::numeric::integer end, year)
      or make is distinct from coalesce(v_make, make)
      or model is distinct from coalesce(v_model, model)
      or bed_size is distinct from coalesce(v_bed, bed_size)
      or fleet_unit is distinct from coalesce(v_fleet, fleet_unit)
      or color is distinct from coalesce(v_color, color));
  return v_existing.id;
end;
$$;

-- vehicleSnapshotFromFields mirror, with the store's fallback: an
-- all-blank vehicle section keeps the snapshot exactly as passed.
create or replace function public.vehicle_snapshot_jsonb(
  p_snapshot jsonb, p_vehicle_id uuid)
returns jsonb
language plpgsql immutable
set search_path = public
as $$
declare
  v_vin text := public.normalize_vin(coalesce(p_snapshot ->> 'vin', ''));
  v_year text := nullif(btrim(coalesce(p_snapshot ->> 'year', '')), '');
  v_make text := nullif(btrim(coalesce(p_snapshot ->> 'make', '')), '');
  v_model text := nullif(btrim(coalesce(p_snapshot ->> 'model', '')), '');
  v_bed text := nullif(btrim(coalesce(p_snapshot ->> 'bed_size', '')), '');
  v_fleet text := nullif(btrim(coalesce(p_snapshot ->> 'fleet_unit', '')), '');
  v_color text := nullif(btrim(coalesce(p_snapshot ->> 'color', '')), '');
begin
  if v_vin = '' and v_year is null and v_make is null and v_model is null
     and v_bed is null and v_fleet is null and v_color is null then
    return p_snapshot;
  end if;
  return jsonb_build_object(
    'vehicle_id', p_vehicle_id,
    'year', case when v_year is null then null else v_year::numeric::integer end,
    'make', v_make,
    'model', v_model,
    'bed_size', v_bed,
    'fleet_unit', v_fleet,
    'color', v_color,
    'vin', nullif(v_vin, ''),
    'vin_normalized', nullif(v_vin, ''),
    'vin_differs_from_record', false);
end;
$$;

-- Line sync mirror (sbSyncLines): update rows that have a live id,
-- insert the rest, delete removed rows. p_lines is the clean payload
-- array the app builds (cleanLinePayload shape, blanks already
-- skipped, sort_order = form index). Line guard fires per row.
create or replace function public.sync_ticket_lines(
  p_kind text, p_parent_id uuid, p_lines jsonb)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_table text := case when p_kind = 'quote' then 'quote_lines' else 'invoice_lines' end;
  v_fk text := case when p_kind = 'quote' then 'quote_id' else 'invoice_id' end;
  v_line jsonb;
  v_id uuid;
  v_keep uuid[] := '{}';
  v_existing uuid[];
begin
  execute format('select coalesce(array_agg(id), ''{}'') from public.%I where %I = $1',
                 v_table, v_fk)
    into v_existing using p_parent_id;
  for v_line in select * from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) loop
    v_id := nullif(v_line ->> 'id', '')::uuid;
    if v_id is not null then
      execute format(
        'update public.%I set product_id = null, part_number = $1, '
        'description = $2, quantity = $3, unit_price = $4, '
        'labor_amount = $5, discount = 0, taxable = $6, '
        'line_kind = ''part'', line_total = $7, sort_order = $8 '
        'where id = $9 and %I = $10', v_table, v_fk)
      using nullif(v_line ->> 'part_number', ''),
            coalesce(v_line ->> 'description', ''),
            coalesce((v_line ->> 'quantity')::numeric, 1),
            coalesce((v_line ->> 'unit_price')::numeric, 0),
            coalesce((v_line ->> 'labor_amount')::numeric, 0),
            coalesce((v_line ->> 'taxable')::boolean, false),
            coalesce((v_line ->> 'line_total')::numeric, 0),
            coalesce((v_line ->> 'sort_order')::integer, 0),
            v_id, p_parent_id;
      if found then
        v_keep := v_keep || v_id;
        continue;
      end if;
    end if;
    execute format(
      'insert into public.%I (%I, product_id, part_number, description, '
      'quantity, unit_price, labor_amount, discount, taxable, line_kind, '
      'line_total, sort_order) values ($1, null, $2, $3, $4, $5, $6, 0, '
      '$7, ''part'', $8, $9)', v_table, v_fk)
    using p_parent_id,
          nullif(v_line ->> 'part_number', ''),
          coalesce(v_line ->> 'description', ''),
          coalesce((v_line ->> 'quantity')::numeric, 1),
          coalesce((v_line ->> 'unit_price')::numeric, 0),
          coalesce((v_line ->> 'labor_amount')::numeric, 0),
          coalesce((v_line ->> 'taxable')::boolean, false),
          coalesce((v_line ->> 'line_total')::numeric, 0),
          coalesce((v_line ->> 'sort_order')::integer, 0);
  end loop;
  execute format(
    'delete from public.%I where %I = $1 and id = any($2) and not (id = any($3))',
    v_table, v_fk)
  using p_parent_id, v_existing, v_keep;
end;
$$;

-- ---------------------------------------------------------------------------
-- Invoice payments
-- ---------------------------------------------------------------------------
create or replace function public.rpc_record_payment(
  p_key uuid, p_invoice_id uuid, p_amount numeric, p_payment_date date,
  p_method text, p_reference text, p_note text, p_allow_overpay boolean)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_inv public.invoices%rowtype;
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_invalid text;
  v_payment public.invoice_payments%rowtype;
  v_result jsonb;
begin
  perform public.require_active_user();
  v_replay := public.idem_claim(p_key, 'record_payment', md5(
    coalesce(p_invoice_id::text, '') || '|' || coalesce(p_amount::text, '')
    || '|' || coalesce(p_payment_date::text, '') || '|' || coalesce(p_method, '')
    || '|' || coalesce(p_reference, '') || '|' || coalesce(p_note, '')
    || '|' || coalesce(p_allow_overpay::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  if not (v_amount > 0) then
    raise exception 'Enter a payment amount greater than $0.';
  end if;
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'Invoice not found.';
  end if;
  v_invalid := public.validate_payment_target(
    v_inv.number, v_inv.status, v_inv.balance_due, v_inv.total,
    v_amount, p_allow_overpay, 'payment');
  if v_invalid is not null then
    raise exception '%', v_invalid;
  end if;
  insert into public.invoice_payments
    (invoice_id, amount, payment_date, method, reference, note, created_by)
  values
    (p_invoice_id, v_amount, coalesce(p_payment_date, current_date),
     coalesce(nullif(p_method, ''), 'Cash'),
     nullif(btrim(coalesce(p_reference, '')), ''),
     nullif(btrim(coalesce(p_note, '')), ''),
     auth.uid())
  returning * into v_payment;
  v_inv := public.recompute_invoice(p_invoice_id);
  v_result := jsonb_build_object(
    'payment', to_jsonb(v_payment), 'invoice', to_jsonb(v_inv));
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

-- Admin-only. A Credit payment restores the credit it spent (C-6) in
-- the same transaction — no more "deleted but restore failed" state.
create or replace function public.rpc_delete_payment(
  p_key uuid, p_payment_id uuid)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_pay public.invoice_payments%rowtype;
  v_inv public.invoices%rowtype;
  v_credit_restored numeric := 0;
  v_result jsonb;
begin
  perform public.require_admin('Only an Admin can delete a payment.');
  v_replay := public.idem_claim(p_key, 'delete_payment',
    md5(coalesce(p_payment_id::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  select * into v_pay from public.invoice_payments
   where id = p_payment_id for update;
  if not found then
    raise exception 'Payment not found.';
  end if;
  delete from public.invoice_payments where id = p_payment_id;
  if v_pay.credit_id is not null then
    update public.customer_credits
       set amount_used = greatest(0, round(amount_used - v_pay.amount, 2))
     where id = v_pay.credit_id;
    v_credit_restored := round(v_pay.amount, 2);
  end if;
  v_inv := public.recompute_invoice(v_pay.invoice_id);
  v_result := jsonb_build_object(
    'invoice', to_jsonb(v_inv),
    'creditRestored', v_credit_restored,
    'legacyCredit', v_pay.method = 'Credit' and v_pay.credit_id is null);
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

-- Receive payment: one check split across a customer's open invoices,
-- remainder stays on account as credit. Admin-only, matching the UI
-- (the Money section) and batch 1's Admin-only credit creation.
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
    insert into public.customer_credits
      (customer_id, amount, source, reference, note, created_by)
    values
      (p_customer_id, v_remainder, 'unapplied',
       nullif(btrim(coalesce(p_reference, '')), ''),
       nullif(btrim(coalesce(p_note, '')), ''),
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

-- Apply credit: oldest first, one payment row per credit portion
-- (credit_id stamped, C-6), spend before insert so the payment guard
-- can verify the spend — all in one transaction now.
create or replace function public.rpc_apply_credit(
  p_key uuid, p_invoice_id uuid, p_amount numeric,
  p_allow_overpay boolean, p_today date)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_wanted numeric := round(coalesce(p_amount, 0), 2);
  v_inv public.invoices%rowtype;
  v_invalid text;
  v_credit public.customer_credits%rowtype;
  v_available numeric;
  v_remaining numeric;
  v_take numeric;
  v_payments jsonb := '[]'::jsonb;
  v_credits jsonb := '[]'::jsonb;
  v_payment public.invoice_payments%rowtype;
  v_result jsonb;
begin
  perform public.require_active_user();
  v_replay := public.idem_claim(p_key, 'apply_credit', md5(
    coalesce(p_invoice_id::text, '') || '|' || coalesce(p_amount::text, '')
    || '|' || coalesce(p_allow_overpay::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  if not (v_wanted > 0) then
    raise exception 'Enter a credit amount greater than $0.';
  end if;
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'Invoice not found.';
  end if;
  if v_inv.customer_id is null then
    raise exception 'This invoice has no customer record, so there is no credit to apply.';
  end if;
  v_invalid := public.validate_payment_target(
    v_inv.number, v_inv.status, v_inv.balance_due, v_inv.total,
    v_wanted, p_allow_overpay, 'credit');
  if v_invalid is not null then
    raise exception '%', v_invalid;
  end if;
  -- Lock the customer's credits oldest-first before splitting, so two
  -- simultaneous applies serialize instead of double-spending.
  perform 1 from public.customer_credits
   where customer_id = v_inv.customer_id
   order by created_at asc, id asc
   for update;
  select coalesce(sum(greatest(0, amount - amount_used - refunded_amount)), 0)
    into v_available
    from public.customer_credits
   where customer_id = v_inv.customer_id and not voided;
  if v_wanted > round(v_available, 2) then
    raise exception 'That is more credit than the customer has available.';
  end if;
  v_remaining := v_wanted;
  for v_credit in
    select * from public.customer_credits
     where customer_id = v_inv.customer_id and not voided
       and amount - amount_used - refunded_amount > 0
     order by created_at asc, id asc
  loop
    exit when v_remaining <= 0;
    v_take := round(least(
      v_credit.amount - v_credit.amount_used - v_credit.refunded_amount,
      v_remaining), 2);
    if v_take <= 0 then
      continue;
    end if;
    update public.customer_credits
       set amount_used = round(amount_used + v_take, 2)
     where id = v_credit.id
     returning * into v_credit;
    v_credits := v_credits || to_jsonb(v_credit);
    insert into public.invoice_payments
      (invoice_id, amount, payment_date, method, reference, note,
       credit_id, created_by)
    values
      (p_invoice_id, v_take, coalesce(p_today, current_date),
       'Credit', 'Credit applied', null, v_credit.id, auth.uid())
    returning * into v_payment;
    v_payments := v_payments || to_jsonb(v_payment);
    v_remaining := round(v_remaining - v_take, 2);
  end loop;
  v_inv := public.recompute_invoice(p_invoice_id);
  v_result := jsonb_build_object(
    'payments', v_payments,
    'payment', case when jsonb_array_length(v_payments) > 0
                    then v_payments -> (jsonb_array_length(v_payments) - 1)
                    else null end,
    'invoice', to_jsonb(v_inv),
    'credits', v_credits,
    'creditIdMissing', false);
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

-- Refund credit back out (Admin-only): refund event + refunded_amount
-- move together, capped at what is available.
create or replace function public.rpc_refund_credit(
  p_key uuid, p_credit_id uuid, p_amount numeric, p_refund_date date,
  p_method text, p_reference text, p_note text)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_credit public.customer_credits%rowtype;
  v_refund public.credit_refunds%rowtype;
  v_result jsonb;
begin
  perform public.require_admin('Only an Admin can refund customer credit.');
  v_replay := public.idem_claim(p_key, 'refund_credit', md5(
    coalesce(p_credit_id::text, '') || '|' || coalesce(p_amount::text, '')
    || '|' || coalesce(p_refund_date::text, '') || '|' || coalesce(p_method, '')
    || '|' || coalesce(p_reference, '') || '|' || coalesce(p_note, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  if not (v_amount > 0) then
    raise exception 'Enter a refund amount greater than $0.';
  end if;
  select * into v_credit from public.customer_credits
   where id = p_credit_id for update;
  if not found then
    raise exception 'Credit not found.';
  end if;
  if v_amount > round(case when v_credit.voided then 0
    else greatest(0, v_credit.amount - v_credit.amount_used
                      - v_credit.refunded_amount) end, 2) then
    raise exception 'That refund is more than the credit still available.';
  end if;
  insert into public.credit_refunds
    (credit_id, amount, refund_date, method, reference, note, recorded_by)
  values
    (p_credit_id, v_amount, coalesce(p_refund_date, current_date),
     coalesce(nullif(p_method, ''), 'Cash'),
     nullif(btrim(coalesce(p_reference, '')), ''),
     nullif(btrim(coalesce(p_note, '')), ''),
     auth.uid())
  returning * into v_refund;
  update public.customer_credits
     set refunded_amount = round(refunded_amount + v_amount, 2)
   where id = p_credit_id
   returning * into v_credit;
  v_result := jsonb_build_object(
    'refund', to_jsonb(v_refund), 'credit', to_jsonb(v_credit));
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- Accounts payable (Admin-only end to end)
-- ---------------------------------------------------------------------------
create or replace function public.rpc_save_bill(
  p_key uuid, p_bill jsonb)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_id uuid := nullif(p_bill ->> 'id', '')::uuid;
  v_amount numeric := round(coalesce((p_bill ->> 'amount')::numeric, 0), 2);
  v_bill public.vendor_bills%rowtype;
  v_result jsonb;
begin
  perform public.require_admin('Only an Admin can manage vendor bills.');
  v_replay := public.idem_claim(p_key, 'save_bill', md5(coalesce(p_bill::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  if nullif(p_bill ->> 'vendor_id', '') is null then
    raise exception 'Pick a vendor for this bill.';
  end if;
  if nullif(p_bill ->> 'bill_date', '') is null then
    raise exception 'Enter the bill date.';
  end if;
  if not (v_amount > 0) then
    raise exception 'Enter a bill amount greater than $0.';
  end if;
  if v_id is not null then
    select * into v_bill from public.vendor_bills where id = v_id for update;
    if not found then
      raise exception 'Bill not found.';
    end if;
    if v_bill.version is distinct from (p_bill ->> 'version')::integer then
      raise exception 'VERSION_CONFLICT:This bill was changed by someone else (version %, you had %). Reload and re-apply your changes.',
        v_bill.version, p_bill ->> 'version';
    end if;
    update public.vendor_bills set
      vendor_id = (p_bill ->> 'vendor_id')::uuid,
      bill_number = nullif(btrim(coalesce(p_bill ->> 'bill_number', '')), ''),
      bill_date = (p_bill ->> 'bill_date')::date,
      due_date = nullif(p_bill ->> 'due_date', '')::date,
      amount = v_amount,
      category = nullif(btrim(coalesce(p_bill ->> 'category', '')), ''),
      memo = nullif(btrim(coalesce(p_bill ->> 'memo', '')), '')
    where id = v_id;
    v_bill := public.recompute_bill(v_id);
  else
    insert into public.vendor_bills
      (vendor_id, bill_number, bill_date, due_date, amount, category,
       memo, status, balance_due, created_by)
    values
      ((p_bill ->> 'vendor_id')::uuid,
       nullif(btrim(coalesce(p_bill ->> 'bill_number', '')), ''),
       (p_bill ->> 'bill_date')::date,
       nullif(p_bill ->> 'due_date', '')::date,
       v_amount,
       nullif(btrim(coalesce(p_bill ->> 'category', '')), ''),
       nullif(btrim(coalesce(p_bill ->> 'memo', '')), ''),
       'Open', v_amount, auth.uid())
    returning * into v_bill;
  end if;
  v_result := to_jsonb(v_bill);
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

create or replace function public.rpc_record_bill_payment(
  p_key uuid, p_bill_id uuid, p_amount numeric, p_payment_date date,
  p_method text, p_reference text, p_note text)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_bill public.vendor_bills%rowtype;
  v_payment public.bill_payments%rowtype;
  v_result jsonb;
begin
  perform public.require_admin('Only an Admin can manage vendor bills.');
  v_replay := public.idem_claim(p_key, 'record_bill_payment', md5(
    coalesce(p_bill_id::text, '') || '|' || coalesce(p_amount::text, '')
    || '|' || coalesce(p_payment_date::text, '') || '|' || coalesce(p_method, '')
    || '|' || coalesce(p_reference, '') || '|' || coalesce(p_note, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  if not (v_amount > 0) then
    raise exception 'Enter a payment amount greater than $0.';
  end if;
  select * into v_bill from public.vendor_bills where id = p_bill_id for update;
  if not found then
    raise exception 'Bill not found.';
  end if;
  if v_bill.status = 'Void' then
    raise exception 'This bill is void — payments cannot be recorded on it.';
  end if;
  insert into public.bill_payments
    (bill_id, amount, payment_date, method, reference, note, recorded_by)
  values
    (p_bill_id, v_amount, coalesce(p_payment_date, current_date),
     coalesce(nullif(p_method, ''), 'Check'),
     nullif(btrim(coalesce(p_reference, '')), ''),
     nullif(btrim(coalesce(p_note, '')), ''),
     auth.uid())
  returning * into v_payment;
  v_bill := public.recompute_bill(p_bill_id);
  v_result := jsonb_build_object(
    'payment', to_jsonb(v_payment), 'bill', to_jsonb(v_bill));
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

create or replace function public.rpc_delete_bill_payment(
  p_key uuid, p_payment_id uuid, p_bill_id uuid)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_payment public.bill_payments%rowtype;
  v_bill public.vendor_bills%rowtype;
  v_result jsonb;
begin
  perform public.require_admin('Only an Admin can manage vendor bills.');
  v_replay := public.idem_claim(p_key, 'delete_bill_payment', md5(
    coalesce(p_payment_id::text, '') || '|' || coalesce(p_bill_id::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  select * into v_payment from public.bill_payments
   where id = p_payment_id for update;
  if found then
    delete from public.bill_payments where id = p_payment_id;
    v_bill := public.recompute_bill(v_payment.bill_id);
  else
    -- Already gone (retry without the original key): mirror the old
    -- behavior — recompute the named bill and report it.
    v_bill := public.recompute_bill(p_bill_id);
  end if;
  v_result := jsonb_build_object('bill', to_jsonb(v_bill));
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

-- Delete a bill only when it has no payments — checked and deleted in
-- one transaction, so a payment landing in between cannot be
-- cascade-deleted with the bill.
create or replace function public.rpc_delete_bill(
  p_key uuid, p_bill_id uuid)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_result jsonb;
begin
  perform public.require_admin('Only an Admin can manage vendor bills.');
  v_replay := public.idem_claim(p_key, 'delete_bill',
    md5(coalesce(p_bill_id::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  perform 1 from public.vendor_bills where id = p_bill_id for update;
  if exists (select 1 from public.bill_payments where bill_id = p_bill_id) then
    raise exception 'This bill has payments recorded — void it instead of deleting, so the payment history stays intact.';
  end if;
  delete from public.vendor_bills where id = p_bill_id;
  v_result := jsonb_build_object('deleted', true, 'id', p_bill_id);
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- Ticket save: header + lines + vehicle upsert + quote revision +
-- staged payments (new invoice) in one transaction. p_ticket carries
-- the header the app builds (target status, totals); balance/status
-- derivation from payments and issue/due dates are computed here from
-- the locked current row, mirroring sbSaveTicket + invoiceDatesOnSave.
-- ---------------------------------------------------------------------------
create or replace function public.rpc_save_ticket(
  p_key uuid, p_kind text, p_ticket jsonb, p_lines jsonb,
  p_staged_payments jsonb, p_today date)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_id uuid := nullif(p_ticket ->> 'id', '')::uuid;
  v_customer_id uuid := nullif(p_ticket ->> 'customer_id', '')::uuid;
  v_vehicle_id uuid;
  v_snapshot jsonb;
  v_salespeople uuid[];
  v_target_status text := p_ticket ->> 'status';
  v_terms text := coalesce(nullif(p_ticket ->> 'payment_terms', ''), 'COD');
  v_total numeric := round(coalesce((p_ticket ->> 'total')::numeric, 0), 2);
  v_quote public.quotes%rowtype;
  v_invoice public.invoices%rowtype;
  v_paid numeric;
  v_derived record;
  v_dates record;
  v_staged jsonb;
  v_staged_payments jsonb := '[]'::jsonb;
  v_payment public.invoice_payments%rowtype;
  v_invalid text;
  v_result jsonb;
begin
  perform public.require_active_user();
  if p_kind not in ('quote', 'invoice') then
    raise exception 'Unknown ticket kind.';
  end if;
  v_replay := public.idem_claim(p_key, 'save_ticket', md5(
    p_kind || '|' || coalesce(p_ticket::text, '')
    || '|' || coalesce(p_lines::text, '')
    || '|' || coalesce(p_staged_payments::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  select coalesce(array_agg(x::uuid), '{}') into v_salespeople
    from jsonb_array_elements_text(
      coalesce(p_ticket -> 'salesperson_ids', '[]'::jsonb)) x
   where nullif(x, '') is not null;
  if coalesce(array_length(v_salespeople, 1), 0) = 0 and auth.uid() is not null then
    v_salespeople := array[auth.uid()];
  end if;
  v_vehicle_id := public.upsert_vehicle_from_ticket(
    v_customer_id, p_ticket -> 'vehicle_snapshot');
  v_vehicle_id := coalesce(v_vehicle_id,
    nullif(p_ticket ->> 'vehicle_id', '')::uuid);
  v_snapshot := public.vehicle_snapshot_jsonb(
    p_ticket -> 'vehicle_snapshot', v_vehicle_id);

  if p_kind = 'quote' then
    if v_id is null then
      insert into public.quotes
        (number, idempotency_key, customer_id, vehicle_id, salesperson_ids,
         created_by, status, issue_date, expires_on, follow_up_on,
         po_number, payment_terms, customer_notes, internal_notes,
         customer_snapshot, vehicle_snapshot, labor_lump, subtotal,
         tax_total, total)
      values
        (public.next_quote_number(),
         nullif(p_ticket ->> 'idempotency_key', ''),
         v_customer_id, v_vehicle_id, v_salespeople, auth.uid(),
         coalesce(v_target_status, 'Open'),
         nullif(p_ticket ->> 'issue_date', '')::date,
         nullif(p_ticket ->> 'expires_on', '')::date,
         nullif(p_ticket ->> 'follow_up_on', '')::date,
         nullif(p_ticket ->> 'po_number', ''), v_terms,
         nullif(p_ticket ->> 'customer_notes', ''),
         nullif(p_ticket ->> 'internal_notes', ''),
         p_ticket -> 'customer_snapshot', v_snapshot,
         round(coalesce((p_ticket ->> 'labor_lump')::numeric, 0), 2),
         round(coalesce((p_ticket ->> 'subtotal')::numeric, 0), 2),
         round(coalesce((p_ticket ->> 'tax_total')::numeric, 0), 2),
         v_total)
      returning * into v_quote;
      perform public.sync_ticket_lines('quote', v_quote.id, p_lines);
    else
      select * into v_quote from public.quotes where id = v_id for update;
      if not found then
        raise exception 'Quote not found.';
      end if;
      if v_quote.version is distinct from (p_ticket ->> 'version')::integer then
        raise exception 'VERSION_CONFLICT:This quote was changed by someone else (version %, you had %). Reload and re-apply your changes — nothing was overwritten.',
          v_quote.version, p_ticket ->> 'version';
      end if;
      insert into public.quote_revisions
        (quote_id, revision_no, snapshot, created_by)
      values
        (v_id,
         coalesce((select max(revision_no) from public.quote_revisions
                    where quote_id = v_id), 0) + 1,
         to_jsonb(v_quote) || jsonb_build_object('lines', coalesce(
           (select jsonb_agg(to_jsonb(l) order by l.sort_order)
              from public.quote_lines l where l.quote_id = v_id),
           '[]'::jsonb)),
         auth.uid());
      perform public.sync_ticket_lines('quote', v_id, p_lines);
      update public.quotes set
        customer_id = v_customer_id,
        vehicle_id = v_vehicle_id,
        salesperson_ids = v_salespeople,
        status = coalesce(v_target_status, status),
        issue_date = nullif(p_ticket ->> 'issue_date', '')::date,
        expires_on = nullif(p_ticket ->> 'expires_on', '')::date,
        follow_up_on = nullif(p_ticket ->> 'follow_up_on', '')::date,
        po_number = nullif(p_ticket ->> 'po_number', ''),
        payment_terms = v_terms,
        customer_notes = nullif(p_ticket ->> 'customer_notes', ''),
        internal_notes = nullif(p_ticket ->> 'internal_notes', ''),
        customer_snapshot = p_ticket -> 'customer_snapshot',
        vehicle_snapshot = v_snapshot,
        labor_lump = round(coalesce((p_ticket ->> 'labor_lump')::numeric, 0), 2),
        subtotal = round(coalesce((p_ticket ->> 'subtotal')::numeric, 0), 2),
        tax_total = round(coalesce((p_ticket ->> 'tax_total')::numeric, 0), 2),
        total = v_total
      where id = v_id and version = (p_ticket ->> 'version')::integer
      returning * into v_quote;
      if not found then
        raise exception 'VERSION_CONFLICT:Save conflict — this record changed since you opened it. Reload and try again.';
      end if;
    end if;
    v_result := jsonb_build_object(
      'ticket', to_jsonb(v_quote), 'staged_payments', '[]'::jsonb);
    perform public.idem_store(p_key, v_result);
    return v_result;
  end if;

  -- Invoice.
  if v_id is null then
    select * into v_derived from public.derive_invoice_balance(
      v_total, 0, coalesce(v_target_status, 'Draft'),
      v_target_status = 'Billed');
    insert into public.invoices
      (number, idempotency_key, quote_id, customer_id, vehicle_id,
       salesperson_ids, created_by, status, issue_date, due_date,
       po_number, payment_terms, customer_notes, internal_notes,
       customer_snapshot, vehicle_snapshot, labor_lump, subtotal,
       tax_total, total, balance_due)
    values
      (public.next_invoice_number(),
       nullif(p_ticket ->> 'idempotency_key', ''),
       nullif(p_ticket ->> 'quote_id', '')::uuid,
       v_customer_id, v_vehicle_id, v_salespeople, auth.uid(),
       v_derived.status, null, null,
       nullif(p_ticket ->> 'po_number', ''), v_terms,
       nullif(p_ticket ->> 'customer_notes', ''),
       nullif(p_ticket ->> 'internal_notes', ''),
       p_ticket -> 'customer_snapshot', v_snapshot,
       round(coalesce((p_ticket ->> 'labor_lump')::numeric, 0), 2),
       round(coalesce((p_ticket ->> 'subtotal')::numeric, 0), 2),
       round(coalesce((p_ticket ->> 'tax_total')::numeric, 0), 2),
       v_total, v_derived.balance_due)
    returning * into v_invoice;
    perform public.sync_ticket_lines('invoice', v_invoice.id, p_lines);
    -- Staged payments (entered while the invoice was being written)
    -- land in the same transaction; the form's overpay confirm rides
    -- along, exactly as the old post-save recordPayment loop did.
    for v_staged in
      select * from jsonb_array_elements(coalesce(p_staged_payments, '[]'::jsonb))
    loop
      if not (round(coalesce((v_staged ->> 'amount')::numeric, 0), 2) > 0) then
        raise exception 'Enter a payment amount greater than $0.';
      end if;
      v_invalid := public.validate_payment_target(
        v_invoice.number, v_invoice.status, v_invoice.balance_due,
        v_invoice.total, (v_staged ->> 'amount')::numeric, true, 'payment');
      if v_invalid is not null then
        raise exception '%', v_invalid;
      end if;
      insert into public.invoice_payments
        (invoice_id, amount, payment_date, method, reference, note, created_by)
      values
        (v_invoice.id,
         round((v_staged ->> 'amount')::numeric, 2),
         coalesce(nullif(v_staged ->> 'payment_date', '')::date,
                  coalesce(p_today, current_date)),
         coalesce(nullif(v_staged ->> 'method', ''), 'Cash'),
         nullif(btrim(coalesce(v_staged ->> 'reference', '')), ''),
         nullif(btrim(coalesce(v_staged ->> 'note', '')), ''),
         auth.uid())
      returning * into v_payment;
      v_staged_payments := v_staged_payments || to_jsonb(v_payment);
    end loop;
    if jsonb_array_length(v_staged_payments) > 0 then
      v_invoice := public.recompute_invoice(v_invoice.id);
    end if;
  else
    select * into v_invoice from public.invoices where id = v_id for update;
    if not found then
      raise exception 'Invoice not found.';
    end if;
    if v_invoice.version is distinct from (p_ticket ->> 'version')::integer then
      raise exception 'VERSION_CONFLICT:This invoice was changed by someone else (version %, you had %). Reload and re-apply your changes — nothing was overwritten.',
        v_invoice.version, p_ticket ->> 'version';
    end if;
    select coalesce(sum(amount), 0) into v_paid
      from public.invoice_payments where invoice_id = v_id;
    select * into v_derived from public.derive_invoice_balance(
      v_total, v_paid, coalesce(v_target_status, v_invoice.status),
      v_target_status = 'Billed' or v_invoice.issue_date is not null);
    select * into v_dates from public.invoice_dates_on_save(
      false, v_invoice.status, v_invoice.issue_date, v_invoice.due_date,
      v_invoice.payment_terms, v_derived.status, v_terms,
      coalesce(p_today, current_date));
    -- Lines before the header update (batch 1 ordering): a save that
    -- flips the invoice to Paid must land its lines while the parent
    -- is still in its old, editable status for the line guard.
    perform public.sync_ticket_lines('invoice', v_id, p_lines);
    update public.invoices set
      customer_id = v_customer_id,
      vehicle_id = v_vehicle_id,
      salesperson_ids = v_salespeople,
      status = v_derived.status,
      issue_date = v_dates.issue_date,
      due_date = v_dates.due_date,
      po_number = nullif(p_ticket ->> 'po_number', ''),
      payment_terms = v_terms,
      customer_notes = nullif(p_ticket ->> 'customer_notes', ''),
      internal_notes = nullif(p_ticket ->> 'internal_notes', ''),
      customer_snapshot = p_ticket -> 'customer_snapshot',
      vehicle_snapshot = v_snapshot,
      labor_lump = round(coalesce((p_ticket ->> 'labor_lump')::numeric, 0), 2),
      subtotal = round(coalesce((p_ticket ->> 'subtotal')::numeric, 0), 2),
      tax_total = round(coalesce((p_ticket ->> 'tax_total')::numeric, 0), 2),
      total = v_total,
      balance_due = v_derived.balance_due,
      quote_id = nullif(p_ticket ->> 'quote_id', '')::uuid
    where id = v_id and version = (p_ticket ->> 'version')::integer
    returning * into v_invoice;
    if not found then
      raise exception 'VERSION_CONFLICT:Save conflict — this record changed since you opened it. Reload and try again.';
    end if;
  end if;
  v_result := jsonb_build_object(
    'ticket', to_jsonb(v_invoice), 'staged_payments', v_staged_payments);
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

-- Convert a quote to an invoice, optionally billing it in the same
-- step (Complete & bill). Lines and totals come from the database
-- quote, not the caller's copy. The convert:<quote_id> key plus the
-- quote row lock make duplicate conversion impossible; a replay or a
-- second convert returns the existing invoice.
create or replace function public.rpc_convert_quote(
  p_key uuid, p_quote_id uuid, p_tax_rate numeric, p_bill boolean,
  p_today date)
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
  v_dates record;
  v_result jsonb;
begin
  perform public.require_active_user();
  v_replay := public.idem_claim(p_key, 'convert_quote', md5(
    coalesce(p_quote_id::text, '') || '|' || coalesce(p_tax_rate::text, '')
    || '|' || coalesce(p_bill::text, '')));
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
    if v_quote.status <> 'Open' then
      raise exception 'Only an Open quote can be converted — reopen it first.';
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
    insert into public.invoice_lines
      (invoice_id, product_id, part_number, description, quantity,
       unit_price, labor_amount, discount, taxable, line_kind,
       line_total, sort_order)
    select v_invoice.id, null, part_number, description, quantity,
           unit_price, labor_amount, 0, taxable, 'part',
           round(quantity * unit_price, 2),
           (row_number() over (order by sort_order) - 1)::integer
      from public.quote_lines where quote_id = p_quote_id;
    update public.quotes set converted_invoice_id = v_invoice.id
     where id = p_quote_id;
  end if;
  if coalesce(p_bill, false) then
    -- The old two-step's second half (setTicketStatus 'Billed'),
    -- including its date rules, now in the same transaction.
    select * into v_dates from public.invoice_dates_on_save(
      false, v_invoice.status, v_invoice.issue_date, v_invoice.due_date,
      v_invoice.payment_terms, 'Billed', v_invoice.payment_terms,
      coalesce(p_today, current_date));
    update public.invoices set
      status = 'Billed',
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

-- Complete & bill an already-Open invoice: re-stamp billing/due dates;
-- Issued becomes Billed, Partially Paid keeps its status. Expected
-- version = the row the user was looking at (H-6).
create or replace function public.rpc_bill_invoice(
  p_key uuid, p_invoice_id uuid, p_expected_version integer, p_today date)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_invoice public.invoices%rowtype;
  v_dates record;
  v_result jsonb;
begin
  perform public.require_active_user();
  v_replay := public.idem_claim(p_key, 'bill_invoice', md5(
    coalesce(p_invoice_id::text, '')
    || '|' || coalesce(p_expected_version::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  select * into v_invoice from public.invoices
   where id = p_invoice_id for update;
  if not found then
    raise exception 'Invoice not found.';
  end if;
  if p_expected_version is not null
     and v_invoice.version is distinct from p_expected_version then
    raise exception 'VERSION_CONFLICT:Billing conflict — this invoice changed since you opened it. Reload and try again.';
  end if;
  if v_invoice.status not in ('Issued', 'Partially Paid') then
    raise exception 'Only an open invoice can be billed.';
  end if;
  select * into v_dates from public.invoice_billing_dates(
    v_invoice.payment_terms, coalesce(p_today, current_date));
  update public.invoices set
    issue_date = v_dates.issue_date,
    due_date = v_dates.due_date,
    status = case when v_invoice.status = 'Issued' then 'Billed' else status end
  where id = p_invoice_id
  returning * into v_invoice;
  v_result := to_jsonb(v_invoice);
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

-- Status change (issue a Draft, void, mark Lost/reopen): one update,
-- but with the caller's expected version and an idempotency key so a
-- retry cannot restamp dates or conflict with itself (H-6).
create or replace function public.rpc_set_ticket_status(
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
    if p_status = 'Billed' then
      select * into v_dates from public.invoice_dates_on_save(
        false, v_invoice.status, v_invoice.issue_date, v_invoice.due_date,
        v_invoice.payment_terms, 'Billed', v_invoice.payment_terms,
        coalesce(p_today, current_date));
      v_issue := v_dates.issue_date;
      v_due := v_dates.due_date;
    else
      v_issue := v_invoice.issue_date;
      v_due := v_invoice.due_date;
    end if;
    update public.invoices set
      status = p_status,
      balance_due = case when p_status = 'Paid' then 0 else balance_due end,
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

-- End of Day cost entry, with the caller's expected version (H-6):
-- concurrent cost entries conflict instead of silently overwriting.
create or replace function public.rpc_set_invoice_cost(
  p_key uuid, p_invoice_id uuid, p_cost numeric,
  p_expected_version integer)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_invoice public.invoices%rowtype;
  v_result jsonb;
begin
  perform public.require_active_user();
  v_replay := public.idem_claim(p_key, 'set_invoice_cost', md5(
    coalesce(p_invoice_id::text, '') || '|' || coalesce(p_cost::text, '')
    || '|' || coalesce(p_expected_version::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  select * into v_invoice from public.invoices
   where id = p_invoice_id for update;
  if not found then
    raise exception 'Invoice not found.';
  end if;
  if p_expected_version is not null
     and v_invoice.version is distinct from p_expected_version then
    raise exception 'VERSION_CONFLICT:Cost change conflict — reload and try again.';
  end if;
  update public.invoices
     set cost_of_goods = case when p_cost is null then null
                              else round(p_cost, 2) end
   where id = p_invoice_id
   returning * into v_invoice;
  v_result := to_jsonb(v_invoice);
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

-- One open-balance import row, whole: optional customer creation,
-- invoice with its QuickBooks number, one line, prior-payments row.
-- Duplicate numbers (current or previous) are re-checked here, so
-- re-importing a file imports nothing twice. Admin-only.
create or replace function public.rpc_import_open_invoice(
  p_key uuid, p_row jsonb)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_replay jsonb;
  v_number text := p_row ->> 'number';
  v_customer_id uuid := nullif(p_row ->> 'customer_id', '')::uuid;
  v_customer public.customers%rowtype;
  v_amount numeric := round(coalesce((p_row ->> 'amount')::numeric, 0), 2);
  v_balance numeric := round(coalesce((p_row ->> 'balance')::numeric, 0), 2);
  v_invoice public.invoices%rowtype;
  v_result jsonb;
begin
  perform public.require_admin('Only an Admin can import open balances.');
  v_replay := public.idem_claim(p_key, 'import_open_invoice',
    md5(coalesce(p_row::text, '')));
  if v_replay is not null then
    return v_replay;
  end if;
  if exists (
    select 1 from public.invoices
     where lower(btrim(number)) = lower(btrim(coalesce(v_number, '')))
        or exists (select 1 from unnest(previous_numbers) n
                    where lower(btrim(n)) = lower(btrim(coalesce(v_number, ''))))
  ) then
    raise exception 'Duplicate invoice number — skipped.';
  end if;
  if v_customer_id is null and p_row -> 'create_customer' is not null then
    insert into public.customers
      (company, customer_type, tax_exempt, payment_terms)
    values
      (p_row -> 'create_customer' ->> 'company', 'Retail', false,
       coalesce(nullif(p_row -> 'create_customer' ->> 'payment_terms', ''),
                'Net 30'))
    returning * into v_customer;
    v_customer_id := v_customer.id;
  end if;
  if v_customer_id is null then
    raise exception 'No customer for this invoice.';
  end if;
  insert into public.invoices
    (number, customer_id, vehicle_id, salesperson_ids, status,
     issue_date, due_date, po_number, payment_terms, customer_notes,
     internal_notes, customer_snapshot, vehicle_snapshot, labor_lump,
     subtotal, tax_total, total, balance_due, created_by)
  values
    (v_number, v_customer_id, null, '{}', p_row ->> 'status',
     nullif(p_row ->> 'date', '')::date,
     nullif(p_row ->> 'due_date', '')::date,
     null,
     coalesce(nullif(p_row ->> 'payment_terms', ''), 'Net 30'),
     null, 'Imported from QuickBooks (open balance)',
     p_row -> 'customer_snapshot', null, 0,
     v_amount, 0, v_amount, v_balance, auth.uid())
  returning * into v_invoice;
  insert into public.invoice_lines
    (invoice_id, product_id, part_number, description, quantity,
     unit_price, labor_amount, discount, taxable, line_kind,
     line_total, sort_order)
  values
    (v_invoice.id, null, null,
     coalesce(nullif(p_row ->> 'memo', ''), 'Imported from QuickBooks'),
     1, v_amount, 0, 0, false, 'part', v_amount, 0);
  if round(v_amount - v_balance, 2) > 0 then
    insert into public.invoice_payments
      (invoice_id, amount, payment_date, method, reference, note, created_by)
    values
      (v_invoice.id, round(v_amount - v_balance, 2),
       nullif(p_row ->> 'date', '')::date,
       'Other', 'QuickBooks import',
       'Prior payments imported from QuickBooks', auth.uid());
  end if;
  v_result := jsonb_build_object(
    'invoice_id', v_invoice.id,
    'customer_id', v_customer_id,
    'customer', case when v_customer.id is not null
                     then to_jsonb(v_customer) else null end);
  perform public.idem_store(p_key, v_result);
  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants: helpers are internal (definer RPCs call them as owner);
-- RPCs are authenticated-only, never anon/public. Each RPC checks
-- is_active_user / is_admin inside.
-- ---------------------------------------------------------------------------
revoke execute on function public.idem_claim(uuid, text, text) from public, anon, authenticated;
revoke execute on function public.idem_store(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.require_active_user() from public, anon, authenticated;
revoke execute on function public.require_admin(text) from public, anon, authenticated;
revoke execute on function public.derive_invoice_balance(numeric, numeric, text, boolean) from public, anon, authenticated;
revoke execute on function public.derive_bill_balance(numeric, numeric, text) from public, anon, authenticated;
revoke execute on function public.money_text(numeric) from public, anon, authenticated;
revoke execute on function public.validate_payment_target(text, text, numeric, numeric, numeric, boolean, text) from public, anon, authenticated;
revoke execute on function public.recompute_invoice(uuid) from public, anon, authenticated;
revoke execute on function public.recompute_bill(uuid) from public, anon, authenticated;
revoke execute on function public.invoice_dates_on_save(boolean, text, date, date, text, text, text, date) from public, anon, authenticated;
revoke execute on function public.invoice_billing_dates(text, date) from public, anon, authenticated;
revoke execute on function public.normalize_vin(text) from public, anon, authenticated;
revoke execute on function public.upsert_vehicle_from_ticket(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.vehicle_snapshot_jsonb(jsonb, uuid) from public, anon, authenticated;
revoke execute on function public.sync_ticket_lines(text, uuid, jsonb) from public, anon, authenticated;

revoke execute on function public.rpc_record_payment(uuid, uuid, numeric, date, text, text, text, boolean) from public, anon;
revoke execute on function public.rpc_delete_payment(uuid, uuid) from public, anon;
revoke execute on function public.rpc_receive_payment(uuid, uuid, numeric, date, text, text, text, boolean, jsonb) from public, anon;
revoke execute on function public.rpc_apply_credit(uuid, uuid, numeric, boolean, date) from public, anon;
revoke execute on function public.rpc_refund_credit(uuid, uuid, numeric, date, text, text, text) from public, anon;
revoke execute on function public.rpc_save_bill(uuid, jsonb) from public, anon;
revoke execute on function public.rpc_record_bill_payment(uuid, uuid, numeric, date, text, text, text) from public, anon;
revoke execute on function public.rpc_delete_bill_payment(uuid, uuid, uuid) from public, anon;
revoke execute on function public.rpc_delete_bill(uuid, uuid) from public, anon;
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
grant execute on function public.rpc_refund_credit(uuid, uuid, numeric, date, text, text, text) to authenticated;
grant execute on function public.rpc_save_bill(uuid, jsonb) to authenticated;
grant execute on function public.rpc_record_bill_payment(uuid, uuid, numeric, date, text, text, text) to authenticated;
grant execute on function public.rpc_delete_bill_payment(uuid, uuid, uuid) to authenticated;
grant execute on function public.rpc_delete_bill(uuid, uuid) to authenticated;
grant execute on function public.rpc_save_ticket(uuid, text, jsonb, jsonb, jsonb, date) to authenticated;
grant execute on function public.rpc_convert_quote(uuid, uuid, numeric, boolean, date) to authenticated;
grant execute on function public.rpc_bill_invoice(uuid, uuid, integer, date) to authenticated;
grant execute on function public.rpc_set_ticket_status(uuid, text, uuid, text, text, integer, date) to authenticated;
grant execute on function public.rpc_set_invoice_cost(uuid, uuid, numeric, integer) to authenticated;
grant execute on function public.rpc_import_open_invoice(uuid, jsonb) to authenticated;
