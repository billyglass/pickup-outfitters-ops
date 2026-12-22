-- 035_medium_money_data_fixes.sql — run once in the live Supabase SQL Editor.
--
-- Bug hunt batch 6c (Dec 21, 2026): Medium money/data-integrity fixes.
--   M-2  line rounding normalized in sync + line guard (qty/price/labor
--        2dp, line_total recomputed from rounded values).
--   M-3  customer_credits.credit_seq — deterministic oldest-first order
--        when created_at ties (backfilled by created_at, id).
--   M-7  photo buckets: 5 MB + image MIME limits, path scoping to an
--        existing customer/product, delete own-or-Admin (objects and
--        rows), storage_path not repointable by non-Admins.
--   M-9  next_*_number no longer directly callable (ticket RPCs are
--        SECURITY DEFINER and still allocate); cost_of_goods changes
--        only through rpc_set_invoice_cost (End of Day), even for
--        Admin direct PATCH. SQL Editor (no auth.uid) stays exempt.
--   M-11 quotes.converted_invoice_id FK ON DELETE SET NULL — deleting
--        a converted invoice unlinks the quote instead of orphaning it.
--   M-12 auto-numbering skips previous numbers; renumber onto another
--        invoice's previous number is rejected (own previous allowed,
--        deduped).
--   M-15 one vehicle per (customer, VIN): existing same-customer
--        duplicates merge into the earliest record (tickets repointed,
--        blanks filled), partial unique indexes, upsert same-customer
--        only with advisory lock — a ticket never merges into another
--        customer's vehicle.
--   M-16 cleared vehicle fields stay cleared (explicit snapshot, no
--        stale vehicle_id coalesce in save/convert).
--   M-20 walk-in invoices/quotes forced COD, walk-in due date null.
--   M-22 rpc_set_ticket_status transition matrix (no Paid->Billed
--        resurrection, converted quote status frozen).
--
-- Sequencing: deploy the matching app code first, then run this.
-- Pre-migration the app already behaves correctly except: direct
-- next-number calls still work, cost PATCH still works, photo delete
-- is still any-active at the DB (UI already restricts), and credit
-- order falls back to created_at + id. Idempotent — safe to re-run.
-- The batch-5 scrub wrappers are preserved: impl functions stay
-- execute-revoked, wrappers scrub cost/due for Sales.


-- ---------------------------------------------------------------------------
-- M-3: credit_seq — insertion sequence breaking created_at ties.
-- ---------------------------------------------------------------------------
alter table public.customer_credits
  add column if not exists credit_seq bigint;
update public.customer_credits c
   set credit_seq = ranked.seq
  from (
    select id,
           coalesce((select max(credit_seq) from public.customer_credits), 0)
             + row_number() over (order by created_at asc, id asc) as seq
      from public.customer_credits
     where credit_seq is null
  ) ranked
 where c.id = ranked.id;
create sequence if not exists public.customer_credits_credit_seq_seq;
do $$
declare v_max bigint;
begin
  select max(credit_seq) into v_max from public.customer_credits;
  if v_max is null then
    perform setval('public.customer_credits_credit_seq_seq', 1, false);
  else
    perform setval('public.customer_credits_credit_seq_seq', v_max, true);
  end if;
end $$;
alter table public.customer_credits
  alter column credit_seq set default nextval('public.customer_credits_credit_seq_seq');
alter table public.customer_credits
  alter column credit_seq set not null;
create unique index if not exists customer_credits_credit_seq_idx
  on public.customer_credits (credit_seq);
grant usage, select on sequence public.customer_credits_credit_seq_seq
  to authenticated;


-- M-9/M-20: invoice guard (batch-1 matrix preserved).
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
    if new.status not in ('Draft', 'Issued') then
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
    if new.status = 'Paid' and not (new.total > 0 and v_paid >= new.total - 0.005) then
      raise exception 'An invoice can only become Paid when payments cover the total';
    end if;
    if new.status = 'Partially Paid' and not (v_paid > 0) then
      raise exception 'An invoice can only become Partially Paid when a payment exists';
    end if;
  end if;
  return new;
