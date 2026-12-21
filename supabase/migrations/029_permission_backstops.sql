-- 029_permission_backstops.sql — run once in the live Supabase SQL Editor.
--
-- Bug hunt batch 1 (Dec 21, 2026): the database enforces what the UI
-- already gates. Findings C-1, C-2, C-3, C-4, H-8, plus riders H-9
-- (attribution), H-10 (audit holes), M-8 (anon access), M-9 (numbering
-- RPC grants). Full report:
-- goals/pickup-outfitters-accounting-software/files/bug-hunt-2026-12-21.md
--
-- Shape of the fix: policy tightening + BEFORE trigger guards. Admins
-- (is_admin()) are exempt from the guards — corrections, imports,
-- renumber, void, refunds all keep working. auth.uid() IS NULL (SQL
-- Editor / service role) is also exempt: that is Bill's own dashboard
-- access, and it is how the first Admin profile gets created.
--
-- Sequencing: deploy the matching app code first or with this migration.
-- Two app orderings matter (both in this commit):
--   1. sbSaveTicket syncs lines BEFORE the header update, so a save that
--      flips an invoice to Paid does not strand its own line edits
--      behind the new line guard.
--   2. sbApplyCredit spends the credit (amount_used) BEFORE inserting
--      the method='Credit' payment, so the payment guard can verify the
--      credit was actually spent.
-- Until this migration runs, the app behaves exactly as before.
--
-- Idempotent — safe to re-run. Depends on public.is_admin(),
-- public.is_active_user(), public.audit_trigger() from schema.sql.

-- ---------------------------------------------------------------------------
-- Helper: terms -> days, mirroring termsDays() in src/lib/tickets.js
-- ('Net 30' -> 30, 'Due on receipt'/'COD' -> 0, anything else -> 30).
-- COD due dates are NULL, handled by the caller, not here.
-- ---------------------------------------------------------------------------
create or replace function public.terms_days(p_terms text)
returns integer
language sql immutable
set search_path = public
as $$
  select case
    when lower(btrim(coalesce(p_terms, ''))) in ('due on receipt', 'due upon receipt', 'cod') then 0
    when lower(coalesce(p_terms, '')) ~ 'net\s*[0-9]+'
      then (substring(lower(p_terms) from 'net\s*([0-9]+)'))::integer
    else 30
  end;
$$;

-- ---------------------------------------------------------------------------
-- H-10: audit_trigger() must survive tables whose key is not a uuid `id`
-- (product_costs keys on product_id; settings id is integer 1), and must
-- not log noise: chat-seen stamps on profiles and the numbering RPCs'
-- settings.next_* mirrors are not business events.
-- ---------------------------------------------------------------------------
create or replace function public.audit_trigger()
returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  v_id text;
begin
  if tg_op = 'UPDATE' and tg_table_name = 'profiles'
     and (v_old - 'chat_seen_at') = (v_new - 'chat_seen_at') then
    return new;
  end if;
  if tg_op = 'UPDATE' and tg_table_name = 'settings'
     and (v_old - 'next_invoice_number' - 'next_quote_number' - 'updated_at')
       = (v_new - 'next_invoice_number' - 'next_quote_number' - 'updated_at') then
    return new;
  end if;
  v_id := coalesce(v_old ->> 'id', v_new ->> 'id',
                   v_old ->> 'product_id', v_new ->> 'product_id');
  insert into public.audit_log (table_name, record_id, action, changed_by, before_data, after_data)
  values (
    tg_table_name,
    case when v_id ~ '^[0-9a-fA-F-]{36}$' then v_id::uuid end,
    tg_op,
    auth.uid(),
    v_old,
    v_new
  );
  return coalesce(new, old);
end;
$$;

