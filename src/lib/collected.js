// Collected money (bug hunt batch 4, C-9) — ONE definition shared by
// the Payments tab, End of Day, and Reports, so the three surfaces
// reconcile to the cent for the same period.
//
// THE RULE: "Collected" in a period = money actually received then.
//   + invoice payments dated in the period with method
//     Cash/Check/Card/Other — never Credit (applying credit moves
//     money that was counted when it arrived, and a credit memo was
//     never cash at all), and never a payment on a Void invoice;
//   + unapplied remainders received in the period (customer_credits
//     with source 'unapplied' — the check/cash is in hand that day
//     even though no invoice absorbed it yet);
//   − refunds paid out in the period (their own line, netted).
// Gross collected is the first two; net collected subtracts refunds.
// Credit applications and Void-invoice payments are reported as their
// own excluded totals so a surface can show/flag them without ever
// counting them as collected.
//
// Dates: a payment counts on its payment_date, a refund on its
// refund_date, an unapplied remainder on the date the money was
// received (customer_credits.payment_date, migration 032). Legacy
// remainder credits written before 032 have no payment_date/method:
// the date/method fall back to the split-payment group's payment rows
// when the credit carries a payment_group_id, else to the credit's
// created date and method 'Other'.
//
// Prior payments from a QuickBooks open-balance import (bug hunt
// M-29) are NOT collected money in any period: the cash arrived in
// QuickBooks before this app existed, and dating the row at the
// invoice date restated collections history (a November invoice
// imported in December showed November collections). The import
// writes them with reference 'QuickBooks import' and the note below;
// they keep the invoice balance right and show on the statement and
// Payments tab flagged, but never count as collected.
import { roundCents, shopDayStr } from './tickets.js'

export const COLLECTED_METHODS = ['Cash', 'Check', 'Card', 'Other']
export const ALL_METHODS = ['Cash', 'Check', 'Card', 'Credit', 'Other']

export function normalizeCollectedMethod(method) {
  const m = String(method || '').trim().toLowerCase()
  return ALL_METHODS.find((x) => x.toLowerCase() === m) || 'Other'
}

export function isCreditMethod(method) {
  return normalizeCollectedMethod(method) === 'Credit'
}

function dateOf(value) {
  return String(value || '').slice(0, 10)
}

export function inDateBounds(dateStr, bounds) {
  const d = dateOf(dateStr)
  if (!d) return false
  if (bounds?.start && d < bounds.start) return false
  if (bounds?.end && d > bounds.end) return false
  return true
}

function invoiceMap(invoices) {
  if (invoices instanceof Map) return invoices
  return new Map((invoices || []).map((i) => [i.id, i]))
}

// A payment counts as collected when real money arrived: not a Credit
// application, and not sitting on a Void invoice. A payment whose
// invoice is missing from the loaded data (deleted locally) still
// counts — the money was taken; only a known-Void invoice excludes it.
export function isCollectedPayment(payment, invoices) {
  if (!payment || isCreditMethod(payment.method)) return false
  if (isPriorImportPayment(payment)) return false
  const inv = invoiceMap(invoices).get(payment.invoice_id)
  return inv?.status !== 'Void'
}

export function isVoidInvoicePayment(payment, invoices) {
  if (!payment) return false
  return invoiceMap(invoices).get(payment.invoice_id)?.status === 'Void'
}

// M-29: the prior-payments row an open-balance import writes for money
// already collected in QuickBooks. Identified by the exact reference
// + note the import stamps (all three write paths: RPC, legacy,
// local) — a hand-typed payment would need both verbatim to collide.
export const PRIOR_IMPORT_REFERENCE = 'QuickBooks import'
export const PRIOR_IMPORT_NOTE = 'Prior payments imported from QuickBooks'
export function isPriorImportPayment(payment) {
  return !!payment &&
    String(payment.reference || '').trim() === PRIOR_IMPORT_REFERENCE &&
    String(payment.note || '').trim() === PRIOR_IMPORT_NOTE
}

// When/how an unapplied remainder was received. New credits carry
// payment_date + method (migration 032); legacy ones fall back to
// their split group's payment rows, then to created_at / 'Other'.
export function unappliedReceived(credit, payments) {
  let date = dateOf(credit?.payment_date)
  let method = credit?.method ? normalizeCollectedMethod(credit.method) : null
  if ((!date || !method) && credit?.payment_group_id) {
    const sibling = (payments || []).find((p) => p.payment_group_id === credit.payment_group_id)
    if (sibling) {
      if (!date) date = dateOf(sibling.payment_date)
      if (!method) method = normalizeCollectedMethod(sibling.method)
    }
  }
  if (!date) date = shopDayStr(credit?.created_at)
  if (!method || method === 'Credit') method = 'Other'
  return { date, method }
}

