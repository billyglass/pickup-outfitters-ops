-- ============================================================================
-- Pickup Outfitters — Shop Operations (pickup-outfitters-ops)
-- Phase 1 schema + Phase 2 numbering scaffolding
-- Run in a NEW Supabase project (separate from the Installer Job Tracker):
--   Supabase Dashboard -> SQL Editor -> New query -> paste -> Run.
-- No seed customers. Settings are seeded with the approved defaults.
-- Money is numeric(12,2) everywhere. Never float for money.
-- ============================================================================

create extension if not exists pg_trgm;

-- ---------------------------------------------------------------------------
-- Sequences: the authority for numbering. settings.next_* mirrors them for
-- display / Admin editing; the sequence is what prevents duplicates.
-- Two SEPARATE systems (migration 007): quotes QT-A1001, QT-A1002, ... from
-- quote_number_seq, invoices INV-1001, INV-1002, ... from
-- invoice_number_seq. The letter in the quote prefix is what keeps a quote
-- apart from an invoice — the two can share the same numeric part.
-- The migration-006 shared sequence (ticket_number_seq) is left in the
-- live database, unused; fresh installs do not create it.
-- ---------------------------------------------------------------------------
create sequence if not exists quote_number_seq start with 1001;
create sequence if not exists invoice_number_seq start with 1001;

-- ---------------------------------------------------------------------------
-- profiles table FIRST: is_admin()/is_active_user() below reference it, and
-- Postgres validates those references at CREATE FUNCTION time, so the table
-- must exist first. The full profiles definition is repeated below (idempotent).
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  name text not null,
  email text not null,
  role text not null check (role in ('sales', 'admin')),
  active boolean not null default true,
  mfa_enrolled boolean not null default false,
  chat_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Helper functions (SECURITY DEFINER so RLS policies can call them without
-- recursing into profiles RLS).
-- ---------------------------------------------------------------------------
create or replace function public.is_admin()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin' and active = true
  );
$$;

create or replace function public.is_active_user()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and active = true
  );
$$;

-- terms -> days, mirroring termsDays() in src/lib/tickets.js (migration
-- 029; the invoice guard uses it to police due dates).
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

-- Chat seen tracking (migration 023): the Shop chat new-message dot.
-- SECURITY DEFINER so any active user can mark their OWN row seen
-- without a broad self-update policy on profiles (which would let a
-- sales user change their own role). Updates nothing but the caller's
-- own chat_seen_at; profiles_guard still blocks role/active/MFA edits.
create or replace function public.mark_chat_seen()
returns void
language sql security definer
set search_path = public
as $$
  update public.profiles set chat_seen_at = now() where id = auth.uid();
$$;

grant execute on function public.mark_chat_seen() to authenticated;
revoke execute on function public.mark_chat_seen() from public, anon;

-- ---------------------------------------------------------------------------
-- profiles — one row per Auth user. Role is the permission source of truth.
-- Deactivation: active=false blocks ALL data access via RLS immediately.
-- NOTE (honest limitation): RLS cannot block the Supabase Auth login itself.
-- A deactivated user can still obtain a JWT, but every table policy above
-- requires active=true, so they see nothing. To fully block login, also
-- disable the user in Supabase Auth (Dashboard -> Authentication -> Users,
-- or the Admin API). User management UI for that is Phase 2.
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  name text not null,
  email text not null,
  role text not null check (role in ('sales', 'admin')),
  active boolean not null default true,
  mfa_enrolled boolean not null default false,
  chat_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists profiles_email_idx on public.profiles (lower(email));

-- Only an Admin may create a profile or change name/email/role/active/
-- MFA (migration 029, finding C-1: the old insert policy let an auth
-- user with no profile row insert themselves as Admin). Non-Admin
-- updates may touch chat_seen_at only. auth.uid() IS NULL (SQL Editor /
-- service role) is exempt — that is how the first Admin is created.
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
-- settings — single row (id = 1). Admin-only table.
-- Sales get tax_rate / terms only through the SECURITY DEFINER function
-- public_settings() below — they never SELECT this table.
-- ---------------------------------------------------------------------------
create table if not exists public.settings (
  id integer primary key check (id = 1),
  company_name text not null default 'Pickup Outfitters',
  company_address text,
  company_phone text,
  company_email text,
  company_website text,
  tax_rate numeric(6,4) not null default 0.0774,
  invoice_prefix text not null default 'INV-',
  quote_prefix text not null default 'QT-A',
  next_invoice_number integer not null default 1001,
  next_quote_number integer not null default 1001,
  default_payment_terms text not null default 'COD',
  quote_validity_days integer not null default 15,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id)
);
insert into public.settings (id) values (1)
  on conflict (id) do nothing;

create or replace function public.public_settings()
returns table (tax_rate numeric, default_payment_terms text, quote_validity_days integer, company_name text)
language sql stable security definer
set search_path = public
as $$
  select tax_rate, default_payment_terms, quote_validity_days, company_name
  from public.settings where id = 1;
$$;

-- ---------------------------------------------------------------------------
-- customers / contacts / customer_addresses
-- ---------------------------------------------------------------------------
create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(),
  company text not null,
  customer_type text not null default 'Retail' check (customer_type in ('Retail', 'Fleet')),
  fleet_size integer,
  flag text,
  flag_note text,
  tax_exempt boolean not null default false,
  tax_exempt_doc_note text,
  payment_terms text not null default 'COD',
  notes text,
  po_requirements text,
  archived_at timestamptz,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  updated_by uuid references auth.users (id),
  updated_at timestamptz not null default now(),
  version integer not null default 1
);
create index if not exists customers_company_trgm_idx
  on public.customers using gin (company gin_trgm_ops);
create index if not exists customers_created_idx on public.customers (created_at desc);
create index if not exists customers_type_idx on public.customers (customer_type);

create table if not exists public.contacts (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete cascade,
  name text not null,
  phone text,
  email text,
  title text,
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  version integer not null default 1
);
create index if not exists contacts_customer_idx on public.contacts (customer_id);
create index if not exists contacts_phone_idx on public.contacts (phone);
create index if not exists contacts_email_trgm_idx on public.contacts using gin (email gin_trgm_ops);

create table if not exists public.customer_addresses (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete cascade,
  address_type text not null check (address_type in ('billing', 'service', 'both')),
  line1 text,
  line2 text,
  city text,
  state text,
  zip text,
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  version integer not null default 1
);
create index if not exists customer_addresses_customer_idx
  on public.customer_addresses (customer_id);

-- ---------------------------------------------------------------------------
-- vehicles — VIN is normalized (uppercase, alphanumeric only) and stored.
-- Duplicate VINs warn in the app; they do NOT block (legitimate exceptions
-- exist, e.g. a VIN re-entered for a second customer record). Uniqueness is
-- therefore an index for fast lookup, not a hard unique constraint — see
-- README / docs. Search: full VIN, last 6, last 8 via reverse() index.
-- ---------------------------------------------------------------------------
create table if not exists public.vehicles (
  id uuid primary key default gen_random_uuid(),
  -- Nullable (migration 003): a walk-in ticket's vehicle has no customer
  -- record, so customer_id is null for those vehicles.
  customer_id uuid references public.customers (id) on delete cascade,
  vin text,
  vin_normalized text generated always as
    (upper(regexp_replace(coalesce(vin, ''), '[^A-Za-z0-9]', '', 'g'))) stored,
  year integer check (year is null or (year between 1900 and 2100)),
  make text,
  model text,
  bed_size text,
  fleet_unit text,
  color text,
  plate text,
  notes text,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  updated_by uuid references auth.users (id),
  updated_at timestamptz not null default now(),
  version integer not null default 1
);
create index if not exists vehicles_customer_idx on public.vehicles (customer_id);
create index if not exists vehicles_vin_idx on public.vehicles (vin_normalized);
create index if not exists vehicles_vin_reverse_idx
  on public.vehicles (reverse(vin_normalized));
create index if not exists vehicles_vin_trgm_idx
  on public.vehicles using gin (vin_normalized gin_trgm_ops);
