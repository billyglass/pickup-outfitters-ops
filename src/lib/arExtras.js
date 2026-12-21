// AR extras (Phase 3 completion, Dec 21) — pure helpers for payment
// allocations across invoices, customer credits/refunds, and customer
// statements. QuickBooks-shaped on purpose: one check can be split
// across several invoices (payment groups), whatever is left over sits
// on the customer's account as a credit, and a credit can later be
// applied to an invoice or refunded. Pure functions only — the store
// layer (Supabase + local) and the components share this math so it can
// never drift between backends.
import { money, roundCents } from './tickets.js'
import { agingBucket, daysBetween, OVERPAYMENT_CREDIT_STATUSES } from './arAging.js'

// An invoice can take an allocation / credit application when it is a
// live receivable with money still owed: Open (Issued), Billed, or
// Partially Paid with a positive balance. Drafts are still being
// written (counter deposits on a Draft stay on the invoice form), Paid
// and Void are done, and an overpaid invoice (negative balance) is a
// credit already — it never receives more money here.
export const ALLOCATABLE_STATUSES = ['Issued', 'Billed', 'Partially Paid']

export function invoiceBalance(invoice) {
  return roundCents(Number(invoice?.balance_due ?? invoice?.total ?? 0))
}

export function isAllocatableInvoice(invoice) {
  if (!invoice) return false
  if (!ALLOCATABLE_STATUSES.includes(invoice.status)) return false
  return invoiceBalance(invoice) > 0
}

// A customer's open invoices, oldest due first — the order money gets
// applied in QuickBooks. Invoices with no due date yet (Open, not
// billed) sort after every dated one (nothing is due on them yet);
// ties break by billing/creation date, then invoice number, so the
// order is stable.
export function openInvoicesForCustomer(invoices, customerId) {
  if (!customerId) return []
  const dateKey = (inv) => String(inv.issue_date || inv.created_at || '').slice(0, 10)
  return (invoices || [])
    .filter((inv) => inv.customer_id === customerId && isAllocatableInvoice(inv))
    .sort((a, b) => {
      const da = a.due_date ? String(a.due_date).slice(0, 10) : null
      const db = b.due_date ? String(b.due_date).slice(0, 10) : null
      if (da && db && da !== db) return da < db ? -1 : 1
      if (da && !db) return -1
      if (!da && db) return 1
      const ka = dateKey(a)
      const kb = dateKey(b)
      if (ka !== kb) return ka < kb ? -1 : 1
      return String(a.number || '').localeCompare(String(b.number || ''))
    })
}

// "Apply oldest first": walk the open invoices in due order, filling
// each one's balance until the payment runs out. Returns the
// allocations to write plus the remainder — money the payment could
// not absorb, which becomes a customer credit (source 'unapplied').
export function autoAllocateOldestFirst(openInvoices, paymentTotal) {
  let remaining = roundCents(Number(paymentTotal) || 0)
  const allocations = []
  for (const inv of openInvoices || []) {
    if (remaining <= 0) break
    const balance = invoiceBalance(inv)
    if (balance <= 0) continue
    const amount = roundCents(Math.min(balance, remaining))
    if (amount > 0) {
      allocations.push({ invoice_id: inv.id, amount })
      remaining = roundCents(remaining - amount)
    }
  }
  return { allocations, remainder: remaining }
}

// Validate a hand-edited allocation set against the payment total.
// Rules (mirroring the per-invoice overpay guard): every allocation
// must be > $0 and name one of the customer's open invoices; the
// allocations together may NOT exceed the payment total (that money
// does not exist); allocating more than one invoice's balance is
// allowed only after a confirm, so it comes back in `overAllocated`
// for the caller to warn about instead of failing validation.
// `remainder` is what is left unapplied — it becomes a credit.
export function validateAllocations(openInvoices, allocations, paymentTotal) {
  const total = roundCents(Number(paymentTotal) || 0)
  const byId = new Map((openInvoices || []).map((inv) => [inv.id, inv]))
  const errors = []
  const overAllocated = []
  let allocatedTotal = 0
  const seen = new Set()
  if (!(total > 0)) errors.push('Enter a payment amount greater than $0.')
  for (const a of allocations || []) {
    const amount = roundCents(Number(a?.amount) || 0)
    const inv = byId.get(a?.invoice_id)
    if (!inv) {
      errors.push('One of the allocations is not an open invoice for this customer.')
      continue
    }
    if (seen.has(inv.id)) {
      errors.push(`${inv.number || 'An invoice'} is allocated twice.`)
      continue
    }
    seen.add(inv.id)
    if (!(amount > 0)) {
      errors.push(`The allocation for ${inv.number || 'an invoice'} must be greater than $0.`)
      continue
    }
    allocatedTotal = roundCents(allocatedTotal + amount)
    const balance = invoiceBalance(inv)
    if (amount > balance) {
      overAllocated.push({ invoice_id: inv.id, number: inv.number || '', amount, balance, over: roundCents(amount - balance) })
    }
  }
  if (allocatedTotal > total) {
    errors.push('Allocations add up to more than the payment — reduce an allocation or raise the payment amount.')
  }
  return {
    ok: errors.length === 0,
    errors,
    allocatedTotal,
    remainder: roundCents(total - allocatedTotal),
    overAllocated,
  }
}

