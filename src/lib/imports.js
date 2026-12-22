// QuickBooks imports (Phase 3 completion, Dec 21) — pure helpers for the
// vendor import (Payables tab) and the open-balance import (Import tab).
// Both accept the app's own template headers AND the column names
// QuickBooks Online actually exports, so Bill's wife can export from QBO
// and upload without renaming columns in a spreadsheet first. Pure
// functions only — the store layer (Supabase + local) and the components
// share this validation/matching math so it can never drift.
import { roundCents, termsDays } from './tickets.js'
import { normalizePhone } from './csv.js'

// --- Header mapping --------------------------------------------------------
// Headers are matched ignoring case, spaces, and punctuation, so
// "Invoice No.", "Invoice No", and "invoice_no" are the same column.
export function normalizeHeader(header) {
  return String(header || '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

// aliases: { canonicalField: [header names...] } — first present column
// wins. Returns { field: trimmed string value } for every field.
export function mapImportRow(row, aliases) {
  const byNormalized = {}
  for (const [key, value] of Object.entries(row || {})) {
    const n = normalizeHeader(key)
    if (n && !(n in byNormalized)) byNormalized[n] = value
  }
  const out = {}
  for (const [field, names] of Object.entries(aliases)) {
    out[field] = ''
    for (const name of names) {
      const v = byNormalized[normalizeHeader(name)]
      if (v != null && String(v).trim() !== '') {
        out[field] = String(v).trim()
        break
      }
    }
  }
  return out
}

// Does the file carry a column for this field at all (even if every cell
// is blank)? Used for Open Balance: no column = everything is still owed;
// a blank cell in a present column = bad row, not a guess.
export function importHasColumn(rows, aliases, field) {
  const wanted = new Set((aliases[field] || []).map(normalizeHeader))
  return (rows || []).some((row) =>
    Object.keys(row || {}).some((k) => wanted.has(normalizeHeader(k)))
  )
}

// Strict single-field resolution (bug hunt H-23): the FIRST alias column
// present in the row wins outright — a blank cell in it does NOT fall
// through to a later alias. QuickBooks AR Aging exports carry Amount /
// Open Balance / Balance (running total); with mapImportRow's
// first-non-blank rule, a blank Open Balance silently imported the
// running Balance as the open balance. Returns { present, value }.
export function mapImportFieldStrict(row, aliases, field) {
  const byNormalized = {}
  for (const [key, value] of Object.entries(row || {})) {
    const n = normalizeHeader(key)
    if (n && !(n in byNormalized)) byNormalized[n] = value
  }
  for (const name of aliases[field] || []) {
    const n = normalizeHeader(name)
    if (n in byNormalized) {
      return { present: true, value: String(byNormalized[n] ?? '').trim() }
    }
  }
  return { present: false, value: '' }
}

// --- Cell parsing ----------------------------------------------------------
// Money as QuickBooks/Excel write it: $1,234.56, (1,234.56) for negative,
// 1234.5, -42. Returns null when the cell is not a number at all.
export function parseImportAmount(value) {
  let s = String(value ?? '').trim()
  if (!s) return null
  let negative = false
  if (/^\(.*\)$/.test(s)) {
    negative = true
    s = s.slice(1, -1)
  }
  s = s.replace(/[$,\s]/g, '')
  if (s.startsWith('-')) {
    negative = true
    s = s.slice(1)
  } else if (s.startsWith('+')) {
    s = s.slice(1)
  }
  // "5." is five dollars (L-10) — Excel writes it, QuickBooks accepts
  // it; only a bare "." or non-numeric text is a bad amount.
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(s)) return null
  const n = roundCents(Number(s))
  return negative ? -n : n
}

// Dates as QBO/Excel write them: 2026-12-21, 12/21/2026, 12-21-26,
// 12/21/26, or an Excel serial number. Returns YYYY-MM-DD or null.
export function parseImportDate(value) {
  const s = String(value ?? '').trim()
  if (!s) return null
  const iso = (y, m, d) => {
    const dt = new Date(Date.UTC(y, m - 1, d))
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
    return dt.toISOString().slice(0, 10)
  }
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]))
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/)
  if (m) {
    let year = Number(m[3])
    if (year < 100) year += year < 70 ? 2000 : 1900
    return iso(year, Number(m[1]), Number(m[2]))
  }
  // Excel serial (days since 1899-12-30). Only in a plausible range so a
  // stray amount in a date column is a bad row, not a year-1900 invoice.
  if (/^\d+(\.\d+)?$/.test(s)) {
    const serial = Number(s)
    if (serial >= 30000 && serial <= 80000) {
      const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000)
      return dt.toISOString().slice(0, 10)
    }
  }
  return null
}