end;
$$;


-- M-20: quote guard walk-in COD (batch-1 matrix preserved).
create or replace function public.quote_guard()
returns trigger
language plpgsql security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and auth.uid() is not null then
    new.created_by := auth.uid();
  end if;
  if auth.uid() is not null and new.customer_id is null then
    new.payment_terms := 'COD';
  end if;
  if auth.uid() is null or public.is_admin() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.status <> 'Open' or new.converted_invoice_id is not null then
      raise exception 'Only an Admin can create a quote that is not Open';
    end if;
    return new;
  end if;

  if old.id is distinct from new.id
     or old.number is distinct from new.number
     or old.idempotency_key is distinct from new.idempotency_key
     or old.created_by is distinct from new.created_by
     or old.created_at is distinct from new.created_at
     or old.salesperson_ids is distinct from new.salesperson_ids then
    raise exception 'Only an Admin can change a quote number or its salespeople after creation';
  end if;
  if old.converted_invoice_id is not null then
    raise exception 'A converted quote can only be changed by an Admin';
  end if;
  if new.converted_invoice_id is not null then
    -- The conversion write itself: nothing else may ride along.
    if old.customer_id is distinct from new.customer_id
       or old.vehicle_id is distinct from new.vehicle_id
       or old.status is distinct from new.status
       or old.issue_date is distinct from new.issue_date
       or old.expires_on is distinct from new.expires_on
       or old.follow_up_on is distinct from new.follow_up_on
       or old.po_number is distinct from new.po_number
       or old.payment_terms is distinct from new.payment_terms
       or old.customer_notes is distinct from new.customer_notes
       or old.internal_notes is distinct from new.internal_notes
       or old.customer_snapshot is distinct from new.customer_snapshot
       or old.vehicle_snapshot is distinct from new.vehicle_snapshot
       or old.subtotal is distinct from new.subtotal
       or old.tax_total is distinct from new.tax_total
       or old.total is distinct from new.total
       or old.labor_lump is distinct from new.labor_lump then
      raise exception 'Converting a quote cannot change the quote itself';
    end if;
    return new;
  end if;
  if old.status = 'Lost' then
    if new.status <> 'Open'
       or old.customer_id is distinct from new.customer_id
       or old.vehicle_id is distinct from new.vehicle_id
       or old.issue_date is distinct from new.issue_date
       or old.expires_on is distinct from new.expires_on
       or old.follow_up_on is distinct from new.follow_up_on
       or old.po_number is distinct from new.po_number
       or old.payment_terms is distinct from new.payment_terms
       or old.customer_notes is distinct from new.customer_notes
       or old.internal_notes is distinct from new.internal_notes
       or old.customer_snapshot is distinct from new.customer_snapshot
       or old.vehicle_snapshot is distinct from new.vehicle_snapshot
       or old.subtotal is distinct from new.subtotal
       or old.tax_total is distinct from new.tax_total
       or old.total is distinct from new.total
       or old.labor_lump is distinct from new.labor_lump then
      raise exception 'A Lost quote can only be reopened; editing it takes an Admin';
    end if;
  end if;
  return new;
end;
$$;


-- M-2: line guard rounding (batch-1 parent checks preserved).
create or replace function public.line_guard()
returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  v_status text;
  v_converted uuid;