// --- Customer credits ---------------------------------------------------
// A credit is money the shop owes the customer: the unapplied remainder
// of a payment, or an Admin-entered credit memo. Available = amount
// minus what has been applied to invoices minus what has been refunded
// back out. A voided credit is worth $0 (void is only allowed before
// any of it is used or refunded — enforced in the store).
export function creditAvailable(credit) {
  if (!credit || credit.voided) return 0
  const available = roundCents(
    (Number(credit.amount) || 0) -
    (Number(credit.amount_used) || 0) -
    (Number(credit.refunded_amount) || 0)
  )
  return available > 0 ? available : 0
}

export function totalCreditAvailable(credits) {
  return roundCents((credits || []).reduce((s, c) => s + creditAvailable(c), 0))
}

// Oldest credit first — the order credits get spent in, so the oldest
// money on account is used up before newer money.
export function sortCreditsOldestFirst(credits) {
  return [...(credits || [])].sort((a, b) =>
    String(a.created_at || '').localeCompare(String(b.created_at || '')) ||
    String(a.id || '').localeCompare(String(b.id || ''))
  )
}

// Split a credit application across the customer's credits, oldest
// first. Fails (ok: false) when the customer does not have enough
// credit — applying credit that does not exist would invent money.
export function creditApplySplit(credits, amount) {
  const wanted = roundCents(Number(amount) || 0)
  if (!(wanted > 0)) return { ok: false, error: 'Enter a credit amount greater than $0.', splits: [], shortfall: 0 }
  const available = totalCreditAvailable(credits)
  if (wanted > available) {
    return { ok: false, error: 'That is more credit than the customer has available.', splits: [], shortfall: roundCents(wanted - available) }
  }
  let remaining = wanted
  const splits = []
  for (const credit of sortCreditsOldestFirst(credits)) {
    if (remaining <= 0) break
    const avail = creditAvailable(credit)
    if (avail <= 0) continue
    const take = roundCents(Math.min(avail, remaining))
    splits.push({ credit_id: credit.id, amount: take })
    remaining = roundCents(remaining - take)
  }
  return { ok: true, error: '', splits, shortfall: 0 }
}

// --- Overpayment credit (bug hunt C-11) -----------------------------------
// Money a customer overpaid on a live invoice sits as a negative
// balance_due on that invoice (status Paid). It is real customer money
// and must net against what they owe everywhere the position is shown —
// statement, profile Money section, Receivables, Reports — even though
// moving it to another invoice stays a manual Admin action (credit
// memo). Display-only: nothing here moves data. Draft/Void excluded,
// matching agingSummary's creditsTotal.
export function overpaymentCreditForCustomer(invoices, customerId) {
  if (!customerId) return 0
  let total = 0
  for (const inv of invoices || []) {
    if (inv.customer_id !== customerId) continue
    if (!OVERPAYMENT_CREDIT_STATUSES.includes(inv.status)) continue
    const bal = invoiceBalance(inv)
    if (bal < 0) total = roundCents(total - bal)
  }
  return total
}

