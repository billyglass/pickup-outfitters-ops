-- 027_accounts_payable.sql — run once in the live Supabase SQL Editor.
--
-- Accounts Payable (Phase 3, Dec 21, 2026): vendor records, vendor
-- bills, bill payments, aging, duplicate-bill warnings — Admin-only end
-- to end (every policy requires is_admin(); stricter than
-- invoice_payments on purpose, AP money never reaches Sales).
--
-- IMPORTANT — scaffolding reshape: the Phase 1 schema already created
-- empty vendors / vendor_bills / vendor_payments tables in an older
-- shape (vendors.name, vendor_bills.vendor_invoice_number + status
-- 'Unpaid', vendor_payments.vendor_bill_id). No UI ever wrote to them.
-- This migration reshapes those tables in place to the AP shape
-- (company, bill_number, memo, bill_payments.bill_id/recorded_by,
-- status Open/Partially Paid/Paid/Void) instead of creating parallel
-- tables. Every step is guarded, so it is also correct on a fresh
-- database where the scaffolding never existed, and safe to re-run.
-- No data is deleted: renames and backfills preserve any rows present.
--
-- Sequencing: the code deploy that uses these tables must land before
-- or with this migration. Until it runs, the Payables tab loads empty
-- and any save shows "Payables isn't ready yet — the update is still
-- deploying" instead of breaking the page. Nothing else in the app
-- reads these tables, so no other tab is affected either way.
--
-- Depends on public.is_admin(), public.set_updated_at(), and
-- public.audit_trigger() from schema.sql.
--
-- Idempotent — safe to re-run.

-- 1. vendor_payments -> bill_payments (only when the scaffolding table
--    exists and the new name is still free).
do $$
begin
  if exists (select 1 from information_schema.tables
             where table_schema = 'public' and table_name = 'vendor_payments')
     and not exists (select 1 from information_schema.tables
             where table_schema = 'public' and table_name = 'bill_payments') then
    alter table public.vendor_payments rename to bill_payments;
  end if;
end $$;

-- 2. Create any missing table in the final AP shape (fresh databases).
create table if not exists public.vendors (
  id uuid primary key default gen_random_uuid(),
  company text not null,
  contact_name text,
  phone text,
  email text,
  street text,
  city text,
  state text,
  zip text,
  payment_terms text not null default 'Net 30',
  tax_id text,
  is_1099 boolean not null default false,
  notes text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  version integer not null default 1
);

create table if not exists public.vendor_bills (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null references public.vendors (id),
  bill_number text,
  bill_date date not null,
  due_date date,
  amount numeric(12,2) not null,
  balance_due numeric(12,2) not null,
  category text,
  memo text,
  status text not null default 'Open'
    check (status in ('Open', 'Partially Paid', 'Paid', 'Void')),
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  version integer not null default 1
);

create table if not exists public.bill_payments (
  id uuid primary key default gen_random_uuid(),
  bill_id uuid not null references public.vendor_bills (id) on delete cascade,
  amount numeric(12,2) not null,
  payment_date date not null,
  method text,
  reference text,
  note text,
  recorded_by uuid,
  created_at timestamptz not null default now()
);

-- 3. Rename scaffolding columns to the AP names (guarded: only when the
--    old name exists and the new one does not).
do $$
declare
  r record;
begin
  for r in select * from (values
    ('vendors', 'name', 'company'),
    ('vendor_bills', 'vendor_invoice_number', 'bill_number'),
    ('vendor_bills', 'notes', 'memo'),
    ('bill_payments', 'vendor_bill_id', 'bill_id'),
    ('bill_payments', 'created_by', 'recorded_by')
  ) as t(tbl, old_col, new_col) loop
    if exists (select 1 from information_schema.columns
               where table_schema = 'public' and table_name = r.tbl and column_name = r.old_col)
       and not exists (select 1 from information_schema.columns
               where table_schema = 'public' and table_name = r.tbl and column_name = r.new_col) then
      execute format('alter table public.%I rename column %I to %I', r.tbl, r.old_col, r.new_col);
    end if;
  end loop;
end $$;

-- 4. Add any columns the scaffolding shape was missing.
alter table public.vendors add column if not exists street text;
alter table public.vendors add column if not exists city text;
alter table public.vendors add column if not exists state text;
alter table public.vendors add column if not exists zip text;
alter table public.vendors add column if not exists tax_id text;
alter table public.vendors add column if not exists is_1099 boolean not null default false;
alter table public.vendors add column if not exists active boolean not null default true;
alter table public.bill_payments add column if not exists note text;