create index if not exists vehicles_fleet_idx on public.vehicles (fleet_unit);
create index if not exists vehicles_plate_idx on public.vehicles (plate);

-- ---------------------------------------------------------------------------
-- products — NO cost column here, by design. Cost lives in product_costs
-- (below). Postgres has no column-level RLS, and Supabase Authenticated
-- users share one DB role, so column grants cannot distinguish Sales from
-- Admin. Splitting the table is the enforceable separation.
-- NOTE (Nov 19, 2026 — Bill's decision, migration 017): the Products tab
-- is now a SHARED catalog — any active user can view, add, and edit
-- products/services INCLUDING the cost, so a salesman can price a custom
-- service when Bill isn't there. The table split stays (cost is still not
-- a column on products), but product_costs is now readable/writable by
-- all active users, not Admin-only. Do not re-lock it without asking Bill.
-- ---------------------------------------------------------------------------
create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  part_number text,
  name text not null,
  description text,
  default_price numeric(12,2) not null default 0,
  taxable boolean not null default true,
  type text not null check (type in ('part', 'labor', 'service')),
  active boolean not null default true,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  updated_by uuid references auth.users (id),
  updated_at timestamptz not null default now(),
  version integer not null default 1
);
create index if not exists products_part_idx on public.products (part_number);
create index if not exists products_name_trgm_idx
  on public.products using gin (name gin_trgm_ops);

create table if not exists public.product_costs (
  product_id uuid primary key references public.products (id) on delete cascade,
  cost numeric(12,2) not null default 0,
  updated_by uuid references auth.users (id),
  updated_at timestamptz not null default now()
);

-- Convenience view: same non-cost columns as products. Cost is not in
-- this view because it is not in the products table at all.
-- security_invoker (migration 029, M-8): the view respects the caller's
-- RLS instead of running as owner; anon has no access (grants below).
create or replace view public.products_public
  with (security_invoker = true) as
  select id, part_number, name, description, default_price, taxable, type,
         active, created_at, updated_at
  from public.products;

-- ---------------------------------------------------------------------------
-- quotes / quote_lines / quote_revisions  (Phase 2 scaffolding — tables
-- exist now so numbering, links, and search can be built on them.)
-- ---------------------------------------------------------------------------
create table if not exists public.quotes (
  id uuid primary key default gen_random_uuid(),
  number text not null unique,
  idempotency_key text unique,
  -- Nullable (migration 003): walk-in / one-off tickets have no customer
  -- record — name + phone live in customer_snapshot, customer_id is null.
  customer_id uuid references public.customers (id),
  vehicle_id uuid references public.vehicles (id),
  -- Legacy (Nov 23): superseded by salesperson_ids below — a ticket now
  -- carries an array of salespeople (two salesmen can work one ticket).
  -- Kept for history; the app no longer reads or writes this column.
  salesperson_id uuid references auth.users (id),
  salesperson_ids uuid[] not null default '{}',
  created_by uuid references auth.users (id),
  status text not null default 'Open'
    check (status in ('Open', 'Lost')),
  issue_date date,
  expires_on date,
  follow_up_on date,
  po_number text,
  payment_terms text not null default 'COD',
  customer_notes text,
  internal_notes text,
  -- Snapshots taken at issue so later customer/vehicle edits don't rewrite history
  customer_snapshot jsonb,
  vehicle_snapshot jsonb,
  subtotal numeric(12,2) not null default 0,
  tax_total numeric(12,2) not null default 0,
  total numeric(12,2) not null default 0,
  labor_lump numeric(12,2) not null default 0,
  converted_invoice_id uuid,
  created_at timestamptz not null default now(),
  updated_by uuid references auth.users (id),
  updated_at timestamptz not null default now(),
  version integer not null default 1
);
create index if not exists quotes_customer_idx on public.quotes (customer_id);
create index if not exists quotes_status_idx on public.quotes (status);
create index if not exists quotes_number_idx on public.quotes (number);
create index if not exists quotes_po_idx on public.quotes (po_number);

create table if not exists public.quote_lines (
  id uuid primary key default gen_random_uuid(),
  quote_id uuid not null references public.quotes (id) on delete cascade,
  product_id uuid references public.products (id),
  part_number text,
  description text not null,
  quantity numeric(10,2) not null default 1,
  unit_price numeric(12,2) not null default 0,
  labor_amount numeric(12,2) not null default 0,
  discount numeric(12,2) not null default 0,
  taxable boolean not null default true,
  line_kind text not null default 'part' check (line_kind in ('part', 'labor', 'service')),
  line_total numeric(12,2) not null default 0,
  sort_order integer not null default 0
);
create index if not exists quote_lines_quote_idx on public.quote_lines (quote_id);
create index if not exists quote_lines_desc_trgm_idx
  on public.quote_lines using gin (description gin_trgm_ops);

create table if not exists public.quote_revisions (
  id uuid primary key default gen_random_uuid(),
  quote_id uuid not null references public.quotes (id) on delete cascade,
  revision_no integer not null,
  snapshot jsonb not null,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- invoices / invoice_lines  (Phase 2 scaffolding)
-- previous_numbers keeps every former display number, searchable, so a
-- renumber never breaks a lookup by the old number.
-- ---------------------------------------------------------------------------
create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  number text not null unique,
  previous_numbers text[] not null default '{}',
  idempotency_key text unique,
  quote_id uuid references public.quotes (id),
  -- Nullable (migration 003): walk-in / one-off tickets, see quotes above.
  customer_id uuid references public.customers (id),
  vehicle_id uuid references public.vehicles (id),
  -- Legacy (Nov 23): superseded by salesperson_ids below — see quotes.
  salesperson_id uuid references auth.users (id),
  salesperson_ids uuid[] not null default '{}',
  created_by uuid references auth.users (id),
  status text not null default 'Draft'
    check (status in ('Draft', 'Issued', 'Billed', 'Partially Paid', 'Paid', 'Void')),
  issue_date date,
  due_date date,
  po_number text,
  payment_terms text not null default 'COD',
  customer_notes text,
  internal_notes text,
  customer_snapshot jsonb,
  vehicle_snapshot jsonb,
  subtotal numeric(12,2) not null default 0,
  tax_total numeric(12,2) not null default 0,
  total numeric(12,2) not null default 0,
  labor_lump numeric(12,2) not null default 0,
  balance_due numeric(12,2) not null default 0,
  -- Cost of goods (migration 025, End of day Nov 25): one number per
  -- invoice, entered ONLY on the End of day tab — never on the ticket
  -- form (sbSaveTicket's header whitelist does not include it).
  cost_of_goods numeric(12,2),
  accounting_period_closed boolean not null default false,
  void_reason text,
  created_at timestamptz not null default now(),
  updated_by uuid references auth.users (id),
  updated_at timestamptz not null default now(),
  version integer not null default 1
);
create index if not exists invoices_customer_idx on public.invoices (customer_id);
create index if not exists invoices_status_idx on public.invoices (status);
create index if not exists invoices_number_idx on public.invoices (number);
create index if not exists invoices_prev_numbers_idx
  on public.invoices using gin (previous_numbers);
create index if not exists invoices_po_idx on public.invoices (po_number);
create index if not exists invoices_due_idx on public.invoices (due_date);

create table if not exists public.invoice_lines (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices (id) on delete cascade,
  product_id uuid references public.products (id),
  part_number text,
  description text not null,
  quantity numeric(10,2) not null default 1,
  unit_price numeric(12,2) not null default 0,
  labor_amount numeric(12,2) not null default 0,
  discount numeric(12,2) not null default 0,
  taxable boolean not null default true,
  line_kind text not null default 'part' check (line_kind in ('part', 'labor', 'service')),
  line_total numeric(12,2) not null default 0,
  sort_order integer not null default 0
);
create index if not exists invoice_lines_invoice_idx on public.invoice_lines (invoice_id);
create index if not exists invoice_lines_desc_trgm_idx
  on public.invoice_lines using gin (description gin_trgm_ops);

-- invoice_payments (Phase 3, payments piece — migration 016): one row per
-- payment on an invoice. A deposit is just a payment; the invoice's
-- balance_due / status are derived from these rows. Delete is Admin-only.
-- payment_group_id (migration 028): one check split across several
-- invoices (Receive payment on the customer profile) is one row per
-- invoice, all sharing a group id. Counter deposits, staged payments,
-- and credit applications carry no group (null).
-- credit_id (migration 030, added below after customer_credits exists):
-- a method='Credit' row names the credit it spent — one row per credit
-- portion when an application spans credits — so deleting the payment
-- restores exactly that credit (bug hunt C-6). Null on every other
-- payment, and on Credit payments written before migration 030.
create table if not exists public.invoice_payments (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices (id) on delete cascade,
  amount numeric(12,2) not null,
  payment_date date not null default ((now() at time zone 'America/Chicago')::date),
  method text,
  reference text,
  note text,
  payment_group_id uuid,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now()
);
create index if not exists invoice_payments_invoice_idx
  on public.invoice_payments (invoice_id, payment_date);
create index if not exists invoice_payments_group_idx
  on public.invoice_payments (payment_group_id);

-- customer_credits / credit_refunds (Phase 3 completion — migration
-- 028): money the shop owes a customer. A credit is the unapplied
-- remainder of a payment (source 'unapplied') or an Admin-entered
-- credit memo (source 'credit_memo'); available = amount - amount_used
-- - refunded_amount, and a voided credit is worth $0. Refunds are one
-- row per refund event so the Payments tab can show money out next to
-- money in. RLS mirrors invoice_payments (see below).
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
  -- Bug hunt batch 4 (migration 032): an unapplied remainder knows
  -- which split check it came from and when/how the money arrived,
  -- so collected-money surfaces count it on the right day and the
  -- split marker names the full check. Credit memos leave these null.
  payment_group_id uuid,
  payment_date date,
  method text,
  created_by uuid,
  created_at timestamptz not null default now()
);
create index if not exists customer_credits_customer_idx
  on public.customer_credits (customer_id, created_at);
