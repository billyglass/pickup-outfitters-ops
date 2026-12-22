import { supabase, supabaseConfigured } from './supabase.js'
import { normalizeVin } from './csv.js'
import { computeTotals, cleanLinePayload, lineTotal, roundCents, invoiceDatesOnSave, invoiceBillingDates, todayStr, resolveVehicleUpsert, vehicleSnapshotFromFields, isWalkInTicket, customerSnapshot, customerTypeOf, findCustomerByPhoneOrEmail, deriveInvoiceBalance, overdueInvoiceIds, isMeaningfulLine, meaningfulLines, normalizedQuantity, normalizedUnitPrice, ticketStatusTransitionError } from './tickets.js'
import { titleCaseName } from './names.js'
import { formatPhone } from './phones.js'
import { unclosedAddedDays } from './endOfDay.js'
import { deriveBillBalance } from './ap.js'
import { creditAvailable, creditApplySplit, sortCreditsOldestFirst, validatePaymentTarget, paidSoFarOrThrow, ALLOCATABLE_STATUSES } from './arExtras.js'
import { fetchAllPages } from './pagination.js'
import { searchState } from './search.js'

// Data layer. Two backends behind one API (same pattern as the tracker):
//   - Supabase (when env vars are set): shared Postgres, RLS enforced.
//   - Local mode (no env vars): localStorage, for trying the UI before
//     Supabase is connected. Shows a banner; do not use for real data.
const LS_CUSTOMERS = 'po_ops_customers_v1'
const LS_CUSTOMER_NOTES = 'po_ops_customer_notes_v1'
const LS_PRODUCT_NOTES = 'po_ops_product_notes_v1'
const LS_SHOP_MESSAGES = 'po_ops_shop_messages_v1'
const LS_CHAT_SEEN = 'po_ops_chat_seen_v1'
const LS_INVOICE_PAYMENTS = 'po_ops_invoice_payments_v1'
const LS_EOD_ADDED = 'po_ops_eod_added_v1'
const LS_EOD_CLOSES = 'po_ops_eod_closes_v1'
const LS_VENDORS = 'po_ops_vendors_v1'
const LS_VENDOR_BILLS = 'po_ops_vendor_bills_v1'
const LS_BILL_PAYMENTS = 'po_ops_bill_payments_v1'
const LS_CUSTOMER_CREDITS = 'po_ops_customer_credits_v1'
const LS_CREDIT_REFUNDS = 'po_ops_credit_refunds_v1'
const LS_VEHICLES = 'po_ops_vehicles_v1'
const LS_IDEMPOTENCY = 'po_ops_idempotency_v1'
const LS_NUMBER_SEQ = 'po_ops_number_seq_v1'
const LS_CREDIT_SEQ = 'po_ops_credit_seq_v1'

export class VersionConflict extends Error {
  constructor(message) {
    super(message)
    this.name = 'VersionConflict'
  }
}

