// Phase 4 reporting (Dec 21) — pure aggregation for the Reports tab.
// Everything here reads already-loaded data (invoices/lines/customers/
// profiles from load(); payments/refunds/AP loaded on demand by the tab)
// and returns plain rows the component renders + exports. No DB queries.
//
// Conventions (accounting-grade, stated on each report in the UI):
// - Sales / tax / profit reports run on the BILLED date (issue_date,
//   falling back to the created date for an Open invoice not yet
//   billed — same ticketDate the dashboard metrics use) and exclude
//   Draft + Void invoices. An Open (Issued) invoice not yet billed
//   still counts as a sale on its created date, matching
//   AdminMetrics. The UI says this out loud (bug hunt M-24).
// - Collections use the ONE collected rule (src/lib/collected.js,
//   bug hunt C-9): money actually received in the period — real-method
//   payments (never Credit applications, never Void-invoice payments)
//   plus unapplied remainders received, minus refunds. Net collected
//   here ties to the Payments tab and End of Day for the same dates.
//   (The dashboard "Collected" tile is invoice-basis — total minus
//   balance on invoices in the period — deliberately unchanged, and
//   now labeled as such.)
// - Sales by salesman/customer keep the dashboard convention: Collected
//   and Open are invoice-basis (total − balance), and a ticket shared
//   by two salesmen counts in full for each of them.
// - Vendor Paid is cash-basis by payment date — the 1099 number, same
//   as vendorPaidInYear in ap.js (payments on Void bills still count:
//   the money went out either way). Vendor Billed/Open run on bill
//   date; Open balance is the vendor's total open as of today, and
//   vendors whose only open bills predate the period still appear so
//   the Open footer is the whole AP open (bug hunt H-20).
import {
  addDays,
  isWalkInTicket,
  lineTotal,
  roundCents,
  salespersonIdsOf,
  ticketCustomerName,
  todayStr,
} from './tickets.js'
import { ticketDate } from './adminMetrics.js'
import { isOpenBill, billOverpaymentCredit } from './ap.js'
import { invoiceSaleFigures } from './endOfDay.js'
import { collectedSummary } from './collected.js'

// --- Periods ---------------------------------------------------------------
// Wider set than the dashboard's METRIC_PERIODS (reports need last
// month / last year / custom for tax and 1099 work). 'all' has no
// bounds; custom bounds may be open on either side.
export const REPORT_PERIODS = [
  { id: 'month', label: 'This month' },
  { id: 'last-month', label: 'Last month' },
  { id: 'year', label: 'This year' },
  { id: 'last-year', label: 'Last year' },
  { id: '30d', label: 'Last 30 days' },
  { id: 'all', label: 'All time' },
  { id: 'custom', label: 'Custom' },
]

function monthStart(dateStr) {
  return `${String(dateStr).slice(0, 7)}-01`
}

function addMonthsToKey(key, n) {
  const [y, m] = key.split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 1 + n, 1))
  return d.toISOString().slice(0, 7)
}

function monthEndFromKey(key) {
  const next = addMonthsToKey(key, 1)
  return addDays(`${next}-01`, -1)
}

export function reportPeriodBounds(period, today, custom = {}) {
  const t = today || todayStr()
  if (period === 'month') return { start: monthStart(t), end: t }
  if (period === 'last-month') {
    const key = addMonthsToKey(t.slice(0, 7), -1)
    return { start: `${key}-01`, end: monthEndFromKey(key) }
  }
  // This year ends today (matches the dashboard); last year is the full
  // calendar year — the 1099 / tax-filing period.
  if (period === 'year') return { start: `${t.slice(0, 4)}-01-01`, end: t }
  if (period === 'last-year') {
    const y = Number(t.slice(0, 4)) - 1
    return { start: `${y}-01-01`, end: `${y}-12-31` }
  }
  if (period === '30d') return { start: addDays(t, -29), end: t }
  if (period === 'custom') {
    let start = custom?.start || null
    let end = custom?.end || null
    if (start && end && start > end) [start, end] = [end, start]
    return { start, end }
  }
  return { start: null, end: null }
}

// 'full' when the bounds are exactly one calendar year (the Paid column
// is the 1099 total), 'ytd' for Jan 1 through today, else null.
export function yearPeriodKind(period, bounds, today) {
  const t = today || todayStr()
  if (period === 'last-year') return 'full'
  if (period === 'year') return 'ytd'
  const { start, end } = bounds || {}
  if (start && end && start.slice(5) === '01-01' && end === `${start.slice(0, 4)}-12-31`) return 'full'
  if (start && end === t && start === `${t.slice(0, 4)}-01-01`) return 'ytd'
  return null
}