begin
  -- M-2: one rounding rule at the DB boundary — stored qty/price/labor
  -- are 2dp and line_total is recomputed from the rounded values, so
  -- stored values, totals, and print always agree.
  if tg_op in ('INSERT', 'UPDATE') then
    new.quantity := round(coalesce(new.quantity, 1), 2);
    new.unit_price := round(coalesce(new.unit_price, 0), 2);
    new.labor_amount := round(coalesce(new.labor_amount, 0), 2);
    new.line_total := round(new.quantity * new.unit_price, 2);
  end if;
  if auth.uid() is null or public.is_admin() then
    return coalesce(new, old);
  end if;
  if tg_table_name = 'invoice_lines' then
    if tg_op in ('UPDATE', 'DELETE') then
      select status into v_status from public.invoices where id = old.invoice_id;
      if v_status is null or v_status not in ('Draft', 'Issued', 'Billed', 'Partially Paid') then
        raise exception 'Lines on a Paid or Void invoice can only be changed by an Admin';
      end if;
    end if;
    if tg_op in ('INSERT', 'UPDATE') then
      select status into v_status from public.invoices where id = new.invoice_id;
      if v_status is null or v_status not in ('Draft', 'Issued', 'Billed', 'Partially Paid') then
        raise exception 'Lines on a Paid or Void invoice can only be changed by an Admin';
      end if;
    end if;
  else
    if tg_op in ('UPDATE', 'DELETE') then
      select status, converted_invoice_id into v_status, v_converted
        from public.quotes where id = old.quote_id;
      if v_status is null or v_status <> 'Open' or v_converted is not null then
        raise exception 'Lines on a Lost or converted quote can only be changed by an Admin';
      end if;
    end if;
    if tg_op in ('INSERT', 'UPDATE') then
      select status, converted_invoice_id into v_status, v_converted
        from public.quotes where id = new.quote_id;
      if v_status is null or v_status <> 'Open' or v_converted is not null then
        raise exception 'Lines on a Lost or converted quote can only be changed by an Admin';
      end if;
    end if;
  end if;
  return coalesce(new, old);
end;
$$;


-- M-3: credit guard freezes credit_seq for non-Admins.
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
     or old.created_at is distinct from new.created_at
     or old.credit_seq is distinct from new.credit_seq then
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


-- M-12: auto-numbering skips previous numbers too.
create or replace function public.next_invoice_number()
returns text
language plpgsql security definer
set search_path = public
as $$
declare
  v_prefix text;
  v_num bigint;
begin
  if not public.is_active_user() then
    raise exception 'Not an active user';
  end if;
  select invoice_prefix into v_prefix from public.settings where id = 1;
  -- Separate system: invoices draw from invoice_number_seq only.
  -- Loop: a manually-set number may sit ahead of the sequence, so skip
  -- any candidate that is already on an invoice.
  loop
    v_num := nextval('invoice_number_seq');
    exit when not exists (
      select 1 from public.invoices
       where number = v_prefix || v_num::text
          or (v_prefix || v_num::text) = any (coalesce(previous_numbers, '{}'))
    );
  end loop;
  update public.settings set next_invoice_number = v_num + 1 where id = 1;
  return v_prefix || v_num::text;
end;
$$;

create or replace function public.next_quote_number()
returns text
language plpgsql security definer
set search_path = public
as $$
declare
  v_prefix text;
  v_num bigint;
begin
  if not public.is_active_user() then
    raise exception 'Not an active user';
  end if;
  select quote_prefix into v_prefix from public.settings where id = 1;
  -- Separate system: quotes draw from quote_number_seq only.
  loop
    v_num := nextval('quote_number_seq');
    exit when not exists (
      select 1 from public.quotes where number = v_prefix || v_num::text
    );
  end loop;
  update public.settings set next_quote_number = v_num + 1 where id = 1;
  return v_prefix || v_num::text;
end;
$$;


-- M-9: numbering is internal — direct calls burn sequence numbers.
-- Ticket creation calls these from SECURITY DEFINER RPCs (owner
-- context), so creation keeps working; the legacy direct-call
-- fallback is retired by this revoke.
revoke execute on function public.next_invoice_number()
  from public, anon, authenticated;
revoke execute on function public.next_quote_number()
  from public, anon, authenticated;


