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
  payment_date date not null default CURRENT_DATE,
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
  created_by uuid,
  created_at timestamptz not null default now()
);
create index if not exists customer_credits_customer_idx
  on public.customer_credits (customer_id, created_at);

create table if not exists public.credit_refunds (
  id uuid primary key default gen_random_uuid(),
  credit_id uuid not null references public.customer_credits (id) on delete cascade,
  amount numeric(12,2) not null,
  refund_date date not null default CURRENT_DATE,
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
--    public_settings) run as the function owner and bypass RLS by design.
--    They check is_admin() / is_active_user() internally — do not remove
--    those checks, and do not grant them to anon.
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