function uid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  // Always uuid-shaped: idempotency keys are uuid columns server-side.
  const hex = (n) => Array.from({ length: n }, () =>
    Math.floor(Math.random() * 16).toString(16)).join('')
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`
}

// --- Atomic money flows (bug hunt batch 3, migration 031) -------------------
// Multi-write flows run as one Postgres transaction via RPC, with a
// client idempotency key per user action: a retry after a failure or
// timeout returns the original result instead of duplicating money.
// The key must survive the retry — components hold it in a ref keyed by
// a fingerprint of the payload (stableActionKey), so re-submitting the
// same form state reuses the key and editing the form mints a new one.
// Clear it after success (clearActionKey) so the next action is fresh.
export function newIdempotencyKey() {
  return uid()
}

export function stableActionKey(ref, fingerprint) {
  if (!ref.current || ref.current.fingerprint !== fingerprint) {
    ref.current = { key: uid(), fingerprint }
  }
  return ref.current.key
}

export function clearActionKey(ref) {
  ref.current = null
}

function cloneValue(value) {
  if (value === undefined) return undefined
  return typeof structuredClone === 'function'
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value))
}

// Local-mode idempotency mirror: processed keys + results in
// localStorage, same replay/mismatch semantics as the RPCs.
function localIdempotent(key, flow, fingerprint, fn) {
  if (!key) return fn()
  const registry = lsRead(LS_IDEMPOTENCY, {})
  const hit = registry[key]
  if (hit) {
    if (hit.flow !== flow || hit.fingerprint !== fingerprint) {
      throw new Error('This action key was already used for a different action — reload and try again.')
    }
    return cloneValue(hit.result)
  }
  const result = fn()
  registry[key] = { flow, fingerprint, result: cloneValue(result) }
  lsWrite(LS_IDEMPOTENCY, registry)
  return result
}

function rpcError(error) {
  const message = error?.message || 'Save failed.'
  if (message.startsWith('VERSION_CONFLICT:')) {
    return new VersionConflict(message.slice('VERSION_CONFLICT:'.length))
  }
  const err = new Error(message)
  if (error?.code) err.code = error.code
  return err
}

const rpcFallbackWarned = new Set()
// Call a migration-031 RPC. In the deploy window before the migration
// runs, PostgREST answers PGRST202 (function not in schema cache) —
// fall back to the legacy multi-write path with a console warning so
// money flows never break; they just aren't atomic yet. The legacy
// paths are kept intact for exactly this window (dual-path debt: once
// 031 is live everywhere, they can be deleted).
async function sbRpc(name, args, legacy) {
  const { data, error } = await supabase.rpc(name, args)
  if (error) {
    if (error.code === 'PGRST202' || /Could not find the function/i.test(error.message || '')) {
      if (!rpcFallbackWarned.has(name)) {
        rpcFallbackWarned.add(name)
        console.warn(`[ops] ${name} not available yet (migration 031 pending) — using the legacy path.`)
      }
      return legacy()
    }
    throw rpcError(error)
  }
  return data
}

// --- Invoice reads (bug hunt batch 5, C-5) ----------------------------------
// cost_of_goods and due_date are hidden from Sales in the database
// (migration 033): the base invoices table no longer grants SELECT on
// those columns to anyone via the API, and reads go through the
// invoices_read view, which masks them for non-Admins (cost stays
// visible on today's End of Day sheet). Until migration 033 runs the
// view does not exist, so reads fall back to the base table — the
// deploy-then-migrate window behaves exactly as before.
const INVOICE_SAFE_COLUMNS =
  'id, number, previous_numbers, idempotency_key, quote_id, customer_id, ' +
  'vehicle_id, salesperson_id, salesperson_ids, created_by, status, ' +
  'issue_date, po_number, payment_terms, customer_notes, internal_notes, ' +
  'customer_snapshot, vehicle_snapshot, subtotal, tax_total, total, ' +
  'labor_lump, balance_due, accounting_period_closed, void_reason, ' +
  'created_at, updated_by, updated_at, version'
let invoicesReadSource = null // 'invoices_read' | 'invoices', resolved once
async function ensureInvoicesReadSource() {
  if (invoicesReadSource) return invoicesReadSource
  const { error } = await supabase.from('invoices_read').select('id').limit(1)
  const missing = error && (error.code === 'PGRST205' || error.code === '42P01' ||
    /Could not find the table|does not exist/i.test(error.message || ''))
  invoicesReadSource = missing ? 'invoices' : 'invoices_read'
  return invoicesReadSource
}
function invoicesRead() {
  return supabase.from(invoicesReadSource || 'invoices_read')
}
function ticketReadSource(kind) {
  return kind === 'invoice' ? (invoicesReadSource || 'invoices_read') : 'quotes'
}
// Profile reads (bug hunt M-10, migration 036): profiles_read masks
// email / mfa_enrolled / chat_seen_at for everyone except Admin and
// the profile's owner — Sales need names + roles for pickers and
// chat, not staff emails or MFA state. Same deploy-window fallback
// as invoices_read: until 036 runs, read the base table.
let profilesReadSource = null // 'profiles_read' | 'profiles', resolved once
async function ensureProfilesReadSource() {
  if (profilesReadSource) return profilesReadSource
  const { error } = await supabase.from('profiles_read').select('id').limit(1)
  const missing = error && (error.code === 'PGRST205' || error.code === '42P01' ||
    /Could not find the table|does not exist/i.test(error.message || ''))
  profilesReadSource = missing ? 'profiles' : 'profiles_read'
  return profilesReadSource
}
// Legacy write paths RETURNING safe columns come back without
// cost_of_goods/due_date keys; merge the masked nulls so the row shape
// matches a view read.
function withMaskedInvoiceFields(row) {
  return row ? { cost_of_goods: null, due_date: null, ...row } : row
}

// Paginated bulk read (bug hunt H-27): PostgREST silently caps every
// response at 1,000 rows, so every load that can grow past that pages
// with .range() until a short page returns. buildQuery must return a
// FRESH query builder each call (builders are single-use) with a
// stable total order — a unique tiebreaker (id) wherever the sort key
// can tie. Throws on the first page error: a partial load must never
// look complete.
function sbFetchAll(buildQuery) {
  return fetchAllPages((from, to) => buildQuery().range(from, to))
}

function lsRead(key, fallback) {
  try {
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) : fallback
  } catch {
    return fallback
  }
}
function lsWrite(key, value) {
  localStorage.setItem(key, JSON.stringify(value))
}

// M-3 local mirror: monotonic credit insertion sequence so credits
// created in the same millisecond still spend oldest-first.
function nextLocalCreditSeq() {
  const existing = lsRead(LS_CUSTOMER_CREDITS, [])
  const stored = Number(lsRead(LS_CREDIT_SEQ, 0)) || 0
  const maxExisting = existing.reduce((m, c) => Math.max(m, Number(c.credit_seq) || 0), 0)
  const next = Math.max(stored, maxExisting) + 1
  lsWrite(LS_CREDIT_SEQ, next)
  return next
}
function withLocalCreditSeq(credit) {
  return { ...credit, credit_seq: credit.credit_seq ?? nextLocalCreditSeq() }
}

// --- Supabase ---------------------------------------------------------------

async function sbLoad() {
  await ensureInvoicesReadSource()
  await ensureProfilesReadSource()
  // Every table pages past PostgREST's silent 1,000-row cap (H-27),
  // each with a unique id tiebreaker so pages can't skip/duplicate
  // rows when the display sort ties (line sort_order repeats on every
  // ticket; created_at ties on imports). Tables load in parallel;
  // pages within a table are sequential (the next range depends on
  // the previous page being full).
  const [customers, contacts, addresses, vehicles, quotes, invoices, quoteLines, invoiceLines, products, profiles, settings] =
    await Promise.all([
      sbFetchAll(() => supabase.from('customers').select('*').order('company', { ascending: true }).order('id', { ascending: true })),
      sbFetchAll(() => supabase.from('contacts').select('*').order('id', { ascending: true })),
      sbFetchAll(() => supabase.from('customer_addresses').select('*').order('id', { ascending: true })),
      sbFetchAll(() => supabase.from('vehicles').select('*').order('created_at', { ascending: false }).order('id', { ascending: true })),
      sbFetchAll(() => supabase.from('quotes').select('*').order('created_at', { ascending: false }).order('id', { ascending: true })),
      sbFetchAll(() => invoicesRead().select('*').order('created_at', { ascending: false }).order('id', { ascending: true })),
      sbFetchAll(() => supabase.from('quote_lines').select('*').order('sort_order', { ascending: true }).order('id', { ascending: true })),
      sbFetchAll(() => supabase.from('invoice_lines').select('*').order('sort_order', { ascending: true }).order('id', { ascending: true })),
      // products has NO cost column by design (cost lives in product_costs)
      // — but since Nov 19 (migration 017) product_costs is readable by
      // every active user, so cost is merged onto each product below and
      // Sales see it too. That merge is best-effort: pre-migration, Sales
      // cannot read product_costs (still Admin-only RLS), so costs just
      // show blank instead of breaking the whole load.
      sbFetchAll(() => supabase.from('products').select('*').order('name', { ascending: true }).order('id', { ascending: true })),
      // profiles via profiles_read (M-10): email/mfa/chat-seen masked
      // for other people; own row complete (chat dot reads own
      // chat_seen_at from here).
      sbFetchAll(() => supabase.from(profilesReadSource || 'profiles_read').select('*').order('id', { ascending: true })),
      supabase.rpc('public_settings'),
    ])
  let costByProduct = {}
  try {
    const costs = await sbFetchAll(() => supabase.from('product_costs').select('*').order('product_id', { ascending: true }))
    for (const c of costs) costByProduct[c.product_id] = Number(c.cost) || 0
  } catch { /* costs unavailable (e.g. pre-migration RLS) — blank, load continues */ }
  // Overdue ids for the Invoices header count + filter (batch 5):
  // Sales rows carry no due_date, so the ids come from the RPC (ids
  // only, no dates). Pre-migration the RPC is missing and due dates
  // are still readable — compute locally then.
  let overdueIds = null
  try {
    const { data: ids, error: idsErr } = await supabase.rpc('rpc_overdue_invoice_ids')
    if (!idsErr && Array.isArray(ids)) overdueIds = ids
  } catch { /* fall through to local compute */ }
  if (!overdueIds) overdueIds = overdueInvoiceIds(invoices)
  return {
    customers,
    contacts,
    addresses,
    vehicles,
    quotes,
    invoices,
    overdueInvoiceIds: overdueIds,
    quoteLines,
    invoiceLines,
    products: products.map((p) => ({ ...p, cost: costByProduct[p.id] ?? 0 })),
    profiles,
    settings: settings.data?.[0] || null,
  }
}

async function sbSaveCustomer(customer, contacts, addresses) {
  const now = new Date().toISOString()
  if (customer.id) {
    // Optimistic concurrency: only update if version still matches.
    const { data: current, error: curErr } = await supabase
      .from('customers')
      .select('version')
      .eq('id', customer.id)
      .single()
    if (curErr) throw curErr
    if (current.version !== customer.version) {
      throw new VersionConflict(
        `This customer was changed by someone else (version ${current.version}, you had ${customer.version}). Reload and re-apply your changes — nothing was overwritten.`
      )
    }
    const { data, error } = await supabase
      .from('customers')
      .update({
        company: titleCaseName(customer.company),
        customer_type: customerTypeOf(customer),
        fleet_size: customer.fleet_size ?? null,
        flag: customer.flag || null,
        flag_note: customer.flag ? customer.flag_note || null : null,
        tax_exempt: customer.tax_exempt,
        tax_exempt_doc_note: customer.tax_exempt_doc_note || null,
        payment_terms: customer.payment_terms || 'COD',
        po_requirements: customer.po_requirements || null,
      })
      .eq('id', customer.id)
      .eq('version', customer.version)
      .select()
      .single()
    if (error) throw error
    if (!data) throw new VersionConflict('Save conflict — this record changed since you opened it. Reload and try again.')
    await sbReplaceChildren('contacts', 'customer_id', data.id, contacts)
    await sbReplaceChildren('customer_addresses', 'customer_id', data.id, addresses)
    return data
  }
  const { data, error } = await supabase
    .from('customers')
    .insert({
      company: titleCaseName(customer.company),
      customer_type: customerTypeOf(customer),
      fleet_size: customer.fleet_size ?? null,
      flag: customer.flag || null,
      flag_note: customer.flag ? customer.flag_note || null : null,
      tax_exempt: customer.tax_exempt,
      tax_exempt_doc_note: customer.tax_exempt_doc_note || null,
      payment_terms: customer.payment_terms || 'COD',
      po_requirements: customer.po_requirements || null,
    })
    .select()
    .single()
  if (error) throw error
  await sbReplaceChildren('contacts', 'customer_id', data.id, contacts)
  await sbReplaceChildren('customer_addresses', 'customer_id', data.id, addresses)
  return data
}

async function sbReplaceChildren(table, fk, customerId, rows) {
  // Diff-based replace (bug hunt L-5): rows that keep their id are
  // updated in place, new rows inserted, removed rows deleted — ids
  // no longer churn on every save, and a failure mid-way leaves the
  // untouched rows intact instead of an empty contact list.
  const allowed =
    table === 'contacts'
      ? ['name', 'phone', 'email', 'title', 'is_primary']
      : ['address_type', 'line1', 'line2', 'city', 'state', 'zip', 'is_primary']
  const clean = (rows || [])
    .map((r) => {
      const o = { id: r.id || null }
      for (const k of allowed) o[k] = k === 'is_primary' ? !!r[k] : r[k] || null
      // Contact names are title-cased on save (same rule as the company
      // name) — the import path does not go through here.
      if (table === 'contacts' && o.name) o.name = titleCaseName(o.name)
      // Contact phones are formatted on save too — (314) 892-0032 — so a
      // number typed as 3148920032 is stored formatted even if blur never
      // fired. Digits are never changed, only punctuation.
      if (table === 'contacts' && o.phone) o.phone = formatPhone(o.phone)
      return o
    })
    .filter((o) =>
      allowed
        .filter((k) => k !== 'is_primary')
        .some((k) => String(o[k] ?? '').trim() !== '')
    )
  const existing = await sbFetchAll(() => supabase.from(table).select('id').eq(fk, customerId).order('id', { ascending: true }))
  const existingIds = new Set(existing.map((r) => r.id))
  const keepIds = new Set()
  for (const o of clean) {
    const { id, ...fields } = o
    if (id && existingIds.has(id)) {
      keepIds.add(id)
      const { error } = await supabase.from(table).update(fields).eq('id', id).eq(fk, customerId)
      if (error) throw error
    } else {
      const { error } = await supabase.from(table).insert({ ...fields, [fk]: customerId })
      if (error) throw error
    }
  }
  // Only pre-existing rows the form no longer carries are deleted.
  const toDelete = [...existingIds].filter((id) => !keepIds.has(id))
  if (toDelete.length) {
    const { error } = await supabase.from(table).delete().in('id', toDelete).eq(fk, customerId)
    if (error) throw error
  }
}

async function sbSaveVehicle(vehicle) {
  if (vehicle.id) {
    const { data: current, error: curErr } = await supabase
      .from('vehicles')
      .select('version')
      .eq('id', vehicle.id)
      .single()
    if (curErr) throw curErr
    if (current.version !== vehicle.version) {
      throw new VersionConflict(
        `This vehicle was changed by someone else (version ${current.version}, you had ${vehicle.version}). Reload and re-apply your changes.`
      )
    }
    const { data, error } = await supabase
      .from('vehicles')
      .update({
        customer_id: vehicle.customer_id || null,
        vin: vehicle.vin || null,
        year: vehicle.year || null,
        make: vehicle.make || null,
        model: vehicle.model || null,
        bed_size: vehicle.bed_size || null,
        fleet_unit: vehicle.fleet_unit || null,
        color: vehicle.color || null,
        notes: vehicle.notes || null,
      })
      .eq('id', vehicle.id)
      .eq('version', vehicle.version)
      .select()
      .single()
    if (error) throw vehicleSaveError(error)
    if (!data) throw new VersionConflict('Save conflict — this record changed since you opened it.')
    return data
  }
  const { data, error } = await supabase
    .from('vehicles')
    .insert({
      customer_id: vehicle.customer_id || null,
      vin: vehicle.vin || null,
      year: vehicle.year || null,
      make: vehicle.make || null,
      model: vehicle.model || null,
      bed_size: vehicle.bed_size || null,
      fleet_unit: vehicle.fleet_unit || null,
      color: vehicle.color || null,
      notes: vehicle.notes || null,
    })
    .select()
    .single()
  if (error) throw vehicleSaveError(error)
  return data
}

function vehicleSaveError(error) {
  if (error?.code === '23505' || /vehicles_.*vin.*unique|duplicate key/i.test(error?.message || '')) {
    return new Error('That VIN is already on file for this customer — open the existing vehicle record instead of creating a duplicate.')
  }
  return error
}

async function sbCheckVin(vin, excludeId) {
  const normalized = normalizeVin(vin)
  if (!normalized) return []
  const { data, error } = await supabase
    .from('vehicles')
    .select('id, vin, vin_normalized, customer_id, year, make, model, bed_size, fleet_unit, color')
    .eq('vin_normalized', normalized)
  if (error) throw error
  return (data || []).filter((v) => v.id !== excludeId)
}

// M-21: delete pre-checks with plain-language counts instead of raw
// FK errors. A customer with tickets or credit history is a business
// record — it stays. Vehicles/contacts/addresses/notes/photos cascade
// only once nothing references the customer.
async function sbCount(table, column, id) {
  const { count, error } = await supabase
    .from(table).select('id', { count: 'exact', head: true }).eq(column, id)
  if (error) throw error
  return count || 0
}

async function sbDeleteCustomer(id) {
  const [quotes, invoices, credits] = await Promise.all([
    sbCount('quotes', 'customer_id', id),
    sbCount('invoices', 'customer_id', id),
    sbCount('customer_credits', 'customer_id', id),
  ])
  if (quotes || invoices || credits) {
    const parts = [
      quotes ? `${quotes} quote${quotes === 1 ? '' : 's'}` : '',
      invoices ? `${invoices} invoice${invoices === 1 ? '' : 's'}` : '',
      credits ? `${credits} credit record${credits === 1 ? '' : 's'}` : '',
    ].filter(Boolean).join(', ')
    throw new Error(`This customer cannot be deleted — they have ${parts} on file. Customer history stays; delete is only for records created by mistake with no tickets or credits.`)
  }
  // Their vehicles cascade with the customer, but a vehicle linked to
  // another customer's ticket would FK-block the delete — name it.
  const vehicleIds = (await sbFetchAll(() => supabase
    .from('vehicles').select('id').eq('customer_id', id).order('id', { ascending: true })))
    .map((v) => v.id)
  if (vehicleIds.length) {
    let linked = 0
    for (let i = 0; i < vehicleIds.length; i += 200) {
      const chunk = vehicleIds.slice(i, i + 200)
      for (const table of ['quotes', 'invoices']) {
        const { count, error } = await supabase
          .from(table).select('id', { count: 'exact', head: true }).in('vehicle_id', chunk)
        if (error) throw error
        linked += count || 0
      }
    }
    if (linked) {
      throw new Error(`This customer cannot be deleted — ${linked} ticket${linked === 1 ? '' : 's'} link${linked === 1 ? 's' : ''} to their vehicle${vehicleIds.length === 1 ? '' : 's'}. Unlink or delete those tickets first.`)
    }
  }
  const { error } = await supabase.from('customers').delete().eq('id', id)
  if (error) throw error
}

async function sbDeleteVehicle(id) {
  const [quotes, invoices] = await Promise.all([
    sbCount('quotes', 'vehicle_id', id),
    sbCount('invoices', 'vehicle_id', id),
  ])
  if (quotes || invoices) {
    const total = quotes + invoices
    throw new Error(`This vehicle cannot be deleted — ${total} ticket${total === 1 ? '' : 's'} (${quotes} quote${quotes === 1 ? '' : 's'}, ${invoices} invoice${invoices === 1 ? '' : 's'}) link${total === 1 ? 's' : ''} to it. The tickets keep their vehicle snapshot either way; delete is only for records created by mistake.`)
  }
  const { error } = await supabase.from('vehicles').delete().eq('id', id)
  if (error) throw error
}

// --- Tickets (quotes + invoices) -------------------------------------------
// Shared save for both ticket types. `kind` is 'quote' | 'invoice'.
// - New ticket: number comes from the atomic server function
//   next_quote_number() / next_invoice_number() via rpc — never client-side.
// - Existing ticket: version check first (refuse silent overwrite), then
//   update with .eq('version', ...) — the DB trigger bumps version on save.
// - Lines are synced, never delete-all/reinsert: update rows that have an
//   id, insert new rows without id (Postgres generates it), delete removed
//   rows. (Delete-all would hit the Admin-only delete policy for Sales and
//   would also resend id: null — the Phase 1 contacts bug.)
// - Quotes: a revision row is written on every save of an existing quote.

function ticketTable(kind) {
  return kind === 'quote' ? 'quotes' : 'invoices'
}
function lineTable(kind) {
  return kind === 'quote' ? 'quote_lines' : 'invoice_lines'
}
function lineFk(kind) {
  return kind === 'quote' ? 'quote_id' : 'invoice_id'
}

async function sbNextNumber(kind) {
  const { data, error } = await supabase.rpc(kind === 'quote' ? 'next_quote_number' : 'next_invoice_number')
  if (error) throw error
  return data
}

async function sbSyncLines(kind, parentId, lines) {
  const table = lineTable(kind)
  const fk = lineFk(kind)
  const { data: existing, error: loadErr } = await supabase.from(table).select('id').eq(fk, parentId)
  if (loadErr) throw loadErr
  const existingIds = new Set((existing || []).map((r) => r.id))
  const keepIds = new Set()
  const toInsert = []
  for (let i = 0; i < (lines || []).length; i++) {
    const line = lines[i]
    if (!isMeaningfulLine(line)) continue // H-2: priced blank-description lines save; truly empty lines drop
    const payload = cleanLinePayload(line, parentId, fk, i)
    if (line.id && existingIds.has(line.id)) {
      keepIds.add(line.id)
      const { error } = await supabase.from(table).update(payload).eq('id', line.id)
      if (error) throw error
    } else {
      toInsert.push(payload)
    }
  }
  for (const id of existingIds) {
    if (!keepIds.has(id)) {
      // Open-quote / Draft-, Issued-, Billed-, or Partially-Paid-invoice
      // parents for non-Admins — see migration 002 (delete policy for lines on
      // editable tickets), migration 008 (Open quote status), and
      // migration 020 (Issued / Partially Paid invoices). Paid and Void
      // parents stay Admin-only. Admins may delete any line.
      const { error } = await supabase.from(table).delete().eq('id', id)
      if (error) throw error
    }
  }
  if (toInsert.length) {
    const { error } = await supabase.from(table).insert(toInsert)
    if (error) throw error
  }
}

// --- Vehicle upsert from a ticket -----------------------------------------
// Vehicles are entered ON the quote/invoice, not beforehand: on ticket save
// the ticket's VIN + YMM upserts the vehicles directory. If a record with
// that VIN exists, link to it and fill in only non-blank ticket values
// (blank fields never erase stored data); otherwise create the record for
// the ticket's customer. No VIN on the ticket => no vehicle record.
// Only allowed columns, never id: null — and vin_normalized is a generated
// column, so it is never sent. RLS already lets any active user
// insert/update vehicles, so Sales can do this from a ticket save.
async function sbUpsertVehicleFromTicket(customerId, snapshot) {
  const vin = normalizeVin(snapshot?.vin || snapshot?.vin_normalized || '')
  // customerId may be null for a walk-in ticket — the vehicle is still
  // created, with customer_id null (migration 003). No VIN => no record.
  if (!vin) return null
  const rows = await sbFetchAll(() => supabase
    .from('vehicles')
    .select('*')
    .eq('vin_normalized', vin)
    .order('id', { ascending: true }))
  const fields = {
    vin,
    year: snapshot.year ?? '',
    make: snapshot.make || '',
    model: snapshot.model || '',
    bed_size: snapshot.bed_size || '',
    fleet_unit: snapshot.fleet_unit || '',
    color: snapshot.color || '',
  }
  const decision = resolveVehicleUpsert(rows || [], customerId, fields)
  if (decision.action === 'none' || decision.action === 'link') return decision.vehicle
  if (decision.action === 'create') {
    const { data, error: insErr } = await supabase.from('vehicles').insert(decision.payload).select().single()
    if (insErr) {
      // M-15: a concurrent save won the unique (customer, VIN) index —
      // link to the winner instead of erroring or duplicating.
      if (insErr.code === '23505') {
        const winners = await sbFetchAll(() => supabase
          .from('vehicles').select('*').eq('vin_normalized', vin)
          .order('id', { ascending: true }))
        const winner = (winners || []).find((v) => (v.customer_id || null) === (customerId || null))
        if (winner) return winner
      }
      throw vehicleSaveError(insErr)
    }
    return data
  }
  // update — plain update by id (no version predicate: this is a merge of
  // ticket fields, not an edit of the vehicle form; the DB trigger bumps
  // version and the audit trigger logs it).
  const { data, error: updErr } = await supabase
    .from('vehicles')
    .update(decision.payload)
    .eq('id', decision.vehicle.id)
    .select()
    .single()
  if (updErr) throw updErr
  return data
}

// Local-mode mirror of the upsert (same rules, localStorage vehicles).
function localUpsertVehicleFromTicket(customerId, snapshot) {
  const vin = normalizeVin(snapshot?.vin || snapshot?.vin_normalized || '')
  // customerId may be null for a walk-in ticket — same rule as Supabase mode.
  if (!vin) return null
  const vehicles = lsRead(LS_VEHICLES, [])
  const fields = {
    vin,
    year: snapshot.year ?? '',
    make: snapshot.make || '',
    model: snapshot.model || '',
    bed_size: snapshot.bed_size || '',
    fleet_unit: snapshot.fleet_unit || '',
    color: snapshot.color || '',
  }
  const decision = resolveVehicleUpsert(vehicles, customerId, fields)
  if (decision.action === 'none' || decision.action === 'link') return decision.vehicle
  const now = new Date().toISOString()
  if (decision.action === 'create') {
    const saved = { ...decision.payload, id: uid(), vin_normalized: vin, version: 1, created_at: now, updated_at: now }
    lsWrite(LS_VEHICLES, [saved, ...vehicles])
    return saved
  }
  const idx = vehicles.findIndex((v) => v.id === decision.vehicle.id)
  const saved = { ...vehicles[idx], ...decision.payload, version: (vehicles[idx].version || 1) + 1, updated_at: now }
  vehicles[idx] = saved
  lsWrite(LS_VEHICLES, vehicles)
  return saved
}

async function sbSaveTicket(kind, ticket, lines, userId) {
  const table = ticketTable(kind)
  const totals = computeTotals(lines, ticket.tax_rate, ticket.labor_lump)
  // Phase 3 payments: an invoice's balance is total minus what has already
  // been paid — never just the total. Bug hunt C-10 (Dec 21): if the
  // payments lookup fails, ABORT the save before anything is written.
  // The old fall-through treated paid as $0 on any error, so editing a
  // Paid/Partially Paid invoice during a blip resurrected its full
  // balance and flipped its status back, silently. (Batch 1's DB guard
  // makes that loud for Sales; Admin is guard-exempt, so this app-level
  // abort is the real fix.) Migration 016 is long live — there is no
  // pre-migration state left to tolerate.
  let paidSoFar = 0
  if (kind === 'invoice' && ticket.id) {
    let result
    try {
      result = { data: await sbFetchAll(() => supabase
        .from('invoice_payments')
        .select('amount')
        .eq('invoice_id', ticket.id)
        .order('id', { ascending: true })) }
    } catch {
      throw new Error("Couldn't verify payments on this invoice — nothing was saved. Try again in a moment.")
    }
    paidSoFar = paidSoFarOrThrow(result)
  }
  // Vehicle upsert from the ticket's own VIN/YMM fields. For a NEW ticket
  // this runs before the insert; for an EXISTING ticket it runs after the
  // version check below (so a conflicting save never creates/updates a
  // vehicle record). The snapshot's vehicle_id is set to the linked record.
  let vehicle = null
  const upsertAndLink = async (header) => {
    vehicle = await sbUpsertVehicleFromTicket(ticket.customer_id, ticket.vehicle_snapshot)
    // M-16: no VIN on the ticket = no linked vehicle. Never fall back
    // to the previously linked record — clearing the vehicle section
    // must actually clear it.
    header.vehicle_id = vehicle?.id || null
    header.vehicle_snapshot = vehicleSnapshotFromFields(
      {
        vin: ticket.vehicle_snapshot?.vin || '',
        year: ticket.vehicle_snapshot?.year ?? '',
        make: ticket.vehicle_snapshot?.make || '',
        model: ticket.vehicle_snapshot?.model || '',
        bed_size: ticket.vehicle_snapshot?.bed_size || '',
        fleet_unit: ticket.vehicle_snapshot?.fleet_unit || '',
        color: ticket.vehicle_snapshot?.color || '',
      },
      header.vehicle_id
    )
    return header
  }
  const header = {
    customer_id: ticket.customer_id || null, // null = walk-in ticket
    vehicle_id: ticket.vehicle_id || null,
    // Multi-salesman (Nov 23): the whole salesperson_ids array is saved.
    // An empty array falls back to the current user so a ticket always
    // has at least one salesperson.
    salesperson_ids: (ticket.salesperson_ids || []).filter(Boolean).length
      ? (ticket.salesperson_ids || []).filter(Boolean)
      : (userId ? [userId] : []),
    status: ticket.status,
    po_number: ticket.po_number || null,
    // M-20: walk-ins are always COD, whatever stale terms ride along.
    payment_terms: isWalkInTicket(ticket) ? 'COD' : (ticket.payment_terms || 'COD'),
    customer_notes: ticket.customer_notes || null,
    internal_notes: ticket.internal_notes || null,
    customer_snapshot: ticket.customer_snapshot || null,
    vehicle_snapshot: ticket.vehicle_snapshot || null,
    labor_lump: roundCents(Number(ticket.labor_lump) || 0),
    subtotal: totals.subtotal,
    tax_total: totals.taxTotal,
    total: totals.total,
  }
  if (kind === 'quote') {
    header.issue_date = ticket.issue_date || null
    header.expires_on = ticket.expires_on || null
    header.follow_up_on = ticket.follow_up_on || null
  } else {
    header.issue_date = ticket.issue_date || null
    header.due_date = ticket.due_date || null
    // Balance and status follow the payments (Draft / Void untouched).
    // `billed` is whether the invoice already has a billing date: the
    // form ticket carries the saved issue_date for an existing invoice
    // (a new invoice has no id yet, so its form-initializer date must
    // NOT count — creation is not billing).
    const derived = deriveInvoiceBalance(totals.total, paidSoFar, ticket.status, ticket.status === 'Billed' || (ticket.id && !!ticket.issue_date))
    header.balance_due = derived.balanceDue
    header.status = derived.status
    header.quote_id = ticket.quote_id || null
    if (ticket.idempotency_key) header.idempotency_key = ticket.idempotency_key
    // New invoice: the store owns issue/due dates (Nov 23) — COD has no
    // dates; a terms invoice's due date runs from the billing date (when
    // it is Issued), not from when the draft was created. The form's
    // dates are not trusted. See invoiceDatesOnSave in tickets.js.
    if (!ticket.id) {
      const dates = invoiceDatesOnSave({ isNew: true, newStatus: header.status, newTerms: header.payment_terms })
      header.issue_date = dates.issue_date
      header.due_date = dates.due_date
    }
  }
  if (!ticket.id) {
    // New ticket: upsert the vehicle from the ticket, then allocate the
    // number atomically on the server.
    await upsertAndLink(header)
    const number = await sbNextNumber(kind)
    const { data, error } = await supabase
      .from(table)
      .insert({ ...header, number, created_by: userId, ...(kind === 'quote' ? { idempotency_key: ticket.idempotency_key || null } : {}) })
      .select(kind === 'invoice' ? INVOICE_SAFE_COLUMNS : '*')
      .single()
    if (error) throw error
    await sbSyncLines(kind, data.id, lines)
    const { data: saved } = await supabase.from(ticketReadSource(kind)).select('*').eq('id', data.id).single()
    return saved || (kind === 'invoice' ? withMaskedInvoiceFields(data) : data)
  }
  // Existing ticket: revision snapshot first (quotes), then version check.
  const { data: current, error: curErr } = await supabase.from(ticketReadSource(kind)).select('*').eq('id', ticket.id).single()
  if (curErr) throw curErr
  if (current.version !== ticket.version) {
    throw new VersionConflict(
      `This ${kind} was changed by someone else (version ${current.version}, you had ${ticket.version}). Reload and re-apply your changes — nothing was overwritten.`
    )
  }
  if (kind === 'quote') {
    const { data: revs } = await supabase.from('quote_revisions').select('revision_no').eq('quote_id', ticket.id).order('revision_no', { ascending: false }).limit(1)
    const nextRev = (revs?.[0]?.revision_no || 0) + 1
    const curLines = await sbFetchAll(() => supabase.from('quote_lines').select('*').eq('quote_id', ticket.id).order('sort_order', { ascending: true }).order('id', { ascending: true })).catch(() => [])
    await supabase.from('quote_revisions').insert({
      quote_id: ticket.id,
      revision_no: nextRev,
      snapshot: { ...current, lines: curLines || [] },
      created_by: userId,
    })
  }
  // Existing invoice: the store owns issue/due dates (Nov 23) — a Draft
  // being issued gets its billing date today; an already-issued invoice
  // keeps its saved dates unless the terms changed. See
  // invoiceDatesOnSave in tickets.js. Quotes are untouched.
  if (kind === 'invoice') {
    const dates = invoiceDatesOnSave({
      isNew: false,
      currentStatus: current.status,
      currentIssueDate: current.issue_date,
      currentDueDate: current.due_date,
      currentTerms: current.payment_terms,
      newStatus: header.status,
      newTerms: header.payment_terms,
    })
    header.issue_date = dates.issue_date
    header.due_date = dates.due_date
  }
  // Lines sync BEFORE the header update (bug hunt batch 1, migration
  // 029): the DB line guard blocks non-Admin line writes on Paid/Void
  // parents, and this very save can flip the header to Paid (total
  // lowered to what was already paid, Draft issued paid-in-full).
  // Syncing first means the lines land while the parent is still in
  // its old, editable status. Trade-off: if the header update then
  // fails (version conflict), lines have moved without the header —
  // the save is still not atomic (C-8), just ordered so the guard
  // never strands a legitimate edit.
  await sbSyncLines(kind, ticket.id, lines)
  const { data, error } = await supabase
    .from(table)
    .update(await upsertAndLink(header))
    .eq('id', ticket.id)
    .eq('version', ticket.version)
    .select(kind === 'invoice' ? INVOICE_SAFE_COLUMNS : '*')
    .single()
  if (error) throw error
  if (!data) throw new VersionConflict('Save conflict — this record changed since you opened it. Reload and try again.')
  const { data: saved } = await supabase.from(ticketReadSource(kind)).select('*').eq('id', data.id).single()
  return saved || (kind === 'invoice' ? withMaskedInvoiceFields(data) : data)
}

async function sbSetTicketStatus(kind, ticket, status, userId, extra = {}) {
  const table = ticketTable(kind)
  const { data: current, error: curErr } = await supabase.from(ticketReadSource(kind)).select('*').eq('id', ticket.id).single()
  if (curErr) throw curErr
  // M-22: stale rows cannot resurrect a Paid invoice to Billed, etc.
  const transitionError = ticketStatusTransitionError(kind, current.status, status, current)
  if (transitionError) throw new Error(transitionError)
  const patch = { status, ...extra }
  if (kind === 'invoice' && isWalkInTicket(current)) patch.payment_terms = 'COD'
  if (kind === 'invoice' && status === 'Paid') patch.balance_due = 0
  // H-3: never strand payments by a plain status flip to Void — the
  // void flow (store.voidInvoice) moves paid money to customer credit.
  // H-15: issuing a Draft derives Partially Paid / Paid from payments
  // already on it, exactly like the form save does.
  if (kind === 'invoice' && (status === 'Void' || status === 'Billed')) {
    const pays = await sbFetchAll(() => supabase
      .from('invoice_payments').select('amount').eq('invoice_id', ticket.id)
      .order('id', { ascending: true }))
    const paid = roundCents(pays.reduce((sum, p) => sum + (Number(p.amount) || 0), 0))
    if (status === 'Void' && paid > 0) {
      throw new Error(`This invoice has $${paid.toFixed(2)} in payments — void it from the Invoices list so the paid amount moves to customer credit instead of being stranded.`)
    }
    if (status === 'Billed') {
      const derived = deriveInvoiceBalance(current.total, paid, 'Billed', true)
      patch.status = derived.status
      patch.balance_due = derived.balanceDue
    }
  }
  // Issuing an invoice bills it out (Nov 23): the billing date is today
  // and the due date runs from today — COD has no due date. The status
  // becomes 'Billed' (Nov 25), not 'Issued': 'Issued' (shown as Open) is
  // only for a created-but-unbilled invoice. Other status changes never
  // touch the dates. An already-billed invoice keeps its saved dates
  // (invoiceDatesOnSave handles that).
  if (kind === 'invoice' && status === 'Billed') {
    const dates = invoiceDatesOnSave({
      isNew: false,
      currentStatus: current.status,
      currentIssueDate: current.issue_date,
      currentDueDate: current.due_date,
      currentTerms: current.payment_terms,
      newStatus: patch.status,
      newTerms: patch.payment_terms || current.payment_terms,
    })
    patch.issue_date = dates.issue_date
    patch.due_date = dates.due_date
  }
  // H-6: the version predicate is the version the CALLER was looking
  // at, not the just-read row's — a change since the user looked
  // conflicts instead of being silently overwritten.
  const expectedVersion = ticket.version ?? current.version
  const { data, error } = await supabase.from(table).update(patch).eq('id', ticket.id).eq('version', expectedVersion)
    .select(kind === 'invoice' ? INVOICE_SAFE_COLUMNS : '*').maybeSingle()
  if (error) throw error
  if (!data) throw new VersionConflict('Status change conflict — reload and try again.')
  return kind === 'invoice' ? withMaskedInvoiceFields(data) : data
}

// Bill an already-Open invoice (Nov 25): the BILLING moment — re-stamp
// the billing date to today and the due date from the terms. An unbilled
// Open invoice becomes 'Billed' — the visible change Bill asked for. A
// Partially Paid invoice keeps its status; only its dates move. That is
// why this is NOT setTicketStatus('Billed') — that would reset the status
// and the billing clock. Only an Issued or Partially Paid invoice can be
// billed this way; Drafts are issued, Paid and Void are never re-billed.
// Follows the sbSetTicketStatus pattern: read the current row, update
// with a version check (the DB trigger bumps version on save).
async function sbBillInvoice(invoice, userId) {
  const { data: current, error: curErr } = await invoicesRead().select('*').eq('id', invoice.id).single()
  if (curErr) throw curErr
  if (!['Issued', 'Partially Paid'].includes(current.status)) {
    throw new Error('Only an open invoice can be billed.')
  }
  if (isWalkInTicket(current)) throw new Error('A walk-in invoice is COD — there is nothing to bill on terms.')
  const dates = invoiceBillingDates(current.payment_terms)
  const patch = { issue_date: dates.issue_date, due_date: dates.due_date }
  if (current.status === 'Issued') patch.status = 'Billed'
  // H-6: predicate on the caller's version (see sbSetTicketStatus).
  const expectedVersion = invoice.version ?? current.version
  const { data, error } = await supabase.from('invoices')
    .update(patch)
    .eq('id', invoice.id).eq('version', expectedVersion).select(INVOICE_SAFE_COLUMNS).maybeSingle()
  if (error) throw error
  if (!data) throw new VersionConflict('Billing conflict — this invoice changed since you opened it. Reload and try again.')
  return withMaskedInvoiceFields(data)
}

// Local mirror of sbBillInvoice: same dates-only update (plus the
// Issued -> Billed status change), version bumped here (no DB trigger in
// local mode).
function localBillInvoice(invoice, userId) {
  const rows = lsRead(LS_INVOICES, [])
  const idx = rows.findIndex((r) => r.id === invoice.id)
  if (idx < 0) throw new Error('Ticket not found.')
  if (!['Draft', 'Issued', 'Partially Paid'].includes(rows[idx].status)) {
    throw new Error('Only an open invoice can be billed.')
  }
  if (isWalkInTicket(rows[idx])) throw new Error('A walk-in invoice is COD — there is nothing to bill on terms.')
  if (invoice.version != null && rows[idx].version !== invoice.version) {
    throw new VersionConflict('Billing conflict — this invoice changed since you opened it. Reload and try again.')
  }
  const dates = invoiceBillingDates(rows[idx].payment_terms)
  rows[idx] = {
    ...rows[idx],
    issue_date: dates.issue_date,
    due_date: dates.due_date,
    ...(['Draft', 'Issued'].includes(rows[idx].status) ? { status: 'Billed' } : {}),
    version: (rows[idx].version || 1) + 1,
    updated_at: new Date().toISOString(),
  }
  lsWrite(LS_INVOICES, rows)
  return rows[idx]
}

// Set the cost of goods on one invoice (End of day, Nov 25). Cost is
// recorded ONLY here — the ticket form never sends it (sbSaveTicket's
// header whitelist does not include cost_of_goods, and must stay that
// way). Same read-then-version-checked-update pattern as sbBillInvoice:
// the DB trigger bumps version on save. Pre-migration (025 not run yet)
// the update fails with PGRST204 (unknown column) — the caller catches
// that and shows a "not ready yet" message instead of breaking the page.
// Note the invoice_guard trigger still applies: a Sales user cannot
// change a Paid / Void / closed-period invoice, so setting cost on one
// of those fails with the guard's message.
async function sbSetInvoiceCost(invoiceId, cost, expectedVersion) {
  const { data: current, error: curErr } = await invoicesRead().select('*').eq('id', invoiceId).single()
  if (curErr) throw curErr
  const patch = { cost_of_goods: cost == null ? null : roundCents(Number(cost) || 0) }
  // H-6: predicate on the version the End of Day row was showing, so
  // concurrent cost entries conflict instead of overwriting.
  const { data, error } = await supabase.from('invoices')
    .update(patch)
    .eq('id', invoiceId).eq('version', expectedVersion ?? current.version).select(INVOICE_SAFE_COLUMNS).maybeSingle()
  if (error) throw error
  if (!data) throw new VersionConflict('Cost change conflict — reload and try again.')
  return withMaskedInvoiceFields(data)
}

// Local mirror of sbSetInvoiceCost: same single-column update, version
// bumped here (no DB trigger in local mode).
function localSetInvoiceCost(invoiceId, cost, expectedVersion) {
  const rows = lsRead(LS_INVOICES, [])
  const idx = rows.findIndex((r) => r.id === invoiceId)
  if (idx < 0) throw new Error('Ticket not found.')
  if (expectedVersion != null && rows[idx].version !== expectedVersion) {
    throw new VersionConflict('Cost change conflict — reload and try again.')
  }
  rows[idx] = {
    ...rows[idx],
    cost_of_goods: cost == null ? null : roundCents(Number(cost) || 0),
    version: (rows[idx].version || 1) + 1,
    updated_at: new Date().toISOString(),
  }
  lsWrite(LS_INVOICES, rows)
  return rows[idx]
}

// --- End of day added invoices + day closes (migration 026) ---
// Pre-migration the tables do not exist yet: PostgREST answers 42P01
// ("Could not find the table"). Reads fail soft to empty (the sheet
// just starts with no added invoices, as before); writes rethrow a
// friendly "not ready yet" error the End of day tab catches, so an add
// still works in-memory for the moment instead of crashing the page.
const EOD_NOT_READY = "End-of-day saving isn't ready yet — the update is still deploying."
const AP_NOT_READY = "Payables isn't ready yet — the update is still deploying."
const AR_NOT_READY = "Customer credits aren't ready yet — the update is still deploying."
function isNotReadyError(err) {
  if (!err) return false
  // PGRST204 unknown column, 42P01 undefined table, 42703 undefined
  // column — all mean the matching migration has not run yet.
  if (err.code === 'PGRST204' || err.code === '42P01' || err.code === '42703') return true
  return /could not find the table/i.test(err.message || '')
}
function notReadyError(message = EOD_NOT_READY) {
  const e = new Error(message)
  e.notReady = true
  return e
}

async function sbListEndOfDayAdded(day) {
  try {
    const data = await sbFetchAll(() => supabase.from('end_of_day_added')
      .select('invoice_id').eq('day', day)
      .order('created_at', { ascending: true }).order('invoice_id', { ascending: true }))
    return data.map((r) => r.invoice_id)
  } catch (err) {
    if (isNotReadyError(err)) return []
    throw err
  }
}

async function sbAddEndOfDayInvoice(day, invoiceId, userId) {
  try {
    // Adding to a closed day reopens it — delete the close record first
    // so a failed add can never leave the day half-reopened.
    const { error: reopenErr } = await supabase.from('end_of_day_closes').delete().eq('day', day)
    if (reopenErr) throw reopenErr
    const { data, error } = await supabase.from('end_of_day_added')
      .upsert({ day, invoice_id: invoiceId, added_by: userId || null }, { onConflict: 'day,invoice_id' })
      .select().single()
    if (error) throw error
    return data
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError()
    throw err
  }
}

async function sbRemoveEndOfDayInvoice(day, invoiceId) {
  try {
    const { error } = await supabase.from('end_of_day_added')
      .delete().eq('day', day).eq('invoice_id', invoiceId)
    if (error) throw error
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError()
    throw err
  }
}

async function sbGetEndOfDayClose(day) {
  try {
    const { data, error } = await supabase.from('end_of_day_closes')
      .select('day, closed_by, closed_at').eq('day', day).maybeSingle()
    if (error) throw error
    return data || null
  } catch (err) {
    if (isNotReadyError(err)) return null
    throw err
  }
}

async function sbListEndOfDayCloses() {
  try {
    // All closes, paginated (H-27) — the old .limit(200) silently
    // dropped day-close history older than 200 closed days.
    return await sbFetchAll(() => supabase.from('end_of_day_closes')
      .select('day, closed_by, closed_at').order('day', { ascending: false }))
  } catch (err) {
    if (isNotReadyError(err)) return []
    throw err
  }
}

async function sbCloseEndOfDay(day, userId) {
  try {
    // Closing only ever touches the added-invoice list and the close
    // record — payments, costs, and invoices are never deleted or
    // changed by closing a day.
    const { error: delErr } = await supabase.from('end_of_day_added').delete().eq('day', day)
    if (delErr) throw delErr
    const { data, error } = await supabase.from('end_of_day_closes')
      .upsert({ day, closed_by: userId || null, closed_at: new Date().toISOString() }, { onConflict: 'day' })
      .select().single()
    if (error) throw error
    return data
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError()
    throw err
  }
}

async function sbReopenEndOfDay(day) {
  try {
    const { error } = await supabase.from('end_of_day_closes').delete().eq('day', day)
    if (error) throw error
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError()
    throw err
  }
}

async function sbAutoClosePastDays(today) {
  try {
    const { data: added, error } = await supabase.from('end_of_day_added')
      .select('day').lt('day', today)
    if (error) throw error
    const addedDays = [...new Set((added || []).map((r) => r.day))]
    if (!addedDays.length) return []
    const { data: closes, error: cErr } = await supabase.from('end_of_day_closes')
      .select('day').in('day', addedDays)
    if (cErr) throw cErr
    const open = unclosedAddedDays(addedDays, (closes || []).map((r) => r.day), today)
    for (const d of open) {
      await supabase.from('end_of_day_added').delete().eq('day', d)
      await supabase.from('end_of_day_closes')
        .upsert({ day: d, closed_by: null }, { onConflict: 'day' })
    }
    return open
  } catch (err) {
    if (isNotReadyError(err)) return []
    throw err
  }
}

function localListEndOfDayAdded(day) {
  return lsRead(LS_EOD_ADDED, []).filter((r) => r.day === day).map((r) => r.invoice_id)
}

function localAddEndOfDayInvoice(day, invoiceId, userId) {
  lsWrite(LS_EOD_CLOSES, lsRead(LS_EOD_CLOSES, []).filter((r) => r.day !== day))
  const rows = lsRead(LS_EOD_ADDED, [])
  const existing = rows.find((r) => r.day === day && r.invoice_id === invoiceId)
  if (existing) return existing
  const row = { id: uid(), day, invoice_id: invoiceId, added_by: userId || null, created_at: new Date().toISOString() }
  lsWrite(LS_EOD_ADDED, [...rows, row])
  return row
}

function localRemoveEndOfDayInvoice(day, invoiceId) {
  lsWrite(LS_EOD_ADDED, lsRead(LS_EOD_ADDED, []).filter((r) => !(r.day === day && r.invoice_id === invoiceId)))
}

function localGetEndOfDayClose(day) {
  return lsRead(LS_EOD_CLOSES, []).find((r) => r.day === day) || null
}

function localListEndOfDayCloses() {
  return [...lsRead(LS_EOD_CLOSES, [])].sort((a, b) => String(b.day).localeCompare(String(a.day))).slice(0, 200)
}

function localCloseEndOfDay(day, userId) {
  lsWrite(LS_EOD_ADDED, lsRead(LS_EOD_ADDED, []).filter((r) => r.day !== day))
  const rec = { day, closed_by: userId || null, closed_at: new Date().toISOString() }
  lsWrite(LS_EOD_CLOSES, [...lsRead(LS_EOD_CLOSES, []).filter((r) => r.day !== day), rec])
  return rec
}

function localReopenEndOfDay(day) {
  lsWrite(LS_EOD_CLOSES, lsRead(LS_EOD_CLOSES, []).filter((r) => r.day !== day))
}

function localAutoClosePastDays(today) {
  const rows = lsRead(LS_EOD_ADDED, [])
  const addedDays = [...new Set(rows.map((r) => r.day))]
  const closes = lsRead(LS_EOD_CLOSES, [])
  const open = unclosedAddedDays(addedDays, closes.map((r) => r.day), today)
  if (!open.length) return []
  const now = new Date().toISOString()
  lsWrite(LS_EOD_ADDED, rows.filter((r) => !open.includes(r.day)))
  lsWrite(LS_EOD_CLOSES, [...closes, ...open.map((d) => ({ day: d, closed_by: null, closed_at: now }))])
  return open
}

async function sbConvertQuoteToInvoice(callerQuote, quoteLines, userId, state) {
  let quote = callerQuote
  // H-19 (legacy fallback mirror of rpc_convert_quote): re-read the
  // quote and its lines at convert time — never trust the caller's
  // possibly stale copy. An edited quote (version moved) or a quote
  // since marked Lost conflicts instead of converting.
  const { data: fresh, error: freshErr } = await supabase.from('quotes').select('*').eq('id', quote.id).single()
  if (freshErr) throw freshErr
  quote = fresh
  quoteLines = await sbFetchAll(() => supabase
    .from('quote_lines').select('*').eq('quote_id', quote.id)
    .order('sort_order', { ascending: true }).order('id', { ascending: true }))
  // Idempotent: if this quote was already converted, return the existing
  // invoice instead of creating another one.
  if (quote.converted_invoice_id) {
    const { data } = await invoicesRead().select('*').eq('id', quote.converted_invoice_id).single()
    if (data) return data
  }
  const idempotencyKey = `convert:${quote.id}`
  const { data: existing } = await invoicesRead().select('*').eq('idempotency_key', idempotencyKey).maybeSingle()
  if (existing) {
    await supabase.from('quotes').update({ converted_invoice_id: existing.id }).eq('id', quote.id)
    return existing
  }
  // Version check after the already-converted exits: a replay of a
  // conversion that already landed returns the invoice, not a conflict.
  if (quote.version != null && callerQuote?.version != null && quote.version !== callerQuote.version) {
    throw new VersionConflict('This quote was changed since you opened it — the list has been refreshed. Review the current quote, then convert again.')
  }
  if (quote.status !== 'Open') {
    throw new Error('Only an Open quote can be converted — reopen it first. The list has been refreshed.')
  }
  const totals = computeTotals(quoteLines, state.settings?.tax_rate, quote.labor_lump)
  const number = await sbNextNumber('invoice')
  // The vehicle comes from the quote's ticket fields: upsert it into the
  // Vehicles directory and link the new invoice to that record.
  const convertedVehicle = await sbUpsertVehicleFromTicket(quote.customer_id, quote.vehicle_snapshot)
  const convertedSnapshot = convertedVehicle
    ? vehicleSnapshotFromFields(
        {
          vin: quote.vehicle_snapshot?.vin || '',
          year: quote.vehicle_snapshot?.year ?? '',
          make: quote.vehicle_snapshot?.make || '',
          model: quote.vehicle_snapshot?.model || '',
          bed_size: quote.vehicle_snapshot?.bed_size || '',
          fleet_unit: quote.vehicle_snapshot?.fleet_unit || '',
          color: quote.vehicle_snapshot?.color || '',
        },
        convertedVehicle.id
      ) || quote.vehicle_snapshot
    : quote.vehicle_snapshot
  const { data: invoice, error } = await supabase
    .from('invoices')
    .insert({
      number,
      idempotency_key: idempotencyKey,
      quote_id: quote.id,
      customer_id: quote.customer_id || null, // null = walk-in quote converts to a walk-in invoice
      vehicle_id: convertedVehicle?.id || quote.vehicle_id || null,
      // Multi-salesman (Nov 23): the conversion carries the whole
      // salesperson_ids array from the quote.
      salesperson_ids: (quote.salesperson_ids || []).filter(Boolean).length
        ? (quote.salesperson_ids || []).filter(Boolean)
        : (userId ? [userId] : []),
      created_by: userId,
      // H-16 (Bill, Dec 21): plain Convert makes an OPEN invoice
      // ('Issued'), not a Draft — a won job is tracked in receivables
      // right away. Derived like new-invoice creation, so a $0 quote
      // converts to Paid (nothing owed) instead of sitting Open.
      status: deriveInvoiceBalance(totals.total, 0, 'Issued', false).status,
      issue_date: null, // A converted invoice is a NEW invoice (Nov 25) —
      // no billing date until it is billed by an explicit Complete & bill.
      due_date: null, // No due date until it is billed (Nov 23)
      po_number: quote.po_number || null,
      payment_terms: quote.payment_terms || 'COD',
      customer_notes: quote.customer_notes || null,
      internal_notes: quote.internal_notes || null,
      customer_snapshot: quote.customer_snapshot || null,
      vehicle_snapshot: convertedSnapshot || null,
      labor_lump: roundCents(Number(quote.labor_lump) || 0),
      subtotal: totals.subtotal,
      tax_total: totals.taxTotal,
      total: totals.total,
      balance_due: totals.total,
    })
    .select(INVOICE_SAFE_COLUMNS)
    .single()
  if (error) {
    // Retry / double-click race: the unique idempotency_key may have won
    // in a parallel request — fetch the winner instead of erroring.
    if (String(error.message || '').includes('idempotency_key') || error.code === '23505') {
      const { data: winner } = await invoicesRead().select('*').eq('idempotency_key', idempotencyKey).maybeSingle()
      if (winner) {
        await supabase.from('quotes').update({ converted_invoice_id: winner.id }).eq('id', quote.id)
        return winner
      }
    }
    throw error
  }
  const payload = meaningfulLines(quoteLines).map((line, i) => ({
    ...cleanLinePayload(line, invoice.id, 'invoice_id', i),
  }))
  if (payload.length) {
    const { error: lineErr } = await supabase.from('invoice_lines').insert(payload)
    if (lineErr) throw lineErr
  }
  await supabase.from('quotes').update({ converted_invoice_id: invoice.id }).eq('id', quote.id)
  return withMaskedInvoiceFields(invoice)
}

// --- Save a walk-in as a customer -------------------------------------------
// Bill's rule (Nov 18): a walk-in buyer can become a real customer so a
// repeat buyer has a history — every ticket they ever bought shows under
// them. Two call sites: (a) the ticket form, when "Save this person as a
// customer for next time" is checked on save; (b) a "Save as customer"
// button on an already-saved walk-in ticket.
// Create-or-link: a customer with the same phone (digits only) or email
// already on file is LINKED, never duplicated. A new customer gets the
// type chosen on the ticket (Retail / Fleet, default Retail), the walk-in
// name as the primary contact, and a note saying where it came from.
// The ticket is then linked (customer_id + a fresh snapshot built from the
// customer record, so it stops being a walk-in) and the ticket's vehicle,
// if it has no customer yet, is linked to the new customer too.
async function sbSaveWalkInAsCustomer(kind, ticket, customerType, userId) {
  if (!ticket || ticket.customer_id || !isWalkInTicket(ticket)) {
    throw new Error('This ticket already has a customer.')
  }
  const snap = ticket.customer_snapshot || {}
  const name = titleCaseName((snap.contact_name || snap.company || '').trim())
  if (!name) throw new Error('The walk-in ticket has no name to save as a customer.')
  const phone = (snap.phone || '').trim()
  const email = (snap.email || '').trim()
  const type = customerType === 'Fleet' ? 'Fleet' : 'Retail'
  const table = ticketTable(kind)
  const { data: current, error: curErr } = await supabase.from(ticketReadSource(kind)).select('*').eq('id', ticket.id).single()
  if (curErr) throw curErr
  const [customers, contacts] = await Promise.all([
    sbFetchAll(() => supabase.from('customers')
      .select('*')
      .order('id', { ascending: true })),
    sbFetchAll(() => supabase.from('contacts')
      .select('*')
      .order('id', { ascending: true })),
  ])
  let customer = findCustomerByPhoneOrEmail(customers, contacts, phone, email)
  let linkedExisting = false
  let customerContacts = []
  let customerAddresses = []
  if (customer) {
    linkedExisting = true
    // M-14: the snapshot comes from the customer's real record —
    // primary contact and billing address — not the walk-in fields.
    customerContacts = contacts.filter((c) => c.customer_id === customer.id)
    customerAddresses = await sbFetchAll(() => supabase.from('customer_addresses')
      .select('*').eq('customer_id', customer.id).order('id', { ascending: true }))
  } else {
    customer = await sbSaveCustomer(
      {
        company: name,
        customer_type: type,
        tax_exempt: false,
        payment_terms: 'COD',
        po_requirements: '',
      },
      [{ name, phone: phone || null, email: email || null, title: '', is_primary: true }],
      []
    )
    customerContacts = [{ customer_id: customer.id, name, phone: phone || null, email: email || null, is_primary: true }]
    try { await sbAddNote(customer.id, `Created from walk-in ${kind === 'quote' ? 'quote' : 'invoice'} ${ticket.number || ''} on ${todayStr()}.`, null) } catch (err) { /* informational only */ }
  }
  const snapshot = customerSnapshot(customer, customerContacts, customerAddresses)
  // M-14/M-19 refresh rule: an unbilled ticket (Open quote / Draft
  // invoice) adopts the customer's profile terms, and a tax-exempt
  // customer's lines uncheck. A billed/paid ticket keeps its terms,
  // dates, and taxed lines — history is not rewritten; only the
  // identity snapshot refreshes.
  const unbilled = kind === 'quote' ? current.status === 'Open' : current.status === 'Draft'
  const patch = { customer_id: customer.id, customer_snapshot: snapshot }
  if (unbilled && customer.payment_terms) patch.payment_terms = customer.payment_terms
  const { data: updated, error: updErr } = await supabase
    .from(table)
    .update(patch)
    .eq('id', ticket.id)
    .eq('version', current.version)
    .select(kind === 'invoice' ? INVOICE_SAFE_COLUMNS : '*')
    .single()
  if (updErr) throw updErr
  if (!updated) throw new VersionConflict('This ticket changed since you opened it. Reload and try again.')
  let resultTicket = kind === 'invoice' ? withMaskedInvoiceFields(updated) : updated
  if (unbilled && customer.tax_exempt) {
    const lineTableName = lineTable(kind)
    const fk = lineFk(kind)
    const lines = await sbFetchAll(() => supabase.from(lineTableName)
      .select('*').eq(fk, ticket.id).order('sort_order', { ascending: true }).order('id', { ascending: true }))
    if (lines.some((l) => l.taxable)) {
      const { error: lineErr } = await supabase.from(lineTableName)
        .update({ taxable: false }).eq(fk, ticket.id).eq('taxable', true)
      if (lineErr) throw lineErr
      // Totals follow the unchecked lines (tax drops to $0).
      const totals = computeTotals(
        lines.map((l) => ({ ...l, taxable: false })),
        0.0774,
        current.labor_lump
      )
      const headerPatch = {
        subtotal: totals.subtotal, tax_total: totals.taxTotal, total: totals.total,
      }
      if (kind === 'invoice') {
        const pays = await sbFetchAll(() => supabase.from('invoice_payments')
          .select('amount').eq('invoice_id', ticket.id).order('id', { ascending: true }))
        const paid = roundCents(pays.reduce((sum, x) => sum + (Number(x.amount) || 0), 0))
        const derived = deriveInvoiceBalance(totals.total, paid, resultTicket.status, false)
        headerPatch.balance_due = derived.balanceDue
        headerPatch.status = derived.status
      }
      const { data: retotaled, error: totalErr } = await supabase.from(table)
        .update(headerPatch).eq('id', ticket.id)
        .select(kind === 'invoice' ? INVOICE_SAFE_COLUMNS : '*').single()
      if (totalErr) throw totalErr
      resultTicket = kind === 'invoice' ? withMaskedInvoiceFields(retotaled) : retotaled
    }
  }
  // Link the ticket's vehicle to the new customer — only if it has no
  // customer yet (never steal a vehicle that belongs to someone else).
  if (ticket.vehicle_id) {
    const { data: veh } = await supabase.from('vehicles').select('id, customer_id').eq('id', ticket.vehicle_id).single()
    if (veh && !veh.customer_id) {
      await supabase.from('vehicles').update({ customer_id: customer.id }).eq('id', veh.id)
    }
  }
  return { customer, ticket: resultTicket, linkedExisting }
}

function localSaveWalkInAsCustomer(kind, ticket, customerType) {
  if (!ticket || ticket.customer_id || !isWalkInTicket(ticket)) {
    throw new Error('This ticket already has a customer.')
  }
  const snap = ticket.customer_snapshot || {}
  const name = titleCaseName((snap.contact_name || snap.company || '').trim())
  if (!name) throw new Error('The walk-in ticket has no name to save as a customer.')
  const phone = (snap.phone || '').trim()
  const email = (snap.email || '').trim()
  const type = customerType === 'Fleet' ? 'Fleet' : 'Retail'
  const customers = lsRead(LS_CUSTOMERS, [])
  // M-14: local mode matches by phone/email like Supabase — never by
  // name alone (the wrong John Smith must not absorb the ticket).
  // Local customers carry their primary contact inline
  // (contact_name/contact_phone/contact_email) for exactly this match.
  const localContacts = customers.map((c) => ({
    customer_id: c.id,
    name: c.contact_name || c.company,
    phone: c.contact_phone || c.phone || null,
    email: c.contact_email || c.email || null,
    is_primary: true,
  }))
  let customer = findCustomerByPhoneOrEmail(customers, localContacts, phone, email)
  let linkedExisting = false
  const now = new Date().toISOString()
  if (customer) {
    linkedExisting = true
  } else {
    customer = {
      id: uid(), company: name, customer_type: type, tax_exempt: false,
      payment_terms: 'COD',
      contact_name: name, contact_phone: phone || null, contact_email: email || null,
      version: 1, created_at: now, updated_at: now,
    }
    lsWrite(LS_CUSTOMERS, [customer, ...customers])
    try { localAddNote(customer.id, `Created from walk-in ${kind === 'quote' ? 'quote' : 'invoice'} ${ticket.number || ''} on ${todayStr()}.`, null) } catch (err) { /* informational only */ }
  }
  const snapshot = {
    company: customer.company,
    contact_name: customer.contact_name || name,
    phone: formatPhone(customer.contact_phone || customer.phone || phone) || null,
    email: customer.contact_email || customer.email || email || null,
    address: customer.address || null,
    payment_terms: customer.payment_terms,
    tax_exempt: !!customer.tax_exempt,
  }
  const key = kind === 'quote' ? LS_QUOTES : LS_INVOICES
  const rows = lsRead(key, [])
  const idx = rows.findIndex((r) => r.id === ticket.id)
  if (idx < 0) throw new Error('Ticket not found in local mode.')
  const current = rows[idx]
  const unbilled = kind === 'quote' ? current.status === 'Open' : current.status === 'Draft'
  let updated = {
    ...current,
    customer_id: customer.id,
    customer_snapshot: snapshot,
    ...(unbilled && customer.payment_terms ? { payment_terms: customer.payment_terms } : {}),
    version: (current.version || 1) + 1,
    updated_at: now,
  }
  if (unbilled && customer.tax_exempt && (updated.lines || []).some((l) => l.taxable)) {
    const lines = (updated.lines || []).map((l) => ({ ...l, taxable: false }))
    const totals = computeTotals(lines, 0.0774, updated.labor_lump)
    updated = {
      ...updated, lines,
      subtotal: totals.subtotal, tax_total: totals.taxTotal, total: totals.total,
    }
    if (kind === 'invoice') {
      const paid = roundCents(localListPayments(ticket.id)
        .reduce((sum, x) => sum + (Number(x.amount) || 0), 0))
      const derived = deriveInvoiceBalance(totals.total, paid, updated.status, false)
      updated.balance_due = derived.balanceDue
      updated.status = derived.status
    }
  }
  rows[idx] = updated
  lsWrite(key, rows)
  if (ticket.vehicle_id) {
    const vehicles = lsRead(LS_VEHICLES, [])
    const vi = vehicles.findIndex((v) => v.id === ticket.vehicle_id)
    if (vi >= 0 && !vehicles[vi].customer_id) {
      vehicles[vi] = { ...vehicles[vi], customer_id: customer.id }
      lsWrite(LS_VEHICLES, vehicles)
    }
  }
  return { customer, ticket: updated, linkedExisting }
}

async function sbSaveProduct(product, isAdmin, userId) {
  // Shared catalog (Nov 19, migration 017): ANY active user may add/edit
  // products and services, including cost. Delete stays Admin-only (see
  // deleteProduct below + RLS). Cost lives in product_costs and is upserted
  // after the product row exists — if that upsert fails (e.g. pre-migration
  // 017, when product_costs is still Admin-only RLS for Sales), the save
  // throws rather than silently dropping the cost.
  const payload = {
    part_number: (product.part_number || '').trim() || null,
    name: (product.name || '').trim(),
    description: (product.description || '').trim() || null,
    default_price: roundCents(Number(product.default_price) || 0),
    taxable: !!product.taxable,
    type: product.type || 'part',
    active: product.active !== false,
  }
  let data
  if (product.id) {
    const { data: updated, error } = await supabase.from('products').update(payload).eq('id', product.id).eq('version', product.version).select().single()
    if (error) throw error
    data = updated
  } else {
    const { data: inserted, error } = await supabase.from('products').insert(payload).select().single()
    if (error) throw error
    data = inserted
  }
  const { error: costErr } = await supabase.from('product_costs').upsert({
    product_id: data.id,
    cost: roundCents(Number(product.cost) || 0),
    updated_by: userId || null,
  })
  if (costErr) throw costErr
  return { ...data, cost: roundCents(Number(product.cost) || 0) }
}

// --- Local mode -------------------------------------------------------------

const LS_QUOTES = 'po_ops_quotes_v1'
const LS_INVOICES = 'po_ops_invoices_v1'
const LS_PRODUCTS = 'po_ops_products_v1'

function localLoad() {
  const localInvoices = lsRead(LS_INVOICES, [])
  return {
    customers: lsRead(LS_CUSTOMERS, []),
    contacts: [],
    addresses: [],
    vehicles: lsRead(LS_VEHICLES, []),
    quotes: lsRead(LS_QUOTES, []),
    invoices: localInvoices,
    overdueInvoiceIds: overdueInvoiceIds(localInvoices),
    quoteLines: lsRead(LS_QUOTES, []).flatMap((q) => (q.lines || []).map((l) => ({ ...l, quote_id: q.id }))),
    invoiceLines: lsRead(LS_INVOICES, []).flatMap((i) => (i.lines || []).map((l) => ({ ...l, invoice_id: i.id }))),
    products: lsRead(LS_PRODUCTS, []),
    profiles: [],
    settings: { tax_rate: 0.0774, default_payment_terms: 'COD', quote_validity_days: 15, company_name: 'Pickup Outfitters' },
  }
}

// Admin renumber input: "105" -> "INV-105", "inv-105" -> "INV-105",
// "INV-105" stays. Anything else (letters, a QT- prefix, a blank) is
// rejected with a plain-language error before anything is written.
export function normalizeInvoiceNumber(input) {
  const raw = String(input || '').trim().toUpperCase().replace(/\s+/g, '')
  if (!raw) throw new Error('Enter a new invoice number.')
  const digits = /^\d+$/.test(raw) ? raw : /^INV-?(\d+)$/.exec(raw)?.[1]
  if (!digits) throw new Error('Enter a number like INV-105, or just the digits (105).')
  return `INV-${parseInt(digits, 10)}`
}

// Local-mode renumber: same rules as the server function — Admin-only is
// enforced by the caller, duplicate target is refused, the old number is
// kept in previous_numbers (searchable). The local next-number counter
// derives from the highest number already in use, so a manual number can
// never collide with a later automatic one.
function localRenameInvoice(id, target) {
  const rows = lsRead(LS_INVOICES, [])
  const idx = rows.findIndex((r) => r.id === id)
  if (idx < 0) throw new Error('Invoice not found.')
  const current = rows[idx]
  if (current.number === target) return current
  if (rows.some((r) => r.id !== id && r.number === target)) {
    throw new Error(`${target} is already used by another invoice.`)
  }
  // M-12: a previous number of ANOTHER invoice is taken too — search
  // must never match two invoices. Renumbering back to this invoice's
  // own previous number is allowed and dedupes the list.
  if (rows.some((r) => r.id !== id && (r.previous_numbers || []).includes(target))) {
    throw new Error(`${target} was a previous number of another invoice — it stays reserved for searching that invoice. Pick a different number.`)
  }
  rows[idx] = {
    ...current,
    number: target,
    previous_numbers: [...new Set([...(current.previous_numbers || []), current.number])]
      .filter((n) => n !== target),
    // H-13: mirror the DB version trigger so renumber-then-save sees
    // the same version bump in local mode as in Supabase mode.
    version: (current.version || 1) + 1,
    updated_at: new Date().toISOString(),
  }
  lsWrite(LS_INVOICES, rows)
  return rows[idx]
}

function localNextNumber(kind) {
  // M-13: local mode mirrors the server sequences — a persistent
  // counter per kind, seeded after the highest number ever used
  // (current AND previous numbers, M-12). Deleting the highest ticket
  // never recycles its number, and renumbering never advances the
  // counter (localRenameInvoice does not touch it).
  const rows = lsRead(kind === 'quote' ? LS_QUOTES : LS_INVOICES, [])
  const maxUsed = rows.reduce((m, t) => {
    const nums = [t.number, ...(t.previous_numbers || [])]
    for (const num of nums) {
      const n = parseInt(String(num || '').replace(/[^0-9]/g, ''), 10)
      if (Number.isFinite(n)) m = Math.max(m, n)
    }
    return m
  }, 1000)
  const counters = lsRead(LS_NUMBER_SEQ, {})
  // Once a counter exists it is authoritative (renumbering to INV-2000
  // must not move the next automatic number); seed from existing
  // numbers only the first time. Skip candidates already taken by a
  // current or previous number, mirroring next_invoice_number().
  let next = (Number(counters[kind]) || Math.max(1000, maxUsed)) + 1
  const taken = new Set(rows.flatMap((t) => [t.number, ...(t.previous_numbers || [])]))
  const prefix = kind === 'quote' ? 'QT-A' : 'INV-'
  while (taken.has(`${prefix}${next}`)) next += 1
  lsWrite(LS_NUMBER_SEQ, { ...counters, [kind]: next })
  return next
}

function localSaveTicket(kind, ticket, lines, userId, options = {}) {
  const key = kind === 'quote' ? LS_QUOTES : LS_INVOICES
  const rows = lsRead(key, [])
  const totals = computeTotals(lines, ticket.tax_rate, ticket.labor_lump)
  // Vehicle upsert from the ticket's own VIN/YMM, same as Supabase mode.
  const localVehicle = localUpsertVehicleFromTicket(ticket.customer_id, ticket.vehicle_snapshot)
  const saved = {
    ...ticket,
    // Multi-salesman (Nov 23): keep the whole array; an empty array falls
    // back to the current user so a ticket always has a salesperson.
    salesperson_ids: (ticket.salesperson_ids || []).filter(Boolean).length
      ? (ticket.salesperson_ids || []).filter(Boolean)
      : (userId ? [userId] : []),
    // M-16: no VIN = no linked vehicle; cleared fields stay cleared.
    vehicle_id: localVehicle?.id || null,
    vehicle_snapshot: vehicleSnapshotFromFields(
          {
            vin: ticket.vehicle_snapshot?.vin || '',
            year: ticket.vehicle_snapshot?.year ?? '',
            make: ticket.vehicle_snapshot?.make || '',
            model: ticket.vehicle_snapshot?.model || '',
            bed_size: ticket.vehicle_snapshot?.bed_size || '',
            fleet_unit: ticket.vehicle_snapshot?.fleet_unit || '',
            color: ticket.vehicle_snapshot?.color || '',
              },
          localVehicle?.id || null
        ),
    // M-20: walk-ins are always COD.
    payment_terms: isWalkInTicket(ticket) ? 'COD' : (ticket.payment_terms || 'COD'),
    lines: meaningfulLines(lines).map((l, i) => ({ ...l, id: l.id || uid(), quantity: normalizedQuantity(l), description: String(l.description || '').trim(), part_number: String(l.part_number || '').trim(), unit_price: normalizedUnitPrice(l), labor_amount: roundCents(Number(l.labor_amount) || 0), line_total: lineTotal(l), sort_order: i })),
    subtotal: totals.subtotal,
    tax_total: totals.taxTotal,
    total: totals.total,
    version: (ticket.version || 0) + 1,
    updated_at: new Date().toISOString(),
  }
  // Phase 3 payments (local mirror of sbSaveTicket): balance and status
  // follow the payments — Draft / Void untouched. A new invoice has no
  // payments yet, so paid is 0 and the balance is the full total.
  // `billed` is whether the invoice already has a billing date: the saved
  // row's issue_date for an existing invoice (a new invoice has no id
  // yet, so the form-initializer date must NOT count — creation is not
  // billing).
  if (kind === 'invoice') {
    const paidSoFar = ticket.id
      ? roundCents(localListPayments(ticket.id).reduce((s, p) => s + (Number(p.amount) || 0), 0))
      : 0
    const derived = deriveInvoiceBalance(totals.total, paidSoFar, saved.status, saved.status === 'Billed' || (ticket.id && !!ticket.issue_date))
    saved.balance_due = derived.balanceDue
    saved.status = derived.status
    // Invoice dates (Nov 23, local mirror of sbSaveTicket): the store
    // owns issue/due dates — COD has no dates; a terms invoice's due date
    // runs from the billing date. The form's dates are not trusted.
    const current = ticket.id ? rows.find((r) => r.id === ticket.id) : null
    const dates = invoiceDatesOnSave({
      isNew: !ticket.id,
      currentStatus: current?.status,
      currentIssueDate: current?.issue_date,
      currentDueDate: current?.due_date,
      currentTerms: current?.payment_terms,
      newStatus: saved.status,
      newTerms: saved.payment_terms || 'COD',
    })
    saved.issue_date = dates.issue_date
    saved.due_date = dates.due_date
  }
  if (!saved.id) {
    saved.id = uid()
    saved.number = `${kind === 'quote' ? 'QT-A' : 'INV-'}${localNextNumber(kind)}`
    saved.created_by = userId
    saved.created_at = saved.updated_at
    // Validate staged payments before anything is written, so a bad
    // staged payment cannot leave a half-saved invoice behind.
    const staged = kind === 'invoice' ? (options.stagedPayments || []) : []
    const stagedPayments = staged.map((p) => {
      const amount = roundCents(Number(p.amount) || 0)
      if (!(amount > 0)) throw new Error('Enter a payment amount greater than $0.')
      const invalid = validatePaymentTarget(saved, amount, { allowOverpay: true })
      if (invalid) throw new Error(invalid)
      return {
        id: uid(),
        invoice_id: saved.id,
        amount,
        payment_date: p.payment_date || todayStr(),
        method: p.method || 'Cash',
        reference: (p.reference || '').trim() || null,
        note: (p.note || '').trim() || null,
        created_by: userId || null,
        created_at: new Date().toISOString(),
      }
    })
    rows.unshift(saved)
    lsWrite(key, rows)
    // Staged payments on a new invoice (batch 3): written with the
    // save, mirroring rpc_save_ticket — the form does not loop
    // recordPayment afterwards when _stagedPaymentsWritten is set.
    if (stagedPayments.length) {
      lsWrite(LS_INVOICE_PAYMENTS, [...stagedPayments, ...lsRead(LS_INVOICE_PAYMENTS, [])])
      const updated = localRecomputeInvoiceBalance(saved.id)
      return { ...updated, _stagedPaymentsWritten: true }
    }
    return saved
  } else {
    const idx = rows.findIndex((r) => r.id === saved.id)
    if (idx < 0) throw new Error('Ticket not found in local mode.')
    if (rows[idx].version !== ticket.version) {
      throw new VersionConflict('This ticket was changed by someone else. Reload and try again.')
    }
    rows[idx] = { ...rows[idx], ...saved }
  }
  lsWrite(key, rows)
  return saved
}

// --- Deep global search ----------------------------------------------------
// Runs in memory over the loaded state (src/lib/search.js) — since
// H-27 the load is complete, so search covers every ticket of every
// age (previous numbers, walk-ins, snapshot VINs included) with no
// .limit(20) truncation, no .or() syntax for a comma to break, and
// no swallowed query errors (H-17/H-25/H-26). Kept async for the
// existing callers.
export async function globalSearch(query, state, filters = {}) {
  return searchState(query, state, filters)
}


// --- Public API -------------------------------------------------------------
// --- Customer photos (mini-CRM) -------------------------------------------
// Files live in the private 'customer-photos' Storage bucket; Postgres
// holds only metadata. Photos are shown via 1-hour signed URLs — the
// bucket is never public.
const PHOTO_BUCKET = 'customer-photos'
const MAX_PHOTO_BYTES = 5 * 1024 * 1024 // 5 MB per file

async function sbListPhotos(customerId) {
  const rows = await sbFetchAll(() => supabase
    .from('customer_photos')
    .select('*')
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: true }))
  const withUrls = await Promise.all(rows.map(async (r) => {
    const { data: signed, error: signErr } = await supabase.storage
      .from(PHOTO_BUCKET)
      .createSignedUrl(r.storage_path, 3600)
    return { ...r, signedUrl: signErr ? '' : signed?.signedUrl || '' }
  }))
  return withUrls
}

function sanitizeFileName(name) {
  return (name || 'photo').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 100)
}

async function sbUploadPhoto(customerId, file, caption, userId) {
  if (!file?.type?.startsWith('image/')) throw new Error('Only image files can be uploaded.')
  if (file.size > MAX_PHOTO_BYTES) throw new Error('That file is over the 5 MB limit — pick a smaller image.')
  const path = `${customerId}/${uid()}-${sanitizeFileName(file.name)}`
  const { error: upErr } = await supabase.storage
    .from(PHOTO_BUCKET)
    .upload(path, file, { contentType: file.type })
  if (upErr) throw upErr
  const { data, error } = await supabase
    .from('customer_photos')
    .insert({
      customer_id: customerId,
      storage_path: path,
      file_name: file.name,
      caption: (caption || '').trim() || null,
      created_by: userId || null,
    })
    .select()
    .single()
  if (error) {
    // Don't leave an orphaned file in the bucket if the row insert failed.
    await supabase.storage.from(PHOTO_BUCKET).remove([path])
    throw error
  }
  const { data: signed } = await supabase.storage
    .from(PHOTO_BUCKET)
    .createSignedUrl(path, 3600)
  return { ...data, signedUrl: signed?.signedUrl || '' }
}

async function sbDeletePhoto(photo) {
  // M-7: row first — RLS only lets the uploader or an Admin delete,
  // and a refused row delete must not leave a broken photo behind.
  const { data, error } = await supabase.from('customer_photos')
    .delete().eq('id', photo.id).select('id')
  if (error) throw error
  if (!data?.length) throw new Error('Only the person who uploaded this photo, or an Admin, can delete it.')
  if (photo?.storage_path) {
    const { data: removed, error: removeErr } = await supabase.storage
      .from(PHOTO_BUCKET).remove([photo.storage_path])
    if (removeErr || !removed?.length) {
      return { cleanupWarning: 'Photo removed from the profile, but the stored file could not be cleaned up — an Admin can remove it from storage.' }
    }
  }
  return {}
}

// --- Customer notes log (mini-CRM) ---
// Dated running log on a customer record, newest first. The old single
// customers.notes box was replaced by this log (migration 014).
async function sbListNotes(customerId) {
  return sbFetchAll(() => supabase
    .from('customer_notes')
    .select('*')
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: true }))
}

async function sbAddNote(customerId, body, userId) {
  const text = (body || '').trim()
  if (!text) throw new Error('Write the note first.')
  const { data, error } = await supabase
    .from('customer_notes')
    .insert({ customer_id: customerId, body: text, created_by: userId || null })
    .select()
    .single()
  if (error) throw error
  return data
}

async function sbDeleteNote(noteId) {
  const { error } = await supabase.from('customer_notes').delete().eq('id', noteId)
  if (error) throw error
}

// --- Shop chat (dashboard message board) ---
// Newest N, returned oldest-first for display. Until migration 022 runs
// live the table does not exist and this throws — the chat component
// catches that and shows a not-set-up note instead of crashing.
async function sbListMessages(limit = 50) {
  const { data, error } = await supabase
    .from('shop_messages')
    .select('id, author_id, body, created_at')
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw error
  return (data || []).reverse()
}

async function sbPostMessage(body, userId) {
  const text = (body || '').trim()
  if (!text) throw new Error('Write a message first.')
  if (text.length > 2000) throw new Error('Messages are limited to 2000 characters.')
  const { data, error } = await supabase
    .from('shop_messages')
    .insert({ author_id: userId, body: text })
    .select()
    .single()
  if (error) throw error
  return data
}

async function sbDeleteMessage(id, userId, isAdmin) {
  const { data, error } = await supabase.from('shop_messages').select('author_id').eq('id', id).single()
  if (error) throw error
  if (!data) throw new Error('Message not found.')
  if (data.author_id !== userId && !isAdmin) throw new Error('You can only delete your own messages.')
  const { error: delError } = await supabase.from('shop_messages').delete().eq('id', id)
  if (delError) throw delError
}

function localListMessages(limit = 50) {
  return lsRead(LS_SHOP_MESSAGES, [])
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
    .slice(-limit)
}

function localPostMessage(body, userId) {
  const text = (body || '').trim()
  if (!text) throw new Error('Write a message first.')
  if (text.length > 2000) throw new Error('Messages are limited to 2000 characters.')
  const msg = { id: uid(), author_id: userId, body: text, created_at: new Date().toISOString() }
  lsWrite(LS_SHOP_MESSAGES, [...lsRead(LS_SHOP_MESSAGES, []), msg])
  return msg
}

function localDeleteMessage(id, userId, isAdmin) {
  const rows = lsRead(LS_SHOP_MESSAGES, [])
  const msg = rows.find((m) => m.id === id)
  if (!msg) throw new Error('Message not found.')
  if (msg.author_id !== userId && !isAdmin) throw new Error('You can only delete your own messages.')
  lsWrite(LS_SHOP_MESSAGES, rows.filter((m) => m.id !== id))
}

// --- Shop chat seen tracking (new-message dot, migration 023) ---
// Latest message from someone ELSE — own messages never light the dot.
// One row, cheap. Pre-migration the table exists (022 ran), so this
// works before 023 runs; the seen side is what waits on 023.
async function sbLatestOtherMessageAt(userId) {
  const { data, error } = await supabase
    .from('shop_messages')
    .select('created_at')
    .neq('author_id', userId)
    .order('created_at', { ascending: false })
    .limit(1)
  if (error) throw error
  return data?.[0]?.created_at || null
}

// SECURITY DEFINER rpc — updates only the caller's own chat_seen_at.
// Returns true when the mark stuck, false when it did not (e.g.
// pre-migration the function does not exist yet). NEVER throws: a
// failed mark-seen must never break the dashboard or the chat.
async function sbMarkChatSeen() {
  try {
    const { error } = await supabase.rpc('mark_chat_seen')
    if (error) return false
    return true
  } catch {
    return false
  }
}

function localLatestOtherMessageAt(userId) {
  const rows = lsRead(LS_SHOP_MESSAGES, []).filter((m) => m.author_id !== userId)
  if (!rows.length) return null
  return rows.map((m) => m.created_at).sort().pop() || null
}

// Local mode: seen time per user id in one localStorage map.
function localMarkChatSeen(userId) {
  try {
    const all = lsRead(LS_CHAT_SEEN, {})
    all[userId] = new Date().toISOString()
    lsWrite(LS_CHAT_SEEN, all)
    return true
  } catch {
    return false
  }
}

function localChatSeenAt(userId) {
  try {
    return lsRead(LS_CHAT_SEEN, {})[userId] || null
  } catch {
    return null
  }
}

function localListNotes(customerId) {
  return lsRead(LS_CUSTOMER_NOTES, [])
    .filter((n) => n.customer_id === customerId)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
}

function localAddNote(customerId, body, userId) {
  const text = (body || '').trim()
  if (!text) throw new Error('Write the note first.')
  const note = { id: uid(), customer_id: customerId, body: text, created_by: userId || null, created_at: new Date().toISOString() }
  lsWrite(LS_CUSTOMER_NOTES, [note, ...lsRead(LS_CUSTOMER_NOTES, [])])
  return note
}

function localDeleteNote(noteId) {
  lsWrite(LS_CUSTOMER_NOTES, lsRead(LS_CUSTOMER_NOTES, []).filter((n) => n.id !== noteId))
}

// --- Product notes log (shared catalog) ---
// Dated running log on a product/service record, newest first — same shape
// and rules as customer notes. Any active user may add/delete a note.
async function sbListProductNotes(productId) {
  return sbFetchAll(() => supabase
    .from('product_notes')
    .select('*')
    .eq('product_id', productId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: true }))
}

async function sbAddProductNote(productId, body, userId) {
  const text = (body || '').trim()
  if (!text) throw new Error('Write the note first.')
  const { data, error } = await supabase
    .from('product_notes')
    .insert({ product_id: productId, body: text, created_by: userId || null })
    .select()
    .single()
  if (error) throw error
  return data
}

async function sbDeleteProductNote(noteId) {
  const { error } = await supabase.from('product_notes').delete().eq('id', noteId)
  if (error) throw error
}

function localListProductNotes(productId) {
  return lsRead(LS_PRODUCT_NOTES, [])
    .filter((n) => n.product_id === productId)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
}

function localAddProductNote(productId, body, userId) {
  const text = (body || '').trim()
  if (!text) throw new Error('Write the note first.')
  const note = { id: uid(), product_id: productId, body: text, created_by: userId || null, created_at: new Date().toISOString() }
  lsWrite(LS_PRODUCT_NOTES, [note, ...lsRead(LS_PRODUCT_NOTES, [])])
  return note
}

function localDeleteProductNote(noteId) {
  lsWrite(LS_PRODUCT_NOTES, lsRead(LS_PRODUCT_NOTES, []).filter((n) => n.id !== noteId))
}

// --- Product photos (shared catalog) ---
// Files live in the private 'product-photos' Storage bucket; Postgres
// holds only metadata. Photos are shown via 1-hour signed URLs — the
// bucket is never public. Same shape and rules as customer photos.
const PRODUCT_PHOTO_BUCKET = 'product-photos'

async function sbListProductPhotos(productId) {
  const rows = await sbFetchAll(() => supabase
    .from('product_photos')
    .select('*')
    .eq('product_id', productId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: true }))
  const withUrls = await Promise.all(rows.map(async (r) => {
    const { data: signed, error: signErr } = await supabase.storage
      .from(PRODUCT_PHOTO_BUCKET)
      .createSignedUrl(r.storage_path, 3600)
    return { ...r, signedUrl: signErr ? '' : signed?.signedUrl || '' }
  }))
  return withUrls
}

async function sbUploadProductPhoto(productId, file, caption, userId) {
  if (!file?.type?.startsWith('image/')) throw new Error('Only image files can be uploaded.')
  if (file.size > MAX_PHOTO_BYTES) throw new Error('That file is over the 5 MB limit — pick a smaller image.')
  const path = `${productId}/${uid()}-${sanitizeFileName(file.name)}`
  const { error: upErr } = await supabase.storage
    .from(PRODUCT_PHOTO_BUCKET)
    .upload(path, file, { contentType: file.type })
  if (upErr) throw upErr
  const { data, error } = await supabase
    .from('product_photos')
    .insert({
      product_id: productId,
      storage_path: path,
      file_name: file.name,
      caption: (caption || '').trim() || null,
      created_by: userId || null,
    })
    .select()
    .single()
  if (error) {
    // Don't leave an orphaned file in the bucket if the row insert failed.
    await supabase.storage.from(PRODUCT_PHOTO_BUCKET).remove([path])
    throw error
  }
  const { data: signed } = await supabase.storage
    .from(PRODUCT_PHOTO_BUCKET)
    .createSignedUrl(path, 3600)
  return { ...data, signedUrl: signed?.signedUrl || '' }
}

async function sbDeleteProductPhoto(photo) {
  const { data, error } = await supabase.from('product_photos')
    .delete().eq('id', photo.id).select('id')
  if (error) throw error
  if (!data?.length) throw new Error('Only the person who uploaded this photo, or an Admin, can delete it.')
  if (photo?.storage_path) {
    const { data: removed, error: removeErr } = await supabase.storage
      .from(PRODUCT_PHOTO_BUCKET).remove([photo.storage_path])
    if (removeErr || !removed?.length) {
      return { cleanupWarning: 'Photo removed from the product, but the stored file could not be cleaned up — an Admin can remove it from storage.' }
    }
  }
  return {}
}

// --- Invoice payments (Phase 3, payments piece) ----------------------------
// A deposit is just a payment: an invoice takes as many partial payments
// as the customer makes, each one lowering the balance. balance_due and
// status are derived from the payments (deriveInvoiceBalance) — Draft and
// Void are never touched by that logic. Record is any active user; delete
// is Admin-only (enforced here AND by RLS).
async function sbListPayments(invoiceId) {
  return sbFetchAll(() => supabase
    .from('invoice_payments')
    .select('*')
    .eq('invoice_id', invoiceId)
    .order('payment_date', { ascending: false })
    .order('created_at', { ascending: false })
    .order('id', { ascending: true }))
}

// Every payment in the system, newest first — the Admin Payments tab
// (reconciliation against QuickBooks, Nov 24). No migration needed:
// the "invoice_payments read active" policy (016) already lets any
// active user select the whole table, and the tab itself is Admin-only.
async function sbListAllPayments() {
  return sbFetchAll(() => supabase
    .from('invoice_payments')
    .select('*')
    .order('payment_date', { ascending: false })
    .order('created_at', { ascending: false })
    .order('id', { ascending: true }))
}

// Which invoices have at least one payment — for the Invoices list
// "Deposit due" pill and paid totals. The id list is chunked (a GET
// URL carrying thousands of UUIDs hits length limits) and each chunk
// pages past the 1,000-row cap (H-27).
async function sbListPaymentsForInvoices(invoiceIds) {
  if (!invoiceIds?.length) return []
  const rows = []
  for (let i = 0; i < invoiceIds.length; i += 200) {
    const chunk = invoiceIds.slice(i, i + 200)
    rows.push(...await sbFetchAll(() => supabase
      .from('invoice_payments')
      .select('invoice_id, amount')
      .in('invoice_id', chunk)
      .order('id', { ascending: true })))
  }
  return rows
}

// Re-read the invoice + its payments and write back the derived balance
// and status. Returns the updated invoice row. The invoice_guard trigger
// still applies: a Sales user can only move an invoice that isn't already
// Paid / Void / closed — which is exactly the states payments move
// between (Issued / Billed <-> Partially Paid <-> Paid).
async function sbRecomputeInvoiceBalance(invoiceId) {
  // H-6: update with a version predicate on the row just read; if a
  // concurrent edit landed in between, re-read and derive again from
  // the fresh total instead of overwriting from a stale one. (The RPC
  // path locks the row — this is the legacy fallback.)
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: inv, error: invErr } = await supabase
      .from('invoices')
      .select('id, total, status, balance_due, issue_date, version')
      .eq('id', invoiceId)
      .single()
    if (invErr) throw invErr
    const pays = await sbFetchAll(() => supabase
      .from('invoice_payments')
      .select('amount')
      .eq('invoice_id', invoiceId)
      .order('id', { ascending: true }))
    const paid = roundCents(pays.reduce((s, p) => s + (Number(p.amount) || 0), 0))
    // `billed` is whether the invoice has a billing date — a Partially Paid
    // invoice whose last payment is deleted goes back to Billed if it was
    // billed, Issued if it was not.
    const derived = deriveInvoiceBalance(inv.total, paid, inv.status, inv.status === 'Billed' || !!inv.issue_date)
    const { data: updated, error: updErr } = await supabase
      .from('invoices')
      .update({ balance_due: derived.balanceDue, status: derived.status })
      .eq('id', invoiceId)
      .eq('version', inv.version)
      .select(INVOICE_SAFE_COLUMNS)
      .maybeSingle()
    if (updErr) throw updErr
    if (updated) return withMaskedInvoiceFields(updated)
  }
  throw new VersionConflict('This invoice kept changing while the balance was updating — reload and check the balance.')
}

async function sbRecordPayment(invoiceId, fields, userId) {
  const amount = roundCents(Number(fields?.amount) || 0)
  if (!(amount > 0)) throw new Error('Enter a payment amount greater than $0.')
  // Store-level validation (bug hunt H-1): no payments on Void, none on
  // Paid and no silent overpay without the caller's explicit overpay
  // confirm (fields.allow_overpay — set only by the UI confirm path and
  // the staged-payment write, never by default). The DB guard already
  // blocks Sales on Paid/Void; this makes Admin follow the same rule.
  const { data: inv, error: invErr } = await supabase
    .from('invoices')
    .select('id, number, status, balance_due, total')
    .eq('id', invoiceId)
    .single()
  if (invErr || !inv) throw new Error('Invoice not found.')
  const invalid = validatePaymentTarget(inv, amount, { allowOverpay: fields?.allow_overpay === true })
  if (invalid) throw new Error(invalid)
  const { data, error } = await supabase
    .from('invoice_payments')
    .insert({
      invoice_id: invoiceId,
      amount,
      payment_date: fields.payment_date || todayStr(),
      method: fields.method || 'Cash',
      reference: (fields.reference || '').trim() || null,
      note: (fields.note || '').trim() || null,
      created_by: userId || null,
    })
    .select()
    .single()
  if (error) throw error
  const invoice = await sbRecomputeInvoiceBalance(invoiceId)
  return { payment: data, invoice }
}

// Deleting a payment (Admin-only). Bug hunt C-6 (Dec 21): a Credit
// payment carries credit_id (migration 030) naming the credit it spent,
// so deleting it restores that credit's amount_used — the customer's
// money goes back on account instead of vanishing from both sides.
// Legacy Credit payments without credit_id (written before 030) cannot
// be auto-restored; the UI confirm warns before deleting those, and the
// result flags legacyCredit so the UI can say so afterwards too.
// Order: delete the payment first, then restore, then recompute. If the
// restore fails the error says exactly what happened and how much —
// the flow is not atomic (C-7, batch 3), but it is never silent.
async function sbDeletePayment(paymentId, isAdmin) {
  if (!isAdmin) throw new Error('Only an Admin can delete a payment.')
  const { data: pay, error: payErr } = await supabase
    .from('invoice_payments')
    .select('*')
    .eq('id', paymentId)
    .single()
  if (payErr || !pay) throw new Error('Payment not found.')
  const { error } = await supabase.from('invoice_payments').delete().eq('id', paymentId)
  if (error) throw error
  let creditRestored = 0
  if (pay.credit_id) {
    const amount = roundCents(Number(pay.amount) || 0)
    try {
      const { data: credit, error: credErr } = await supabase
        .from('customer_credits')
        .select('id, amount_used')
        .eq('id', pay.credit_id)
        .single()
      if (credErr || !credit) throw credErr || new Error('Credit not found.')
      const restored = Math.max(0, roundCents((Number(credit.amount_used) || 0) - amount))
      const { error: updErr } = await supabase
        .from('customer_credits')
        .update({ amount_used: restored })
        .eq('id', pay.credit_id)
      if (updErr) throw updErr
      creditRestored = amount
    } catch {
      const invoice = await sbRecomputeInvoiceBalance(pay.invoice_id).catch(() => null)
      const err = new Error(`Payment deleted, but the $${amount.toFixed(2)} credit could not be restored to the customer's account automatically. The credit (id ${pay.credit_id}) still shows that amount as used — it needs a manual fix.`)
      err.invoice = invoice
      throw err
    }
  }
  const invoice = await sbRecomputeInvoiceBalance(pay.invoice_id)
  return { invoice, creditRestored, legacyCredit: pay.method === 'Credit' && !pay.credit_id }
}