-- M-12: renumber previous-number collisions.
create or replace function public.admin_renumber_invoice(p_invoice_id uuid, p_new_number text)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_old text;
begin
  if not public.is_admin() then
    raise exception 'Admin only';
  end if;
  if p_new_number is null or btrim(p_new_number) = '' then
    raise exception 'New number must not be empty';
  end if;
  select number into v_old from public.invoices where id = p_invoice_id;
  if v_old is null then raise exception 'Invoice not found'; end if;
  if exists (select 1 from public.invoices where number = p_new_number and id <> p_invoice_id) then
    raise exception 'That invoice number is already in use';
  end if;
  -- M-12: another invoice's previous number stays reserved for search.
  if exists (
    select 1 from public.invoices
     where id <> p_invoice_id
       and p_new_number = any (coalesce(previous_numbers, '{}'))
  ) then
    raise exception 'That number was a previous number of another invoice and stays reserved for searching it';
  end if;
  -- No cross-table quote check: quotes use QT-A numbers, which can never
  -- equal an INV- number, so a manual INV-1005 is fine even if QT-A1005 exists.
  update public.invoices
    set number = p_new_number,
        previous_numbers = coalesce((
          select array_agg(x order by ord)
            from (
              select x, min(ord) as ord
                from unnest(array_append(coalesce(previous_numbers, '{}'), v_old))
                     with ordinality as u(x, ord)
               where x <> p_new_number
               group by x
            ) deduped
        ), '{}')
    where id = p_invoice_id;
  -- The invoice sequence is deliberately NOT advanced here. A manual
  -- number never moves the next automatic number; if the sequence later
  -- reaches a manually-set number, next_invoice_number() skips it.
  -- (The UPDATE above fires the audit trigger, so the renumber — old
  -- number to new number — is recorded in audit_log automatically.)
end;
$$;


-- ---------------------------------------------------------------------------
-- M-11: converted quote link is a real FK; deleting the invoice
-- unlinks the quote (visible again) instead of orphaning it.
-- ---------------------------------------------------------------------------
update public.quotes q
   set converted_invoice_id = null
 where q.converted_invoice_id is not null
   and not exists (
     select 1 from public.invoices i where i.id = q.converted_invoice_id
   );
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'quotes_converted_invoice_fk'
       and conrelid = 'public.quotes'::regclass
  ) then
    alter table public.quotes
      add constraint quotes_converted_invoice_fk
      foreign key (converted_invoice_id)
      references public.invoices (id) on delete set null;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- M-15: one vehicle per (customer, VIN). Merge existing same-customer