create index if not exists customer_credits_group_idx
  on public.customer_credits (payment_group_id);

create table if not exists public.credit_refunds (
  id uuid primary key default gen_random_uuid(),
  credit_id uuid not null references public.customer_credits (id) on delete cascade,
  amount numeric(12,2) not null,
  refund_date date not null default ((now() at time zone 'America/Chicago')::date),
  method text,
  reference text,
  note text,
  recorded_by uuid,
  created_at timestamptz not null default now()
);
create index if not exists credit_refunds_credit_idx
  on public.credit_refunds (credit_id);
-- Credit invariants (migration 029).
alter table public.customer_credits drop constraint if exists customer_credits_amounts_check;
alter table public.customer_credits add constraint customer_credits_amounts_check
  check (amount > 0 and amount_used >= 0 and refunded_amount >= 0
         and amount_used + refunded_amount <= amount + 0.005);

-- invoice_payments.credit_id (migration 030, bug hunt C-6): added here,
-- after customer_credits exists, because the FK points at it. No ON
-- DELETE action: a credit with applied payments cannot be deleted out
-- from under them (the app voids credits, never deletes them).
alter table public.invoice_payments
  add column if not exists credit_id uuid references public.customer_credits (id);
create index if not exists invoice_payments_credit_idx
  on public.invoice_payments (credit_id);

-- ---------------------------------------------------------------------------
-- payments / payment_allocations (Phase 3 scaffolding — Admin-only
-- tables, see RLS below.) vendors / vendor_bills / bill_payments are
-- Accounts Payable, built Dec 21, 2026 (migration 027 reshaped the
-- Phase 1 scaffolding tables of the same names in place) — Admin-only
-- end to end, every policy requires is_admin().
-- ---------------------------------------------------------------------------
create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid references public.customers (id),
  type text not null check (type in ('payment', 'deposit', 'credit', 'refund', 'adjustment')),
  payment_date date not null,
  amount numeric(12,2) not null,
  method text,
  reference text,
  notes text,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  version integer not null default 1
);
create index if not exists payments_customer_idx on public.payments (customer_id);

create table if not exists public.payment_allocations (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.payments (id) on delete cascade,
  invoice_id uuid not null references public.invoices (id),
  amount numeric(12,2) not null,
  created_at timestamptz not null default now()
);
create index if not exists payment_allocations_invoice_idx
  on public.payment_allocations (invoice_id);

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
create index if not exists vendor_bills_vendor_idx on public.vendor_bills (vendor_id);
create index if not exists vendor_bills_status_idx on public.vendor_bills (status);
create index if not exists vendor_bills_due_date_idx on public.vendor_bills (due_date);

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
create index if not exists bill_payments_bill_idx on public.bill_payments (bill_id);