function localListPayments(invoiceId) {
  return lsRead(LS_INVOICE_PAYMENTS, [])
    .filter((p) => p.invoice_id === invoiceId)
    .sort((a, b) =>
      String(b.payment_date || '').localeCompare(String(a.payment_date || '')) ||
      String(b.created_at || '').localeCompare(String(a.created_at || ''))
    )
}

function localListAllPayments() {
  return lsRead(LS_INVOICE_PAYMENTS, [])
    .sort((a, b) =>
      String(b.payment_date || '').localeCompare(String(a.payment_date || '')) ||
      String(b.created_at || '').localeCompare(String(a.created_at || ''))
    )
}

function localListPaymentsForInvoices(invoiceIds) {
  if (!invoiceIds?.length) return []
  const set = new Set(invoiceIds)
  return lsRead(LS_INVOICE_PAYMENTS, [])
    .filter((p) => set.has(p.invoice_id))
    .map((p) => ({ invoice_id: p.invoice_id, amount: p.amount }))
}

function localRecomputeInvoiceBalance(invoiceId) {
  const rows = lsRead(LS_INVOICES, [])
  const idx = rows.findIndex((r) => r.id === invoiceId)
  if (idx < 0) throw new Error('Invoice not found in local mode.')
  const inv = rows[idx]
  const paid = roundCents(localListPayments(invoiceId).reduce((s, p) => s + (Number(p.amount) || 0), 0))
  // `billed` is whether the invoice has a billing date — a Partially Paid
  // invoice whose last payment is deleted goes back to Billed if it was
  // billed, Issued if it was not.
  const derived = deriveInvoiceBalance(inv.total, paid, inv.status, inv.status === 'Billed' || !!inv.issue_date)
  const next = { ...inv, balance_due: derived.balanceDue, status: derived.status, version: (inv.version || 1) + 1, updated_at: new Date().toISOString() }
  rows[idx] = next
  lsWrite(LS_INVOICES, rows)
  return next
}