-- 5. Backfill + defaults + not-nulls.
update public.vendors set payment_terms = 'Net 30'
  where payment_terms is null or btrim(payment_terms) = '';
alter table public.vendors alter column payment_terms set default 'Net 30';
alter table public.vendors alter column payment_terms set not null;

update public.vendor_bills set bill_date = created_at::date where bill_date is null;
alter table public.vendor_bills alter column bill_date set not null;
alter table public.vendor_bills alter column amount drop default;
alter table public.vendor_bills alter column balance_due drop default;

-- 6. Bill status: drop the scaffolding check FIRST (it would reject the
--    new 'Open' value), map old statuses, then add the AP check.
alter table public.vendor_bills drop constraint if exists vendor_bills_status_check;
update public.vendor_bills set status = 'Open' where status in ('Unpaid', 'Overdue');
alter table public.vendor_bills
  add constraint vendor_bills_status_check
  check (status in ('Open', 'Partially Paid', 'Paid', 'Void'));
alter table public.vendor_bills alter column status set default 'Open';

-- 7. Indexes.
create index if not exists vendor_bills_vendor_idx on public.vendor_bills (vendor_id);
create index if not exists vendor_bills_status_idx on public.vendor_bills (status);
create index if not exists vendor_bills_due_date_idx on public.vendor_bills (due_date);
create index if not exists bill_payments_bill_idx on public.bill_payments (bill_id);

-- 8. RLS: Admin-only end to end. Drop the scaffolding for-all policies,
--    then one policy per operation, each requiring is_admin().
alter table public.vendors enable row level security;
alter table public.vendor_bills enable row level security;
alter table public.bill_payments enable row level security;

drop policy if exists "vendors admin only" on public.vendors;
drop policy if exists "vendor_bills admin only" on public.vendor_bills;
drop policy if exists "vendor_payments admin only" on public.bill_payments;

drop policy if exists "vendors admin select" on public.vendors;
create policy "vendors admin select" on public.vendors for select
  using (public.is_admin());
drop policy if exists "vendors admin insert" on public.vendors;
create policy "vendors admin insert" on public.vendors for insert
  with check (public.is_admin());
drop policy if exists "vendors admin update" on public.vendors;
create policy "vendors admin update" on public.vendors for update
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists "vendors admin delete" on public.vendors;
create policy "vendors admin delete" on public.vendors for delete
  using (public.is_admin());

drop policy if exists "vendor_bills admin select" on public.vendor_bills;
create policy "vendor_bills admin select" on public.vendor_bills for select
  using (public.is_admin());
drop policy if exists "vendor_bills admin insert" on public.vendor_bills for insert
  with check (public.is_admin());
drop policy if exists "vendor_bills admin update" on public.vendor_bills for update
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists "vendor_bills admin delete" on public.vendor_bills;
create policy "vendor_bills admin delete" on public.vendor_bills for delete
  using (public.is_admin());

drop policy if exists "bill_payments admin select" on public.bill_payments;
create policy "bill_payments admin select" on public.bill_payments for select
  using (public.is_admin());
drop policy if exists "bill_payments admin insert" on public.bill_payments for insert
  with check (public.is_admin());
drop policy if exists "bill_payments admin update" on public.bill_payments for update
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists "bill_payments admin delete" on public.bill_payments;
create policy "bill_payments admin delete" on public.bill_payments for delete
  using (public.is_admin());

-- 9. Triggers: updated_at/version bump on vendors + vendor_bills (the
--    scaffolding already had these; recreated so a fresh database gets
--    them too), and audit logging on all three AP tables — money
--    tables get an audit trail, same as invoices/invoice_payments.
drop trigger if exists a_set_updated_at on public.vendors;
create trigger a_set_updated_at before update on public.vendors
  for each row execute function public.set_updated_at();
drop trigger if exists a_set_updated_at on public.vendor_bills;
create trigger a_set_updated_at before update on public.vendor_bills
  for each row execute function public.set_updated_at();

drop trigger if exists z_audit_log on public.vendors;
create trigger z_audit_log after insert or update or delete on public.vendors
  for each row execute function public.audit_trigger();
drop trigger if exists z_audit_log on public.vendor_bills;
create trigger z_audit_log after insert or update or delete on public.vendor_bills
  for each row execute function public.audit_trigger();
drop trigger if exists z_audit_log on public.bill_payments;
create trigger z_audit_log after insert or update or delete on public.bill_payments
  for each row execute function public.audit_trigger();
