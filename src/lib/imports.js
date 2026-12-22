// QuickBooks imports (Phase 3 completion, Dec 21) — pure helpers for the
// vendor import (Payables tab) and the open-balance import (Import tab).
// Both accept the app's own template headers AND the column names
// QuickBooks Online actually exports, so Bill's wife can export from QBO
// and upload without renaming columns in a spreadsheet first. Pure
// functions only — the store layer (Supabase + local) and the components
// share this validation/matching math so it can never drift.
import { roundCents, termsDays } from './tickets.js'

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
  if (!/^\d*(\.\d+)?$/.test(s) || s === '' || s === '.') return null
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

// One CSV row -> a vendor ready for store.saveVendor, or { error }.
export function normalizeVendorRow(row) {
  const f = mapImportRow(row, VENDOR_HEADER_ALIASES)
  if (!f.company) return { error: 'Missing vendor/company name' }
  return {
    vendor: {
      company: f.company,
      contact_name: f.contact_name || null,
      phone: f.phone || null,
      email: f.email || null,
      street: f.street || null,
      city: f.city || null,
      state: f.state || null,
      zip: f.zip || null,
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
  if (/^total/i.test(f.customer)) return { skip: 'Subtotal row' }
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
    balance = parseImportAmount(f.balance)
    if (balance == null) return { error: `Bad open balance "${f.balance || ''}"` }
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
export function matchImportCustomer(customerName, customers, contacts) {
  const key = nameKey(customerName)
  if (!key) return null
  const byCompany = (customers || []).find((c) => nameKey(c.company) === key)
  if (byCompany) return byCompany
  const contact = (contacts || []).find((c) => nameKey(c.name) === key)
  if (contact) {
    return (customers || []).find((c) => c.id === contact.customer_id) || null
  }
  return null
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
  if (payment_terms === 'COD' && !invoice.dueDate) due_date = null
  return {
    status: paidAlready > 0 ? 'Partially Paid' : 'Billed',
    paidAlready,
    payment_terms,
    issue_date: invoice.date,
    due_date,
  }
}