-- duplicates into the earliest record first (tickets repointed,
-- keeper blanks filled from duplicates), then partial unique indexes.
-- The same VIN under DIFFERENT customers stays allowed (Bill's rule:
-- warn, don't block) — each customer keeps their own record.
-- ---------------------------------------------------------------------------
drop table if exists pg_temp.vehicle_dedupe_map;
create temp table vehicle_dedupe_map as
select id as dupe_id,
       first_value(id) over (
         partition by customer_id, vin_normalized
         order by created_at asc, id asc
       ) as keeper_id
  from public.vehicles
 where vin_normalized <> '';
delete from vehicle_dedupe_map where dupe_id = keeper_id;
update public.vehicles k set
  year = coalesce(k.year, d.year),
  make = coalesce(k.make, d.make),
  model = coalesce(k.model, d.model),
  bed_size = coalesce(k.bed_size, d.bed_size),
  fleet_unit = coalesce(k.fleet_unit, d.fleet_unit),
  color = coalesce(k.color, d.color),
  plate = coalesce(k.plate, d.plate),
  notes = coalesce(k.notes, d.notes)
  from vehicle_dedupe_map m
  join public.vehicles d on d.id = m.dupe_id
 where k.id = m.keeper_id;
update public.quotes q set vehicle_id = m.keeper_id
  from vehicle_dedupe_map m where q.vehicle_id = m.dupe_id;
update public.invoices i set vehicle_id = m.keeper_id
  from vehicle_dedupe_map m where i.vehicle_id = m.dupe_id;
delete from public.vehicles v
 using vehicle_dedupe_map m where v.id = m.dupe_id;
drop table vehicle_dedupe_map;
create unique index if not exists vehicles_customer_vin_unique
  on public.vehicles (customer_id, vin_normalized)
  where vin_normalized <> '' and customer_id is not null;
create unique index if not exists vehicles_walkin_vin_unique
  on public.vehicles (vin_normalized)
  where vin_normalized <> '' and customer_id is null;


-- M-15: vehicle upsert same-customer only, atomic.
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
  -- M-15: serialize same (customer, VIN) upserts; only ever link or
  -- merge the SAME customer's record (null = walk-in pool).
  perform pg_advisory_xact_lock(hashtext(
    coalesce(p_customer_id::text, 'walk-in') || ':' || v_vin));
  select * into v_existing from public.vehicles
   where vin_normalized = v_vin
     and customer_id is not distinct from p_customer_id
   order by created_at asc, id asc
   limit 1
   for update;
  if not found then
    begin
      insert into public.vehicles
        (customer_id, vin, year, make, model, bed_size, fleet_unit, color)
      values
        (p_customer_id, v_vin,
         case when v_year is null then null else v_year::numeric::integer end,
         v_make, v_model, v_bed, v_fleet, v_color)
      returning id into v_existing.id;
      return v_existing.id;
    exception when unique_violation then
      select * into v_existing from public.vehicles
       where vin_normalized = v_vin
         and customer_id is not distinct from p_customer_id
       order by created_at asc, id asc
       limit 1
       for update;
    end;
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


revoke execute on function public.upsert_vehicle_from_ticket(uuid, jsonb)
  from public, anon, authenticated;


-- M-16: explicit vehicle snapshot.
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
  -- M-16: always explicit — cleared fields stay cleared, never
  -- resurrect the previous snapshot.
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


revoke execute on function public.vehicle_snapshot_jsonb(jsonb, uuid)
  from public, anon, authenticated;


-- M-2: line sync rounding.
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
  v_qty numeric;
  v_price numeric;
  v_labor numeric;
begin
  execute format('select coalesce(array_agg(id), ''{}'') from public.%I where %I = $1',
                 v_table, v_fk)
    into v_existing using p_parent_id;
  for v_line in select * from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) loop
    v_id := nullif(v_line ->> 'id', '')::uuid;
    -- M-2: round once, line_total from rounded values.
    v_qty := round(coalesce((v_line ->> 'quantity')::numeric, 1), 2);
    v_price := round(coalesce((v_line ->> 'unit_price')::numeric, 0), 2);
    v_labor := round(coalesce((v_line ->> 'labor_amount')::numeric, 0), 2);
    if v_id is not null then
      execute format(
        'update public.%I set product_id = null, part_number = $1, '
        'description = $2, quantity = $3, unit_price = $4, '
        'labor_amount = $5, discount = 0, taxable = $6, '
        'line_kind = ''part'', line_total = $7, sort_order = $8 '
        'where id = $9 and %I = $10', v_table, v_fk)
      using nullif(v_line ->> 'part_number', ''),
            coalesce(v_line ->> 'description', ''),
            v_qty, v_price, v_labor,
            coalesce((v_line ->> 'taxable')::boolean, false),
            round(v_qty * v_price, 2),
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
          v_qty, v_price, v_labor,
          coalesce((v_line ->> 'taxable')::boolean, false),
          round(v_qty * v_price, 2),
          coalesce((v_line ->> 'sort_order')::integer, 0);
  end loop;
  execute format(
    'delete from public.%I where %I = $1 and id = any($2) and not (id = any($3))',
    v_table, v_fk)
  using p_parent_id, v_existing, v_keep;
end;
$$;


revoke execute on function public.sync_ticket_lines(text, uuid, jsonb)
  from public, anon, authenticated;


