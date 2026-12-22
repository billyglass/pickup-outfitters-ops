// Accounts payable (Phase 3, Dec 21) — pure helpers for vendor bills.
// Mirrors the AR aging rules (arAging.js) from the other side of the
// ledger: a bill ages by how far past its due date it is. Unlike an
// invoice, a vendor bill always has a due date (bill date + the vendor's
// terms — COD terms mean due the day the bill arrives), so there is no
// "not yet billed" bucket here; a bill with no due date on file counts
// as Current, never as overdue.
import { roundCents, termsDays, addDays } from './tickets.js'
import { daysBetween } from './arAging.js'

export const AP_BUCKETS = ['current', '1-30', '31-60', '61-90', '90+']

export const AP_BUCKET_LABELS = {
  current: 'Current',
  '1-30': '1–30 days',
  '31-60': '31–60 days',
  '61-90': '61–90 days',
  '90+': '90+ days',
}

export function apBucketLabel(bucket) {
  return AP_BUCKET_LABELS[bucket] || bucket
}

// QuickBooks-style expense accounts for the bill category dropdown —
// the names match a typical QuickBooks chart of accounts so the CSV
// export lands in the right account. "Other" takes free text.
export const EXPENSE_CATEGORIES = [
  'Cost of Goods Sold',
  'Rent',
  'Utilities',
  'Insurance',
  'Payroll',
  'Payroll Taxes',
  'Fuel',
  'Office Supplies',
  'Repairs & Maintenance',
  'Advertising',
  'Other',
]

// A bill counts in AP aging only when it is a live, unpaid payable:
// Open or Partially Paid with a positive balance. Paid/Void are done,
// and a zero or negative balance (overpaid) is not money owed.
export function isOpenBill(bill) {
  if (!bill) return false
  if (!['Open', 'Partially Paid'].includes(bill.status)) return false
  return roundCents(Number(bill.balance_due ?? bill.amount ?? 0)) > 0
}

// Days a bill is past due (today - due_date). Null when the bill has no
// due date. Zero or negative when the due date is today or still ahead.
export function apDaysPastDue(bill, todayStr) {
  if (!bill || !bill.due_date) return null
  return daysBetween(todayStr, bill.due_date)
}

// Which aging bucket a bill belongs in. Same boundaries as AR: due
// yesterday is 1-30; exactly 30 days past is 1-30; 31 is 31-60; 60 is
// 31-60; 61 is 61-90; 90 is 61-90; 91 is 90+. Due today or later (or no
// due date) is Current.
export function apAgingBucket(bill, todayStr) {
  const d = apDaysPastDue(bill, todayStr)
  if (d === null || d <= 0) return 'current'
  if (d <= 30) return '1-30'
  if (d <= 60) return '31-60'
  if (d <= 90) return '61-90'
  return '90+'
}

// Totals for the Payables summary strip: total open balance, one total
// per bucket, overdue (everything past due), and dueNext7 — open bills
// due today through 7 days out, the "what has to go out this week"
// number. Only open bills count (see isOpenBill).
export function apAgingSummary(bills, todayStr) {
  const buckets = { current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0 }
  let total = 0
  let dueNext7 = 0
  for (const bill of bills || []) {
    if (!isOpenBill(bill)) continue
    const bal = roundCents(Number(bill.balance_due ?? bill.amount ?? 0))
    const b = apAgingBucket(bill, todayStr)
    buckets[b] = roundCents(buckets[b] + bal)
    total = roundCents(total + bal)
    const untilDue = bill.due_date ? daysBetween(bill.due_date, todayStr) : null
    if (untilDue !== null && untilDue >= 0 && untilDue <= 7) {
      dueNext7 = roundCents(dueNext7 + bal)
    }
  }
  const overdue = roundCents(buckets['1-30'] + buckets['31-60'] + buckets['61-90'] + buckets['90+'])
  // M-27: overpaid bills are vendor credits — reported beside the
  // open total and netted into netPayable, never hidden.
  const credits = vendorCreditBalance(bills)
  return { total, buckets, overdue, dueNext7, credits, netPayable: roundCents(total - credits) }
}