// Bounds check that honors open-ended custom ranges (adminMetrics'
// inPeriod treats a null start as "everything", which would ignore an
// end-only custom range).
export function inBounds(dateStr, bounds) {
  const d = String(dateStr || '').slice(0, 10)
  if (!d) return false
  if (bounds?.start && d < bounds.start) return false
  if (bounds?.end && d > bounds.end) return false
  return true
}

// --- Months ------------------------------------------------------------------
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function monthKeyOf(dateStr) {
  return String(dateStr || '').slice(0, 7)
}

export function monthLabel(key) {
  const [y, m] = String(key || '').split('-')
  const name = MONTH_NAMES[Number(m) - 1]
  return name ? `${name} ${y}` : String(key || '')
}

// Month keys to show in a month-by-month table: every month in the
// bounds when the span is 24 months or less (empty months show as
// zeros — a tax report should not silently skip a month), otherwise
// just the months that have activity.
export function reportMonthKeys(bounds, today, activityKeys = []) {
  const t = today || todayStr()
  const startKey = bounds?.start ? monthKeyOf(bounds.start) : null
  const endKey = bounds?.end ? monthKeyOf(bounds.end) : monthKeyOf(t)
  // L-11: a future custom period (start after today, no end) used to
  // produce an empty month table under nonzero KPI tiles. When the
  // bounds don't bracket any month, fall back to the activity months;
  // activity outside the bounds' months (future-dated rows in an
  // open-ended period) is unioned in so months always foot to KPIs.
  const activity = [...new Set((activityKeys || []).filter(Boolean))].sort()
  if (startKey && startKey <= endKey) {
    const keys = []
    let k = startKey
    while (k <= endKey && keys.length <= 24) {
      keys.push(k)
      k = addMonthsToKey(k, 1)
    }
    if (keys.length <= 24) return [...new Set([...keys, ...activity])].sort()
  }
  return activity
}

// --- Shared invoice set ------------------------------------------------------
// Billed invoices in the period: Draft (still being written) and Void
// never count as sales.
export function billedInvoices(invoices, bounds) {
  return (invoices || []).filter(
    (i) => i.status !== 'Draft' && i.status !== 'Void' && inBounds(ticketDate(i), bounds)
  )
}

export function invoiceBalance(inv) {
  return roundCents(Number(inv?.balance_due ?? inv?.total ?? 0))
}

export function invoiceCollected(inv) {
  return roundCents(Number(inv?.total || 0) - invoiceBalance(inv))
}

export function sumAmount(items, amountOf) {
  return roundCents((items || []).reduce((s, x) => s + (Number(amountOf(x)) || 0), 0))
}

export function invoicesForMonth(invoices, key) {
  return (invoices || []).filter((i) => monthKeyOf(ticketDate(i)) === key)
}

// --- Sales summary -------------------------------------------------------------
// KPIs + month rows. Billed/Tax/count are invoice-basis (billed date,
// created date for unbilled Open); Collected is NET collected under
// the shared rule (collected.js) so it ties to Payments by method,
// the Payments tab, and End of Day for the same dates.
export function salesSummary(invoices, payments, bounds, today, { credits = [], refunds = [] } = {}) {
  const billed = billedInvoices(invoices, bounds)
  const collected = collectedSummary({ payments, credits, refunds, invoices, bounds })
  const billedTotal = sumAmount(billed, (i) => i.total)
  const kpis = {
    billed: billedTotal,
    collected: collected.netCollected,
    grossCollected: collected.grossCollected,
    refunds: collected.refundsTotal,
    tax: sumAmount(billed, (i) => i.tax_total),
    avg: billed.length ? roundCents(billedTotal / billed.length) : 0,
    count: billed.length,
  }
  const activity = [
    ...billed.map((i) => monthKeyOf(ticketDate(i))),
    ...collected.paymentItems.map((p) => monthKeyOf(p.payment_date)),
    ...collected.unappliedItems.map((x) => monthKeyOf(x.date)),
    ...collected.refundItems.map((r) => monthKeyOf(r.refund_date)),
  ]
  const months = reportMonthKeys(bounds, today, activity).map((key) => {
    const invs = invoicesForMonth(billed, key)
    const monthStart = `${key}-01`
    const monthEnd = monthEndFromKey(key)
    const monthCollected = collectedSummary({
      payments, credits, refunds, invoices,
      bounds: {
        start: bounds?.start && bounds.start > monthStart ? bounds.start : monthStart,
        end: bounds?.end && bounds.end < monthEnd ? bounds.end : monthEnd,
      },
    })
    return {
      key,
      label: monthLabel(key),
      count: invs.length,
      billed: sumAmount(invs, (i) => i.total),
      collected: monthCollected.netCollected,
      tax: sumAmount(invs, (i) => i.tax_total),
    }
  })
  return { kpis, months, invoices: billed, payments: collected.paymentItems, collected }
}