export function isUnappliedRemainder(credit) {
  return !!credit && credit.source === 'unapplied' && !credit.voided
}

// The one computation. bounds: { start, end } YYYY-MM-DD, either may
// be null (open-ended). Returns gross/net collected, per-method rows
// (real methods only — Credit never appears), and every component
// item list so surfaces can drill down / flag exclusions.
export function collectedSummary({ payments, credits, refunds, invoices, bounds } = {}) {
  const byId = invoiceMap(invoices)
  const pays = payments || []
  const inPeriod = (d) => inDateBounds(d, bounds)

  const paymentItems = []
  const creditAppliedItems = []
  const voidItems = []
  const priorImportItems = []
  for (const p of pays) {
    if (!inPeriod(p.payment_date)) continue
    if (isVoidInvoicePayment(p, byId)) voidItems.push(p)
    else if (isPriorImportPayment(p)) priorImportItems.push(p)
    else if (isCreditMethod(p.method)) creditAppliedItems.push(p)
    else paymentItems.push(p)
  }

  const unappliedItems = []
  for (const c of credits || []) {
    if (!isUnappliedRemainder(c)) continue
    const { date, method } = unappliedReceived(c, pays)
    if (!inPeriod(date)) continue
    unappliedItems.push({ credit: c, date, method, amount: roundCents(Number(c.amount) || 0) })
  }

  const refundItems = (refunds || []).filter((r) => inPeriod(r.refund_date))

  const sum = (items, of) => roundCents(items.reduce((s, x) => s + (Number(of(x)) || 0), 0))
  const paymentsTotal = sum(paymentItems, (p) => p.amount)
  const unappliedTotal = sum(unappliedItems, (x) => x.amount)
  const refundsTotal = sum(refundItems, (r) => r.amount)
  const grossCollected = roundCents(paymentsTotal + unappliedTotal)

  const byMethod = COLLECTED_METHODS.map((method) => {
    const minePays = paymentItems.filter((p) => normalizeCollectedMethod(p.method) === method)
    const mineUnapplied = unappliedItems.filter((x) => x.method === method)
    return {
      method,
      count: minePays.length + mineUnapplied.length,
      total: roundCents(sum(minePays, (p) => p.amount) + sum(mineUnapplied, (x) => x.amount)),
      payments: minePays,
      unapplied: mineUnapplied,
    }
  }).filter((r) => r.count > 0)

  return {
    grossCollected,
    netCollected: roundCents(grossCollected - refundsTotal),
    paymentsTotal,
    paymentItems,
    unappliedTotal,
    unappliedItems,
    refundsTotal,
    refundItems,
    creditAppliedTotal: sum(creditAppliedItems, (p) => p.amount),
    creditAppliedItems,
    voidTotal: sum(voidItems, (p) => p.amount),
    voidItems,
    priorImportTotal: sum(priorImportItems, (p) => p.amount),
    priorImportItems,
    byMethod,
  }
}

// Split-payment groups (allocations): one check split across invoices
// is several payment rows sharing a payment_group_id — and since
// migration 032 the unapplied remainder credit carries the same group
// id, so the marker can name the FULL check (bug hunt H-24: $300 to
// one invoice + $200 remainder is part of a $500 check, and a single
// allocation with a remainder still gets the marker). Legacy groups
// whose remainder predates 032 have no credit in the group and keep
// the payments-only total. Returns Map groupId ->
// { total, count, paymentCount, remainder, hasRemainder } where count
// is every row in the group (payments + remainder credit).
export function paymentGroupTotals(payments, credits = []) {
  const groups = new Map()
  const ensure = (id) => {
    if (!groups.has(id)) {
      groups.set(id, { total: 0, count: 0, paymentCount: 0, remainder: 0, hasRemainder: false })
    }
    return groups.get(id)
  }
  for (const p of payments || []) {
    if (!p?.payment_group_id) continue
    const g = ensure(p.payment_group_id)
    g.total = roundCents(g.total + (Number(p.amount) || 0))
    g.count += 1
    g.paymentCount += 1
  }
  for (const c of credits || []) {
    if (!c?.payment_group_id || !isUnappliedRemainder(c)) continue
    const g = ensure(c.payment_group_id)
    const amount = roundCents(Number(c.amount) || 0)
    g.total = roundCents(g.total + amount)
    g.count += 1
    g.remainder = roundCents(g.remainder + amount)
    g.hasRemainder = true
  }
  return groups
}

// Whether a row in this group should carry the "split payment — part
// of $X" marker: more than one payment row, or one payment row plus a
// remainder credit. A lone remainder (whole check stayed on account)
// is not a split — the row itself is the full check.
export function groupNeedsMarker(group) {
  return !!group && (group.paymentCount > 1 || (group.paymentCount === 1 && group.hasRemainder))
}