export function parseYesNo(value) {
  return /^(y|yes|true|1)$/i.test(String(value ?? '').trim())
}

// Terms canonicalized to the app's options where recognizable; anything
// else is kept as written (termsDays() still parses "Net 45" out of it).
// Blank stays blank — the caller decides the default.
export function normalizeTerms(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  const t = raw.toLowerCase()
  if (t === 'cod' || t === 'c.o.d.' || t === 'cash on delivery') return 'COD'
  if (/due (on|upon) receipt/.test(t)) return 'Due on receipt'
  const net = t.match(/net\s*(\d+)/)
  if (net) return `Net ${Number(net[1])}`
  if (/^\d+$/.test(t)) return `Net ${Number(t)}`
  return raw
}

const nameKey = (v) => String(v || '').trim().toLowerCase()

// --- Vendor import ---------------------------------------------------------
export const VENDOR_TEMPLATE_HEADERS = [
  'Company', 'Contact', 'Phone', 'Email', 'Address', 'City', 'State',
  'ZIP', 'Terms', 'Tax ID', '1099',
]

export const VENDOR_HEADER_ALIASES = {
  company: ['Company', 'Vendor', 'Vendor Name', 'Display Name', 'Vendor Display Name', 'Name'],
  contact_name: ['Contact', 'Contact Name', 'Primary Contact', 'Vendor Contact'],
  phone: ['Phone', 'Phone Number', 'Telephone', 'Mobile', 'Work Phone'],
  email: ['Email', 'Email Address', 'E-mail'],
  street: ['Address', 'Street', 'Street Address', 'Billing Address', 'Vendor Address', 'Address Line 1'],
  city: ['City', 'Billing City'],
  state: ['State', 'Billing State', 'Province'],
  zip: ['ZIP', 'Zip Code', 'Postal Code', 'Postal', 'Billing ZIP'],
  payment_terms: ['Terms', 'Payment Terms', 'Vendor Terms'],
  tax_id: ['Tax ID', 'Tax Id', 'EIN', 'TIN', 'Vendor Tax ID', 'SSN/EIN', 'Taxpayer ID'],
  is_1099: ['1099', 'Is 1099', '1099 Vendor', 'Track 1099', 'Eligible for 1099', '1099 Tracking'],
}