function localRecordPayment(invoiceId, fields, userId) {
  const amount = roundCents(Number(fields?.amount) || 0)
  if (!(amount > 0)) throw new Error('Enter a payment amount greater than $0.')
  // Same store-level validation as Supabase (H-1) — local mode must
  // teach the same rules, not mask them.
  const inv = lsRead(LS_INVOICES, []).find((r) => r.id === invoiceId)
  if (!inv) throw new Error('Invoice not found.')
  const invalid = validatePaymentTarget(inv, amount, { allowOverpay: fields?.allow_overpay === true })
  if (invalid) throw new Error(invalid)
  const payment = {
    id: uid(),
    invoice_id: invoiceId,
    amount,
    payment_date: fields.payment_date || todayStr(),
    method: fields.method || 'Cash',
    reference: (fields.reference || '').trim() || null,
    note: (fields.note || '').trim() || null,
    created_by: userId || null,
    created_at: new Date().toISOString(),
  }
  lsWrite(LS_INVOICE_PAYMENTS, [payment, ...lsRead(LS_INVOICE_PAYMENTS, [])])
  const invoice = localRecomputeInvoiceBalance(invoiceId)
  return { payment, invoice }
}

function localDeletePayment(paymentId, isAdmin) {
  if (!isAdmin) throw new Error('Only an Admin can delete a payment.')
  const rows = lsRead(LS_INVOICE_PAYMENTS, [])
  const pay = rows.find((p) => p.id === paymentId)
  if (!pay) throw new Error('Payment not found.')
  lsWrite(LS_INVOICE_PAYMENTS, rows.filter((p) => p.id !== paymentId))
  // C-6 mirror: a Credit payment restores the credit it spent.
  let creditRestored = 0
  if (pay.credit_id) {
    const amount = roundCents(Number(pay.amount) || 0)
    const credits = lsRead(LS_CUSTOMER_CREDITS, [])
    const idx = credits.findIndex((c) => c.id === pay.credit_id)
    if (idx >= 0) {
      credits[idx] = {
        ...credits[idx],
        amount_used: Math.max(0, roundCents((Number(credits[idx].amount_used) || 0) - amount)),
      }
      lsWrite(LS_CUSTOMER_CREDITS, credits)
      creditRestored = amount
    }
  }
  const invoice = localRecomputeInvoiceBalance(pay.invoice_id)
  return { invoice, creditRestored, legacyCredit: pay.method === 'Credit' && !pay.credit_id }
}