-- H-10: audit the money lines, catalog + costs, profiles (role changes),
-- and settings. (customers/vehicles/quotes/invoices/payments/AP/credits
-- were already audited.)
do $$
declare t text;
begin
  for t in select unnest(array[
    'invoice_lines','quote_lines','products','product_costs','profiles','settings'
  ]) loop
    execute format(
      'drop trigger if exists z_audit_log on public.%I; ' ||
      'create trigger z_audit_log after insert or update or delete on public.%I ' ||
      'for each row execute function public.audit_trigger()', t, t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- C-1 + H-9: profiles. Only an Admin inserts a profile row (the app has
-- no self-provisioning: Admin creates the Auth user, then the profile).
-- Non-Admin updates may touch chat_seen_at only — name/email/role/
-- active/MFA are Admin-set, so a Sales user cannot impersonate Bill by
-- renaming their own profile.
-- ---------------------------------------------------------------------------
drop policy if exists "profiles insert" on public.profiles;
create policy "profiles insert" on public.profiles for insert
  with check (public.is_admin());

create or replace function public.profiles_guard()
returns trigger
language plpgsql security definer
set search_path = public
as $$
begin
  if auth.uid() is null or public.is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    raise exception 'Only an Admin can create a user profile';
  end if;
  if old.id is distinct from new.id
     or old.name is distinct from new.name
     or old.email is distinct from new.email
     or old.role is distinct from new.role
     or old.active is distinct from new.active
     or old.mfa_enrolled is distinct from new.mfa_enrolled
     or old.created_at is distinct from new.created_at then
    raise exception 'Only an Admin can change profile name, email, role, active status, or MFA status';
  end if;
  return new;
end;
$$;
drop trigger if exists profiles_guard on public.profiles;
create trigger profiles_guard before insert or update on public.profiles
  for each row execute function public.profiles_guard();

-- ---------------------------------------------------------------------------
-- H-8: customer editing is a Sales function and the save syncs children
-- delete-then-reinsert. Delete on contacts/addresses was Admin-only, so
-- for Sales the delete silently no-opped (RLS) and every save duplicated
-- contacts/addresses. Trade-off, deliberate: any active user can now
-- delete contact/address rows (they can already edit them to anything).
-- ---------------------------------------------------------------------------
drop policy if exists "contacts delete admin" on public.contacts;
drop policy if exists "contacts delete active" on public.contacts;
create policy "contacts delete active" on public.contacts for delete
  using (public.is_active_user());
drop policy if exists "addresses delete admin" on public.customer_addresses;
drop policy if exists "addresses delete active" on public.customer_addresses;
create policy "addresses delete active" on public.customer_addresses for delete
  using (public.is_active_user());

-- ---------------------------------------------------------------------------
-- C-4: invoice header guard. Non-Admin matrix (Admin/SQL exempt):
--   INSERT  status Draft/Issued only, no issue/due dates (creation is
--           not billing), balance_due = total, no previous numbers,
--           not void/closed, no cost. (Fake-import shape is blocked;
--           a hand-numbered Draft/Open invoice is the same thing the
--           UI lets Sales create, so numbering itself is not policed.)
--   UPDATE  Paid/Void/closed: no changes at all (as before).
--           Immutable: id, number, previous_numbers, idempotency_key,
--           quote_id, created_by/at, accounting_period_closed,
--           void_reason. Renumber stays Admin-RPC-only.
--           salesperson_ids: changeable only while Draft.
--           customer_id: changeable only while Draft, except linking a
--           walk-in (null -> customer, the save-as-customer flow).
--           Status: Draft->Draft/Billed/Partially Paid/Paid;
--           Issued->Issued/Billed/Partially Paid/Paid;
--           Billed->Billed/Partially Paid/Paid;
--           Partially Paid->Partially Paid/Paid/Billed.
--           Never ->Void, never back to Draft, never Draft->Issued.
--           Dates: issue_date may change only from a billable state
--           (Draft/Issued/Partially Paid) and only to today (or
--           yesterday, timezone slack) — no backdating the terms clock.
--           A changed due_date must equal issue + terms (COD -> null;
--           Draft -> null). An unchanged due date is always allowed
--           (legacy/imported dates survive ordinary edits).
--           Money: when total/balance/status changes, balance_due must
--           equal total - payments; ->Paid requires payments covering
--           the total; ->Partially Paid requires a payment exists.
--           (Billed with payments stays allowed: issuing a Draft that
--           has a deposit is a real flow — H-15 owns its status label.)
--   cost_of_goods keeps the existing rule: Sales may set it except on
--   Paid/Void/closed (End of Day). Invoices are audited.
-- ---------------------------------------------------------------------------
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
drop trigger if exists invoice_guard on public.invoices;
create trigger invoice_guard before insert or update on public.invoices
  for each row execute function public.invoice_guard();

-- ---------------------------------------------------------------------------
-- C-4: quote header guard. Non-Admin: insert Open/unconverted only;
-- Lost quotes may only be reopened (status-only change); converted
-- quotes are frozen; setting converted_invoice_id (the conversion
-- itself) must be the only change; number/salespeople immutable after
-- creation. Open-quote editing is otherwise unchanged.
-- ---------------------------------------------------------------------------
create or replace function public.quote_guard()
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
drop trigger if exists quote_guard on public.quotes;
create trigger quote_guard before insert or update on public.quotes
  for each row execute function public.quote_guard();

-- ---------------------------------------------------------------------------
-- C-4: line guard. Non-Admin line writes (insert/update/delete) only
-- while the parent is editable: invoice Draft/Issued/Billed/Partially
-- Paid, quote Open and unconverted. Delete policies already said this;
-- insert/update did not. (App syncs lines before the header update so
-- a save flipping to Paid still lands its lines — see header note.)
-- ---------------------------------------------------------------------------
create or replace function public.line_guard()
returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  v_status text;
  v_converted uuid;
begin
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
drop trigger if exists line_guard on public.invoice_lines;
create trigger line_guard before insert or update or delete on public.invoice_lines
  for each row execute function public.line_guard();
drop trigger if exists line_guard on public.quote_lines;
create trigger line_guard before insert or update or delete on public.quote_lines
  for each row execute function public.line_guard();

-- ---------------------------------------------------------------------------
-- C-3 + H-9: invoice_payments. UPDATE becomes Admin-only (the app never
-- updates a payment; PATCHing amount to 0 was delete-by-another-name).
-- INSERT guard: attribution forced; non-Admin amount > 0, parent not
-- Paid/Void, and a method='Credit' payment must be backed by credit
-- actually spent (sum of amount_used for the customer covers all Credit
-- payments incl. this one) — so credit cannot be forged at the counter
-- without spending a real credit. sbApplyCredit spends first, then
-- inserts (see header note).
-- ---------------------------------------------------------------------------
drop policy if exists "invoice_payments update active" on public.invoice_payments;
drop policy if exists "invoice_payments update admin" on public.invoice_payments;
create policy "invoice_payments update admin" on public.invoice_payments for update
  using (public.is_admin()) with check (public.is_admin());

create or replace function public.invoice_payment_guard()
returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  v_status text;
  v_customer uuid;
  v_used numeric;
  v_credit_paid numeric;
begin
  if auth.uid() is not null then
    new.created_by := auth.uid();
  end if;
  if auth.uid() is null or public.is_admin() then
    return new;
  end if;
  if not (new.amount > 0) then
    raise exception 'A payment amount must be greater than $0';
  end if;
  select status, customer_id into v_status, v_customer
    from public.invoices where id = new.invoice_id;
  if v_status is null or v_status in ('Paid', 'Void') then
    raise exception 'Payments cannot be recorded on a Paid or Void invoice';
  end if;
  if new.method = 'Credit' then
    if v_customer is null then
      raise exception 'Credit can only be applied to an invoice with a customer record';
    end if;
    select coalesce(sum(amount_used), 0) into v_used
      from public.customer_credits where customer_id = v_customer;
    select coalesce(sum(p.amount), 0) into v_credit_paid
      from public.invoice_payments p
      join public.invoices i on i.id = p.invoice_id
      where i.customer_id = v_customer and p.method = 'Credit';
    if v_used < v_credit_paid + new.amount - 0.005 then
      raise exception 'Credit payments must be backed by customer credit actually spent';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists invoice_payment_guard on public.invoice_payments;
create trigger invoice_payment_guard before insert on public.invoice_payments
  for each row execute function public.invoice_payment_guard();

-- ---------------------------------------------------------------------------
-- C-2 + H-9: customer credits/refunds. Creating a credit (memo or
-- unapplied remainder) and recording/updating a refund are Admin-only
-- in the database now, matching the UI (Receive payment and the Money
-- section are Admin surfaces; no Sales flow inserts a credit).
-- Non-Admin UPDATE (applying credit at the counter) may only increase
-- amount_used, never past amount - refunded_amount, nothing else moves.
-- ---------------------------------------------------------------------------
drop policy if exists "customer_credits insert active" on public.customer_credits;
drop policy if exists "customer_credits insert admin" on public.customer_credits;
create policy "customer_credits insert admin" on public.customer_credits for insert
  with check (public.is_admin());
drop policy if exists "credit_refunds insert active" on public.credit_refunds;
drop policy if exists "credit_refunds insert admin" on public.credit_refunds;
create policy "credit_refunds insert admin" on public.credit_refunds for insert
  with check (public.is_admin());
drop policy if exists "credit_refunds update active" on public.credit_refunds;
drop policy if exists "credit_refunds update admin" on public.credit_refunds;
create policy "credit_refunds update admin" on public.credit_refunds for update
  using (public.is_admin()) with check (public.is_admin());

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

create or replace function public.credit_refund_guard()
returns trigger
language plpgsql security definer
set search_path = public
as $$
begin
  if auth.uid() is not null then
    new.recorded_by := auth.uid();
  end if;
  if not (new.amount > 0) then
    raise exception 'A refund amount must be greater than $0';
  end if;
  return new;
end;
$$;
drop trigger if exists credit_refund_guard on public.credit_refunds;
create trigger credit_refund_guard before insert on public.credit_refunds
  for each row execute function public.credit_refund_guard();

-- Credit invariants as constraints too (table was empty at migration
-- time; the app maintains these on every write).
alter table public.customer_credits drop constraint if exists customer_credits_amounts_check;
alter table public.customer_credits add constraint customer_credits_amounts_check
  check (amount > 0 and amount_used >= 0 and refunded_amount >= 0
         and amount_used + refunded_amount <= amount + 0.005);

-- ---------------------------------------------------------------------------
-- H-9: attribution on the remaining insert surfaces — you can post/note/
-- photograph/close as yourself or anonymously (null, the walk-in note
-- path), never as someone else.
-- ---------------------------------------------------------------------------
drop policy if exists "shop_messages insert active" on public.shop_messages;
create policy "shop_messages insert active" on public.shop_messages for insert
  with check (public.is_active_user() and author_id = auth.uid());
drop policy if exists "customer_notes insert active" on public.customer_notes;
create policy "customer_notes insert active" on public.customer_notes for insert
  with check (public.is_active_user() and (created_by is null or created_by = auth.uid()));
drop policy if exists "product_notes insert active" on public.product_notes;
create policy "product_notes insert active" on public.product_notes for insert
  with check (public.is_active_user() and (created_by is null or created_by = auth.uid()));
drop policy if exists "customer_photos insert active" on public.customer_photos;
create policy "customer_photos insert active" on public.customer_photos for insert
  with check (public.is_active_user() and (created_by is null or created_by = auth.uid()));
drop policy if exists "product_photos insert active" on public.product_photos;
create policy "product_photos insert active" on public.product_photos for insert
  with check (public.is_active_user() and (created_by is null or created_by = auth.uid()));
drop policy if exists "quote_revisions insert active" on public.quote_revisions;
create policy "quote_revisions insert active" on public.quote_revisions for insert
  with check (public.is_active_user() and (created_by is null or created_by = auth.uid()));
drop policy if exists "end_of_day_added insert active" on public.end_of_day_added;
create policy "end_of_day_added insert active" on public.end_of_day_added for insert
  with check (public.is_active_user() and (added_by is null or added_by = auth.uid()));
drop policy if exists "end_of_day_closes insert active" on public.end_of_day_closes;
create policy "end_of_day_closes insert active" on public.end_of_day_closes for insert
  with check (public.is_active_user() and (closed_by is null or closed_by = auth.uid()));

-- ---------------------------------------------------------------------------
-- M-8: products_public was a plain view (runs as owner, bypasses RLS)
-- readable by anon. Make it respect the caller's RLS and revoke anon.
-- The app does not use this view; authenticated select stays for API use.
-- ---------------------------------------------------------------------------
alter view public.products_public set (security_invoker = true);
revoke all on public.products_public from public, anon;
grant select on public.products_public to authenticated;

-- ---------------------------------------------------------------------------
-- M-9 + M-8: RPC functions default to EXECUTE for PUBLIC. The numbering
-- RPCs already raise for non-active users and the admin RPCs for
-- non-Admins; now anon/public cannot call them at all. Authenticated
-- keeps execute (RLS policies call is_admin/is_active_user as the
-- querying role). Sales can still draw a number by creating a ticket —
-- that is the job; abandoned saves burning a number is inherent.
-- ---------------------------------------------------------------------------
revoke execute on function public.is_admin() from public, anon;
revoke execute on function public.is_active_user() from public, anon;
revoke execute on function public.mark_chat_seen() from public, anon;
revoke execute on function public.public_settings() from public, anon;
revoke execute on function public.next_invoice_number() from public, anon;
revoke execute on function public.next_quote_number() from public, anon;
revoke execute on function public.admin_set_next_invoice_number(integer) from public, anon;
revoke execute on function public.admin_set_next_quote_number(integer) from public, anon;
revoke execute on function public.admin_renumber_invoice(uuid, text) from public, anon;
revoke execute on function public.terms_days(text) from public, anon;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.is_active_user() to authenticated;
grant execute on function public.mark_chat_seen() to authenticated;
grant execute on function public.public_settings() to authenticated;
grant execute on function public.next_invoice_number() to authenticated;
grant execute on function public.next_quote_number() to authenticated;
grant execute on function public.admin_set_next_invoice_number(integer) to authenticated;
grant execute on function public.admin_set_next_quote_number(integer) to authenticated;
grant execute on function public.admin_renumber_invoice(uuid, text) to authenticated;
grant execute on function public.terms_days(text) to authenticated;