-- M-16/M-20: save-ticket impl (scrub wrapper preserved).
create or replace function public.rpc_save_ticket_impl(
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
  v_terms text := case when v_customer_id is null then 'COD'
                       else coalesce(nullif(p_ticket ->> 'payment_terms', ''), 'COD') end;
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
  -- M-16: no stale vehicle_id fallback — no VIN means no link.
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


revoke execute on function public.rpc_save_ticket_impl(uuid, text, jsonb, jsonb, jsonb, date)
  from public, anon, authenticated;


-- M-16/M-20: convert impl (scrub wrapper preserved).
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


-- M-3: apply-credit oldest-first by credit_seq (wrapper preserved).
create or replace function public.rpc_apply_credit_impl(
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
   order by created_at asc, credit_seq asc, id asc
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
     order by created_at asc, credit_seq asc, id asc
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


revoke execute on function public.rpc_apply_credit_impl(uuid, uuid, numeric, boolean, date)
  from public, anon, authenticated;


-- M-22/M-20: set-status impl transitions (wrapper preserved).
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
    -- M-22: quote transitions Open->Lost / Lost->Open only; a
    -- converted quote's status is frozen.
    if v_quote.converted_invoice_id is not null
       and p_status is distinct from v_quote.status then
      raise exception 'This quote was converted to an invoice — its status cannot change.';
    end if;
    if not ((v_quote.status = 'Open' and p_status in ('Open', 'Lost'))
         or (v_quote.status = 'Lost' and p_status in ('Lost', 'Open'))) then
      raise exception 'A quote cannot move from % to %.', v_quote.status, p_status;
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
    -- M-22: transition matrix — no resurrection (Paid->Billed etc.).
    if not (
      (v_invoice.status = 'Draft' and p_status in ('Draft', 'Billed', 'Void')) or
      (v_invoice.status = 'Issued' and p_status in ('Issued', 'Billed', 'Void')) or
      (v_invoice.status = 'Billed' and p_status in ('Billed', 'Void')) or
      (v_invoice.status = 'Partially Paid' and p_status in ('Partially Paid', 'Void')) or
      (v_invoice.status = 'Paid' and p_status in ('Paid', 'Void')) or
      (v_invoice.status = 'Void' and p_status = 'Void')
    ) then
      raise exception 'An invoice cannot move from % to % this way.',
        v_invoice.status, p_status;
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
    if v_invoice.customer_id is null then
      v_due := null;
    end if;
    update public.invoices set
      payment_terms = case when v_invoice.customer_id is null
                           then 'COD' else payment_terms end,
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


-- M-9: set-cost impl sets app.cost_write (wrapper preserved).
create or replace function public.rpc_set_invoice_cost_impl(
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
  -- M-9: the one sanctioned cost write (invoice_guard checks this).
  perform set_config('app.cost_write', '1', true);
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


revoke execute on function public.rpc_set_invoice_cost_impl(uuid, uuid, numeric, integer)
  from public, anon, authenticated;


-- ---------------------------------------------------------------------------
-- M-7: photo storage — bucket limits, path scoping, own-or-Admin
-- delete. Existing photos keep working: the app has always uploaded
-- to '<parent-id>/<file>' as the signed-in user, which is exactly
-- what these policies require. Legacy rows with created_by null
-- become Admin-delete-only. INSERT policies deliberately do not check
-- owner = auth.uid(): the Storage API populates owner itself, and an
-- insert-time owner check can reject legitimate uploads; path scoping
-- + active-user + bucket MIME/size limits are the insert boundary.
-- ---------------------------------------------------------------------------
update storage.buckets
   set file_size_limit = 5242880,
       allowed_mime_types = array[
         'image/jpeg', 'image/png', 'image/gif', 'image/webp',
         'image/heic', 'image/heif', 'image/avif']
 where id in ('customer-photos', 'product-photos');

drop policy if exists "customer photos upload" on storage.objects;
create policy "customer photos upload" on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'customer-photos'
    and public.is_active_user()
    and case
      when split_part(name, '/', 1) ~
           '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      then exists (
        select 1 from public.customers cust
         where cust.id = split_part(objects.name, '/', 1)::uuid)
      else false
    end
  );
drop policy if exists "customer photos view" on storage.objects;
create policy "customer photos view" on storage.objects for select
  to authenticated
  using (
    bucket_id = 'customer-photos'
    and public.is_active_user()
    and case
      when split_part(name, '/', 1) ~
           '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      then exists (
        select 1 from public.customers cust
         where cust.id = split_part(objects.name, '/', 1)::uuid)
      else false
    end
  );