// --- AR extras: allocations + customer credits (Phase 3, Dec 21) ----------
// Receive payment (allocations): one check split across a customer's
// open invoices — one invoice_payments row per invoice, all sharing a
// payment_group_id — and whatever is left over stays on account as a
// customer credit (source 'unapplied'). Credits can later be applied
// to an invoice (a payment row with method 'Credit') or refunded back
// out (a credit_refunds row). Loaded on demand (profile open,
// InvoicePayments mount, Payments tab) — never in sbLoad.
//
// SEQUENCING (migration 028): only the Receive-payment flow writes
// payment_group_id. The counter paths above (sbRecordPayment /
// localRecordPayment, staged payments) never send it — not even null —
// so until 028 runs live, counter payments keep working untouched and
// only the new flows show the not-ready message.
async function sbReceiveCustomerPayment(customerId, fields, allocations, userId) {
  const total = roundCents(Number(fields?.amount) || 0)
  if (!(total > 0)) throw new Error('Enter a payment amount greater than $0.')
  // Store-level allocation validation (bug hunt H-1): every allocation
  // must be > $0, name a different invoice, and — checked against the
  // live rows below — belong to this customer, be a live receivable
  // (not Draft/Paid/Void), and not exceed the invoice's balance unless
  // the caller passed the explicit overpay confirm. Nothing is written
  // until every allocation passes.
  const rows = []
  const seen = new Set()
  for (const a of allocations || []) {
    const amount = roundCents(Number(a?.amount) || 0)
    if (!(amount > 0)) throw new Error('Every allocation must be greater than $0.')
    if (!a?.invoice_id) throw new Error('One of the allocations does not name an invoice.')
    if (seen.has(a.invoice_id)) throw new Error('The same invoice is allocated twice — combine it into one amount.')
    seen.add(a.invoice_id)
    rows.push({ invoice_id: a.invoice_id, amount })
  }
  const allocatedTotal = roundCents(rows.reduce((s, a) => s + a.amount, 0))
  if (allocatedTotal > total) {
    throw new Error('Allocations add up to more than the payment — reduce an allocation or raise the payment amount.')
  }
  const remainder = roundCents(total - allocatedTotal)
  const paymentDate = fields.payment_date || todayStr()
  const method = fields.method || 'Cash'
  const reference = (fields.reference || '').trim() || null
  const note = (fields.note || '').trim() || null
  const groupId = uid()
  let payments = []
  try {
    if (rows.length) {
      const { data: invs, error: invErr } = await supabase
        .from('invoices')
        .select('id, number, customer_id, status, balance_due, total')
        .in('id', rows.map((a) => a.invoice_id))
      if (invErr) throw invErr
      const byId = new Map((invs || []).map((i) => [i.id, i]))
      for (const a of rows) {
        const inv = byId.get(a.invoice_id)
        if (!inv) throw new Error('One of the allocated invoices was not found.')
        if (inv.customer_id !== customerId) {
          throw new Error(`${inv.number || 'One allocated invoice'} belongs to a different customer — allocations can only go to this customer's invoices.`)
        }
        if (!ALLOCATABLE_STATUSES.includes(inv.status)) {
          throw new Error(`${inv.number || 'One allocated invoice'} is ${inv.status === 'Issued' ? 'Open' : inv.status} — payments can only be allocated to open invoices.`)
        }
        const invalid = validatePaymentTarget(inv, a.amount, { allowOverpay: fields?.allow_overpay === true })
        if (invalid) throw new Error(invalid)
      }
    }
    if (rows.length) {
      const { data, error } = await supabase
        .from('invoice_payments')
        .insert(rows.map((a) => ({
          invoice_id: a.invoice_id,
          amount: roundCents(Number(a.amount) || 0),
          payment_date: paymentDate,
          method,
          reference,
          note,
          payment_group_id: groupId,
          created_by: userId || null,
        })))
        .select()
      if (error) throw error
      payments = data || []
    }
    let credit = null
    if (remainder > 0) {
      // Bug hunt batch 4 (H-24/C-9): the remainder credit carries the
      // split group id + the date/method the money was received, so
      // the full check can be named and the remainder counts as
      // collected on the right day (migration 032). Legacy fallback
      // only runs pre-031; if 032 has not run either, the insert
      // fails on the unknown columns and retries without them —
      // receiving the payment must never break in a deploy window.
      const creditRow = {
        customer_id: customerId,
        amount: remainder,
        source: 'unapplied',
        reference,
        note,
        payment_group_id: groupId,
        payment_date: paymentDate,
        method,
        created_by: userId || null,
      }
      let { data, error } = await supabase
        .from('customer_credits')
        .insert(creditRow)
        .select()
        .single()
      if (error && isNotReadyError(error)) {
        const { payment_group_id, payment_date, method: _m, ...legacyRow } = creditRow
        ;({ data, error } = await supabase
          .from('customer_credits')
          .insert(legacyRow)
          .select()
          .single())
      }
      if (error) throw error
      credit = data
    }
    // Balances/statuses derive from payments — recompute each invoice
    // the check touched, same as a counter payment does.
    const invoices = []
    for (const a of rows) invoices.push(await sbRecomputeInvoiceBalance(a.invoice_id))
    return { payments, credit, invoices, remainder }
  } catch (err) {
    // M-6: this legacy path is not atomic (the RPC is). If allocation
    // payments already landed, never report a plain "isn't ready" —
    // say the money IS recorded so nobody re-enters the check.
    if (payments.length) {
      throw new Error(
        `The allocation payments were recorded, but the rest failed: ${err.message || err} ` +
        'Check the invoices before re-entering anything — do not record this payment again.'
      )
    }
    if (isNotReadyError(err)) throw notReadyError(AR_NOT_READY)
    throw err
  }
}

async function sbListCustomerCredits(customerId) {
  try {
    const rows = await sbFetchAll(() => supabase
      .from('customer_credits')
      .select('*')
      .eq('customer_id', customerId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true }))
    // M-3: credit_seq breaks created_at ties (absent pre-035).
    return sortCreditsOldestFirst(rows)
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AR_NOT_READY)
    throw err
  }
}

// Admin-only in the app AND the database (migration 029: credit insert
// is Admin-only RLS, so a Sales login cannot mint credit via the API).
async function sbAddCreditMemo(customerId, fields, userId) {
  const amount = roundCents(Number(fields?.amount) || 0)
  if (!(amount > 0)) throw new Error('Enter a credit amount greater than $0.')
  try {
    const { data, error } = await supabase
      .from('customer_credits')
      .insert({
        customer_id: customerId,
        amount,
        source: 'credit_memo',
        reference: (fields.reference || '').trim() || null,
        note: (fields.note || '').trim() || null,
        created_by: userId || null,
      })
      .select()
      .single()
    if (error) throw error
    return data
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AR_NOT_READY)
    throw err
  }
}

// Apply customer credit to one invoice: oldest credit first (spanning
// several credits when needed), then the invoice recomputes like any
// other payment. Any active user (matches recording a payment at the
// counter). Bug hunt batch 2 (Dec 21):
//   - H-1: the store validates the target — no credit onto a Void
//     invoice, none onto a Paid invoice or above the balance without
//     the caller's explicit overpay confirm (options.allowOverpay),
//     so credit cannot silently trap on a small invoice.
//   - C-6: one payment row PER CREDIT PORTION, each stamped with
//     credit_id (migration 030), so deleting a portion restores
//     exactly that credit. Display impact: an application spanning
//     two credits shows as two Credit rows in the invoice history and
//     Payments tab instead of one combined row.
async function sbApplyCredit(invoiceId, amount, userId, options = {}) {
  const wanted = roundCents(Number(amount) || 0)
  if (!(wanted > 0)) throw new Error('Enter a credit amount greater than $0.')
  try {
    const { data: inv, error: invErr } = await supabase
      .from('invoices')
      .select('id, number, customer_id, status, balance_due, total')
      .eq('id', invoiceId)
      .single()
    if (invErr || !inv) throw new Error('Invoice not found.')
    if (!inv.customer_id) throw new Error('This invoice has no customer record, so there is no credit to apply.')
    const invalid = validatePaymentTarget(inv, wanted, { allowOverpay: options?.allowOverpay === true, kind: 'credit' })
    if (invalid) throw new Error(invalid)
    const credits = await sbListCustomerCredits(inv.customer_id)
    const split = creditApplySplit(credits, wanted)
    if (!split.ok) throw new Error(split.error)
    // Spend the credit BEFORE inserting the payment (bug hunt batch 1,
    // migration 029): the DB payment guard only accepts a
    // method='Credit' payment when the customer's spent credit covers
    // it, so credit cannot be forged at the counter. Trade-off: if the
    // payment insert then fails, amount_used has moved without a
    // payment — the flow is still not atomic (C-7), just ordered so
    // the guard can verify the spend.
    const byId = new Map(credits.map((c) => [c.id, c]))
    const updatedCredits = []
    for (const s of split.splits) {
      const credit = byId.get(s.credit_id)
      const { data, error } = await supabase
        .from('customer_credits')
        .update({ amount_used: roundCents((Number(credit.amount_used) || 0) + s.amount) })
        .eq('id', s.credit_id)
        .select()
        .single()
      if (error) throw error
      updatedCredits.push(data)
    }
    const portionRows = split.splits.map((s) => ({
      invoice_id: invoiceId,
      amount: s.amount,
      payment_date: todayStr(),
      method: 'Credit',
      reference: 'Credit applied',
      note: null,
      credit_id: s.credit_id,
      created_by: userId || null,
    }))
    let { data: payments, error: payErr } = await supabase
      .from('invoice_payments')
      .insert(portionRows)
      .select()
    // Sequencing (migration 030): if credit_id does not exist yet, the
    // insert fails whole (nothing written) — retry once without it so
    // applying credit keeps working in the deploy window, and flag it
    // so the UI can note the missing link. Deleting one of those rows
    // later cannot auto-restore the credit (legacy path, C-6).
    let creditIdMissing = false
    if (payErr && isNotReadyError(payErr)) {
      const retry = await supabase
        .from('invoice_payments')
        .insert(portionRows.map(({ credit_id, ...rest }) => rest))
        .select()
      payments = retry.data
      payErr = retry.error
      creditIdMissing = !payErr
    }
    if (payErr) throw payErr
    const invoice = await sbRecomputeInvoiceBalance(invoiceId)
    return { payments: payments || [], payment: (payments || [])[(payments || []).length - 1] || null, invoice, credits: updatedCredits, creditIdMissing }
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AR_NOT_READY)
    throw err
  }
}

// Refund credit back out (Admin-only in the app): one credit_refunds
// event row plus the credit's refunded_amount. Never above what is
// available — refunding more would hand out money the shop does not
// owe.
async function sbRefundCredit(creditId, fields, userId) {
  const amount = roundCents(Number(fields?.amount) || 0)
  if (!(amount > 0)) throw new Error('Enter a refund amount greater than $0.')
  try {
    const { data: credit, error: credErr } = await supabase
      .from('customer_credits')
      .select('*')
      .eq('id', creditId)
      .single()
    if (credErr || !credit) throw new Error('Credit not found.')
    if (amount > creditAvailable(credit)) {
      throw new Error('That refund is more than the credit still available.')
    }
    const { data: refund, error: refErr } = await supabase
      .from('credit_refunds')
      .insert({
        credit_id: creditId,
        amount,
        refund_date: fields.refund_date || todayStr(),
        method: fields.method || 'Cash',
        reference: (fields.reference || '').trim() || null,
        note: (fields.note || '').trim() || null,
        recorded_by: userId || null,
      })
      .select()
      .single()
    if (refErr) throw refErr
    const { data: updated, error: updErr } = await supabase
      .from('customer_credits')
      .update({ refunded_amount: roundCents((Number(credit.refunded_amount) || 0) + amount) })
      .eq('id', creditId)
      .select()
      .single()
    if (updErr) throw updErr
    return { refund, credit: updated }
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AR_NOT_READY)
    throw err
  }
}

// Void a credit (Admin-only in the app) — only before any of it has
// been used or refunded; after that the history has to stand.
async function sbVoidCredit(creditId) {
  try {
    const { data: credit, error: credErr } = await supabase
      .from('customer_credits')
      .select('*')
      .eq('id', creditId)
      .single()
    if (credErr || !credit) throw new Error('Credit not found.')
    if (credit.voided) throw new Error('That credit is already void.')
    if (roundCents(Number(credit.amount_used) || 0) > 0 || roundCents(Number(credit.refunded_amount) || 0) > 0) {
      throw new Error('A credit that has been used or refunded cannot be voided.')
    }
    const { data, error } = await supabase
      .from('customer_credits')
      .update({ voided: true })
      .eq('id', creditId)
      .select()
      .single()
    if (error) throw error
    return data
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AR_NOT_READY)
    throw err
  }
}

// Every credit refund, newest first — the Payments tab merges these in
// as money out. customer_id is flattened from the credit so the tab
// can name the customer. Fails soft to empty pre-migration (028 not
// run yet) so the Payments tab works exactly as before.
async function sbListCreditRefunds(customerId) {
  try {
    const data = await sbFetchAll(() => {
      let query = supabase
        .from('credit_refunds')
        .select('*, customer_credits!inner(customer_id)')
        .order('refund_date', { ascending: false })
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
      if (customerId) query = query.eq('customer_credits.customer_id', customerId)
      return query
    })
    return data.map((r) => {
      const { customer_credits, ...rest } = r
      return { ...rest, customer_id: customer_credits?.customer_id || null }
    })
  } catch (err) {
    if (isNotReadyError(err)) return []
    throw err
  }
}

// Every customer credit, oldest first — the collected-money surfaces
// (Payments tab, End of Day, Reports) need the unapplied remainders
// to count money received that no invoice absorbed (bug hunt C-9),
// and the Payments tab needs remainder group ids to name the full
// split check (H-24). select('*') tolerates the migration-032 columns
// being absent; fails soft to empty pre-028 like refunds.
async function sbListAllCredits() {
  try {
    const rows = await sbFetchAll(() => supabase
      .from('customer_credits')
      .select('*')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true }))
    return sortCreditsOldestFirst(rows)
  } catch (err) {
    if (isNotReadyError(err)) return []
    throw err
  }
}

function localReceiveCustomerPayment(customerId, fields, allocations, userId) {
  const total = roundCents(Number(fields?.amount) || 0)
  if (!(total > 0)) throw new Error('Enter a payment amount greater than $0.')
  // Same allocation validation as Supabase (H-1).
  const rows = []
  const seen = new Set()
  for (const a of allocations || []) {
    const amount = roundCents(Number(a?.amount) || 0)
    if (!(amount > 0)) throw new Error('Every allocation must be greater than $0.')
    if (!a?.invoice_id) throw new Error('One of the allocations does not name an invoice.')
    if (seen.has(a.invoice_id)) throw new Error('The same invoice is allocated twice — combine it into one amount.')
    seen.add(a.invoice_id)
    rows.push({ invoice_id: a.invoice_id, amount })
  }
  const allocatedTotal = roundCents(rows.reduce((s, a) => s + a.amount, 0))
  if (allocatedTotal > total) {
    throw new Error('Allocations add up to more than the payment — reduce an allocation or raise the payment amount.')
  }
  const allInvoices = lsRead(LS_INVOICES, [])
  for (const a of rows) {
    const inv = allInvoices.find((r) => r.id === a.invoice_id)
    if (!inv) throw new Error('One of the allocated invoices was not found.')
    if (inv.customer_id !== customerId) {
      throw new Error(`${inv.number || 'One allocated invoice'} belongs to a different customer — allocations can only go to this customer's invoices.`)
    }
    if (!ALLOCATABLE_STATUSES.includes(inv.status)) {
      throw new Error(`${inv.number || 'One allocated invoice'} is ${inv.status === 'Issued' ? 'Open' : inv.status} — payments can only be allocated to open invoices.`)
    }
    const invalid = validatePaymentTarget(inv, a.amount, { allowOverpay: fields?.allow_overpay === true })
    if (invalid) throw new Error(invalid)
  }
  const remainder = roundCents(total - allocatedTotal)
  const groupId = uid()
  const now = new Date().toISOString()
  const payments = rows.map((a) => ({
    id: uid(),
    invoice_id: a.invoice_id,
    amount: roundCents(Number(a.amount) || 0),
    payment_date: fields.payment_date || todayStr(),
    method: fields.method || 'Cash',
    reference: (fields.reference || '').trim() || null,
    note: (fields.note || '').trim() || null,
    payment_group_id: groupId,
    created_by: userId || null,
    created_at: now,
  }))
  if (payments.length) {
    lsWrite(LS_INVOICE_PAYMENTS, [...payments, ...lsRead(LS_INVOICE_PAYMENTS, [])])
  }
  let credit = null
  if (remainder > 0) {
    credit = {
      id: uid(),
      customer_id: customerId,
      amount: remainder,
      amount_used: 0,
      source: 'unapplied',
      reference: (fields.reference || '').trim() || null,
      note: (fields.note || '').trim() || null,
      // Bug hunt batch 4 (H-24/C-9): group + received date/method,
      // mirroring migration 032 so local mode teaches the same rules.
      payment_group_id: groupId,
      payment_date: fields.payment_date || todayStr(),
      method: fields.method || 'Cash',
      refunded_amount: 0,
      voided: false,
      created_by: userId || null,
      created_at: now,
    }
    credit = withLocalCreditSeq(credit)
    lsWrite(LS_CUSTOMER_CREDITS, [...lsRead(LS_CUSTOMER_CREDITS, []), credit])
  }
  const invoices = rows.map((a) => localRecomputeInvoiceBalance(a.invoice_id))
  return { payments, credit, invoices, remainder }
}

function localListCustomerCredits(customerId) {
  return sortCreditsOldestFirst(
    lsRead(LS_CUSTOMER_CREDITS, []).filter((c) => c.customer_id === customerId)
  )
}

function localAddCreditMemo(customerId, fields, userId) {
  const amount = roundCents(Number(fields?.amount) || 0)
  if (!(amount > 0)) throw new Error('Enter a credit amount greater than $0.')
  const credit = {
    id: uid(),
    customer_id: customerId,
    amount,
    amount_used: 0,
    source: 'credit_memo',
    reference: (fields.reference || '').trim() || null,
    note: (fields.note || '').trim() || null,
    // A memo was never received money — no group/date/method (C-9).
    payment_group_id: null,
    payment_date: null,
    method: null,
    refunded_amount: 0,
    voided: false,
    created_by: userId || null,
    created_at: new Date().toISOString(),
  }
  const sequenced = withLocalCreditSeq(credit)
  lsWrite(LS_CUSTOMER_CREDITS, [...lsRead(LS_CUSTOMER_CREDITS, []), sequenced])
  return sequenced
}

function localApplyCredit(invoiceId, amount, userId, options = {}) {
  const wanted = roundCents(Number(amount) || 0)
  if (!(wanted > 0)) throw new Error('Enter a credit amount greater than $0.')
  const inv = lsRead(LS_INVOICES, []).find((r) => r.id === invoiceId)
  if (!inv) throw new Error('Invoice not found.')
  if (!inv.customer_id) throw new Error('This invoice has no customer record, so there is no credit to apply.')
  const invalid = validatePaymentTarget(inv, wanted, { allowOverpay: options?.allowOverpay === true, kind: 'credit' })
  if (invalid) throw new Error(invalid)
  const credits = localListCustomerCredits(inv.customer_id)
  const split = creditApplySplit(credits, wanted)
  if (!split.ok) throw new Error(split.error)
  // Spend first, then one payment row per credit portion with
  // credit_id — mirrors Supabase (C-6) so delete restores exactly.
  const all = lsRead(LS_CUSTOMER_CREDITS, [])
  const updatedCredits = []
  for (const s of split.splits) {
    const idx = all.findIndex((c) => c.id === s.credit_id)
    if (idx >= 0) {
      all[idx] = { ...all[idx], amount_used: roundCents((Number(all[idx].amount_used) || 0) + s.amount) }
      updatedCredits.push(all[idx])
    }
  }
  lsWrite(LS_CUSTOMER_CREDITS, all)
  const now = new Date().toISOString()
  const payments = split.splits.map((s) => ({
    id: uid(),
    invoice_id: invoiceId,
    amount: s.amount,
    payment_date: todayStr(),
    method: 'Credit',
    reference: 'Credit applied',
    note: null,
    credit_id: s.credit_id,
    created_by: userId || null,
    created_at: now,
  }))
  lsWrite(LS_INVOICE_PAYMENTS, [...payments, ...lsRead(LS_INVOICE_PAYMENTS, [])])
  const invoice = localRecomputeInvoiceBalance(invoiceId)
  return { payments, payment: payments[payments.length - 1] || null, invoice, credits: updatedCredits, creditIdMissing: false }
}

function localRefundCredit(creditId, fields, userId) {
  const amount = roundCents(Number(fields?.amount) || 0)
  if (!(amount > 0)) throw new Error('Enter a refund amount greater than $0.')
  const all = lsRead(LS_CUSTOMER_CREDITS, [])
  const idx = all.findIndex((c) => c.id === creditId)
  if (idx < 0) throw new Error('Credit not found.')
  const credit = all[idx]
  if (amount > creditAvailable(credit)) {
    throw new Error('That refund is more than the credit still available.')
  }
  const refund = {
    id: uid(),
    credit_id: creditId,
    amount,
    refund_date: fields.refund_date || todayStr(),
    method: fields.method || 'Cash',
    reference: (fields.reference || '').trim() || null,
    note: (fields.note || '').trim() || null,
    recorded_by: userId || null,
    created_at: new Date().toISOString(),
  }
  lsWrite(LS_CREDIT_REFUNDS, [refund, ...lsRead(LS_CREDIT_REFUNDS, [])])
  all[idx] = { ...credit, refunded_amount: roundCents((Number(credit.refunded_amount) || 0) + amount) }
  lsWrite(LS_CUSTOMER_CREDITS, all)
  return { refund, credit: all[idx] }
}

function localVoidCredit(creditId) {
  const all = lsRead(LS_CUSTOMER_CREDITS, [])
  const idx = all.findIndex((c) => c.id === creditId)
  if (idx < 0) throw new Error('Credit not found.')
  const credit = all[idx]
  if (credit.voided) throw new Error('That credit is already void.')
  if (roundCents(Number(credit.amount_used) || 0) > 0 || roundCents(Number(credit.refunded_amount) || 0) > 0) {
    throw new Error('A credit that has been used or refunded cannot be voided.')
  }
  all[idx] = { ...credit, voided: true }
  lsWrite(LS_CUSTOMER_CREDITS, all)
  return all[idx]
}

function localListAllCredits() {
  return sortCreditsOldestFirst(lsRead(LS_CUSTOMER_CREDITS, []))
}

function localListCreditRefunds(customerId) {
  const credits = lsRead(LS_CUSTOMER_CREDITS, [])
  const customerOf = new Map(credits.map((c) => [c.id, c.customer_id]))
  return lsRead(LS_CREDIT_REFUNDS, [])
    .map((r) => ({ ...r, customer_id: customerOf.get(r.credit_id) || null }))
    .filter((r) => !customerId || r.customer_id === customerId)
    .sort((a, b) =>
      String(b.refund_date || '').localeCompare(String(a.refund_date || '')) ||
      String(b.created_at || '').localeCompare(String(a.created_at || ''))
    )
}

// --- Accounts payable (Phase 3, Dec 21) -----------------------------------
// Vendor bills: the mirror image of invoice payments. A bill takes as
// many partial payments as the shop makes; balance_due and status are
// derived from the payments (deriveBillBalance) — Void is never touched
// by that logic. Admin-only end to end: the tab is Admin-gated and RLS
// requires is_admin() on every operation. AP data loads on demand
// inside the Payables tab (never in sbLoad), so until migration 027
// runs live only that tab shows the not-ready message.
function vendorFields(vendor) {
  const text = (v) => (v || '').trim() || null
  return {
    company: (vendor.company || '').trim(),
    contact_name: text(vendor.contact_name),
    phone: text(vendor.phone),
    email: text(vendor.email),
    street: text(vendor.street),
    city: text(vendor.city),
    state: text(vendor.state),
    zip: text(vendor.zip),
    payment_terms: vendor.payment_terms || 'Net 30',
    tax_id: text(vendor.tax_id),
    is_1099: !!vendor.is_1099,
    notes: text(vendor.notes),
    active: vendor.active !== false,
  }
}

function billFields(bill) {
  return {
    vendor_id: bill.vendor_id,
    bill_number: (bill.bill_number || '').trim() || null,
    bill_date: bill.bill_date,
    due_date: bill.due_date || null,
    amount: roundCents(Number(bill.amount) || 0),
    category: (bill.category || '').trim() || null,
    memo: (bill.memo || '').trim() || null,
  }
}

function validateBill(bill) {
  if (!bill.vendor_id) throw new Error('Pick a vendor for this bill.')
  if (!bill.bill_date) throw new Error('Enter the bill date.')
  if (!(roundCents(Number(bill.amount) || 0) > 0)) throw new Error('Enter a bill amount greater than $0.')
}

async function sbListVendors() {
  try {
    const data = await sbFetchAll(() => supabase.from('vendors').select('*')
      .order('id', { ascending: true }))
    // Sorted here, not in the query: pre-migration the scaffolding table
    // has `name` instead of `company`, and ordering by a missing column
    // would error the whole tab instead of loading empty.
    return data.sort((a, b) => String(a.company || a.name || '').localeCompare(String(b.company || b.name || '')))
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AP_NOT_READY)
    throw err
  }
}