// --- Store-level payment validation (bug hunt H-1) ------------------------
// The UI warns; the store enforces. One check shared by recordPayment,
// receiveCustomerPayment allocations, and applyCredit so no caller can
// put money on a closed invoice or overpay one silently. Returns a
// plain-language error string, or null when the payment may proceed.
//   - Void: never, for anyone. Corrections go through delete/void.
//   - Paid: only with an explicit overpay confirm (allowOverpay) —
//     that is how a deliberate overpayment becomes visible credit.
//     Without the flag it is rejected, so a stale form or a retry
//     cannot quietly pile money onto a settled invoice.
//   - Amount above the balance: same explicit-confirm rule.
// `kind` is 'payment' or 'credit' for the wording.
export function validatePaymentTarget(invoice, amount, { allowOverpay = false, kind = 'payment' } = {}) {
  const amt = roundCents(Number(amount) || 0)
  if (!(amt > 0)) {
    return kind === 'credit' ? 'Enter a credit amount greater than $0.' : 'Enter a payment amount greater than $0.'
  }
  if (!invoice) return 'Invoice not found.'
  const name = invoice.number || 'This invoice'
  if (invoice.status === 'Void') {
    return kind === 'credit'
      ? `${name} is void — credit cannot be applied to it.`
      : `${name} is void — payments cannot be recorded on it.`
  }
  if (invoice.status === 'Paid' && !allowOverpay) {
    return kind === 'credit'
      ? `${name} is already paid in full — there is no balance to apply credit to.`
      : `${name} is already paid in full — payments cannot be recorded on it. Delete a payment first if a correction is needed.`
  }
  const balance = invoiceBalance(invoice)
  if (amt > balance && !allowOverpay) {
    return kind === 'credit'
      ? `That is $${money(roundCents(amt - balance))} more than the balance due of $${money(balance)} on ${name} — the extra credit would be trapped on this invoice. Confirm the overpayment to apply it anyway.`
      : `That is $${money(roundCents(amt - balance))} more than the balance due of $${money(balance)} on ${name}. Confirm the overpayment to record it anyway.`
  }
  return null
}

// Paid-so-far from a payments query (bug hunt C-10): a failed lookup
// must abort the save, never read as "$0 paid" — deriving balance and
// status from a phantom $0 resurrects a paid invoice's full balance.
// Throws the plain-language abort message on any query error.
export function paidSoFarOrThrow(result) {
  if (!result || result.error) {
    throw new Error("Couldn't verify payments on this invoice — nothing was saved. Try again in a moment.")
  }
  return roundCents((result.data || []).reduce((s, p) => s + (Number(p.amount) || 0), 0))
}

// --- Statements -----------------------------------------------------------
// Totals for a customer statement: the total balance due across the
// open invoices, the aging summary behind it, and the net due after
// credit on account and overpayment credit (C-11) — the statement must
// reconcile: open balances − credits − overpayments = net due.
// Buckets match the Receivables report (arAging); 'not-billed' is
// carried too so the summary always reconciles to the total — the
// statement only prints that line when it is non-zero.
export function statementTotals(openInvoices, today, { creditOnAccount = 0, overpaymentCredit = 0 } = {}) {
  const buckets = { 'not-billed': 0, current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0 }
  let totalBalance = 0
  for (const inv of openInvoices || []) {
    const bal = invoiceBalance(inv)
    if (bal <= 0) continue
    const b = agingBucket(inv, today)
    buckets[b] = roundCents(buckets[b] + bal)
    totalBalance = roundCents(totalBalance + bal)
  }
  const credit = roundCents(Number(creditOnAccount) || 0)
  const overpaid = roundCents(Number(overpaymentCredit) || 0)
  return {
    totalBalance,
    buckets,
    creditOnAccount: credit,
    overpaymentCredit: overpaid,
    netDue: roundCents(totalBalance - credit - overpaid),
  }
}

// Payments received in the last N days (statement activity), newest
// first. Payment dates are ISO YYYY-MM-DD; the window is inclusive on
// both ends (a payment exactly N days ago still shows).
export function recentPayments(payments, today, days = 90) {
  return [...(payments || [])]
    .filter((p) => {
      const d = String(p.payment_date || '').slice(0, 10)
      if (!d) return false
      const age = daysBetween(today, d)
      return age !== null && age >= 0 && age <= days
    })
    .sort((a, b) =>
      String(b.payment_date || '').localeCompare(String(a.payment_date || '')) ||
      String(b.created_at || '').localeCompare(String(a.created_at || ''))
    )
}

// Split-payment groups (allocations): one check split across invoices
// is several payment rows sharing a payment_group_id. The Payments tab
// marks each row with the group total so one check can be matched to
// its rows during reconciliation. Returns a Map of group id ->
// { total, count }. Rows without a group (counter deposits, staged
// payments, credit applications) are not in the map.
export function paymentGroupTotals(payments) {
  const groups = new Map()
  for (const p of payments || []) {
    if (!p?.payment_group_id) continue
    const g = groups.get(p.payment_group_id) || { total: 0, count: 0 }
    g.total = roundCents(g.total + (Number(p.amount) || 0))
    g.count += 1
    groups.set(p.payment_group_id, g)
  }
  return groups
}