-- ---------------------------------------------------------------------------
-- installer_job_links — Phase 5 scaffolding. Links by permanent UUIDs,
-- never by invoice number alone.
-- ---------------------------------------------------------------------------
create table if not exists public.installer_job_links (
  id uuid primary key default gen_random_uuid(),
  tracker_job_id uuid not null,
  invoice_id uuid references public.invoices (id),
  customer_id uuid references public.customers (id),
  vehicle_id uuid references public.vehicles (id),
  status text,
  hours numeric(6,2),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists installer_job_links_tracker_idx
  on public.installer_job_links (tracker_job_id);
create index if not exists installer_job_links_invoice_idx
  on public.installer_job_links (invoice_id);

-- ---------------------------------------------------------------------------
-- audit_log — Admin-read-only. Written by the audit trigger (SECURITY
-- DEFINER), not by the app, so a user cannot edit their own trail.
-- ---------------------------------------------------------------------------
create table if not exists public.audit_log (
  id uuid primary key default gen_random_uuid(),
  table_name text not null,
  record_id uuid,
  action text not null,
  changed_by uuid references auth.users (id),
  changed_at timestamptz not null default now(),
  before_data jsonb,
  after_data jsonb
);
create index if not exists audit_log_record_idx
  on public.audit_log (table_name, record_id, changed_at desc);

-- ---------------------------------------------------------------------------
-- attachments — metadata only. Files themselves go to Supabase Storage
-- (Phase 6); no file bytes are stored in Postgres.
-- ---------------------------------------------------------------------------
create table if not exists public.attachments (
  id uuid primary key default gen_random_uuid(),
  record_type text not null,
  record_id uuid not null,
  file_name text not null,
  file_path text,
  file_size integer,
  uploaded_by uuid references auth.users (id),
  created_at timestamptz not null default now()
);
create index if not exists attachments_record_idx
  on public.attachments (record_type, record_id);

-- ---------------------------------------------------------------------------
-- customer_photos — one row per photo on a customer record (mini-CRM).
-- File bytes live in the private 'customer-photos' Storage bucket; the app
-- serves 1-hour signed URLs. Deleting the customer deletes its photos.
-- ---------------------------------------------------------------------------
create table if not exists public.customer_photos (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete cascade,
  storage_path text not null,
  file_name text,
  caption text,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now()
);
create index if not exists customer_photos_customer_idx
  on public.customer_photos (customer_id);

-- ---------------------------------------------------------------------------
-- customer_notes — dated running log on a customer record (mini-CRM).
-- One row per note; the app shows newest first. The old single
-- customers.notes box was replaced by this log (migration 014 imports
-- whatever it held). Deleting the customer deletes its notes.
-- ---------------------------------------------------------------------------
create table if not exists public.customer_notes (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete cascade,
  body text not null,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now()
);
create index if not exists customer_notes_customer_idx
  on public.customer_notes (customer_id, created_at desc);

-- ---------------------------------------------------------------------------
-- product_notes — dated running log on a product/service record (shared
-- catalog, migration 017). Same shape as customer_notes. Deleting the
-- product deletes its notes.
-- ---------------------------------------------------------------------------
create table if not exists public.product_notes (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete cascade,
  body text not null,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now()
);
create index if not exists product_notes_product_idx
  on public.product_notes (product_id, created_at desc);

-- ---------------------------------------------------------------------------
-- shop_messages — shop-wide message board on the dashboard (migration 022).
-- One row per message; author name resolves from profiles in the app.
-- No private messages in v1. Delete is own-message or Admin (RLS below);
-- there is no update policy (no editing in v1).
-- ---------------------------------------------------------------------------
create table if not exists public.shop_messages (
  id uuid primary key default gen_random_uuid(),
  author_id uuid not null,
  body text not null check (char_length(body) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index if not exists shop_messages_created_idx
  on public.shop_messages (created_at desc);

-- ---------------------------------------------------------------------------
-- end_of_day_added / end_of_day_closes — End of day sheet (migration 026).
-- Invoices added by number stick to the day in the DB until the day is
-- closed out; a close record marks the day done (closed_by NULL = the
-- day closed itself at end of day). Closing only ever touches these two
-- tables — payments, costs, and invoices are never changed by closing.
-- ---------------------------------------------------------------------------
create table if not exists public.end_of_day_added (
  id uuid primary key default gen_random_uuid(),
  day date not null,
  invoice_id uuid not null references public.invoices (id) on delete cascade,
  added_by uuid,
  created_at timestamptz not null default now(),
  unique (day, invoice_id)
);
create index if not exists end_of_day_added_day_idx
  on public.end_of_day_added (day);

create table if not exists public.end_of_day_closes (
  day date primary key,
  closed_by uuid,
  closed_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- product_photos — one row per photo on a product/service record (shared
-- catalog, migration 017). File bytes live in the private 'product-photos'
-- Storage bucket; the app serves 1-hour signed URLs. Deleting the product
-- deletes its photos.
-- ---------------------------------------------------------------------------
create table if not exists public.product_photos (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete cascade,
  storage_path text not null,
  file_name text,
  caption text,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now()
);
create index if not exists product_photos_product_idx
  on public.product_photos (product_id);

-- ---------------------------------------------------------------------------
-- Triggers: updated_at / version bump, and audit logging.
-- ---------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  if tg_table_name not in ('settings') then
    new.version = coalesce(old.version, 1) + 1;
  end if;
  if tg_table_name in ('customers', 'vehicles', 'quotes', 'invoices') then
    new.updated_by = auth.uid();
  end if;
  return new;
end;
$$;

-- Apply to tables that carry version / updated_at.
do $$
declare t text;
begin
  for t in select unnest(array[
    'customers','contacts','customer_addresses','vehicles',
    'products','quotes','invoices','payments','vendors','vendor_bills'
  ]) loop
    execute format(
      'drop trigger if exists a_set_updated_at on public.%I; ' ||
      'create trigger a_set_updated_at before update on public.%I ' ||
      'for each row execute function public.set_updated_at()', t, t);
  end loop;
end $$;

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
  -- Noise exclusions (migration 029): chat-seen stamps and the
  -- numbering RPCs' settings.next_* mirrors are not business events.
  if tg_op = 'UPDATE' and tg_table_name = 'profiles'
     and (v_old - 'chat_seen_at') = (v_new - 'chat_seen_at') then
    return new;
  end if;
  if tg_op = 'UPDATE' and tg_table_name = 'settings'
     and (v_old - 'next_invoice_number' - 'next_quote_number' - 'updated_at')
       = (v_new - 'next_invoice_number' - 'next_quote_number' - 'updated_at') then
    return new;
  end if;
  -- product_costs keys on product_id; settings id is not a uuid.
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

-- Audit customers, vehicles, quotes, invoices (insert + update + delete),
-- the AP money tables (migration 027), the customer credit tables
-- (migration 028), and — migration 029, H-10 — the money lines, catalog
-- + costs, profiles (role changes), and settings.
do $$
declare t text;
begin
  for t in select unnest(array['customers','vehicles','quotes','invoices','invoice_payments','vendors','vendor_bills','bill_payments','customer_credits','credit_refunds','invoice_lines','quote_lines','products','product_costs','profiles','settings']) loop
    execute format(
      'drop trigger if exists z_audit_log on public.%I; ' ||
      'create trigger z_audit_log after insert or update or delete on public.%I ' ||
      'for each row execute function public.audit_trigger()', t, t);
  end loop;
end $$;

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

-- C-3 + H-9 (migration 029): payment insert guard — attribution forced;
-- non-Admin amount > 0, parent not Paid/Void, method='Credit' must be
-- backed by credit actually spent. UPDATE policy is Admin-only (RLS below).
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

-- C-2 + H-9 (migration 029): credit/refund guards. Creating credit and
-- recording refunds are Admin-only policies (RLS below); non-Admin
-- credit UPDATE may only spend (amount_used up, capped).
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

-- ---------------------------------------------------------------------------
-- Atomic numbering. Call inside the same transaction as the INSERT.
-- nextval() is atomic in Postgres: two concurrent callers never get the
-- same value, and the unique constraint on number is the backstop.
-- ---------------------------------------------------------------------------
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
      select 1 from public.invoices where number = v_prefix || v_num::text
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
  v_num := nextval('quote_number_seq');
  update public.settings set next_quote_number = v_num + 1 where id = 1;
  return v_prefix || v_num::text;
end;
$$;

-- Admin: move the next automatic number forward (never backward past a
-- number already issued, and never below an existing invoice number).
-- Each function moves its OWN sequence (separate systems) — setting the
-- next invoice number does not move the next quote number, and vice versa.
create or replace function public.admin_set_next_invoice_number(p_next integer)
returns void
language plpgsql security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Admin only';
  end if;
  if p_next < 1 then raise exception 'Next number must be >= 1'; end if;
  perform setval('invoice_number_seq', p_next - 1, true);
  update public.settings set next_invoice_number = p_next where id = 1;
end;
$$;

create or replace function public.admin_set_next_quote_number(p_next integer)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
begin
  if not public.is_admin() then
    raise exception 'Admin only';
  end if;
  if p_next < 1 then raise exception 'Next number must be >= 1'; end if;
  perform setval('quote_number_seq', p_next - 1, true);
  update public.settings set next_quote_number = p_next where id = 1;
end;
$$;

-- Admin manual renumber: old number is kept in previous_numbers (searchable),
-- other records are never renumbered, and the auto-number sequence is NOT
-- touched — the next new invoice still gets the next sequence number.
-- If the sequence later reaches a manually-set number,
-- next_invoice_number() skips it (see above).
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
  -- No cross-table quote check: quotes use QT-A numbers, which can never
  -- equal an INV- number, so a manual INV-1005 is fine even if QT-A1005 exists.
  update public.invoices
    set number = p_new_number,
        previous_numbers = array_append(coalesce(previous_numbers, '{}'), v_old)
    where id = p_invoice_id;
  -- The invoice sequence is deliberately NOT advanced here. A manual
  -- number never moves the next automatic number; if the sequence later
  -- reaches a manually-set number, next_invoice_number() skips it.
  -- (The UPDATE above fires the audit trigger, so the renumber — old
  -- number to new number — is recorded in audit_log automatically.)
end;
$$;

-- ============================================================================
-- RLS — enable on every table, then policies.
-- Shared rule: every policy requires is_active_user() (profile.active=true),
-- so deactivation blocks data access immediately.
-- ============================================================================
alter table public.profiles enable row level security;
alter table public.settings enable row level security;
alter table public.customers enable row level security;
alter table public.contacts enable row level security;
alter table public.customer_addresses enable row level security;
alter table public.vehicles enable row level security;
alter table public.products enable row level security;
alter table public.product_costs enable row level security;
alter table public.quotes enable row level security;
alter table public.quote_lines enable row level security;
alter table public.quote_revisions enable row level security;
alter table public.invoices enable row level security;
alter table public.invoice_lines enable row level security;
alter table public.invoice_payments enable row level security;
alter table public.customer_credits enable row level security;
alter table public.credit_refunds enable row level security;
alter table public.payments enable row level security;
alter table public.payment_allocations enable row level security;
alter table public.vendors enable row level security;
alter table public.vendor_bills enable row level security;
alter table public.bill_payments enable row level security;
alter table public.installer_job_links enable row level security;
alter table public.audit_log enable row level security;
alter table public.attachments enable row level security;
alter table public.customer_photos enable row level security;
alter table public.customer_notes enable row level security;
alter table public.product_notes enable row level security;
alter table public.product_photos enable row level security;
alter table public.shop_messages enable row level security;
alter table public.end_of_day_added enable row level security;
alter table public.end_of_day_closes enable row level security;

-- profiles: every ACTIVE user can read all profiles (Sales need the full
-- list for the salesperson picker on tickets and the salesperson filters
-- on the Quotes/Invoices lists — Nov 23, migration 019). Insert is
-- Admin-only (migration 029, C-1 — no self-provisioning; the first Admin
-- is inserted via SQL Editor). Update own row or Admin; profiles_guard
-- limits non-Admin updates to chat_seen_at.
drop policy if exists "profiles read" on public.profiles;
create policy "profiles read" on public.profiles for select
  using (public.is_active_user());
drop policy if exists "profiles insert" on public.profiles;
create policy "profiles insert" on public.profiles for insert
  with check (public.is_admin());
drop policy if exists "profiles update" on public.profiles;
create policy "profiles update" on public.profiles for update
  using (auth.uid() = id or public.is_admin())
  with check (auth.uid() = id or public.is_admin());

-- settings: Admin only.
drop policy if exists "settings admin only" on public.settings;
create policy "settings admin only" on public.settings for all
  using (public.is_admin()) with check (public.is_admin());

-- Shared customer/vehicle data: any active user (Sales + Admin) can read
-- and write; only Admin can delete.
-- (One policy block per table; same pattern repeated for clarity.)
drop policy if exists "customers read/write" on public.customers;
create policy "customers read/write" on public.customers for select
  using (public.is_active_user());
drop policy if exists "customers insert" on public.customers;
create policy "customers insert" on public.customers for insert
  with check (public.is_active_user());
drop policy if exists "customers update" on public.customers;
create policy "customers update" on public.customers for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "customers delete admin" on public.customers;
create policy "customers delete admin" on public.customers for delete
  using (public.is_admin());

drop policy if exists "contacts all active" on public.contacts;
create policy "contacts read active" on public.contacts for select
  using (public.is_active_user());
drop policy if exists "contacts insert active" on public.contacts;
create policy "contacts insert active" on public.contacts for insert
  with check (public.is_active_user());
drop policy if exists "contacts update active" on public.contacts;
create policy "contacts update active" on public.contacts for update
  using (public.is_active_user()) with check (public.is_active_user());
-- Delete is any active user (migration 029, H-8): customer editing is a
-- Sales function and the save syncs children delete-then-reinsert; an
-- Admin-only delete silently no-opped for Sales and duplicated rows.
drop policy if exists "contacts delete admin" on public.contacts;
drop policy if exists "contacts delete active" on public.contacts;
create policy "contacts delete active" on public.contacts for delete
  using (public.is_active_user());

drop policy if exists "addresses all active" on public.customer_addresses;
create policy "addresses read active" on public.customer_addresses for select
  using (public.is_active_user());
drop policy if exists "addresses insert active" on public.customer_addresses;
create policy "addresses insert active" on public.customer_addresses for insert
  with check (public.is_active_user());
drop policy if exists "addresses update active" on public.customer_addresses;
create policy "addresses update active" on public.customer_addresses for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "addresses delete admin" on public.customer_addresses;
drop policy if exists "addresses delete active" on public.customer_addresses;
create policy "addresses delete active" on public.customer_addresses for delete
  using (public.is_active_user());

drop policy if exists "vehicles read/write" on public.vehicles;
create policy "vehicles read/write" on public.vehicles for select
  using (public.is_active_user());
drop policy if exists "vehicles insert" on public.vehicles;
create policy "vehicles insert" on public.vehicles for insert
  with check (public.is_active_user());
drop policy if exists "vehicles update" on public.vehicles;
create policy "vehicles update" on public.vehicles for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "vehicles delete admin" on public.vehicles;
create policy "vehicles delete admin" on public.vehicles for delete
  using (public.is_admin());

-- products (no cost column): any active user can read/write the catalog.
-- Cost is in product_costs, below.
drop policy if exists "products all active" on public.products;
create policy "products all active" on public.products for select
  using (public.is_active_user());
drop policy if exists "products insert active" on public.products;
create policy "products insert active" on public.products for insert
  with check (public.is_active_user());
drop policy if exists "products update active" on public.products;
create policy "products update active" on public.products for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "products delete admin" on public.products;
drop policy if exists "products delete active" on public.products;
create policy "products delete active" on public.products for delete
  using (public.is_active_user());

-- product_costs: any active user can read/write (Nov 19, 2026 — Bill's
-- decision, migration 017: the shared catalog shows cost to everyone so
-- salesmen can price services). Delete stays Admin-only.
drop policy if exists "product_costs admin only" on public.product_costs;
drop policy if exists "product_costs read active" on public.product_costs;
create policy "product_costs read active" on public.product_costs for select
  using (public.is_active_user());
drop policy if exists "product_costs insert active" on public.product_costs;
create policy "product_costs insert active" on public.product_costs for insert
  with check (public.is_active_user());
drop policy if exists "product_costs update active" on public.product_costs;
create policy "product_costs update active" on public.product_costs for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "product_costs delete admin" on public.product_costs;
create policy "product_costs delete admin" on public.product_costs for delete
  using (public.is_admin());

-- quotes / invoices / lines: active users read/write; Admin-only delete.
-- The guard triggers (migration 029) back the UI gates in the database:
-- invoice_guard / quote_guard / line_guard — see their matrix comments.
drop policy if exists "quotes all active" on public.quotes;
create policy "quotes all active" on public.quotes for select
  using (public.is_active_user());
drop policy if exists "quotes insert active" on public.quotes;
create policy "quotes insert active" on public.quotes for insert
  with check (public.is_active_user());
drop policy if exists "quotes update active" on public.quotes;
create policy "quotes update active" on public.quotes for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "quotes delete admin" on public.quotes;
create policy "quotes delete admin" on public.quotes for delete
  using (public.is_admin());

drop policy if exists "quote_lines all active" on public.quote_lines;
create policy "quote_lines read active" on public.quote_lines for select
  using (public.is_active_user());
drop policy if exists "quote_lines insert active" on public.quote_lines;
create policy "quote_lines insert active" on public.quote_lines for insert
  with check (public.is_active_user());
drop policy if exists "quote_lines update active" on public.quote_lines;
create policy "quote_lines update active" on public.quote_lines for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "quote_lines delete admin" on public.quote_lines;
create policy "quote_lines delete admin" on public.quote_lines for delete
  using (public.is_admin());
-- Any active user may delete a line whose parent quote is still Open
-- (migration 008; was 'Draft' under migration 002 before quote statuses
-- became Open/Lost). Lost quotes stay Admin-only for line deletes.
drop policy if exists "quote_lines delete draft" on public.quote_lines;
create policy "quote_lines delete draft" on public.quote_lines for delete
  using (
    public.is_active_user()
    and exists (
      select 1 from public.quotes q
      where q.id = quote_lines.quote_id and q.status = 'Open'
    )
  );

drop policy if exists "quote_revisions read active" on public.quote_revisions;
create policy "quote_revisions read active" on public.quote_revisions for select
  using (public.is_active_user());
drop policy if exists "quote_revisions insert active" on public.quote_revisions;
create policy "quote_revisions insert active" on public.quote_revisions for insert
  with check (public.is_active_user() and (created_by is null or created_by = auth.uid()));

drop policy if exists "invoices all active" on public.invoices;
create policy "invoices all active" on public.invoices for select
  using (public.is_active_user());
drop policy if exists "invoices insert active" on public.invoices;
create policy "invoices insert active" on public.invoices for insert
  with check (public.is_active_user());
drop policy if exists "invoices update active" on public.invoices;
create policy "invoices update active" on public.invoices for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "invoices delete admin" on public.invoices;
create policy "invoices delete admin" on public.invoices for delete
  using (public.is_admin());

drop policy if exists "invoice_lines all active" on public.invoice_lines;
create policy "invoice_lines read active" on public.invoice_lines for select
  using (public.is_active_user());
drop policy if exists "invoice_lines insert active" on public.invoice_lines;
create policy "invoice_lines insert active" on public.invoice_lines for insert
  with check (public.is_active_user());
drop policy if exists "invoice_lines update active" on public.invoice_lines;
create policy "invoice_lines update active" on public.invoice_lines for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "invoice_lines delete admin" on public.invoice_lines;
create policy "invoice_lines delete admin" on public.invoice_lines for delete
  using (public.is_admin());
-- Any active user may delete a line whose parent invoice is Draft, Issued,
-- Billed, or Partially Paid (migration 020 widened this from Draft-only so
-- Sales can remove a line when a customer changes their mind on a part;
-- migration 024 added Billed, which is editable like Issued). Paid and
-- Void invoices stay Admin-only for line deletes.
drop policy if exists "invoice_lines delete draft" on public.invoice_lines;
create policy "invoice_lines delete draft" on public.invoice_lines for delete
  using (
    public.is_active_user()
    and exists (
      select 1 from public.invoices i
      where i.id = invoice_lines.invoice_id and i.status in ('Draft', 'Issued', 'Billed', 'Partially Paid')
    )
  );

-- invoice_payments: any active user can read / record a payment (the
-- sales counter takes the money); update and delete are Admin-only
-- (migration 029, C-3 — the app never updates a payment).
drop policy if exists "invoice_payments read active" on public.invoice_payments;
create policy "invoice_payments read active" on public.invoice_payments for select
  using (public.is_active_user());
drop policy if exists "invoice_payments insert active" on public.invoice_payments;
create policy "invoice_payments insert active" on public.invoice_payments for insert
  with check (public.is_active_user());
drop policy if exists "invoice_payments update active" on public.invoice_payments;
drop policy if exists "invoice_payments update admin" on public.invoice_payments;
create policy "invoice_payments update admin" on public.invoice_payments for update
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists "invoice_payments delete admin" on public.invoice_payments;
create policy "invoice_payments delete admin" on public.invoice_payments for delete
  using (public.is_admin());

-- customer_credits / credit_refunds (migrations 028 + 029): any active
-- user can read; creating credit (memo / unapplied remainder) and
-- recording or updating refunds are Admin-only in the database, matching
-- the UI. Applying credit at the counter is the one Sales write: UPDATE
-- on customer_credits, narrowed by customer_credit_guard to spending
-- amount_used only. Delete is Admin-only.
drop policy if exists "customer_credits read active" on public.customer_credits;
create policy "customer_credits read active" on public.customer_credits for select
  using (public.is_active_user());
drop policy if exists "customer_credits insert active" on public.customer_credits;
drop policy if exists "customer_credits insert admin" on public.customer_credits;
create policy "customer_credits insert admin" on public.customer_credits for insert
  with check (public.is_admin());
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
drop policy if exists "credit_refunds insert admin" on public.credit_refunds;
create policy "credit_refunds insert admin" on public.credit_refunds for insert
  with check (public.is_admin());
drop policy if exists "credit_refunds update active" on public.credit_refunds;
drop policy if exists "credit_refunds update admin" on public.credit_refunds;
create policy "credit_refunds update admin" on public.credit_refunds for update
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists "credit_refunds delete admin" on public.credit_refunds;
create policy "credit_refunds delete admin" on public.credit_refunds for delete
  using (public.is_admin());

-- Financial tables: Admin only. Sales get a hard deny at the database —
-- not a hidden button. Any Sales query to these tables returns no rows
-- (RLS) / is rejected, including via search, export, or a direct link.
drop policy if exists "payments admin only" on public.payments;
create policy "payments admin only" on public.payments for all
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists "payment_allocations admin only" on public.payment_allocations;
create policy "payment_allocations admin only" on public.payment_allocations for all
  using (public.is_admin()) with check (public.is_admin());
-- Accounts Payable (migration 027): Admin-only end to end — one policy
-- per operation, each requiring is_admin(). Stricter than
-- invoice_payments on purpose: AP money never reaches Sales.
drop policy if exists "vendors admin only" on public.vendors;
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

drop policy if exists "vendor_bills admin only" on public.vendor_bills;
drop policy if exists "vendor_bills admin select" on public.vendor_bills;
create policy "vendor_bills admin select" on public.vendor_bills for select
  using (public.is_admin());
drop policy if exists "vendor_bills admin insert" on public.vendor_bills;
create policy "vendor_bills admin insert" on public.vendor_bills for insert
  with check (public.is_admin());
drop policy if exists "vendor_bills admin update" on public.vendor_bills;
create policy "vendor_bills admin update" on public.vendor_bills for update
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists "vendor_bills admin delete" on public.vendor_bills;
create policy "vendor_bills admin delete" on public.vendor_bills for delete
  using (public.is_admin());

drop policy if exists "vendor_payments admin only" on public.bill_payments;
drop policy if exists "bill_payments admin select" on public.bill_payments;
create policy "bill_payments admin select" on public.bill_payments for select
  using (public.is_admin());
drop policy if exists "bill_payments admin insert" on public.bill_payments;
create policy "bill_payments admin insert" on public.bill_payments for insert
  with check (public.is_admin());
drop policy if exists "bill_payments admin update" on public.bill_payments;
create policy "bill_payments admin update" on public.bill_payments for update
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists "bill_payments admin delete" on public.bill_payments;
create policy "bill_payments admin delete" on public.bill_payments for delete
  using (public.is_admin());

-- installer_job_links: read for active users, write for Admin (Phase 5
-- will refine this once tracker logins exist).
drop policy if exists "installer_links read active" on public.installer_job_links;
create policy "installer_links read active" on public.installer_job_links for select
  using (public.is_active_user());
drop policy if exists "installer_links write admin" on public.installer_job_links;
create policy "installer_links write admin" on public.installer_job_links for all
  using (public.is_admin()) with check (public.is_admin());

-- audit_log: Admin read-only. App/trigger inserts bypass RLS via
-- SECURITY DEFINER; no user INSERT/UPDATE/DELETE policy exists.
drop policy if exists "audit_log admin read" on public.audit_log;
create policy "audit_log admin read" on public.audit_log for select
  using (public.is_admin());

-- attachments: active users read/insert metadata; Admin deletes.
drop policy if exists "attachments read active" on public.attachments;
create policy "attachments read active" on public.attachments for select
  using (public.is_active_user());
drop policy if exists "attachments insert active" on public.attachments;
create policy "attachments insert active" on public.attachments for insert
  with check (public.is_active_user());
drop policy if exists "attachments delete admin" on public.attachments;
create policy "attachments delete admin" on public.attachments for delete
  using (public.is_admin());

-- customer_photos: any active user can read/insert/update/delete. A photo
-- is not a business record, so delete is NOT Admin-only here (the app
-- still asks for a confirm first).
drop policy if exists "customer_photos read active" on public.customer_photos;
create policy "customer_photos read active" on public.customer_photos for select
  using (public.is_active_user());
drop policy if exists "customer_photos insert active" on public.customer_photos;
create policy "customer_photos insert active" on public.customer_photos for insert
  with check (public.is_active_user() and (created_by is null or created_by = auth.uid()));
drop policy if exists "customer_photos update active" on public.customer_photos;
create policy "customer_photos update active" on public.customer_photos for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "customer_photos delete active" on public.customer_photos;
create policy "customer_photos delete active" on public.customer_photos for delete
  using (public.is_active_user());

-- customer_notes: any active user can read/insert/update/delete. A note
-- is not a business record, so delete is NOT Admin-only here (the app
-- still asks for a confirm first) — same as customer_photos.
drop policy if exists "customer_notes read active" on public.customer_notes;
create policy "customer_notes read active" on public.customer_notes for select
  using (public.is_active_user());
drop policy if exists "customer_notes insert active" on public.customer_notes;
create policy "customer_notes insert active" on public.customer_notes for insert
  with check (public.is_active_user() and (created_by is null or created_by = auth.uid()));
drop policy if exists "customer_notes update active" on public.customer_notes;
create policy "customer_notes update active" on public.customer_notes for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "customer_notes delete active" on public.customer_notes;
create policy "customer_notes delete active" on public.customer_notes for delete
  using (public.is_active_user());

-- product_notes / product_photos (shared catalog, migration 017): any
-- active user can read/insert/update/delete — a note or photo is not a
-- business record, so delete is NOT Admin-only here (the app still asks
-- for a confirm first), same as customer_notes / customer_photos.
drop policy if exists "product_notes read active" on public.product_notes;
create policy "product_notes read active" on public.product_notes for select
  using (public.is_active_user());
drop policy if exists "product_notes insert active" on public.product_notes;
create policy "product_notes insert active" on public.product_notes for insert
  with check (public.is_active_user() and (created_by is null or created_by = auth.uid()));
drop policy if exists "product_notes update active" on public.product_notes;
create policy "product_notes update active" on public.product_notes for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "product_notes delete active" on public.product_notes;
create policy "product_notes delete active" on public.product_notes for delete
  using (public.is_active_user());
drop policy if exists "product_photos read active" on public.product_photos;
create policy "product_photos read active" on public.product_photos for select
  using (public.is_active_user());
drop policy if exists "product_photos insert active" on public.product_photos;
create policy "product_photos insert active" on public.product_photos for insert
  with check (public.is_active_user() and (created_by is null or created_by = auth.uid()));
drop policy if exists "product_photos update active" on public.product_photos;
create policy "product_photos update active" on public.product_photos for update
  using (public.is_active_user()) with check (public.is_active_user());
drop policy if exists "product_photos delete active" on public.product_photos;
create policy "product_photos delete active" on public.product_photos for delete
  using (public.is_active_user());

-- shop_messages (migration 022): any active user can read and post.
-- Delete is own message or Admin; no update policy (no editing in v1).
drop policy if exists "shop_messages read active" on public.shop_messages;
create policy "shop_messages read active" on public.shop_messages for select
  using (public.is_active_user());
drop policy if exists "shop_messages insert active" on public.shop_messages;
create policy "shop_messages insert active" on public.shop_messages for insert
  with check (public.is_active_user() and author_id = auth.uid());
drop policy if exists "shop_messages delete own or admin" on public.shop_messages;
create policy "shop_messages delete own or admin" on public.shop_messages for delete
  using (auth.uid() = author_id or public.is_admin());

-- end_of_day_added / end_of_day_closes (migration 026): any active user
-- can read, add, remove, close, and reopen — whoever is closing that
-- day does it. No update policy (rows are added or removed, never
-- edited).
drop policy if exists "end_of_day_added read active" on public.end_of_day_added;
create policy "end_of_day_added read active" on public.end_of_day_added for select
  using (public.is_active_user());
drop policy if exists "end_of_day_added insert active" on public.end_of_day_added;
create policy "end_of_day_added insert active" on public.end_of_day_added for insert
  with check (public.is_active_user() and (added_by is null or added_by = auth.uid()));
drop policy if exists "end_of_day_added delete active" on public.end_of_day_added;
create policy "end_of_day_added delete active" on public.end_of_day_added for delete
  using (public.is_active_user());
drop policy if exists "end_of_day_closes read active" on public.end_of_day_closes;
create policy "end_of_day_closes read active" on public.end_of_day_closes for select
  using (public.is_active_user());
drop policy if exists "end_of_day_closes insert active" on public.end_of_day_closes;
create policy "end_of_day_closes insert active" on public.end_of_day_closes for insert
  with check (public.is_active_user() and (closed_by is null or closed_by = auth.uid()));
drop policy if exists "end_of_day_closes delete active" on public.end_of_day_closes;
create policy "end_of_day_closes delete active" on public.end_of_day_closes for delete
  using (public.is_active_user());

-- Private storage bucket for customer photos + its object policies.
-- The bucket stays private — the app serves 1-hour signed URLs, never
-- public URLs.
insert into storage.buckets (id, name, public)
values ('customer-photos', 'customer-photos', false)
on conflict (id) do nothing;
drop policy if exists "customer photos upload" on storage.objects;
create policy "customer photos upload" on storage.objects for insert
  to authenticated
  with check (bucket_id = 'customer-photos' and public.is_active_user());
drop policy if exists "customer photos view" on storage.objects;
create policy "customer photos view" on storage.objects for select
  to authenticated
  using (bucket_id = 'customer-photos' and public.is_active_user());
drop policy if exists "customer photos delete" on storage.objects;
create policy "customer photos delete" on storage.objects for delete
  to authenticated
  using (bucket_id = 'customer-photos' and public.is_active_user());

-- Private storage bucket for product photos + its object policies.
-- The bucket stays private — the app serves 1-hour signed URLs, never
-- public URLs.
insert into storage.buckets (id, name, public)
values ('product-photos', 'product-photos', false)
on conflict (id) do nothing;
drop policy if exists "product photos upload" on storage.objects;
create policy "product photos upload" on storage.objects for insert
  to authenticated
  with check (bucket_id = 'product-photos' and public.is_active_user());
drop policy if exists "product photos view" on storage.objects;
create policy "product photos view" on storage.objects for select
  to authenticated
  using (bucket_id = 'product-photos' and public.is_active_user());
drop policy if exists "product photos delete" on storage.objects;
create policy "product photos delete" on storage.objects for delete
  to authenticated
  using (bucket_id = 'product-photos' and public.is_active_user());

-- ---------------------------------------------------------------------------
-- Function/view grants (migration 029, M-8/M-9): RPC functions default to
-- EXECUTE for PUBLIC; revoke anon/public, keep authenticated (RLS
-- policies call is_admin/is_active_user as the querying role; the
-- numbering/admin RPCs check inside as well).
-- ---------------------------------------------------------------------------
revoke all on public.products_public from public, anon;
grant select on public.products_public to authenticated;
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

-- ---------------------------------------------------------------------------
-- RLS limitations — read this before relying on the policies above.
-- 1. Column-level protection is NOT possible with RLS. Cost is therefore
--    physically separated into product_costs (not a column on products).
--    NOTE (Nov 19, 2026 — Bill's decision, migration 017): product_costs
--    is now readable/writable by ALL active users, not Admin-only — the
--    shared catalog shows cost to everyone so salesmen can price services.
--    Do not re-lock it without asking Bill. If a cost/margin column is
--    ever added to a Sales-readable table, Sales WILL be able to select it.
-- 2. Deactivation blocks data via RLS, but does not revoke the Auth JWT
--    or block login. Also disable the user in Supabase Auth.
-- 3. SECURITY DEFINER functions (next_*_number, admin_renumber_invoice,
--    public_settings, and the migration-031 rpc_* atomic money flows)
--    run as the function owner and bypass RLS by design. They check
--    is_admin() / is_active_user() internally — do not remove those
--    checks, and do not grant them to anon. The rpc_* functions are
--    the ONLY writers of idempotency_keys (RLS on, no policies).
-- 4. The audit trigger is SECURITY DEFINER so it can write audit_log
--    (which has no user INSERT policy). That is intentional.
-- 5. products_public is a security_invoker view over products (which has
--    no cost); anon has no access (migration 029). It is a convenience,
--    not a security boundary — the boundary is the table split in (1).
-- 6. Guard triggers (migration 029) exempt Admins and auth.uid() IS NULL
--    (SQL Editor / service role). Aggregate-money READ separation (bug
--    hunt C-5) is deliberately not done yet: Sales can still select the
--    underlying invoice/payment/credit rows via API; the UI gates and
--    all write gates are DB-backed, the read aggregates are not.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- Atomic money flows + idempotency (migration 031, bug hunt batch 3:
-- C-7/C-8/H-6). Every multi-write money flow is one transaction via an
-- rpc_* SECURITY DEFINER function with a client idempotency key; a
-- retry replays the stored result instead of duplicating money.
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
revoke execute on function public.rpc_convert_quote(uuid, uuid, numeric, boolean, date, integer) from public, anon;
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
grant execute on function public.rpc_convert_quote(uuid, uuid, numeric, boolean, date, integer) to authenticated;
grant execute on function public.rpc_bill_invoice(uuid, uuid, integer, date) to authenticated;
grant execute on function public.rpc_set_ticket_status(uuid, text, uuid, text, text, integer, date) to authenticated;
grant execute on function public.rpc_set_invoice_cost(uuid, uuid, numeric, integer) to authenticated;
grant execute on function public.rpc_import_open_invoice(uuid, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Hide job costs and due dates from Sales (migration 033, bug hunt
-- batch 5, finding C-5 partial lockdown — Bill's Dec 21 decision).
-- The statements below are migration 033 verbatim: invoices_read view
-- (masks due_date for non-Admins; masks cost_of_goods except on
-- today's End of Day sheet), base-table SELECT revoked and re-granted
-- column-by-column without cost_of_goods/due_date, overdue-ids RPC,
-- and scrub wrappers around the ten invoice-returning rpc_* functions
-- (renamed to *_impl above at apply time). Per-invoice totals,
-- balances, and payments stay readable; product_costs stays open.
-- ---------------------------------------------------------------------------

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

-- H-3 (migration 034): void with payments moves paid money to credit.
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
    ('rpc_convert_quote',     'uuid, uuid, numeric, boolean, date, integer'),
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
  p_today date, p_expected_version integer default null)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_convert_quote_impl(
  p_key, p_quote_id, p_tax_rate, p_bill, p_today, p_expected_version)) $$;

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

create or replace function public.rpc_void_invoice(
  p_key uuid, p_invoice_id uuid, p_void_reason text,
  p_expected_version integer)
returns jsonb language sql security definer set search_path = public
as $$ select public.scrub_invoice_result(public.rpc_void_invoice_impl(
  p_key, p_invoice_id, p_void_reason, p_expected_version)) $$;

revoke execute on function public.rpc_record_payment(uuid, uuid, numeric, date, text, text, text, boolean) from public, anon;
revoke execute on function public.rpc_delete_payment(uuid, uuid) from public, anon;
revoke execute on function public.rpc_receive_payment(uuid, uuid, numeric, date, text, text, text, boolean, jsonb) from public, anon;
revoke execute on function public.rpc_apply_credit(uuid, uuid, numeric, boolean, date) from public, anon;
revoke execute on function public.rpc_save_ticket(uuid, text, jsonb, jsonb, jsonb, date) from public, anon;
revoke execute on function public.rpc_convert_quote(uuid, uuid, numeric, boolean, date, integer) from public, anon;
revoke execute on function public.rpc_bill_invoice(uuid, uuid, integer, date) from public, anon;
revoke execute on function public.rpc_set_ticket_status(uuid, text, uuid, text, text, integer, date) from public, anon;
revoke execute on function public.rpc_set_invoice_cost(uuid, uuid, numeric, integer) from public, anon;
revoke execute on function public.rpc_import_open_invoice(uuid, jsonb) from public, anon;
revoke execute on function public.rpc_void_invoice(uuid, uuid, text, integer) from public, anon;

grant execute on function public.rpc_record_payment(uuid, uuid, numeric, date, text, text, text, boolean) to authenticated;
grant execute on function public.rpc_delete_payment(uuid, uuid) to authenticated;
grant execute on function public.rpc_receive_payment(uuid, uuid, numeric, date, text, text, text, boolean, jsonb) to authenticated;
grant execute on function public.rpc_apply_credit(uuid, uuid, numeric, boolean, date) to authenticated;
grant execute on function public.rpc_save_ticket(uuid, text, jsonb, jsonb, jsonb, date) to authenticated;
grant execute on function public.rpc_convert_quote(uuid, uuid, numeric, boolean, date, integer) to authenticated;
grant execute on function public.rpc_bill_invoice(uuid, uuid, integer, date) to authenticated;
grant execute on function public.rpc_set_ticket_status(uuid, text, uuid, text, text, integer, date) to authenticated;
grant execute on function public.rpc_set_invoice_cost(uuid, uuid, numeric, integer) to authenticated;
grant execute on function public.rpc_import_open_invoice(uuid, jsonb) to authenticated;
grant execute on function public.rpc_void_invoice(uuid, uuid, text, integer) to authenticated;

-- ============================================================================
-- Migration 035 (bug hunt batch 6c) — appended verbatim; see
-- supabase/migrations/035_medium_money_data_fixes.sql for the header.
-- ============================================================================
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

-- ---------------------------------------------------------------------------
-- Migration 036 (bug hunt batch 6d) — appended verbatim; see
-- supabase/migrations/036_remaining_medium_low.sql for the header.
-- ---------------------------------------------------------------------------
-- 036_remaining_medium_low.sql — run once in the live Supabase SQL Editor.
--
-- Bug hunt batch 6d (Dec 21, 2026), findings M-10 + L-1.
--
-- M-10 (profiles exposure): every active user could read every profile
-- row whole — email, MFA status, and chat_seen_at (when each person
-- last read the shop chat) included. Sales only need id + name + role
-- + active for the salesperson picker, filters, and chat authors.
-- Same mechanism as batch 5 (migration 033):
--
--   1. profiles_read — security-definer view returning every profile
--      column, masking email / mfa_enrolled / chat_seen_at to NULL
--      unless the caller is Admin or it is their own row. The app
--      reads the profiles list and its own profile through this view
--      (own chat_seen_at drives the chat dot; own mfa_enrolled drives
--      the Admin MFA reminder — both keep working).
--   2. Base-table SELECT revoked from authenticated and re-granted
--      column-by-column for id, name, role, active, created_at,
--      updated_at only, so direct-API reads of the masked columns
--      (or select *) are permission-denied for Sales AND Admin alike;
--      Admin reads the view and sees everything, as today.
--
-- The M-10 scaffolding tables (payments, payment_allocations,
-- attachments, installer_job_links) are deliberately LEFT IN PLACE:
-- installer_job_links is the planned bridge to the Installer Job
-- Tracker. They already sit behind RLS with no app reads; dropping
-- them would only foreclose that integration.
--
-- L-1 (policy alignment):
--   * quotes delete: Admin could delete a CONVERTED quote, orphaning
--     its invoice's quote_id history. Now Admin + not converted
--     (matches the app's delete guard).
--   * product_costs delete: Admin-only while products delete is any
--     active user (Bill's Nov 19 decision) — the FK cascade already
--     deleted costs with the product, so the stricter policy only
--     lied. Aligned to any active user.
--
-- Writes are untouched. Sequencing: deploy the matching app code
-- first (it reads profiles_read with a fallback to the base table
-- while the view does not exist), then run this. Idempotent — safe
-- to re-run.

-- ---------------------------------------------------------------------------
-- profiles_read view (M-10)
-- ---------------------------------------------------------------------------
create or replace view public.profiles_read
with (security_invoker = false) as
select
  id,
  name,
  case when public.is_admin() or id = auth.uid() then email end as email,
  role,
  active,
  case when public.is_admin() or id = auth.uid() then mfa_enrolled end as mfa_enrolled,
  case when public.is_admin() or id = auth.uid() then chat_seen_at end as chat_seen_at,
  created_at,
  updated_at
from public.profiles
where public.is_active_user() or id = auth.uid();

revoke all on public.profiles_read from public, anon;
grant select on public.profiles_read to authenticated;

-- Base table: column-level SELECT for the safe columns only.
revoke select on public.profiles from public, anon, authenticated;
grant select (id, name, role, active, created_at, updated_at)
  on public.profiles to authenticated;

-- ---------------------------------------------------------------------------
-- L-1 policy alignment
-- ---------------------------------------------------------------------------
drop policy if exists "quotes delete admin" on public.quotes;
create policy "quotes delete admin" on public.quotes for delete
  using (public.is_admin() and converted_invoice_id is null);

drop policy if exists "product_costs delete admin" on public.product_costs;
drop policy if exists "product_costs delete active" on public.product_costs;
create policy "product_costs delete active" on public.product_costs for delete
  using (public.is_active_user());

-- ---------------------------------------------------------------------------
-- Migration 037 (bug hunt H-16)
-- appended verbatim; see
-- supabase/migrations/037_convert_open_invoice.sql for the header.
-- ---------------------------------------------------------------------------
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