async function sbSaveVendor(vendor) {
  const fields = vendorFields(vendor)
  if (!fields.company) throw new Error('Enter the vendor name.')
  try {
    if (vendor.id) {
      const { data: current, error: curErr } = await supabase
        .from('vendors').select('version').eq('id', vendor.id).single()
      if (curErr) throw curErr
      if (current.version !== vendor.version) {
        throw new VersionConflict(
          `This vendor was changed by someone else (version ${current.version}, you had ${vendor.version}). Reload and re-apply your changes.`
        )
      }
      const { data, error } = await supabase
        .from('vendors').update(fields)
        .eq('id', vendor.id).eq('version', vendor.version)
        .select().single()
      if (error) throw error
      if (!data) throw new VersionConflict('Save conflict — this vendor changed since you opened it.')
      return data
    }
    const { data, error } = await supabase.from('vendors').insert(fields).select().single()
    if (error) throw error
    return data
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AP_NOT_READY)
    throw err
  }
}

async function sbDeleteVendor(id) {
  try {
    const { data: bills, error: billErr } = await supabase
      .from('vendor_bills').select('id').eq('vendor_id', id).limit(1)
    if (billErr) throw billErr
    if (bills?.length) {
      throw new Error('This vendor has bills on file — deactivate the vendor instead of deleting, so the bill history stays intact.')
    }
    const { error } = await supabase.from('vendors').delete().eq('id', id)
    if (error) throw error
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AP_NOT_READY)
    throw err
  }
}

async function sbListBills() {
  try {
    return await sbFetchAll(() => supabase.from('vendor_bills').select('*')
      .order('id', { ascending: true }))
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AP_NOT_READY)
    throw err
  }
}

// Re-read the bill + its payments and write back the derived balance
// and status. Returns the updated bill row.
async function sbRecomputeBillBalance(billId) {
  // H-6 mirror of sbRecomputeInvoiceBalance: version predicate +
  // re-derive on a concurrent change (legacy fallback; RPC locks).
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: bill, error: billErr } = await supabase
      .from('vendor_bills')
      .select('id, amount, status, balance_due, version')
      .eq('id', billId)
      .single()
    if (billErr) throw billErr
    const pays = await sbFetchAll(() => supabase
      .from('bill_payments')
      .select('amount')
      .eq('bill_id', billId)
      .order('id', { ascending: true }))
    const paid = roundCents(pays.reduce((s, p) => s + (Number(p.amount) || 0), 0))
    const derived = deriveBillBalance(bill.amount, paid, bill.status)
    const { data: updated, error: updErr } = await supabase
      .from('vendor_bills')
      .update({ balance_due: derived.balanceDue, status: derived.status })
      .eq('id', billId)
      .eq('version', bill.version)
      .select()
      .maybeSingle()
    if (updErr) throw updErr
    if (updated) return updated
  }
  throw new VersionConflict('This bill kept changing while the balance was updating — reload and check the balance.')
}

async function sbSaveBill(bill, userId) {
  validateBill(bill)
  const fields = billFields(bill)
  try {
    if (bill.id) {
      const { data: current, error: curErr } = await supabase
        .from('vendor_bills').select('version').eq('id', bill.id).single()
      if (curErr) throw curErr
      if (current.version !== bill.version) {
        throw new VersionConflict(
          `This bill was changed by someone else (version ${current.version}, you had ${bill.version}). Reload and re-apply your changes.`
        )
      }
      // Status and balance are derived, never written from the form —
      // editing the amount re-derives them from the payments below.
      const { data, error } = await supabase
        .from('vendor_bills').update(fields)
        .eq('id', bill.id).eq('version', bill.version)
        .select().single()
      if (error) throw error
      if (!data) throw new VersionConflict('Save conflict — this bill changed since you opened it.')
      return await sbRecomputeBillBalance(bill.id)
    }
    const { data, error } = await supabase
      .from('vendor_bills')
      .insert({ ...fields, status: 'Open', balance_due: fields.amount, created_by: userId || null })
      .select().single()
    if (error) throw error
    return data
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AP_NOT_READY)
    throw err
  }
}

async function sbVoidBill(bill, userId) {
  try {
    const { data: current, error: curErr } = await supabase
      .from('vendor_bills').select('status, version').eq('id', bill.id).single()
    if (curErr) throw curErr
    if (current.status === 'Void') throw new Error('This bill is already void.')
    if (current.version !== bill.version) {
      throw new VersionConflict(
        `This bill was changed by someone else (version ${current.version}, you had ${bill.version}). Reload and try again.`
      )
    }
    const { data, error } = await supabase
      .from('vendor_bills').update({ status: 'Void' })
      .eq('id', bill.id).eq('version', bill.version)
      .select().single()
    if (error) throw error
    if (!data) throw new VersionConflict('Void conflict — this bill changed since you opened it.')
    return data
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AP_NOT_READY)
    throw err
  }
}

async function sbDeleteBill(id) {
  try {
    const { data: pays, error: payErr } = await supabase
      .from('bill_payments').select('id').eq('bill_id', id).limit(1)
    if (payErr) throw payErr
    if (pays?.length) {
      throw new Error('This bill has payments recorded — void it instead of deleting, so the payment history stays intact.')
    }
    const { error } = await supabase.from('vendor_bills').delete().eq('id', id)
    if (error) throw error
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AP_NOT_READY)
    throw err
  }
}

async function sbListBillPayments(billId) {
  try {
    return await sbFetchAll(() => supabase
      .from('bill_payments')
      .select('*')
      .eq('bill_id', billId)
      .order('payment_date', { ascending: false })
      .order('created_at', { ascending: false })
      .order('id', { ascending: true }))
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AP_NOT_READY)
    throw err
  }
}

// Every bill payment in the system — the Payables tab loads them once
// for vendor history (paid-this-year / 1099) instead of querying per
// vendor. Admin-only tab, Admin-only table.
async function sbListAllBillPayments() {
  try {
    return await sbFetchAll(() => supabase
      .from('bill_payments')
      .select('*')
      .order('payment_date', { ascending: false })
      .order('created_at', { ascending: false })
      .order('id', { ascending: true }))
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AP_NOT_READY)
    throw err
  }
}

async function sbRecordBillPayment(billId, fields, userId) {
  const amount = roundCents(Number(fields?.amount) || 0)
  if (!(amount > 0)) throw new Error('Enter a payment amount greater than $0.')
  try {
    const { data: bill, error: billErr } = await supabase
      .from('vendor_bills').select('status').eq('id', billId).single()
    if (billErr) throw billErr
    if (bill.status === 'Void') throw new Error('This bill is void — payments cannot be recorded on it.')
    const { data, error } = await supabase
      .from('bill_payments')
      .insert({
        bill_id: billId,
        amount,
        payment_date: fields.payment_date || todayStr(),
        method: fields.method || 'Check',
        reference: (fields.reference || '').trim() || null,
        note: (fields.note || '').trim() || null,
        recorded_by: userId || null,
      })
      .select()
      .single()
    if (error) throw error
    const updated = await sbRecomputeBillBalance(billId)
    return { payment: data, bill: updated }
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AP_NOT_READY)
    throw err
  }
}

async function sbDeleteBillPayment(paymentId, billId) {
  try {
    const { error } = await supabase.from('bill_payments').delete().eq('id', paymentId)
    if (error) throw error
    const bill = await sbRecomputeBillBalance(billId)
    return { bill }
  } catch (err) {
    if (isNotReadyError(err)) throw notReadyError(AP_NOT_READY)
    throw err
  }
}

// --- AP local mirrors -------------------------------------------------------
function localListVendors() {
  return lsRead(LS_VENDORS, [])
    .sort((a, b) => String(a.company || '').localeCompare(String(b.company || '')))
}

function localSaveVendor(vendor) {
  const fields = vendorFields(vendor)
  if (!fields.company) throw new Error('Enter the vendor name.')
  const rows = lsRead(LS_VENDORS, [])
  const now = new Date().toISOString()
  if (vendor.id) {
    const idx = rows.findIndex((r) => r.id === vendor.id)
    if (idx < 0) throw new Error('Vendor not found.')
    if (rows[idx].version !== vendor.version) {
      throw new VersionConflict('This vendor was changed by someone else. Reload and re-apply your changes.')
    }
    rows[idx] = { ...rows[idx], ...fields, version: (rows[idx].version || 1) + 1, updated_at: now }
    lsWrite(LS_VENDORS, rows)
    return rows[idx]
  }
  const created = { id: uid(), ...fields, version: 1, created_at: now, updated_at: now }
  lsWrite(LS_VENDORS, [...rows, created])
  return created
}

function localDeleteVendor(id) {
  if (lsRead(LS_VENDOR_BILLS, []).some((b) => b.vendor_id === id)) {
    throw new Error('This vendor has bills on file — deactivate the vendor instead of deleting, so the bill history stays intact.')
  }
  lsWrite(LS_VENDORS, lsRead(LS_VENDORS, []).filter((r) => r.id !== id))
}

function localListBills() {
  return lsRead(LS_VENDOR_BILLS, [])
}

function localRecomputeBillBalance(billId) {
  const rows = lsRead(LS_VENDOR_BILLS, [])
  const idx = rows.findIndex((r) => r.id === billId)
  if (idx < 0) throw new Error('Bill not found.')
  const bill = rows[idx]
  const paid = roundCents(localListBillPayments(billId).reduce((s, p) => s + (Number(p.amount) || 0), 0))
  const derived = deriveBillBalance(bill.amount, paid, bill.status)
  const next = { ...bill, balance_due: derived.balanceDue, status: derived.status, version: (bill.version || 1) + 1, updated_at: new Date().toISOString() }
  rows[idx] = next
  lsWrite(LS_VENDOR_BILLS, rows)
  return next
}

function localSaveBill(bill, userId) {
  validateBill(bill)
  const fields = billFields(bill)
  const rows = lsRead(LS_VENDOR_BILLS, [])
  const now = new Date().toISOString()
  if (bill.id) {
    const idx = rows.findIndex((r) => r.id === bill.id)
    if (idx < 0) throw new Error('Bill not found.')
    if (rows[idx].version !== bill.version) {
      throw new VersionConflict('This bill was changed by someone else. Reload and re-apply your changes.')
    }
    rows[idx] = { ...rows[idx], ...fields, version: (rows[idx].version || 1) + 1, updated_at: now }
    lsWrite(LS_VENDOR_BILLS, rows)
    return localRecomputeBillBalance(bill.id)
  }
  const created = {
    id: uid(), ...fields, status: 'Open', balance_due: fields.amount,
    created_by: userId || null, version: 1, created_at: now, updated_at: now,
  }
  lsWrite(LS_VENDOR_BILLS, [...rows, created])
  return created
}

function localVoidBill(bill, userId) {
  const rows = lsRead(LS_VENDOR_BILLS, [])
  const idx = rows.findIndex((r) => r.id === bill.id)
  if (idx < 0) throw new Error('Bill not found.')
  if (rows[idx].status === 'Void') throw new Error('This bill is already void.')
  if (rows[idx].version !== bill.version) {
    throw new VersionConflict('This bill was changed by someone else. Reload and try again.')
  }
  rows[idx] = { ...rows[idx], status: 'Void', version: (rows[idx].version || 1) + 1, updated_at: new Date().toISOString() }
  lsWrite(LS_VENDOR_BILLS, rows)
  return rows[idx]
}

function localDeleteBill(id) {
  if (lsRead(LS_BILL_PAYMENTS, []).some((p) => p.bill_id === id)) {
    throw new Error('This bill has payments recorded — void it instead of deleting, so the payment history stays intact.')
  }
  lsWrite(LS_VENDOR_BILLS, lsRead(LS_VENDOR_BILLS, []).filter((r) => r.id !== id))
}

function localListBillPayments(billId) {
  return lsRead(LS_BILL_PAYMENTS, [])
    .filter((p) => p.bill_id === billId)
    .sort((a, b) =>
      String(b.payment_date || '').localeCompare(String(a.payment_date || '')) ||
      String(b.created_at || '').localeCompare(String(a.created_at || ''))
    )
}

function localListAllBillPayments() {
  return lsRead(LS_BILL_PAYMENTS, [])
    .sort((a, b) =>
      String(b.payment_date || '').localeCompare(String(a.payment_date || '')) ||
      String(b.created_at || '').localeCompare(String(a.created_at || ''))
    )
}

function localRecordBillPayment(billId, fields, userId) {
  const amount = roundCents(Number(fields?.amount) || 0)
  if (!(amount > 0)) throw new Error('Enter a payment amount greater than $0.')
  const bill = lsRead(LS_VENDOR_BILLS, []).find((b) => b.id === billId)
  if (!bill) throw new Error('Bill not found.')
  if (bill.status === 'Void') throw new Error('This bill is void — payments cannot be recorded on it.')
  const payment = {
    id: uid(),
    bill_id: billId,
    amount,
    payment_date: fields.payment_date || todayStr(),
    method: fields.method || 'Check',
    reference: (fields.reference || '').trim() || null,
    note: (fields.note || '').trim() || null,
    recorded_by: userId || null,
    created_at: new Date().toISOString(),
  }
  lsWrite(LS_BILL_PAYMENTS, [payment, ...lsRead(LS_BILL_PAYMENTS, [])])
  const updated = localRecomputeBillBalance(billId)
  return { payment, bill: updated }
}

function localDeleteBillPayment(paymentId, billId) {
  lsWrite(LS_BILL_PAYMENTS, lsRead(LS_BILL_PAYMENTS, []).filter((p) => p.id !== paymentId))
  const bill = localRecomputeBillBalance(billId)
  return { bill }
}

// --- QuickBooks imports: vendors + open balances (Phase 3, Dec 21) --------
// Vendor import writes through the normal saveVendor path, one row at a
// time, and reports per-row results — one bad row never sinks the file.
// Open-balance import creates each invoice whole (header + one line +
// prior-payments row when part was already collected in QuickBooks) with
// the QuickBooks number stored exactly as given; no sequence number is
// burned, and next_invoice_number() skips taken INV- numbers so a later
// automatic number can never collide. Duplicate numbers (current or
// previous_numbers) are re-checked at write time, so re-importing the
// same file imports nothing twice. A row that fails partway is rolled
// back (invoice deleted, lines/payments cascade) — never half-imported.
async function sbImportVendors(vendors) {
  const results = []
  for (const vendor of vendors || []) {
    try {
      const saved = await sbSaveVendor(vendor)
      results.push({ ok: true, company: saved.company, vendor: saved })
    } catch (err) {
      results.push({ ok: false, company: vendor?.company || '', error: err.message || 'Could not import vendor.' })
    }
  }
  return results
}

function localImportVendors(vendors) {
  const results = []
  for (const vendor of vendors || []) {
    try {
      const saved = localSaveVendor(vendor)
      results.push({ ok: true, company: saved.company, vendor: saved })
    } catch (err) {
      results.push({ ok: false, company: vendor?.company || '', error: err.message || 'Could not import vendor.' })
    }
  }
  return results
}

// rows: prepared by the preview — { customer_id } for a matched customer
// or { createCustomer: { company, payment_terms } } for a new one, plus
// number / date / due_date / payment_terms / amount / balance / memo /
// status / paidAlready (deriveImportedInvoice in imports.js).
async function sbImportOpenInvoicesLegacy(rows, userId) {
  const results = []
  // Numbers already on file (current + previous), checked once up front
  // and extended as rows import, so duplicates inside the file itself
  // are caught too. Paginated (H-27) — past 1,000 invoices the
  // duplicate check would silently miss numbers.
  const existing = await sbFetchAll(() => supabase
    .from('invoices').select('number, previous_numbers')
    .order('id', { ascending: true }))
  const taken = new Set()
  for (const inv of existing) {
    taken.add(String(inv.number || '').trim().toLowerCase())
    for (const n of inv.previous_numbers || []) taken.add(String(n || '').trim().toLowerCase())
  }
  // Customers created during this run, by name — two invoices for the
  // same new customer create one customer record, not two.
  const createdCustomers = new Map()
  // Customers THIS run created and how many imported invoices use
  // each — a failed row rolls its customer back too when nothing
  // else landed on it (bug hunt M-25).
  const createdCustomerUse = new Map()
  for (const row of rows || []) {
    const numberKey = String(row.number || '').trim().toLowerCase()
    if (!numberKey || taken.has(numberKey)) {
      results.push({ ok: false, number: row.number || '', balance: row.balance, error: 'Duplicate invoice number — skipped.' })
      continue
    }
    let invoiceId = null
    let createdCustomerId = null
    try {
      let customerId = row.customer_id || null
      if (!customerId && row.createCustomer) {
        const key = String(row.createCustomer.company || '').trim().toLowerCase()
        if (createdCustomers.has(key)) {
          customerId = createdCustomers.get(key).id
        } else {
          const { data: cust, error: custErr } = await supabase
            .from('customers')
            .insert({
              company: row.createCustomer.company,
              customer_type: 'Retail',
              tax_exempt: false,
              payment_terms: row.createCustomer.payment_terms || 'Net 30',
            })
            .select()
            .single()
          if (custErr) throw custErr
          createdCustomers.set(key, cust)
          createdCustomerId = cust.id
          customerId = cust.id
        }
      }
      if (!customerId) throw new Error('No customer for this invoice.')
      // Snapshot built the same way a normal ticket save builds it.
      // Fetch errors are real failures (M-25) — a null snapshot
      // inserted silently would print a blank customer forever.
      const [{ data: cust, error: custFetchErr }, contacts, addresses] = await Promise.all([
        supabase.from('customers').select('*').eq('id', customerId).single(),
        sbFetchAll(() => supabase.from('contacts').select('*').eq('customer_id', customerId).order('id', { ascending: true })),
        sbFetchAll(() => supabase.from('customer_addresses').select('*').eq('customer_id', customerId).order('id', { ascending: true })),
      ])
      if (custFetchErr || !cust) throw custFetchErr || new Error('Customer record could not be loaded for the invoice snapshot.')
      const amount = roundCents(Number(row.amount) || 0)
      const balance = roundCents(Number(row.balance) || 0)
      const { data: invoice, error: invErr } = await supabase
        .from('invoices')
        .insert({
          number: row.number,
          customer_id: customerId,
          vehicle_id: null,
          salesperson_ids: [], // imported history is attributed to nobody
          status: row.status,
          issue_date: row.date,
          due_date: row.due_date || null,
          po_number: null,
          payment_terms: row.payment_terms || 'Net 30',
          customer_notes: null,
          internal_notes: 'Imported from QuickBooks (open balance)',
          customer_snapshot: customerSnapshot(cust, contacts || [], addresses || []),
          vehicle_snapshot: null,
          labor_lump: 0,
          subtotal: amount,
          tax_total: 0, // tax is already inside the imported total
          total: amount,
          balance_due: balance,
          created_by: userId || null,
        })
        .select(INVOICE_SAFE_COLUMNS)
        .single()
      if (invErr) throw invErr
      invoiceId = invoice.id
      const line = cleanLinePayload(
        { description: row.memo || 'Imported from QuickBooks', quantity: 1, unit_price: amount, labor_amount: 0, taxable: false },
        invoiceId, 'invoice_id', 0
      )
      const { error: lineErr } = await supabase.from('invoice_lines').insert(line)
      if (lineErr) throw lineErr
      const paidAlready = roundCents(amount - balance)
      if (paidAlready > 0) {
        const { error: payErr } = await supabase.from('invoice_payments').insert({
          invoice_id: invoiceId,
          amount: paidAlready,
          payment_date: row.date,
          method: 'Other',
          reference: 'QuickBooks import',
          note: 'Prior payments imported from QuickBooks',
          created_by: userId || null,
        })
        if (payErr) throw payErr
      }
      taken.add(numberKey)
      if (createdCustomers.has(String(row.createCustomer?.company || '').trim().toLowerCase())) {
        const cid = createdCustomers.get(String(row.createCustomer.company).trim().toLowerCase()).id
        createdCustomerUse.set(cid, (createdCustomerUse.get(cid) || 0) + 1)
      }
      results.push({ ok: true, number: row.number, balance, invoiceId })
    } catch (err) {
      // Roll the row back whole — a half-imported invoice (no line, or a
      // balance with no prior-payments row behind it) is worse than a
      // reported failure Bill can re-run. The rollback delete's own
      // error is checked (M-25): if it fails, the result says so
      // plainly instead of leaving a stuck invoice a re-run would
      // duplicate-skip without explanation.
      let rollbackNote = ''
      if (invoiceId) {
        const { error: delErr } = await supabase.from('invoices').delete().eq('id', invoiceId)
        if (delErr) {
          rollbackNote = ` Rollback also failed (${delErr.message}) — invoice ${row.number} may be half-imported; delete it manually before re-running.`
        }
      }
      // A customer created for this row goes too, unless an earlier
      // row in this run already landed an invoice on it.
      if (createdCustomerId && !createdCustomerUse.get(createdCustomerId)) {
        const { error: custDelErr } = await supabase.from('customers').delete().eq('id', createdCustomerId)
        if (!custDelErr) {
          for (const [k, v] of createdCustomers) if (v.id === createdCustomerId) createdCustomers.delete(k)
        }
      }
      results.push({ ok: false, number: row.number || '', balance: row.balance, error: (err.message || 'Could not import invoice.') + rollbackNote })
    }
  }
  return results
}

// Batch 3: each row imports as one transaction via
// rpc_import_open_invoice (customer create + invoice + line + prior
// payments), duplicate numbers re-checked server-side. Per-row
// idempotency keys are minted per import run; re-running the file is
// protected by the duplicate-number check, as before. Pre-migration
// (PGRST202) the whole import falls back to the legacy rollback path.
async function sbImportOpenInvoices(rows, userId) {
  const results = []
  const existing = await sbFetchAll(() => supabase
    .from('invoices').select('number, previous_numbers')
    .order('id', { ascending: true }))
  const taken = new Set()
  for (const inv of existing) {
    taken.add(String(inv.number || '').trim().toLowerCase())
    for (const n of inv.previous_numbers || []) taken.add(String(n || '').trim().toLowerCase())
  }
  const createdCustomers = new Map()
  for (const row of rows || []) {
    const numberKey = String(row.number || '').trim().toLowerCase()
    if (!numberKey || taken.has(numberKey)) {
      results.push({ ok: false, number: row.number || '', balance: row.balance, error: 'Duplicate invoice number — skipped.' })
      continue
    }
    try {
      let customerId = row.customer_id || null
      let createCustomer = null
      let snapshot = null
      if (!customerId && row.createCustomer) {
        const key = String(row.createCustomer.company || '').trim().toLowerCase()
        if (createdCustomers.has(key)) {
          customerId = createdCustomers.get(key).id
          snapshot = customerSnapshot(createdCustomers.get(key), [], [])
        } else {
          createCustomer = {
            company: row.createCustomer.company,
            payment_terms: row.createCustomer.payment_terms || 'Net 30',
          }
          snapshot = customerSnapshot(
            { id: null, company: createCustomer.company, payment_terms: createCustomer.payment_terms, tax_exempt: false },
            [], []
          )
        }
      }
      if (customerId && !snapshot) {
        // M-25: snapshot fetch errors fail the row visibly — never
        // import with a silently blank customer snapshot.
        const [{ data: cust, error: custFetchErr }, contacts, addresses] = await Promise.all([
          supabase.from('customers').select('*').eq('id', customerId).single(),
          sbFetchAll(() => supabase.from('contacts').select('*').eq('customer_id', customerId).order('id', { ascending: true })),
          sbFetchAll(() => supabase.from('customer_addresses').select('*').eq('customer_id', customerId).order('id', { ascending: true })),
        ])
        if (custFetchErr || !cust) throw custFetchErr || new Error('Customer record could not be loaded for the invoice snapshot.')
        snapshot = customerSnapshot(cust, contacts || [], addresses || [])
      }
      const data = await sbRpc('rpc_import_open_invoice', {
        p_key: uid(),
        p_row: {
          number: row.number,
          customer_id: customerId,
          create_customer: createCustomer,
          customer_snapshot: snapshot,
          status: row.status,
          date: row.date,
          due_date: row.due_date || null,
          payment_terms: row.payment_terms || 'Net 30',
          amount: roundCents(Number(row.amount) || 0),
          balance: roundCents(Number(row.balance) || 0),
          memo: row.memo || null,
        },
      }, async () => {
        const err = new Error('__rpc_unavailable__')
        err.rpcUnavailable = true
        throw err
      })
      if (data.customer && createCustomer) {
        createdCustomers.set(
          String(createCustomer.company || '').trim().toLowerCase(), data.customer)
      }
      taken.add(numberKey)
      results.push({ ok: true, number: row.number, balance: row.balance, invoiceId: data.invoice_id })
    } catch (err) {
      if (err.rpcUnavailable) return sbImportOpenInvoicesLegacy(rows, userId)
      results.push({ ok: false, number: row.number || '', balance: row.balance, error: err.message || 'Could not import invoice.' })
    }
  }
  return results
}