// --- Sales by salesman ---------------------------------------------------------
// Dashboard convention: shared ticket counts in full for each salesman;
// Collected/Open are invoice-basis. Invoices with no salesman (e.g.
// QuickBooks imports) land in an explicit Unassigned row so nothing
// silently drops out.
export function salesBySalesman(invoices, profiles) {
  const byId = new Map()
  const rowFor = (id, name) => {
    if (!byId.has(id)) byId.set(id, { id, name, invoiceCount: 0, billed: 0, collected: 0, open: 0, invoices: [] })
    return byId.get(id)
  }
  for (const inv of invoices || []) {
    const ids = salespersonIdsOf(inv).filter((id) => (profiles || []).some((p) => p.id === id))
    const targets = ids.length
      ? ids.map((id) => rowFor(id, (profiles || []).find((p) => p.id === id)?.name || '—'))
      : [rowFor('unassigned', 'Unassigned')]
    for (const row of targets) {
      row.invoiceCount += 1
      row.billed = roundCents(row.billed + Number(inv.total || 0))
      row.collected = roundCents(row.collected + invoiceCollected(inv))
      row.open = roundCents(row.open + invoiceBalance(inv))
      row.invoices.push(inv)
    }
  }
  return [...byId.values()].sort((a, b) => b.billed - a.billed)
}

// --- Sales by customer -----------------------------------------------------------
export function salesByCustomer(invoices, customers, limit = 25) {
  const byKey = new Map()
  for (const inv of invoices || []) {
    const walkIn = isWalkInTicket(inv)
    const key = walkIn ? `walk-in:${ticketCustomerName(inv, customers)}` : `cust:${inv.customer_id || 'none'}`
    if (!byKey.has(key)) {
      byKey.set(key, {
        key,
        name: ticketCustomerName(inv, customers),
        walkIn,
        customerId: walkIn ? null : inv.customer_id || null,
        invoiceCount: 0,
        billed: 0,
        collected: 0,
        open: 0,
        invoices: [],
      })
    }
    const row = byKey.get(key)
    row.invoiceCount += 1
    row.billed = roundCents(row.billed + Number(inv.total || 0))
    row.collected = roundCents(row.collected + invoiceCollected(inv))
    row.open = roundCents(row.open + invoiceBalance(inv))
    row.invoices.push(inv)
  }
  return [...byKey.values()].sort((a, b) => b.billed - a.billed).slice(0, limit)
}

// --- Top products ------------------------------------------------------------------
// Line revenue is the parts amount (qty × unit price — line_total);
// labor $ on a line is not product revenue. Grouped by part number when
// present, else by description.
export function topProducts(invoices, invoiceLines, limit = 25) {
  const invoiceIds = new Set((invoices || []).map((i) => i.id))
  const byKey = new Map()
  for (const line of invoiceLines || []) {
    if (!invoiceIds.has(line.invoice_id)) continue
    if (line.line_kind === 'labor') continue
    const part = String(line.part_number || '').trim()
    const desc = String(line.description || '').trim()
    const key = part ? `part:${part.toUpperCase()}` : `desc:${desc.toLowerCase()}`
    if (!byKey.has(key)) {
      byKey.set(key, { key, description: desc || part || '—', partNumber: part, units: 0, revenue: 0 })
    }
    const row = byKey.get(key)
    row.units = roundCents(row.units + (Number(line.quantity) || 0))
    row.revenue = roundCents(row.revenue + lineTotal(line))
    if (!row.description && desc) row.description = desc
  }
  return [...byKey.values()]
    .filter((r) => r.revenue !== 0 || r.units !== 0)
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, limit)
}

// --- Payments by method --------------------------------------------------------------
// Built on the shared collected rule (collected.js, bug hunt C-9):
// real methods only (Cash/Check/Card/Other), unapplied remainders
// counted under the method they were received by, Credit applications
// as their own NON-cash line (never in Collected), Void-invoice
// payments flagged as excluded, refunds their own negative line.
// Gross = methods total; Net = Gross − Refunds, tying to the Payments
// tab and End of Day for the same dates.
export const PAYMENT_METHODS = ['Cash', 'Check', 'Card', 'Credit', 'Other']