// QuickBooks Online's vendor export sometimes carries the whole
// billing address in one cell ("123 Main St, St. Ann, MO 63074", or
// newline-separated) with no separate City/State/ZIP columns (L-10).
// Split it when the parts are recognizable; anything unrecognized
// stays whole in Street rather than guessing wrong.
export function splitCombinedAddress(street) {
  const raw = String(street || '').trim()
  if (!raw) return { street: '', city: '', state: '', zip: '' }
  const parts = raw.split(/[\n,]+/).map((p) => p.trim()).filter(Boolean)
  if (parts.length >= 3) {
    const last = parts[parts.length - 1]
    const m = last.match(/^([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/)
    if (m) {
      return {
        street: parts.slice(0, -2).join(', '),
        city: parts[parts.length - 2],
        state: m[1].toUpperCase(),
        zip: m[2],
      }
    }
    const zipOnly = last.match(/^(\d{5}(?:-\d{4})?)$/)
    const stateOnly = parts[parts.length - 2].match(/^([A-Za-z]{2})$/)
    if (zipOnly && stateOnly && parts.length >= 4) {
      return {
        street: parts.slice(0, -3).join(', '),
        city: parts[parts.length - 3],
        state: stateOnly[1].toUpperCase(),
        zip: zipOnly[1],
      }
    }
  }
  return { street: raw, city: '', state: '', zip: '' }
}

// One CSV row -> a vendor ready for store.saveVendor, or { error }.
export function normalizeVendorRow(row) {
  const f = mapImportRow(row, VENDOR_HEADER_ALIASES)
  if (!f.company) return { error: 'Missing vendor/company name' }
  // Only split when the file gave no separate city/state/zip.
  const addr = (!f.city && !f.state && !f.zip)
    ? splitCombinedAddress(f.street)
    : { street: f.street, city: f.city, state: f.state, zip: f.zip }
  return {
    vendor: {
      company: f.company,
      contact_name: f.contact_name || null,
      phone: f.phone || null,
      email: f.email || null,
      street: addr.street || null,
      city: addr.city || null,
      state: addr.state || null,
      zip: addr.zip || null,
      payment_terms: normalizeTerms(f.payment_terms) || 'Net 30',
      tax_id: f.tax_id || null,
      is_1099: parseYesNo(f.is_1099),
      active: true,
    },
  }
}

// Duplicate = same company name (case-insensitive) as an existing vendor,
// active or inactive — re-importing the same file imports nothing twice.
// `earlierInFile` catches the same vendor listed twice in one file.
export function vendorDuplicateReason(vendor, existingVendors, earlierInFile = []) {
  const key = nameKey(vendor?.company)
  if (!key) return ''
  if ((existingVendors || []).some((v) => nameKey(v.company || v.name) === key)) {
    return 'Same vendor already exists'
  }
  if ((earlierInFile || []).some((v) => nameKey(v?.company) === key)) {
    return 'Listed twice in this file'
  }
  return ''
}

// --- Open-balance import ---------------------------------------------------
export const OPEN_BALANCE_TEMPLATE_HEADERS = [
  'Customer', 'Invoice No', 'Date', 'Due Date', 'Terms', 'Amount',
  'Open Balance', 'Memo',
]

export const OPEN_BALANCE_HEADER_ALIASES = {
  customer: ['Customer', 'Customer Name', 'Display Name', 'Client', 'Name'],
  number: ['Invoice No', 'Invoice No.', 'Invoice Number', 'Invoice #', 'Invoice', 'Num', 'No.', 'Doc No', 'Document Number', 'Transaction Number'],
  date: ['Date', 'Invoice Date', 'Transaction Date'],
  due_date: ['Due Date'],
  payment_terms: ['Terms', 'Payment Terms'],
  amount: ['Amount', 'Total', 'Invoice Amount', 'Original Amount', 'Total Amount'],
  balance: ['Open Balance', 'Balance Due', 'Amount Due', 'Open Amount', 'Remaining Balance', 'Balance'],
  memo: ['Memo', 'Description', 'Notes', 'Message'],
  type: ['Transaction Type', 'Type'],
}

// One CSV row -> a normalized open invoice, or { skip } for rows that are
// not invoices at all (QBO aging exports mix in payments, credit memos,
// and subtotal lines — those are excluded, not errors), or { error } for
// a bad invoice row. `balanceColumnPresent` false = the file has no Open
// Balance column, so the full amount is still owed.
export function normalizeOpenInvoiceRow(row, { balanceColumnPresent = true } = {}) {
  const f = mapImportRow(row, OPEN_BALANCE_HEADER_ALIASES)
  if (f.type && !/invoice/i.test(f.type)) {
    return { skip: `Not an invoice (${f.type})` }
  }
  if (!f.customer && !f.number) return { skip: 'Blank / subtotal row' }
  // QBO subtotal lines read "Total" or "Total for <customer>" and
  // carry no invoice number. A real company named "Total Trucking
  // LLC" WITH an invoice number is a customer, not a subtotal (L-10).
  if (!f.number && /^total(\s+for\b.*)?$/i.test(f.customer.trim())) {
    return { skip: 'Subtotal row' }
  }
  if (!f.customer) return { error: 'Missing customer name' }
  if (!f.number) return { error: 'Missing invoice number' }
  const date = parseImportDate(f.date)
  if (!date) return { error: `Bad invoice date "${f.date || ''}"` }
  const amount = parseImportAmount(f.amount)
  if (amount == null) return { error: `Bad amount "${f.amount || ''}"` }
  if (!(amount > 0)) return { error: 'Amount must be greater than $0' }
  let balance
  if (!balanceColumnPresent) {
    balance = amount
  } else {
    // H-23: strict — a present-but-blank Open Balance is a bad row,
    // never the running "Balance" column further down the alias list.
    const strict = mapImportFieldStrict(row, OPEN_BALANCE_HEADER_ALIASES, 'balance')
    balance = parseImportAmount(strict.value)
    if (balance == null) {
      return {
        error: strict.value
          ? `Bad open balance "${strict.value}"`
          : 'Open Balance is blank — fill it in, or remove the Open Balance column if the full amount is owed',
      }
    }
  }
  if (!(balance > 0)) return { error: 'Open balance must be greater than $0 (already paid invoices are not imported)' }
  if (balance > amount) return { error: 'Open balance is more than the invoice amount' }
  const dueDate = f.due_date ? parseImportDate(f.due_date) : null
  if (f.due_date && !dueDate) return { error: `Bad due date "${f.due_date}"` }
  return {
    invoice: {
      customerName: f.customer,
      // Stored exactly as QuickBooks has it ("1042" stays "1042") — that
      // is the number the customer references. The INV- sequence skips
      // taken numbers, so it can never collide with a later invoice.
      number: f.number,
      date,
      dueDate,
      payment_terms: normalizeTerms(f.payment_terms),
      amount,
      balance,
      memo: f.memo || '',
    },
  }
}

// Customer match: company name first, then a contact's name (QBO files
// sometimes carry the person, not the company) — both case-insensitive
// exact matches, never fuzzy. A wrong match puts a receivable on the
// wrong customer; an unmatched row is a visible choice in the preview.
//
// Bug hunt H-22: when the name matches MORE THAN ONE customer (duplicate
// companies, or the same contact name on two companies) the match is
// ambiguous — never silently pick the first. Returns
// { customer, candidates }: exactly one of customer (single match) or
// candidates (2+, preview forces an explicit pick) or neither (no match).
export function matchImportCustomer(customerName, customers, contacts) {
  const key = nameKey(customerName)
  if (!key) return { customer: null, candidates: [] }
  const byCompany = (customers || []).filter((c) => nameKey(c.company) === key)
  if (byCompany.length === 1) return { customer: byCompany[0], candidates: [] }
  if (byCompany.length > 1) return { customer: null, candidates: byCompany }
  const contactCustomerIds = [...new Set(
    (contacts || []).filter((c) => nameKey(c.name) === key).map((c) => c.customer_id)
  )]
  const byContact = contactCustomerIds
    .map((id) => (customers || []).find((c) => c.id === id))
    .filter(Boolean)
  if (byContact.length === 1) return { customer: byContact[0], candidates: [] }
  if (byContact.length > 1) return { customer: null, candidates: byContact }
  return { customer: null, candidates: [] }
}

// A number is taken if any invoice carries it now OR carried it before
// (previous_numbers) — that is what makes re-importing the same file
// safe. Case-insensitive: "inv-1042" and "INV-1042" are one number.
export function invoiceNumberTaken(number, invoices) {
  const key = nameKey(number)
  if (!key) return false
  return (invoices || []).some(
    (inv) =>
      nameKey(inv.number) === key ||
      (inv.previous_numbers || []).some((n) => nameKey(n) === key)
  )
}

// The accounting shape of an imported invoice: Billed when nothing has
// been paid yet; Partially Paid with one prior-payments row when part of
// it was already collected in QuickBooks. Terms: the row's, else the
// customer's profile terms, else Net 30. Due date: the file's, else
// invoice date + terms (COD has no due date).
export function deriveImportedInvoice(invoice, customer) {
  const amount = roundCents(Number(invoice.amount) || 0)
  const balance = roundCents(Number(invoice.balance) || 0)
  const paidAlready = roundCents(amount - balance)
  const payment_terms =
    normalizeTerms(invoice.payment_terms) ||
    normalizeTerms(customer?.payment_terms) ||
    'Net 30'
  let due_date = invoice.dueDate || null
  if (!due_date && payment_terms !== 'COD') {
    const [y, m, day] = String(invoice.date).split('-').map(Number)
    due_date = new Date(Date.UTC(y, m - 1, day + termsDays(payment_terms))).toISOString().slice(0, 10)
  }
  // COD never carries a due date (L-10) — an explicit Due Date cell on
  // a COD row used to survive and age the invoice past-due, against
  // the shop rule that COD is due at the counter.
  if (payment_terms === 'COD') due_date = null
  return {
    status: paidAlready > 0 ? 'Partially Paid' : 'Billed',
    paidAlready,
    payment_terms,
    issue_date: invoice.date,
    due_date,
  }
}

// --- Customer import -------------------------------------------------------
// Duplicate check for the QuickBooks customer CSV preview (template
// headers Company / Phone / Email). Same company, same phone, or same
// email as an existing customer/contact is flagged — and so is a repeat
// of an EARLIER row in the same file (bug hunt H-21: two identical
// Company rows both showed "OK" and both imported, splitting
// receivables and feeding the H-22 ambiguity). Flagged rows are
// unchecked by default, never imported silently; re-checking one is
// the Admin's explicit choice, same as an existing-record duplicate.
export function customerImportDuplicateReason(row, existingCustomers, existingContacts, earlierRows = []) {
  const company = nameKey(row?.Company)
  if (!company) return 'Missing company name'
  if ((existingCustomers || []).some((c) => nameKey(c.company) === company)) {
    return 'Same company already exists'
  }
  const phone = normalizePhone(row?.Phone || '')
  const email = nameKey(row?.Email)
  const phoneOnFile = phone.length >= 7 &&
    (existingContacts || []).some((c) => normalizePhone(c.phone || '') === phone)
  if (phoneOnFile) return 'Same phone already on file'
  if (email && (existingContacts || []).some((c) => nameKey(c.email) === email)) {
    return 'Same email already on file'
  }
  for (const earlier of earlierRows || []) {
    if (nameKey(earlier?.Company) === company) return 'Listed twice in this file (same company)'
    if (phone.length >= 7 && normalizePhone(earlier?.Phone || '') === phone) {
      return 'Listed twice in this file (same phone)'
    }
    if (email && nameKey(earlier?.Email) === email) return 'Listed twice in this file (same email)'
  }
  return ''
}