function localImportOpenInvoices(rows, userId) {
  const results = []
  const customers = lsRead(LS_CUSTOMERS, [])
  const invoices = lsRead(LS_INVOICES, [])
  const payments = lsRead(LS_INVOICE_PAYMENTS, [])
  const taken = new Set()
  for (const inv of invoices) {
    taken.add(String(inv.number || '').trim().toLowerCase())
    for (const n of inv.previous_numbers || []) taken.add(String(n || '').trim().toLowerCase())
  }
  const createdCustomers = new Map()
  const now = new Date().toISOString()
  for (const row of rows || []) {
    const numberKey = String(row.number || '').trim().toLowerCase()
    if (!numberKey || taken.has(numberKey)) {
      results.push({ ok: false, number: row.number || '', balance: row.balance, error: 'Duplicate invoice number — skipped.' })
      continue
    }
    try {
      let customer = customers.find((c) => c.id === row.customer_id) || null
      if (!customer && row.createCustomer) {
        const key = String(row.createCustomer.company || '').trim().toLowerCase()
        customer = createdCustomers.get(key) || null
        if (!customer) {
          customer = {
            id: uid(), company: row.createCustomer.company, customer_type: 'Retail',
            tax_exempt: false, payment_terms: row.createCustomer.payment_terms || 'Net 30',
            po_requirements: '', version: 1, created_at: now, updated_at: now,
          }
          customers.unshift(customer)
          createdCustomers.set(key, customer)
        }
      }
      if (!customer) throw new Error('No customer for this invoice.')
      const amount = roundCents(Number(row.amount) || 0)
      const balance = roundCents(Number(row.balance) || 0)
      const invoiceId = uid()
      const line = {
        ...cleanLinePayload(
          { description: row.memo || 'Imported from QuickBooks', quantity: 1, unit_price: amount, labor_amount: 0, taxable: false },
          invoiceId, 'invoice_id', 0
        ),
        id: uid(),
      }
      invoices.unshift({
        id: invoiceId,
        number: row.number,
        previous_numbers: [],
        customer_id: customer.id,
        vehicle_id: null,
        salesperson_ids: [],
        status: row.status,
        issue_date: row.date,
        due_date: row.due_date || null,
        po_number: null,
        payment_terms: row.payment_terms || 'Net 30',
        customer_notes: null,
        internal_notes: 'Imported from QuickBooks (open balance)',
        customer_snapshot: customerSnapshot(customer, [], []),
        vehicle_snapshot: null,
        labor_lump: 0,
        subtotal: amount,
        tax_total: 0,
        total: amount,
        balance_due: balance,
        lines: [line],
        version: 1,
        created_by: userId || null,
        created_at: now,
        updated_at: now,
      })
      const paidAlready = roundCents(amount - balance)
      if (paidAlready > 0) {
        payments.unshift({
          id: uid(),
          invoice_id: invoiceId,
          amount: paidAlready,
          payment_date: row.date,
          method: 'Other',
          reference: 'QuickBooks import',
          note: 'Prior payments imported from QuickBooks',
          created_by: userId || null,
          created_at: now,
        })
      }
      taken.add(numberKey)
      results.push({ ok: true, number: row.number, balance, invoiceId })
    } catch (err) {
      results.push({ ok: false, number: row.number || '', balance: row.balance, error: err.message || 'Could not import invoice.' })
    }
  }
  lsWrite(LS_CUSTOMERS, customers)
  lsWrite(LS_INVOICES, invoices)
  lsWrite(LS_INVOICE_PAYMENTS, payments)
  return results
}

// rpc_save_ticket payload: the same header sbSaveTicket builds (target
// status + totals), clean line payloads, and — for a NEW invoice only
// — the staged payments, which land in the same transaction. Balance/
// status derivation and issue/due dates are computed server-side from
// the locked row. Returns the saved ticket; _stagedPaymentsWritten
// tells TicketForm the staged payments are already recorded (legacy
// fallback leaves it unset and the form writes them itself).
async function sbSaveTicketRpc(kind, ticket, lines, userId, options) {
  const totals = computeTotals(lines, ticket.tax_rate, ticket.labor_lump)
  const header = {
    id: ticket.id || null,
    version: ticket.version ?? null,
    customer_id: ticket.customer_id || null,
    // M-16: a cleared VIN unlinks — never send a stale vehicle_id.
    vehicle_id: normalizeVin(ticket.vehicle_snapshot?.vin) ? (ticket.vehicle_id || null) : null,
    salesperson_ids: (ticket.salesperson_ids || []).filter(Boolean).length
      ? (ticket.salesperson_ids || []).filter(Boolean)
      : (userId ? [userId] : []),
    status: ticket.status,
    po_number: ticket.po_number || null,
    payment_terms: isWalkInTicket(ticket) ? 'COD' : (ticket.payment_terms || 'COD'),
    customer_notes: ticket.customer_notes || null,
    internal_notes: ticket.internal_notes || null,
    customer_snapshot: ticket.customer_snapshot || null,
    vehicle_snapshot: ticket.vehicle_snapshot || null,
    labor_lump: roundCents(Number(ticket.labor_lump) || 0),
    subtotal: totals.subtotal,
    tax_total: totals.taxTotal,
    total: totals.total,
    quote_id: ticket.quote_id || null,
    idempotency_key: ticket.idempotency_key || null,
    issue_date: ticket.issue_date || null,
    expires_on: ticket.expires_on || null,
    follow_up_on: ticket.follow_up_on || null,
  }
  const linePayloads = []
  ;(lines || []).forEach((line, i) => {
    if (!isMeaningfulLine(line)) return // H-2
    const { invoice_id: _fk, quote_id: _qfk, ...payload } =
      cleanLinePayload(line, null, 'invoice_id', i)
    linePayloads.push({ ...payload, id: line.id || null })
  })
  const staged = kind === 'invoice' && !ticket.id
    ? (options.stagedPayments || []).map((p) => ({
        amount: roundCents(Number(p.amount) || 0),
        payment_date: p.payment_date || null,
        method: p.method || 'Cash',
        reference: (p.reference || '').trim() || null,
        note: (p.note || '').trim() || null,
      }))
    : []
  const data = await sbRpc('rpc_save_ticket', {
    p_key: options.idempotencyKey || uid(),
    p_kind: kind,
    p_ticket: header,
    p_lines: linePayloads,
    p_staged_payments: staged,
    p_today: todayStr(),
  }, async () => {
    const saved = await sbSaveTicket(kind, ticket, lines, userId)
    return { ticket: saved, staged_payments: [], legacy: true }
  })
  return {
    ...data.ticket,
    ...(staged.length && !data.legacy ? { _stagedPaymentsWritten: true } : {}),
  }
}

function localConvertQuoteToInvoice(callerQuote, quoteLines, userId, state, options = {}) {
  // H-19: re-read the stored quote + lines; an edited (version moved)
  // or since-Lost quote conflicts instead of converting stale data.
  const stored = lsRead(LS_QUOTES, []).find((q) => q.id === callerQuote.id)
  if (!stored) throw new Error('Quote not found.')
  const quote = stored
  quoteLines = stored.lines || []
  if (quote.converted_invoice_id) {
    const existing = lsRead(LS_INVOICES, []).find((i) => i.id === quote.converted_invoice_id) || null
    if (existing && options.bill && ['Draft', 'Issued', 'Partially Paid'].includes(existing.status)) return localBillInvoice(existing)
    return existing
  }
  if (callerQuote.version != null && quote.version !== callerQuote.version) {
    throw new VersionConflict('This quote was changed since you opened it — the list has been refreshed. Review the current quote, then convert again.')
  }
  if (quote.status !== 'Open') {
    throw new Error('Only an Open quote can be converted — reopen it first. The list has been refreshed.')
  }
  const totals = computeTotals(quoteLines, state.settings?.tax_rate, quote.labor_lump)
  const localVehicle = localUpsertVehicleFromTicket(quote.customer_id, quote.vehicle_snapshot)
  const localSnapshot = localVehicle
    ? vehicleSnapshotFromFields(
        {
          vin: quote.vehicle_snapshot?.vin || '',
          year: quote.vehicle_snapshot?.year ?? '',
          make: quote.vehicle_snapshot?.make || '',
          model: quote.vehicle_snapshot?.model || '',
          bed_size: quote.vehicle_snapshot?.bed_size || '',
          fleet_unit: quote.vehicle_snapshot?.fleet_unit || '',
          color: quote.vehicle_snapshot?.color || '',
            },
        localVehicle.id
      ) || quote.vehicle_snapshot
    : quote.vehicle_snapshot
  const invoice = {
    id: uid(), number: `INV-${localNextNumber('invoice')}`,
    quote_id: quote.id, customer_id: quote.customer_id || null, vehicle_id: localVehicle?.id || quote.vehicle_id || null,
    // Multi-salesman (Nov 23): the local conversion carries the whole
    // salesperson_ids array from the quote.
    salesperson_ids: (quote.salesperson_ids || []).filter(Boolean).length
      ? (quote.salesperson_ids || []).filter(Boolean)
      : (userId ? [userId] : []),
    created_by: userId,
    // H-16 (Bill, Dec 21): plain Convert makes an OPEN invoice
    // ('Issued'), not a Draft. Derived like new-invoice creation, so a
    // $0 quote converts to Paid; Complete & bill derives Billed (Paid
    // at $0, no billing date — nothing was ever owed).
    status: deriveInvoiceBalance(totals.total, 0, options.bill ? 'Billed' : 'Issued', !!options.bill).status,
    // A converted invoice is a NEW invoice (Nov 25) — no billing date
    // until Complete & bill, which (batch 3) bills in the same step.
    ...(options.bill && totals.total > 0
    ? invoiceBillingDates(quote.payment_terms || 'COD')
    : { issue_date: null, due_date: null }),
    po_number: quote.po_number || null, payment_terms: quote.payment_terms || 'COD',
    customer_notes: quote.customer_notes || null, internal_notes: quote.internal_notes || null,
    customer_snapshot: quote.customer_snapshot || null, vehicle_snapshot: localSnapshot || null,
    labor_lump: roundCents(Number(quote.labor_lump) || 0),
    subtotal: totals.subtotal, tax_total: totals.taxTotal, total: totals.total, balance_due: totals.total,
    version: 1, created_at: new Date().toISOString(),
    lines: meaningfulLines(quoteLines).map((l, i) => ({ ...l, id: uid(), quantity: normalizedQuantity(l), line_total: lineTotal(l), sort_order: i })),
  }
  lsWrite(LS_INVOICES, [invoice, ...lsRead(LS_INVOICES, [])])
  const quotes = lsRead(LS_QUOTES, [])
  const qi = quotes.findIndex((q) => q.id === quote.id)
  if (qi >= 0) { quotes[qi] = { ...quotes[qi], converted_invoice_id: invoice.id, version: (quotes[qi].version || 1) + 1, updated_at: new Date().toISOString() }; lsWrite(LS_QUOTES, quotes) }
  return invoice
}


// --- Void with payments (H-3) -------------------------------------------------
// Voiding a Paid/Partially Paid invoice must never strand the money.
// The paid amount moves to customer credit: one credit per original
// payment, so collected-money surfaces keep counting real-method money
// on the day/method it arrived (the Void invoice's payments themselves
// never count — batch 4 rule — and the unapplied credits replace them
// dollar-for-dollar). A Credit-method payment becomes a credit memo
// instead (it was never new cash; restoring it as unapplied would
// double-count collected). Walk-in invoices have no customer to credit,
// so voiding one with payments is blocked until the payments are
// deleted/refunded or the walk-in is saved as a customer.
function voidCreditRows(invoice, payments, reason, userId) {
  return (payments || [])
    .filter((p) => roundCents(Number(p.amount) || 0) > 0)
    .map((p) => {
      const isCredit = String(p.method || '').trim().toLowerCase() === 'credit'
      return {
        customer_id: invoice.customer_id,
        amount: roundCents(Number(p.amount) || 0),
        amount_used: 0,
        source: isCredit ? 'credit_memo' : 'unapplied',
        reference: `Void ${invoice.number || ''}`.trim(),
        note: `Moved from voided invoice ${invoice.number || ''}${reason ? ` — ${reason}` : ''}`,
        payment_group_id: isCredit ? null : (p.payment_group_id || null),
        payment_date: isCredit ? null : (p.payment_date || todayStr()),
        method: isCredit ? null : (p.method || 'Cash'),
        refunded_amount: 0,
        voided: false,
        created_by: userId || null,
      }
    })
}

function voidPaidTotal(payments) {
  return roundCents((payments || []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0))
}

function assertVoidable(invoice, payments) {
  const paid = voidPaidTotal(payments)
  if (paid > 0 && !invoice.customer_id) {
    throw new Error(`This walk-in invoice has $${paid.toFixed(2)} in payments and no customer record to credit. Save the walk-in as a customer first, or delete/refund the payments, then void.`)
  }
  return paid
}

// Legacy (pre-migration-034) void: credits first, then the status flip.
// Not atomic — that is exactly what rpc_void_invoice fixes — but the
// money is never stranded: if the flip fails, the credits exist and a
// retry would double them, so the error says to check the customer
// profile before retrying. Only reachable in the deploy window.
async function sbVoidInvoiceLegacy(invoice, reason, userId) {
  const { data: current, error: curErr } = await invoicesRead().select('*').eq('id', invoice.id).single()
  if (curErr) throw curErr
  if (current.status === 'Void') return { invoice: current, credits: [], paidMoved: 0 }
  const payments = await sbFetchAll(() => supabase
    .from('invoice_payments').select('*').eq('invoice_id', invoice.id)
    .order('id', { ascending: true }))
  const paid = assertVoidable(current, payments)
  let credits = []
  if (paid > 0) {
    const { data, error } = await supabase.from('customer_credits')
      .insert(voidCreditRows(current, payments, reason, userId)).select()
    if (error) throw error
    credits = data || []
  }
  const { data: updated, error: updErr } = await supabase.from('invoices')
    .update({ status: 'Void', void_reason: reason || null })
    .eq('id', invoice.id).eq('version', invoice.version ?? current.version)
    .select(INVOICE_SAFE_COLUMNS).maybeSingle()
  if (updErr || !updated) {
    throw new Error(paid > 0
      ? 'The customer credit was created but the void did not finish — check the customer profile before retrying so the credit is not doubled.'
      : (updErr?.message || 'Void conflict — reload and try again.'))
  }
  return { invoice: withMaskedInvoiceFields(updated), credits, paidMoved: paid }
}

function localVoidInvoice(invoice, reason, userId) {
  const rows = lsRead(LS_INVOICES, [])
  const idx = rows.findIndex((r) => r.id === invoice.id)
  if (idx < 0) throw new Error('Invoice not found.')
  const current = rows[idx]
  if (current.status === 'Void') return { invoice: current, credits: [], paidMoved: 0 }
  if (invoice.version != null && current.version !== invoice.version) {
    throw new VersionConflict('Void conflict — this invoice changed since you opened it. Reload and try again.')
  }
  const payments = localListPayments(invoice.id)
  const paid = assertVoidable(current, payments)
  const now = new Date().toISOString()
  const credits = voidCreditRows(current, payments, reason, userId)
    .map((c) => withLocalCreditSeq({ ...c, id: uid(), created_at: now }))
  if (credits.length) {
    lsWrite(LS_CUSTOMER_CREDITS, [...lsRead(LS_CUSTOMER_CREDITS, []), ...credits])
  }
  rows[idx] = {
    ...current, status: 'Void', void_reason: reason || null,
    version: (current.version || 1) + 1, updated_at: now,
  }
  lsWrite(LS_INVOICES, rows)
  return { invoice: rows[idx], credits, paidMoved: paid }
}