export function normalizeMethod(method) {
  const m = String(method || '').trim().toLowerCase()
  return PAYMENT_METHODS.find((x) => x.toLowerCase() === m) || 'Other'
}

export function paymentsByMethod(payments, refunds, bounds, { credits = [], invoices = [] } = {}) {
  const c = collectedSummary({ payments, credits, refunds, invoices, bounds })
  return {
    rows: c.byMethod,
    unapplied: { count: c.unappliedItems.length, total: c.unappliedTotal, items: c.unappliedItems },
    creditApplied: { count: c.creditAppliedItems.length, total: c.creditAppliedTotal, items: c.creditAppliedItems },
    voidPayments: { count: c.voidItems.length, total: c.voidTotal, items: c.voidItems },
    // M-29: prior payments already collected in QuickBooks — shown,
    // never counted as collected in any period.
    priorImport: { count: c.priorImportItems.length, total: c.priorImportTotal, items: c.priorImportItems },
    refunds: { count: c.refundItems.length, total: c.refundsTotal, items: c.refundItems },
    collected: c.grossCollected,
    net: c.netCollected,
    payments: c.paymentItems,
  }
}

// --- Sales tax -------------------------------------------------------------------------
// The tax-filing numbers. Taxable sales come from the lines (taxable
// parts only — labor is never taxed); tax collected is the stored
// tax_total; labor and non-taxable sales are derived so the four parts
// always tie back to total billed:
//   taxable + non-taxable + labor + tax = billed.
// Imported QuickBooks balances carry no tax split (one non-taxable
// line), so they land in non-taxable sales — stated in the UI footnote.
export function invoiceTaxFigures(invoice, lines) {
  const taxable = sumAmount(
    (lines || []).filter((l) => l.taxable && l.line_kind !== 'labor'),
    (l) => lineTotal(l)
  )
  const subtotal = Number(invoice?.subtotal) || 0
  const tax = Number(invoice?.tax_total) || 0
  const total = Number(invoice?.total) || 0
  return {
    taxable,
    tax: roundCents(tax),
    nonTaxable: roundCents(subtotal - taxable),
    labor: roundCents(total - subtotal - tax),
    billed: roundCents(total),
  }
}

export function salesTaxReport(invoices, invoiceLines, bounds, today) {
  const billed = billedInvoices(invoices, bounds)
  const linesByInvoice = new Map()
  for (const l of invoiceLines || []) {
    if (!linesByInvoice.has(l.invoice_id)) linesByInvoice.set(l.invoice_id, [])
    linesByInvoice.get(l.invoice_id).push(l)
  }
  const figures = billed.map((inv) => ({ inv, fig: invoiceTaxFigures(inv, linesByInvoice.get(inv.id)) }))
  const sumFig = (list, field) => sumAmount(list, (x) => x.fig[field])
  const totals = {
    taxable: sumFig(figures, 'taxable'),
    tax: sumFig(figures, 'tax'),
    nonTaxable: sumFig(figures, 'nonTaxable'),
    labor: sumFig(figures, 'labor'),
    billed: sumFig(figures, 'billed'),
    count: billed.length,
  }
  const activity = billed.map((i) => monthKeyOf(ticketDate(i)))
  const months = reportMonthKeys(bounds, today, activity).map((key) => {
    const mine = figures.filter((x) => monthKeyOf(ticketDate(x.inv)) === key)
    return {
      key,
      label: monthLabel(key),
      taxable: sumFig(mine, 'taxable'),
      tax: sumFig(mine, 'tax'),
      nonTaxable: sumFig(mine, 'nonTaxable'),
      labor: sumFig(mine, 'labor'),
      billed: sumFig(mine, 'billed'),
    }
  })
  return { totals, months }
}