drop policy if exists "customer photos delete" on storage.objects;
create policy "customer photos delete" on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'customer-photos'
    and (owner = auth.uid() or public.is_admin())
  );
drop policy if exists "customer photos update" on storage.objects;

drop policy if exists "product photos upload" on storage.objects;
create policy "product photos upload" on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'product-photos'
    and public.is_active_user()
    and case
      when split_part(name, '/', 1) ~
           '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      then exists (
        select 1 from public.products prod
         where prod.id = split_part(objects.name, '/', 1)::uuid)
      else false
    end
  );
drop policy if exists "product photos view" on storage.objects;
create policy "product photos view" on storage.objects for select
  to authenticated
  using (
    bucket_id = 'product-photos'
    and public.is_active_user()
    and case
      when split_part(name, '/', 1) ~
           '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      then exists (
        select 1 from public.products prod
         where prod.id = split_part(objects.name, '/', 1)::uuid)
      else false
    end
  );
drop policy if exists "product photos delete" on storage.objects;
create policy "product photos delete" on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'product-photos'
    and (owner = auth.uid() or public.is_admin())
  );
drop policy if exists "product photos update" on storage.objects;

-- Photo rows: attribution forced, path must sit under its parent,
-- non-Admin cannot repoint storage_path/parent/creator, and only the
-- uploader (or Admin) may update/delete a row.
create or replace function public.photo_row_guard()
returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  v_parent_new text;
  v_parent_old text;
begin
  v_parent_new := case when tg_table_name = 'customer_photos'
                       then to_jsonb(new) ->> 'customer_id'
                       else to_jsonb(new) ->> 'product_id' end;
  if tg_op = 'INSERT' then
    if auth.uid() is not null then
      new.created_by := auth.uid();
    end if;
    if new.storage_path is null
       or split_part(new.storage_path, '/', 1) <> v_parent_new then
      raise exception 'A photo file must live under its own record folder';
    end if;
    return new;
  end if;
  if auth.uid() is null or public.is_admin() then
    return new;
  end if;
  v_parent_old := case when tg_table_name = 'customer_photos'
                       then to_jsonb(old) ->> 'customer_id'
                       else to_jsonb(old) ->> 'product_id' end;
  if old.created_by is distinct from auth.uid() then
    raise exception 'Only the person who uploaded this photo, or an Admin, can change it';
  end if;
  if old.id is distinct from new.id
     or v_parent_old is distinct from v_parent_new
     or old.storage_path is distinct from new.storage_path
     or old.created_by is distinct from new.created_by
     or old.created_at is distinct from new.created_at then
    raise exception 'A photo cannot be moved to another record or file';
  end if;
  return new;
end;
$$;
revoke execute on function public.photo_row_guard()
  from public, anon, authenticated;
drop trigger if exists photo_row_guard on public.customer_photos;
create trigger photo_row_guard before insert or update
  on public.customer_photos
  for each row execute function public.photo_row_guard();
drop trigger if exists photo_row_guard on public.product_photos;
create trigger photo_row_guard before insert or update
  on public.product_photos
  for each row execute function public.photo_row_guard();

drop policy if exists "customer_photos update active" on public.customer_photos;
create policy "customer_photos update active" on public.customer_photos for update
  using (public.is_admin() or created_by = auth.uid())
  with check (public.is_admin() or created_by = auth.uid());
drop policy if exists "customer_photos delete active" on public.customer_photos;
create policy "customer_photos delete active" on public.customer_photos for delete
  using (public.is_admin() or created_by = auth.uid());
drop policy if exists "product_photos update active" on public.product_photos;
create policy "product_photos update active" on public.product_photos for update
  using (public.is_admin() or created_by = auth.uid())
  with check (public.is_admin() or created_by = auth.uid());
drop policy if exists "product_photos delete active" on public.product_photos;
create policy "product_photos delete active" on public.product_photos for delete
  using (public.is_admin() or created_by = auth.uid());