export const store = {
  configured: supabaseConfigured,

  async load() {
    return supabaseConfigured ? sbLoad() : localLoad()
  },

  async saveCustomer(customer, contacts, addresses) {
    if (!supabaseConfigured) {
      // The old single notes box is gone — notes live in the log now, so
      // never persist a `notes` value on the customer record itself.
      const { notes: _oldNotes, ...customerNoNotes } = customer
      // M-14: local mode has no contacts/addresses tables — embed the
      // primary contact + billing address on the customer so walk-in
      // save-as-customer can match by phone/email like Supabase.
      const primary = (contacts || []).find((c) => c.is_primary) || (contacts || [])[0]
      if (primary) {
        customerNoNotes.contact_name = primary.name || customerNoNotes.contact_name || null
        customerNoNotes.contact_phone = primary.phone || customerNoNotes.contact_phone || null
        customerNoNotes.contact_email = primary.email || customerNoNotes.contact_email || null
      }
      const billing = (addresses || []).find((a) => a.type === 'billing') || (addresses || [])[0]
      if (billing) {
        customerNoNotes.address = [billing.line1, billing.line2].filter(Boolean).join(', ') || customerNoNotes.address || null
        customerNoNotes.city = billing.city || customerNoNotes.city || null
        customerNoNotes.state = billing.state || customerNoNotes.state || null
        customerNoNotes.postal_code = billing.postal_code || customerNoNotes.postal_code || null
      }
      const customers = lsRead(LS_CUSTOMERS, [])
      const now = new Date().toISOString()
      if (customerNoNotes.id) {
        const idx = customers.findIndex((c) => c.id === customerNoNotes.id)
        if (idx >= 0 && customers[idx].version !== customerNoNotes.version) {
          throw new VersionConflict('This customer was changed by someone else. Reload and try again.')
        }
        const saved = { ...customerNoNotes, company: titleCaseName(customerNoNotes.company), customer_type: customerTypeOf(customerNoNotes), version: (customerNoNotes.version || 1) + 1, updated_at: now }
        customers[idx] = saved
        lsWrite(LS_CUSTOMERS, customers)
        return saved
      }
      const saved = { ...customerNoNotes, company: titleCaseName(customerNoNotes.company), customer_type: customerTypeOf(customerNoNotes), id: uid(), version: 1, created_at: now, updated_at: now }
      lsWrite(LS_CUSTOMERS, [saved, ...customers])
      return saved
    }
    return sbSaveCustomer(customer, contacts, addresses)
  },

  async saveVehicle(vehicle) {
    if (!supabaseConfigured) {
      const vehicles = lsRead(LS_VEHICLES, [])
      const now = new Date().toISOString()
      const normalized = normalizeVin(vehicle.vin)
      // M-15: one record per (customer, VIN) — same rule as the DB index.
      if (normalized && vehicles.some((v) => v.id !== vehicle.id &&
          normalizeVin(v.vin) === normalized &&
          (v.customer_id || null) === (vehicle.customer_id || null))) {
        throw new Error('That VIN is already on file for this customer — open the existing vehicle record instead of creating a duplicate.')
      }
      if (vehicle.id) {
        const idx = vehicles.findIndex((v) => v.id === vehicle.id)
        if (idx >= 0 && vehicles[idx].version !== vehicle.version) {
          throw new VersionConflict('This vehicle was changed by someone else. Reload and try again.')
        }
        const saved = { ...vehicle, vin_normalized: normalized, version: (vehicle.version || 1) + 1, updated_at: now }
        vehicles[idx] = saved
        lsWrite(LS_VEHICLES, vehicles)
        return saved
      }
      const saved = { ...vehicle, id: uid(), vin_normalized: normalized, version: 1, created_at: now, updated_at: now }
      lsWrite(LS_VEHICLES, [saved, ...vehicles])
      return saved
    }
    return sbSaveVehicle(vehicle)
  },

  async checkVin(vin, excludeId) {
    if (!supabaseConfigured) {
      const normalized = normalizeVin(vin)
      if (!normalized) return []
      return lsRead(LS_VEHICLES, []).filter(
        (v) => normalizeVin(v.vin) === normalized && v.id !== excludeId
      )
    }
    return sbCheckVin(vin, excludeId)
  },

  async deleteCustomer(id) {
    if (!supabaseConfigured) {
      // M-21 local mirror of the Supabase pre-checks.
      const quotes = lsRead(LS_QUOTES, []).filter((q) => q.customer_id === id).length
      const invoices = lsRead(LS_INVOICES, []).filter((i) => i.customer_id === id).length
      const credits = lsRead(LS_CUSTOMER_CREDITS, []).filter((c) => c.customer_id === id).length
      if (quotes || invoices || credits) {
        const parts = [
          quotes ? `${quotes} quote${quotes === 1 ? '' : 's'}` : '',
          invoices ? `${invoices} invoice${invoices === 1 ? '' : 's'}` : '',
          credits ? `${credits} credit record${credits === 1 ? '' : 's'}` : '',
        ].filter(Boolean).join(', ')
        throw new Error(`This customer cannot be deleted — they have ${parts} on file. Customer history stays; delete is only for records created by mistake with no tickets or credits.`)
      }
      const vehicleIds = new Set(lsRead(LS_VEHICLES, []).filter((v) => v.customer_id === id).map((v) => v.id))
      const linked = [...lsRead(LS_QUOTES, []), ...lsRead(LS_INVOICES, [])]
        .filter((t) => vehicleIds.has(t.vehicle_id)).length
      if (linked) {
        throw new Error(`This customer cannot be deleted — ${linked} ticket${linked === 1 ? '' : 's'} link${linked === 1 ? 's' : ''} to their vehicles. Unlink or delete those tickets first.`)
      }
      lsWrite(LS_CUSTOMERS, lsRead(LS_CUSTOMERS, []).filter((c) => c.id !== id))
      lsWrite(LS_VEHICLES, lsRead(LS_VEHICLES, []).filter((v) => v.customer_id !== id))
      lsWrite(LS_CUSTOMER_NOTES, lsRead(LS_CUSTOMER_NOTES, []).filter((n) => n.customer_id !== id))
      return
    }
    return sbDeleteCustomer(id)
  },

  async deleteVehicle(id) {
    if (!supabaseConfigured) {
      const quotes = lsRead(LS_QUOTES, []).filter((q) => q.vehicle_id === id).length
      const invoices = lsRead(LS_INVOICES, []).filter((i) => i.vehicle_id === id).length
      if (quotes || invoices) {
        const total = quotes + invoices
        throw new Error(`This vehicle cannot be deleted — ${total} ticket${total === 1 ? '' : 's'} (${quotes} quote${quotes === 1 ? '' : 's'}, ${invoices} invoice${invoices === 1 ? '' : 's'}) link${total === 1 ? 's' : ''} to it. The tickets keep their vehicle snapshot either way; delete is only for records created by mistake.`)
      }
      lsWrite(LS_VEHICLES, lsRead(LS_VEHICLES, []).filter((v) => v.id !== id))
      return
    }
    return sbDeleteVehicle(id)
  },

  // --- Customer photos (mini-CRM) ---
  // Local mode has no Storage or photos table: list returns empty and the
  // UI shows the "available when connected" note instead of the uploader.
  async listPhotos(customerId) {
    if (!supabaseConfigured) return []
    return sbListPhotos(customerId)
  },

  async uploadPhoto(customerId, file, caption, userId) {
    if (!supabaseConfigured) throw new Error('Photos are available when connected to the live database.')
    return sbUploadPhoto(customerId, file, caption, userId)
  },

  async deletePhoto(photo) {
    if (!supabaseConfigured) throw new Error('Photos are available when connected to the live database.')
    return sbDeletePhoto(photo)
  },

  // --- Customer notes log (mini-CRM) ---
  // Local mode keeps notes in localStorage, same shape as Supabase rows.
  async listNotes(customerId) {
    if (!supabaseConfigured) return localListNotes(customerId)
    return sbListNotes(customerId)
  },

  async addNote(customerId, body, userId) {
    if (!supabaseConfigured) return localAddNote(customerId, body, userId)
    return sbAddNote(customerId, body, userId)
  },

  async deleteNote(noteId) {
    if (!supabaseConfigured) return localDeleteNote(noteId)
    return sbDeleteNote(noteId)
  },

  // --- Shop chat (dashboard message board) ---
  // Local mode keeps messages in localStorage, same shape as Supabase rows.
  async listMessages(limit = 50) {
    if (!supabaseConfigured) return localListMessages(limit)
    return sbListMessages(limit)
  },

  async postMessage(body, userId) {
    if (!supabaseConfigured) return localPostMessage(body, userId)
    return sbPostMessage(body, userId)
  },

  async deleteMessage(id, userId, isAdmin) {
    if (!supabaseConfigured) return localDeleteMessage(id, userId, isAdmin)
    return sbDeleteMessage(id, userId, isAdmin)
  },

  // --- Shop chat new-message dot ---
  // Latest other-authored message time (null when none). Best-effort:
  // returns null instead of throwing so the dot never breaks the app.
  async latestOtherMessageAt(userId) {
    if (!userId) return null
    try {
      if (!supabaseConfigured) return localLatestOtherMessageAt(userId)
      return await sbLatestOtherMessageAt(userId)
    } catch {
      return null
    }
  },

  // Mark the board seen. Returns true when it stuck, false when it did
  // not (pre-migration 023 included). Never throws.
  async markChatSeen(userId) {
    if (!userId) return false
    if (!supabaseConfigured) return localMarkChatSeen(userId)
    return sbMarkChatSeen()
  },

  // Last-seen time. Supabase mode: null here — the value comes from the
  // user's profiles row in data (sbLoad). Local mode: localStorage map.
  chatSeenAt(userId) {
    if (!userId) return null
    if (!supabaseConfigured) return localChatSeenAt(userId)
    return null
  },

  // --- Product notes log (shared catalog) ---
  async listProductNotes(productId) {
    if (!supabaseConfigured) return localListProductNotes(productId)
    return sbListProductNotes(productId)
  },

  async addProductNote(productId, body, userId) {
    if (!supabaseConfigured) return localAddProductNote(productId, body, userId)
    return sbAddProductNote(productId, body, userId)
  },

  async deleteProductNote(noteId) {
    if (!supabaseConfigured) return localDeleteProductNote(noteId)
    return sbDeleteProductNote(noteId)
  },

  // --- Product photos (shared catalog) ---
  async listProductPhotos(productId) {
    if (!supabaseConfigured) return []
    return sbListProductPhotos(productId)
  },

  async uploadProductPhoto(productId, file, caption, userId) {
    if (!supabaseConfigured) throw new Error('Photos are available when connected to the live database.')
    return sbUploadProductPhoto(productId, file, caption, userId)
  },

  async deleteProductPhoto(photo) {
    if (!supabaseConfigured) throw new Error('Photos are available when connected to the live database.')
    return sbDeleteProductPhoto(photo)
  },

  // --- Invoice payments (Phase 3) ---
  // A deposit is just a payment; an invoice takes as many as the customer
  // makes. Record is any active user; delete is Admin-only.
  async listPayments(invoiceId) {
    if (!supabaseConfigured) return localListPayments(invoiceId)
    return sbListPayments(invoiceId)
  },

  // One query for the Invoices list "Deposit due" pill.
  async listPaymentsForInvoices(invoiceIds) {
    if (!supabaseConfigured) return localListPaymentsForInvoices(invoiceIds)
    return sbListPaymentsForInvoices(invoiceIds)
  },

  // Every payment in the system, newest first — the Admin Payments tab.
  async listAllPayments() {
    if (!supabaseConfigured) return localListAllPayments()
    return sbListAllPayments()
  },

  // Batch 3: money flows run as one RPC transaction with an
  // idempotency key (options.idempotencyKey, held by the component
  // across retries); pre-migration they fall back to the legacy
  // multi-write paths. Local mode mirrors the idempotency registry.
  async recordPayment(invoiceId, fields, userId, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'record_payment',
        JSON.stringify({ invoiceId, fields }),
        () => localRecordPayment(invoiceId, fields, userId))
    }
    return sbRpc('rpc_record_payment', {
      p_key: key,
      p_invoice_id: invoiceId,
      p_amount: roundCents(Number(fields?.amount) || 0),
      p_payment_date: fields.payment_date || todayStr(),
      p_method: fields.method || 'Cash',
      p_reference: (fields.reference || '').trim() || null,
      p_note: (fields.note || '').trim() || null,
      p_allow_overpay: fields.allow_overpay === true,
    }, () => sbRecordPayment(invoiceId, fields, userId))
  },

  async deletePayment(paymentId, isAdmin, options = {}) {
    if (!isAdmin) throw new Error('Only an Admin can delete a payment.')
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'delete_payment',
        JSON.stringify({ paymentId }),
        () => localDeletePayment(paymentId, isAdmin))
    }
    return sbRpc('rpc_delete_payment', {
      p_key: key, p_payment_id: paymentId,
    }, () => sbDeletePayment(paymentId, isAdmin))
  },

  // --- AR extras: allocations + customer credits (Phase 3, Dec 21) ---
  // Receive payment splits one check across a customer's open invoices
  // (payment_group_id); the unapplied remainder becomes a credit.
  // Credits apply to invoices or refund back out. Loaded on demand,
  // never in load(). Pre-migration (028) these throw a friendly
  // not-ready error; counter payment recording above is untouched.
  async receiveCustomerPayment(customerId, fields, allocations, userId, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'receive_payment',
        JSON.stringify({ customerId, fields, allocations }),
        () => localReceiveCustomerPayment(customerId, fields, allocations, userId))
    }
    return sbRpc('rpc_receive_payment', {
      p_key: key,
      p_customer_id: customerId,
      p_amount: roundCents(Number(fields?.amount) || 0),
      p_payment_date: fields.payment_date || todayStr(),
      p_method: fields.method || 'Cash',
      p_reference: (fields.reference || '').trim() || null,
      p_note: (fields.note || '').trim() || null,
      p_allow_overpay: fields.allow_overpay === true,
      p_allocations: (allocations || []).map((a) => ({
        invoice_id: a.invoice_id,
        amount: roundCents(Number(a.amount) || 0),
      })),
    }, () => sbReceiveCustomerPayment(customerId, fields, allocations, userId))
  },

  async listCustomerCredits(customerId) {
    if (!supabaseConfigured) return localListCustomerCredits(customerId)
    return sbListCustomerCredits(customerId)
  },

  // Admin-only in the app (button renders for Admin only).
  async addCreditMemo(customerId, fields, userId) {
    if (!supabaseConfigured) return localAddCreditMemo(customerId, fields, userId)
    return sbAddCreditMemo(customerId, fields, userId)
  },

  // Any active user — applying credit is recording a payment.
  // options.allowOverpay is the explicit overpay confirm (H-1).
  async applyCredit(invoiceId, amount, userId, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'apply_credit',
        JSON.stringify({ invoiceId, amount, allowOverpay: options.allowOverpay === true }),
        () => localApplyCredit(invoiceId, amount, userId, options))
    }
    return sbRpc('rpc_apply_credit', {
      p_key: key,
      p_invoice_id: invoiceId,
      p_amount: roundCents(Number(amount) || 0),
      p_allow_overpay: options.allowOverpay === true,
      p_today: todayStr(),
    }, () => sbApplyCredit(invoiceId, amount, userId, options))
  },

  // Admin-only in the app (and in the RPC).
  async refundCredit(creditId, fields, userId, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'refund_credit',
        JSON.stringify({ creditId, fields }),
        () => localRefundCredit(creditId, fields, userId))
    }
    return sbRpc('rpc_refund_credit', {
      p_key: key,
      p_credit_id: creditId,
      p_amount: roundCents(Number(fields?.amount) || 0),
      p_refund_date: fields.refund_date || todayStr(),
      p_method: fields.method || 'Cash',
      p_reference: (fields.reference || '').trim() || null,
      p_note: (fields.note || '').trim() || null,
    }, () => sbRefundCredit(creditId, fields, userId))
  },

  // Admin-only in the app; refused once any of the credit is used or
  // refunded.
  async voidCredit(creditId) {
    if (!supabaseConfigured) return localVoidCredit(creditId)
    return sbVoidCredit(creditId)
  },

  // All credit refunds (money out), newest first — Payments tab.
  // Fails soft to empty pre-migration. Optional customerId filter.
  async listCreditRefunds(customerId) {
    if (!supabaseConfigured) return localListCreditRefunds(customerId)
    return sbListCreditRefunds(customerId)
  },

  // All customer credits, oldest first — collected-money surfaces
  // (unapplied remainders count as collected when received, C-9).
  // Fails soft to empty pre-migration.
  async listAllCredits() {
    if (!supabaseConfigured) return localListAllCredits()
    return sbListAllCredits()
  },

  // --- Tickets ---
  // options: { idempotencyKey, stagedPayments } — staged payments are
  // written with a NEW invoice in the same transaction (batch 3).
  async saveTicket(kind, ticket, lines, userId, options = {}) {
    if (!supabaseConfigured) {
      return localIdempotent(options.idempotencyKey || uid(), 'save_ticket',
        JSON.stringify({ kind, ticket, lines, staged: options.stagedPayments || [] }),
        () => localSaveTicket(kind, ticket, lines, userId, options))
    }
    return sbSaveTicketRpc(kind, ticket, lines, userId, options)
  },

  async setTicketStatus(kind, ticket, status, userId, extra, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'set_ticket_status',
        JSON.stringify({ kind, id: ticket.id, status, extra: extra || null, version: ticket.version ?? null }),
        () => {
          const lsKey = kind === 'quote' ? LS_QUOTES : LS_INVOICES
          const rows = lsRead(lsKey, [])
          const idx = rows.findIndex((r) => r.id === ticket.id)
          if (idx < 0) throw new Error('Ticket not found.')
          if (ticket.version != null && rows[idx].version !== ticket.version) {
            throw new VersionConflict('Status change conflict — reload and try again.')
          }
          const transitionError = ticketStatusTransitionError(kind, rows[idx].status, status, rows[idx])
          if (transitionError) throw new Error(transitionError)
          const next = { ...rows[idx], status, ...(extra || {}), version: (rows[idx].version || 1) + 1 }
          if (kind === 'invoice' && isWalkInTicket(rows[idx])) next.payment_terms = 'COD'
          // H-3: a plain flip to Void never strands payments.
          if (kind === 'invoice' && status === 'Void') {
            const paid = voidPaidTotal(localListPayments(ticket.id))
            if (paid > 0) {
              throw new Error(`This invoice has $${paid.toFixed(2)} in payments — void it from the Invoices list so the paid amount moves to customer credit instead of being stranded.`)
            }
          }
          // Issuing an invoice bills it out (Nov 23): the billing date is
          // today and the due date runs from today — COD has no due date. The
          // status becomes 'Billed' (Nov 25), not 'Issued'. H-15: payments
          // already on the Draft derive Partially Paid / Paid, with the
          // billing date stamped either way.
          if (kind === 'invoice' && status === 'Billed') {
            const paid = voidPaidTotal(localListPayments(ticket.id))
            const derived = deriveInvoiceBalance(rows[idx].total, paid, 'Billed', true)
            next.status = derived.status
            next.balance_due = derived.balanceDue
            const dates = invoiceDatesOnSave({
              isNew: false,
              currentStatus: rows[idx].status,
              currentIssueDate: rows[idx].issue_date,
              currentDueDate: rows[idx].due_date,
              currentTerms: rows[idx].payment_terms,
              newStatus: derived.status,
              newTerms: next.payment_terms || rows[idx].payment_terms,
            })
            next.issue_date = dates.issue_date
            next.due_date = dates.due_date
          }
          if (kind === 'invoice' && status === 'Paid') next.balance_due = 0
          rows[idx] = next
          lsWrite(lsKey, rows)
          return rows[idx]
        })
    }
    return sbRpc('rpc_set_ticket_status', {
      p_key: key,
      p_kind: kind,
      p_ticket_id: ticket.id,
      p_status: status,
      p_void_reason: extra?.void_reason || null,
      p_expected_version: ticket.version ?? null,
      p_today: todayStr(),
    }, () => sbSetTicketStatus(kind, ticket, status, userId, extra))
  },

  // Complete & bill on an already-Open invoice (Nov 25): re-stamp the
  // billing/due dates, and an unbilled Open invoice becomes Billed — a
  // Partially Paid invoice keeps its status. See sbBillInvoice.
  async billInvoice(invoice, userId, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'bill_invoice',
        JSON.stringify({ id: invoice.id, version: invoice.version ?? null }),
        () => localBillInvoice(invoice))
    }
    return sbRpc('rpc_bill_invoice', {
      p_key: key,
      p_invoice_id: invoice.id,
      p_expected_version: invoice.version ?? null,
      p_today: todayStr(),
    }, () => sbBillInvoice(invoice))
  },

  // Cost of goods on one invoice (End of day, Nov 25) — the ONLY way
  // cost is written. The ticket form never sends it.
  async setInvoiceCost(invoiceId, cost, options = {}) {
    const key = options.idempotencyKey || uid()
    const expectedVersion = options.expectedVersion ?? null
    if (!supabaseConfigured) {
      return localIdempotent(key, 'set_invoice_cost',
        JSON.stringify({ invoiceId, cost, expectedVersion }),
        () => localSetInvoiceCost(invoiceId, cost, expectedVersion))
    }
    return sbRpc('rpc_set_invoice_cost', {
      p_key: key,
      p_invoice_id: invoiceId,
      p_cost: cost == null ? null : roundCents(Number(cost) || 0),
      p_expected_version: expectedVersion,
    }, () => sbSetInvoiceCost(invoiceId, cost, expectedVersion))
  },

  // --- End of day: added invoices that stick all day (Nov 27) ---
  // A manually added invoice persists per day in the DB (migration 026)
  // instead of React state, so it survives refreshes and tab switches
  // until the day is closed out — by the Close day button, or on its
  // own when the tab next loads on a later day. Local mode keeps them
  // in localStorage.
  async listEndOfDayAdded(day) {
    if (!supabaseConfigured) return localListEndOfDayAdded(day)
    return sbListEndOfDayAdded(day)
  },

  async addEndOfDayInvoice(day, invoiceId, userId) {
    if (!supabaseConfigured) return localAddEndOfDayInvoice(day, invoiceId, userId)
    return sbAddEndOfDayInvoice(day, invoiceId, userId)
  },

  async removeEndOfDayInvoice(day, invoiceId) {
    if (!supabaseConfigured) return localRemoveEndOfDayInvoice(day, invoiceId)
    return sbRemoveEndOfDayInvoice(day, invoiceId)
  },

  async getEndOfDayClose(day) {
    if (!supabaseConfigured) return localGetEndOfDayClose(day)
    return sbGetEndOfDayClose(day)
  },

  async listEndOfDayCloses() {
    if (!supabaseConfigured) return localListEndOfDayCloses()
    return sbListEndOfDayCloses()
  },

  async closeEndOfDay(day, userId) {
    if (!supabaseConfigured) return localCloseEndOfDay(day, userId)
    return sbCloseEndOfDay(day, userId)
  },

  async reopenEndOfDay(day) {
    if (!supabaseConfigured) return localReopenEndOfDay(day)
    return sbReopenEndOfDay(day)
  },

  // Close out every past day left open — returns the days it closed.
  // Best-effort: returns [] pre-migration (026 not run yet) instead of
  // throwing, so the tab load never breaks on it.
  async autoClosePastDays(today) {
    if (!supabaseConfigured) return localAutoClosePastDays(today)
    return sbAutoClosePastDays(today)
  },

  // options: { idempotencyKey, bill } — bill:true is Complete & bill:
  // convert + bill in one transaction (batch 3).
  async convertQuoteToInvoice(quote, quoteLines, userId, state, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'convert_quote',
        JSON.stringify({ quoteId: quote.id, bill: options.bill === true, v: quote.version ?? null }),
        () => localConvertQuoteToInvoice(quote, quoteLines, userId, state, options))
    }
    return sbRpc('rpc_convert_quote', {
      p_key: key,
      p_quote_id: quote.id,
      p_bill: options.bill === true,
      p_tax_rate: state?.settings?.tax_rate ?? 0.0774,
      p_today: todayStr(),
      // H-19 (migration 034): the version the user was looking at. The
      // RPC conflicts if the quote was edited since; pre-034 PostgREST
      // has no such signature and falls back to the re-reading legacy
      // path below.
      p_expected_version: quote.version ?? null,
    }, async () => {
      const invoice = await sbConvertQuoteToInvoice(quote, quoteLines, userId, state)
      if (!options.bill) return invoice
      try {
        return await sbSetTicketStatus('invoice', invoice, 'Billed', userId)
      } catch (err) {
        err.invoice = invoice
        err.convertedOnly = true
        throw err
      }
    })
  },

  async saveWalkInAsCustomer(kind, ticket, customerType, userId) {
    if (!supabaseConfigured) return localSaveWalkInAsCustomer(kind, ticket, customerType)
    return sbSaveWalkInAsCustomer(kind, ticket, customerType, userId)
  },

  // Void an invoice (H-3): Admin-only. Paid money moves to customer
  // credit in the same transaction (rpc_void_invoice, migration 034);
  // a walk-in with payments and no customer record is blocked. Returns
  // { invoice, credits, paidMoved }.
  async voidInvoice(invoice, reason, userId, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'void_invoice',
        JSON.stringify({ id: invoice.id, v: invoice.version ?? null, reason: reason || null }),
        () => localVoidInvoice(invoice, reason, userId))
    }
    return sbRpc('rpc_void_invoice', {
      p_key: key,
      p_invoice_id: invoice.id,
      p_void_reason: reason || null,
      p_expected_version: invoice.version ?? null,
    }, () => sbVoidInvoiceLegacy(invoice, reason, userId))
  },

  async deleteTicket(kind, id, isAdmin) {
    if (!isAdmin) throw new Error('Only an Admin can delete a ticket.')
    if (!supabaseConfigured) {
      const quotes = lsRead(LS_QUOTES, [])
      const invoices = lsRead(LS_INVOICES, [])
      if (kind === 'quote') {
        const quote = quotes.find((q) => q.id === id)
        if (!quote) throw new Error('Quote not found.')
        // M-11: a converted quote is the invoice's origin record.
        if (quote.converted_invoice_id || invoices.some((i) => i.quote_id === id)) {
          throw new Error('This quote was converted to an invoice and cannot be deleted — delete the invoice first if both were created by mistake.')
        }
        lsWrite(LS_QUOTES, quotes.filter((r) => r.id !== id))
        return
      }
      if (!invoices.some((i) => i.id === id)) throw new Error('Invoice not found.')
      lsWrite(LS_INVOICES, invoices.filter((r) => r.id !== id))
      // H-3: mirror the Supabase ON DELETE CASCADE — payments and End
      // of Day added rows go with the invoice, never orphaned.
      lsWrite(LS_INVOICE_PAYMENTS, lsRead(LS_INVOICE_PAYMENTS, []).filter((p) => p.invoice_id !== id))
      lsWrite(LS_EOD_ADDED, lsRead(LS_EOD_ADDED, []).filter((r) => r.invoice_id !== id))
      // M-11: unlink the source quote so it is visible again instead
      // of hidden forever behind a dangling converted_invoice_id.
      lsWrite(LS_QUOTES, quotes.map((q) => (
        q.converted_invoice_id === id ? { ...q, converted_invoice_id: null } : q
      )))
      return
    }
    if (kind === 'quote') {
      const { data: quote, error: quoteErr } = await supabase
        .from('quotes').select('id, converted_invoice_id').eq('id', id).single()
      if (quoteErr || !quote) throw new Error('Quote not found.')
      const linkedInvoices = await sbCount('invoices', 'quote_id', id)
      if (quote.converted_invoice_id || linkedInvoices) {
        throw new Error('This quote was converted to an invoice and cannot be deleted — delete the invoice first if both were created by mistake.')
      }
    } else {
      // M-11: unlink the source quote first (migration 035 also adds
      // ON DELETE SET NULL as the atomic backstop).
      const { error: unlinkErr } = await supabase.from('quotes')
        .update({ converted_invoice_id: null }).eq('converted_invoice_id', id)
      if (unlinkErr) throw unlinkErr
    }
    const { error } = await supabase.from(ticketTable(kind)).delete().eq('id', id)
    if (error) throw error
  },

  // Admin-only manual invoice renumber. Renames ONE invoice and nothing
  // else: no other invoice's number changes, the auto-number sequence is
  // not touched (the next new invoice still gets the next sequence
  // number), and the old number is kept in previous_numbers so the
  // invoice is still found by searching it. The audit trigger logs the
  // UPDATE (old number -> new number) in audit_log automatically.
  // Returns the updated invoice row. Not a ticket edit — totals, status,
  // dates, lines, and snapshots are untouched.
  async renameInvoice(id, newNumber, isAdmin) {
    if (!isAdmin) throw new Error('Only an Admin can change an invoice number.')
    const target = normalizeInvoiceNumber(newNumber)
    if (!supabaseConfigured) return localRenameInvoice(id, target)
    const { data: current, error: curErr } = await supabase
      .from('invoices').select('id, number, previous_numbers').eq('id', id).single()
    if (curErr || !current) throw new Error('Invoice not found.')
    if (current.number === target) {
      // H-13: always return the full current row (version included) so
      // the open form can adopt it.
      const { data: full } = await invoicesRead().select('*').eq('id', id).single()
      return full || current
    }
    const { data: clash } = await supabase
      .from('invoices').select('id').eq('number', target).neq('id', id).limit(1)
    if (clash?.length) throw new Error(`${target} is already used by another invoice.`)
    // M-12: another invoice's previous number stays reserved.
    const { data: prevClash } = await supabase
      .from('invoices').select('id').contains('previous_numbers', [target]).neq('id', id).limit(1)
    if (prevClash?.length) {
      throw new Error(`${target} was a previous number of another invoice — it stays reserved for searching that invoice. Pick a different number.`)
    }
    const { error } = await supabase.rpc('admin_renumber_invoice', { p_invoice_id: id, p_new_number: target })
    if (error) throw error
    const { data: updated, error: updErr } = await invoicesRead().select('*').eq('id', id).single()
    if (updErr || !updated) throw updErr || new Error('Renumber succeeded but the invoice could not be reloaded.')
    return updated
  },

  async saveProduct(product, isAdmin, userId) {
    if (!supabaseConfigured) {
      // Local mode: cost lives on the product object (same shape as the
      // merged Supabase rows). Anyone may save; delete stays Admin-only.
      const rows = lsRead(LS_PRODUCTS, [])
      if (product.id) {
        const idx = rows.findIndex((r) => r.id === product.id)
        if (idx >= 0) rows[idx] = { ...rows[idx], ...product, cost: roundCents(Number(product.cost) || 0), version: (rows[idx].version || 1) + 1 }
      } else {
        rows.push({ ...product, id: uid(), version: 1, cost: roundCents(Number(product.cost) || 0), active: product.active !== false })
      }
      lsWrite(LS_PRODUCTS, rows)
      return rows.find((r) => r.id === product.id) || rows[rows.length - 1]
    }
    return sbSaveProduct(product, isAdmin, userId)
  },

  async deleteProduct(id, isAdmin) {
    // Delete is open to any active user (Nov 19 — Bill's correction).
    // The button lives only in the edit form's danger zone, never on a
    // list row; the two-step confirm in the form is the safety check.
    // RLS enforces the same rule in the database.
    if (!supabaseConfigured) {
      lsWrite(LS_PRODUCTS, lsRead(LS_PRODUCTS, []).filter((r) => r.id !== id))
      return
    }
    const { error } = await supabase.from('products').delete().eq('id', id)
    if (error) throw error
  },

  // QuickBooks CSV import: inserts only the rows the Admin selected in the
  // preview. Duplicate detection happens in the preview, not here.
  // Per-row results (bug hunt M-28), like the vendor/open-balance
  // imports: one bad row never sinks the file, a contact/address
  // failure rolls that customer back instead of importing it
  // "successfully" without them, and the preview reports every row —
  // so a mid-file failure + retry is visible, not a duplicate trap.
  async importCustomers(rows) {
    if (!supabaseConfigured) {
      const customers = lsRead(LS_CUSTOMERS, [])
      const now = new Date().toISOString()
      const results = []
      for (const r of rows || []) {
        if (!String(r.Company || '').trim()) {
          results.push({ ok: false, company: r.Company || '', error: 'Missing company name.' })
          continue
        }
        const created = {
          id: uid(), company: r.Company, customer_type: 'Retail', tax_exempt: /^(y|yes|true|1)$/i.test(r['Tax Exempt'] || ''),
          payment_terms: r.Terms || 'COD', po_requirements: '',
          contact_name: r.Contact || r.Company, contact_phone: r.Phone || null, contact_email: r.Email || null,
          version: 1, created_at: now, updated_at: now,
        }
        customers.unshift(created)
        results.push({ ok: true, company: r.Company, customer: created })
      }
      lsWrite(LS_CUSTOMERS, customers)
      return results
    }
    const results = []
    for (const r of rows || []) {
      let customerId = null
      try {
        const { data, error } = await supabase
          .from('customers')
          .insert({
            company: r.Company,
            customer_type: 'Retail',
            tax_exempt: /^(y|yes|true|1)$/i.test(r['Tax Exempt'] || ''),
            payment_terms: r.Terms || 'COD',
          })
          .select()
          .single()
        if (error) throw error
        customerId = data.id
        if (r.Contact || r.Phone || r.Email) {
          const { error: contactErr } = await supabase.from('contacts').insert({
            customer_id: data.id, name: r.Contact || r.Company,
            phone: r.Phone || null, email: r.Email || null, is_primary: true,
          })
          if (contactErr) throw contactErr
        }
        if (r['Billing Address'] || r['Billing City']) {
          const { error: addrErr } = await supabase.from('customer_addresses').insert({
            customer_id: data.id, address_type: 'billing',
            line1: r['Billing Address'] || null, city: r['Billing City'] || null,
            state: r['Billing State'] || null, zip: r['Billing ZIP'] || null, is_primary: true,
          })
          if (addrErr) throw addrErr
        }
        results.push({ ok: true, company: r.Company, customer: data })
      } catch (err) {
        // Roll the partial customer back (children cascade) so a
        // retry after fixing the file doesn't duplicate it.
        let rollbackNote = ''
        if (customerId) {
          const { error: delErr } = await supabase.from('customers').delete().eq('id', customerId)
          if (delErr) rollbackNote = ` Rollback also failed (${delErr.message}) — check for a partial ${r.Company} record before retrying.`
        }
        results.push({ ok: false, company: r.Company || '', error: (err.message || 'Could not import customer.') + rollbackNote })
      }
    }
    return results
  },

  // QuickBooks vendor import (Payables tab, Admin-only): writes through
  // the normal saveVendor path; per-row results, never all-or-nothing.
  async importVendors(vendors) {
    if (!supabaseConfigured) return localImportVendors(vendors)
    return sbImportVendors(vendors)
  },

  // QuickBooks open-balance import (Import tab, Admin-only): creates
  // each open invoice whole with its QuickBooks number; per-row results
  // with duplicate numbers skipped, so re-running a file is safe.
  async importOpenInvoices(rows, userId) {
    if (!supabaseConfigured) return localImportOpenInvoices(rows, userId)
    return sbImportOpenInvoices(rows, userId)
  },

  // --- Accounts payable (Phase 3, Dec 21) ---
  // Admin-only: the tab is Admin-gated and RLS requires is_admin().
  // Loaded on demand by the Payables tab, never in load().
  async listVendors() {
    if (!supabaseConfigured) return localListVendors()
    return sbListVendors()
  },

  async saveVendor(vendor) {
    if (!supabaseConfigured) return localSaveVendor(vendor)
    return sbSaveVendor(vendor)
  },

  // Refused when the vendor has any bills — deactivate instead.
  async deleteVendor(id) {
    if (!supabaseConfigured) return localDeleteVendor(id)
    return sbDeleteVendor(id)
  },

  async listBills() {
    if (!supabaseConfigured) return localListBills()
    return sbListBills()
  },

  async saveBill(bill, userId, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'save_bill',
        JSON.stringify({ bill }),
        () => localSaveBill(bill, userId))
    }
    return sbRpc('rpc_save_bill', {
      p_key: key,
      p_bill: { id: bill.id || null, version: bill.version ?? null, ...billFields(bill) },
    }, () => sbSaveBill(bill, userId))
  },

  async voidBill(bill, userId) {
    if (!supabaseConfigured) return localVoidBill(bill, userId)
    return sbVoidBill(bill, userId)
  },

  // Refused when the bill has any payments — void instead.
  async deleteBill(id, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'delete_bill',
        JSON.stringify({ id }),
        () => localDeleteBill(id))
    }
    await sbRpc('rpc_delete_bill', {
      p_key: key, p_bill_id: id,
    }, () => sbDeleteBill(id))
  },

  async listBillPayments(billId) {
    if (!supabaseConfigured) return localListBillPayments(billId)
    return sbListBillPayments(billId)
  },

  async listAllBillPayments() {
    if (!supabaseConfigured) return localListAllBillPayments()
    return sbListAllBillPayments()
  },

  async recordBillPayment(billId, payment, userId, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'record_bill_payment',
        JSON.stringify({ billId, payment }),
        () => localRecordBillPayment(billId, payment, userId))
    }
    return sbRpc('rpc_record_bill_payment', {
      p_key: key,
      p_bill_id: billId,
      p_amount: roundCents(Number(payment?.amount) || 0),
      p_payment_date: payment.payment_date || todayStr(),
      p_method: payment.method || 'Check',
      p_reference: (payment.reference || '').trim() || null,
      p_note: (payment.note || '').trim() || null,
    }, () => sbRecordBillPayment(billId, payment, userId))
  },

  async deleteBillPayment(paymentId, billId, options = {}) {
    const key = options.idempotencyKey || uid()
    if (!supabaseConfigured) {
      return localIdempotent(key, 'delete_bill_payment',
        JSON.stringify({ paymentId, billId }),
        () => localDeleteBillPayment(paymentId, billId))
    }
    return sbRpc('rpc_delete_bill_payment', {
      p_key: key, p_payment_id: paymentId,
    }, () => sbDeleteBillPayment(paymentId, billId))
  },
}