// Balance/status derivation for a vendor bill — the mirror of
// deriveInvoiceBalance. balance = amount - paid (negative = overpaid).
// Void never auto-changes. Otherwise: amount > 0 and paid >= amount ->
// Paid; paid > 0 -> Partially Paid; else Open. Deleting the last
// payment therefore walks a bill back Paid -> Partially Paid -> Open on
// its own. Pure function — both store backends use it.
export function deriveBillBalance(amount, paid, currentStatus) {
  const a = roundCents(Number(amount) || 0)
  const p = roundCents(Number(paid) || 0)
  const balanceDue = roundCents(a - p)
  let status = currentStatus
  if (currentStatus !== 'Void') {
    status = a > 0 && p >= a ? 'Paid' : p > 0 ? 'Partially Paid' : 'Open'
  }
  return { paid: p, balanceDue, status }
}

// Due date for a bill: bill date + the vendor's terms. Net 30 -> +30
// days; Due on receipt / COD -> the bill date itself (pay on delivery).
export function billDueDate(billDate, terms) {
  if (!billDate) return null
  return addDays(billDate, termsDays(terms))
}

// Duplicate-bill check (the Phase 3 duplicate warning). A candidate bill
// duplicates an existing one when it is the same vendor AND either:
//   - both carry the same bill number (trimmed, case-insensitive —
//     "INV-1042" and " inv-1042 " are the same bill), or
//   - the amount (to the cent) and the bill date both match — the same
//     charge entered twice under different numbers, or with no number.
// Void bills never count (voiding is how a duplicate gets retired), and
// the bill being edited never duplicates itself. Returns the matching
// bill or null. The caller warns and lets the user save anyway — this
// never blocks on its own.
export function findDuplicateBill(bills, candidate) {
  if (!candidate || !candidate.vendor_id) return null
  const candNumber = String(candidate.bill_number || '').trim().toLowerCase()
  const candAmount = roundCents(Number(candidate.amount) || 0)
  const candDate = String(candidate.bill_date || '').slice(0, 10)
  for (const bill of bills || []) {
    if (!bill || bill.vendor_id !== candidate.vendor_id) continue
    if (candidate.id && bill.id === candidate.id) continue
    if (bill.status === 'Void') continue
    const number = String(bill.bill_number || '').trim().toLowerCase()
    if (candNumber && number && candNumber === number) return bill
    const sameAmount = roundCents(Number(bill.amount) || 0) === candAmount
    const sameDate = candDate !== '' && String(bill.bill_date || '').slice(0, 10) === candDate
    if (sameAmount && sameDate) return bill
  }
  return null
}

// What the shop currently owes one vendor (open bills only).
export function vendorOpenBalance(bills, vendorId) {
  let total = 0
  for (const bill of bills || []) {
    if (bill.vendor_id !== vendorId || !isOpenBill(bill)) continue
    total = roundCents(total + roundCents(Number(bill.balance_due ?? bill.amount ?? 0)))
  }
  return total
}

// Vendor credits from overpaid bills (bug hunt M-27): a bill paid past
// its amount carries a negative balance — money the vendor owes the
// shop back (or against the next bill). It used to net nowhere: AP
// totals, vendor history, and vendor spend all overstated what is
// owed. Void bills never count (voiding after payment is handled by
// the payments themselves, not a credit). Returns a positive total.
export function billOverpaymentCredit(bill) {
  if (!bill || bill.status === 'Void') return 0
  const bal = roundCents(Number(bill.balance_due ?? bill.amount ?? 0))
  return bal < 0 ? roundCents(-bal) : 0
}

export function vendorCreditBalance(bills, vendorId) {
  let total = 0
  for (const bill of bills || []) {
    if (vendorId && bill.vendor_id !== vendorId) continue
    total = roundCents(total + billOverpaymentCredit(bill))
  }
  return total
}

// Net payable: open bills minus vendor credits — the honest "what we
// still owe" when an overpayment sits on the books.
export function vendorNetBalance(bills, vendorId) {
  return roundCents(vendorOpenBalance(bills, vendorId) - vendorCreditBalance(bills, vendorId))
}

// Total paid to one vendor in a calendar year — the 1099 number.
// Payments on Void bills still count: the money went out either way,
// and voiding a bill after paying it does not un-pay the vendor.
export function vendorPaidInYear(payments, bills, vendorId, year) {
  const billIds = new Set((bills || []).filter((b) => b.vendor_id === vendorId).map((b) => b.id))
  let total = 0
  for (const p of payments || []) {
    if (!billIds.has(p.bill_id)) continue
    if (String(p.payment_date || '').slice(0, 4) !== String(year)) continue
    total = roundCents(total + (Number(p.amount) || 0))
  }
  return total
}