// --- Profit (End of Day costs) ------------------------------------------------------------
// Only invoices with cost entered count toward Sold/Cost/Profit — a
// partial number must never look complete, so coverage (X of Y) rides
// along. Sale is pre-tax (parts subtotal + labor), Profit = Sale −
// Cost, % = Profit / Sale — the End of Day sheet's exact convention.
export function profitReport(invoices, invoiceLines, bounds, today, taxRate) {
  const billed = billedInvoices(invoices, bounds)
  const linesByInvoice = new Map()
  for (const l of invoiceLines || []) {
    if (!linesByInvoice.has(l.invoice_id)) linesByInvoice.set(l.invoice_id, [])
    linesByInvoice.get(l.invoice_id).push(l)
  }
  const costed = billed
    .filter((inv) => inv.cost_of_goods != null && Number.isFinite(Number(inv.cost_of_goods)))
    .map((inv) => ({
      inv,
      sale: invoiceSaleFigures(inv, linesByInvoice.get(inv.id), taxRate).sale,
      cost: roundCents(Number(inv.cost_of_goods)),
    }))
  const totalsFor = (list) => {
    const sold = sumAmount(list, (x) => x.sale)
    const cost = sumAmount(list, (x) => x.cost)
    const profit = roundCents(sold - cost)
    return { sold, cost, profit, pct: sold > 0 ? profit / sold : null, withCost: list.length }
  }
  const totals = { ...totalsFor(costed), totalInvoices: billed.length }
  const activity = billed.map((i) => monthKeyOf(ticketDate(i)))
  const months = reportMonthKeys(bounds, today, activity).map((key) => {
    const mine = costed.filter((x) => monthKeyOf(ticketDate(x.inv)) === key)
    const billedInMonth = invoicesForMonth(billed, key).length
    return { key, label: monthLabel(key), ...totalsFor(mine), totalInvoices: billedInMonth }
  })
  return { totals, months }
}

// --- Vendor spend ----------------------------------------------------------------------------
// Bills/Billed by bill date in the period (Void excluded); Paid by
// payment date in the period (cash basis — the 1099 number, payments
// on Void bills included, matching vendorPaidInYear); Open balance is
// the vendor's total open across all bills as of today. A vendor paid
// in the period for an older bill still appears (Bills 0) so 1099
// totals are complete.
export function vendorSpend(vendors, bills, billPayments, bounds) {
  const billById = new Map((bills || []).map((b) => [b.id, b]))
  const periodBills = (bills || []).filter(
    (b) => b.status !== 'Void' && inBounds(b.bill_date, bounds)
  )
  const periodPayments = (billPayments || []).filter((p) =>
    inBounds(p.payment_date, bounds)
  )
  const byVendor = new Map()
  const rowFor = (vendorId) => {
    if (!byVendor.has(vendorId)) {
      const vendor = (vendors || []).find((v) => v.id === vendorId)
      byVendor.set(vendorId, {
        vendorId,
        name: vendor?.company || '—',
        is1099: !!vendor?.is_1099,
        billCount: 0,
        billed: 0,
        paid: 0,
        openBalance: 0,
        creditBalance: 0,
        bills: [],
      })
    }
    return byVendor.get(vendorId)
  }
  for (const bill of periodBills) {
    const row = rowFor(bill.vendor_id)
    row.billCount += 1
    row.billed = roundCents(row.billed + Number(bill.amount || 0))
    row.bills.push(bill)
  }
  for (const p of periodPayments) {
    const bill = billById.get(p.bill_id)
    if (!bill) continue
    const row = rowFor(bill.vendor_id)
    row.paid = roundCents(row.paid + Number(p.amount || 0))
  }
  // Open balance is total open as of today — and a vendor whose only
  // open bills predate the period still gets a row (bug hunt H-20),
  // or the Open footer understates what the shop owes. Their period
  // Bills/Billed/Paid are $0; the row exists for the open balance.
  for (const bill of bills || []) {
    if (!isOpenBill(bill)) continue
    const row = rowFor(bill.vendor_id)
    row.openBalance = roundCents(row.openBalance + Number(bill.balance_due ?? bill.amount ?? 0))
  }
  // M-27: overpaid bills net against the vendor's open balance (a
  // vendor with only an overpayment still gets a row, negative open =
  // credit with that vendor).
  for (const bill of bills || []) {
    const credit = billOverpaymentCredit(bill)
    if (!credit) continue
    const row = rowFor(bill.vendor_id)
    row.creditBalance = roundCents(row.creditBalance + credit)
    row.openBalance = roundCents(row.openBalance - credit)
  }
  return [...byVendor.values()].sort((a, b) => b.billed - a.billed || b.paid - a.paid || b.openBalance - a.openBalance)
}

// Footer math for vendor spend (bug hunt H-20): the 1099 paid total
// sums ONLY 1099-flagged vendors — summing everyone under a 1099
// label overstates the tax number. Open sums every row, which now
// includes old-bill-only vendors, so it is the whole AP open.
export function vendorSpendTotals(rows) {
  const list = rows || []
  return {
    billCount: list.reduce((s, r) => s + (r.billCount || 0), 0),
    billed: sumAmount(list, (r) => r.billed),
    paidAll: sumAmount(list, (r) => r.paid),
    paid1099: sumAmount(list.filter((r) => r.is1099), (r) => r.paid),
    openBalance: sumAmount(list, (r) => r.openBalance),
  }
}
