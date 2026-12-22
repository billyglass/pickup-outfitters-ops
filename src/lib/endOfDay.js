import { roundCents, TAX_RATE_DEFAULT, fmtDate, chatTime, shopDayStr, normalizeLineForForm, laborAmount } from './tickets.js'
import { collectedSummary, isCollectedPayment, isCreditMethod, isVoidInvoicePayment, isUnappliedRemainder, unappliedReceived, isPriorImportPayment } from './collected.js'

// End-of-day sheet (Nov 25, 2026) — pure helpers. Mirrors Bill's
// spreadsheet exactly: Profit = Sale − Cost, % = Profit / Sale; Labor and
// Tax are tracked and totaled but never go into profit. Sale is the
// pre-tax sale (parts subtotal + labor); Tax is shown in its own column,
// the way his sheet has a separate Tax column. Cost lives per invoice
// (invoices.cost_of_goods, migration 025) and is entered ONLY on the End
// of day tab — never on the invoice form.

// Sale / Labor / Tax for one invoice, from its STORED billed figures
// (H-5) — never recomputed from current lines at today's tax rate, so
// changing the tax rate or editing lines later cannot rewrite history.
// Sale = total − tax (parts subtotal + labor); Labor = total −
// subtotal − tax. Lines are consulted only to split out legacy
// labor-kind charges that old headers folded into subtotal (sale/profit
// are unchanged; the Labor column just stops reading $0).
//
// QuickBooks open-balance imports store the tax-inclusive amount as
// subtotal with tax_total 0 — the tax split was never imported. For
// those (identified by the import marker, untouched since), Sale
// excludes an ESTIMATED embedded tax at the shop's standard 7.74%
// rate and estimatedTax flags it for the UI. Limit: this assumes the
// whole amount was taxable parts; any labor/non-taxable portion makes
// the estimate overstate tax (understate sale) somewhat. A tax-exempt
// customer's import is taken at face value. Editing the invoice after
// import (real tax_total / subtotal split) turns the estimate off.
export function invoiceSaleFigures(invoice, lines, taxRate = TAX_RATE_DEFAULT) {
  const subtotal = roundCents(Number(invoice?.subtotal) || 0)
  const storedTax = roundCents(Number(invoice?.tax_total) || 0)
  const total = roundCents(Number(invoice?.total) || 0)
  const isUntouchedImport =
    String(invoice?.internal_notes || '').includes('Imported from QuickBooks (open balance)') &&
    storedTax === 0 && subtotal === total && roundCents(Number(invoice?.labor_lump) || 0) === 0
  if (isUntouchedImport && total > 0 && !invoice?.customer_snapshot?.tax_exempt) {
    const sale = roundCents(total / (1 + TAX_RATE_DEFAULT))
    return { sale, labor: 0, tax: roundCents(total - sale), estimatedTax: true }
  }
  const derivedLabor = roundCents(total - subtotal - storedTax)
  let labor = derivedLabor
  if (lines && lines.length) {
    const lineLabor = roundCents(
      lines.reduce((sum, l) => sum + laborAmount(normalizeLineForForm(l)), 0) +
      (Number(invoice?.labor_lump) || 0)
    )
    // Legacy headers: labor sits inside subtotal, so derivedLabor is 0
    // while the lines still know the labor charge. Cap at Sale so a
    // stale line set can never invent labor beyond the billed sale.
    const saleCap = roundCents(total - storedTax)
    if (lineLabor > labor && saleCap > 0) labor = Math.min(lineLabor, saleCap)
  }
  return {
    sale: roundCents(total - storedTax),
    labor,
    tax: storedTax,
    estimatedTax: false,
  }
}

// Profit and margin for one sale. A missing cost means "not entered yet"
// — profit is null, NOT $0.00 (a $0 profit would be a lie). % is null
// when the sale is 0 (nothing to divide by).
export function profitFor(sale, cost) {
  const s = Number(sale) || 0
  const c = Number(cost)
  if (cost == null || !Number.isFinite(c) || c < 0) return { profit: null, pct: null }
  return { profit: roundCents(s - c), pct: s > 0 ? roundCents(s - c) / s : null }
}

// One row per invoice with money COLLECTED on the date (bug hunt
// C-9): real-method payments only — a Credit application is not money
// received that day, and a payment on a Void invoice never counts.
// Two payments on the same invoice the same day are ONE row. An
// invoice whose only activity that day was a credit application gets
// no auto row (it can still be added by number to enter its cost);
// when an invoice has both, creditApplied rides along so the sheet
// can mark it without counting it. payment_date is a YYYY-MM-DD
// date, so a plain string comparison is right (no timezone math).
export function collectRowsForDate(payments, date, invoices) {
  const byInvoice = new Map()
  const ensure = (id) => {
    if (!byInvoice.has(id)) byInvoice.set(id, { invoiceId: id, collected: 0, creditApplied: 0 })
    return byInvoice.get(id)
  }
  for (const p of payments || []) {
    if (String(p.payment_date || '').slice(0, 10) !== date) continue
    if (!p.invoice_id) continue
    if (isCollectedPayment(p, invoices)) {
      const row = ensure(p.invoice_id)
      row.collected = roundCents(row.collected + (Number(p.amount) || 0))
    } else if (isCreditMethod(p.method) && !isVoidInvoicePayment(p, invoices)) {
      const row = ensure(p.invoice_id)
      row.creditApplied = roundCents(row.creditApplied + (Number(p.amount) || 0))
    }
  }
  return [...byInvoice.values()].filter((r) => r.collected > 0)
}

// Cash in the door on the date, NET (bug hunt C-9): the shared
// collected rule for that single day — real-method payments on
// non-Void invoices + unapplied remainders received that day −
// refunds paid out that day. Ties to the Payments tab and Reports
// for the same date.
export function cashCollectedOn(payments, date, { credits = [], refunds = [], invoices = [] } = {}) {
  return collectedSummary({
    payments, credits, refunds, invoices,
    bounds: { start: date, end: date },
  }).netCollected
}

// Match an invoice by its number or any previous number (renumbered
// invoices stay findable). Trimmed, case-insensitive, and the "INV-"
// prefix is optional — typing just the number (1002) finds INV-1002,
// the way Bill asked Nov 25. Previous numbers normalize the same way,
// so a bare old number (105) still finds its invoice.
function normInvoiceNumber(s) {
  return String(s || '').trim().toLowerCase().replace(/^inv-?/, '')
}
export function findInvoiceByNumber(invoices, text) {
  const q = normInvoiceNumber(text)
  if (!q) return null
  return (invoices || []).find((inv) => {
    if (normInvoiceNumber(inv.number) === q) return true
    return (inv.previous_numbers || []).some((n) => normInvoiceNumber(n) === q)
  }) || null
}

// Sale day (bug hunt M-5, Bill's decision Dec 21): an invoice's Sale
// and Profit count ONCE, on its sale day — the billing date
// (issue_date) when billed; else the first real payment day (money
// actually received: non-Credit, positive, and not the QuickBooks
// prior-payments marker, which is not money received here); else the
// created date. Later collection days show cash only. Draft/Void
// have no sale day (H-5: a Draft is still being written, a Void sale
// never happened) — a Draft deposit is cash only, and when the Draft
// is billed the sale day becomes the billing date. Note the one
// moving case: a deposit on an unbilled invoice counts the sale on
// the deposit day until Complete & bill stamps a billing date, then
// the sale day is the billing date.
export function firstRealPaymentDays(payments) {
  const map = new Map()
  for (const p of payments || []) {
    if (!p.invoice_id || isCreditMethod(p.method) || isPriorImportPayment(p)) continue
    if (!(Number(p.amount) > 0)) continue
    const d = String(p.payment_date || '').slice(0, 10)
    if (!d) continue
    if (!map.has(p.invoice_id) || d < map.get(p.invoice_id)) map.set(p.invoice_id, d)
  }
  return map
}

export function saleDayOf(invoice, firstPayDays) {
  if (!invoice || invoice.status === 'Draft' || invoice.status === 'Void') return null
  const issued = String(invoice.issue_date || '').slice(0, 10)
  if (issued) return issued
  const paid = firstPayDays && typeof firstPayDays.get === 'function'
    ? firstPayDays.get(invoice.id)
    : undefined
  if (paid) return paid
  return shopDayStr(invoice.created_at) || null
}

// Invoices whose sale counts on a date, for the sold square, the
// sheet's auto rows, and Past days. Requires a real sale event — a
// billing date or a first real payment that day. The created-date
// fallback in saleDayOf only decides which sheet a manually added
// row counts on; an invoice merely created (never billed, never
// paid) is not "sold" in the square or history yet, which keeps the
// square, history, and sheet totals reconciled. firstPayDays may be
// the Map from firstRealPaymentDays or a payments array.
export function soldOnDate(invoices, firstPayDays, date) {
  const firstPay = Array.isArray(firstPayDays) ? firstRealPaymentDays(firstPayDays) : firstPayDays
  return (invoices || []).filter((inv) => {
    if (inv.status === 'Void' || inv.status === 'Draft') return false
    const basis = String(inv.issue_date || '').slice(0, 10) ||
      (firstPay && typeof firstPay.get === 'function' ? firstPay.get(inv.id) : undefined)
    return basis === date
  })
}

// Sold-today square figures from [{ sale, cost }] for the billed invoices.
// Profit and % run ONLY across invoices with a cost entered — a missing
// cost means "not entered yet", not $0. totalCost / profit / pct are null
// when no cost is entered anywhere.
export function soldSummary(figures) {
  const rows = figures || []
  const totalSold = roundCents(rows.reduce((s, f) => s + (Number(f.sale) || 0), 0))
  const costed = rows.filter((f) => f.cost != null && Number.isFinite(Number(f.cost)) && Number(f.cost) >= 0)
  const costedSale = roundCents(costed.reduce((s, f) => s + (Number(f.sale) || 0), 0))
  const totalCost = costed.length ? roundCents(costed.reduce((s, f) => s + Number(f.cost), 0)) : null
  const profit = costed.length ? roundCents(costedSale - totalCost) : null
  const pct = costed.length && costedSale > 0 ? profit / costedSale : null
  return { count: rows.length, totalSold, totalCost, profit, pct, costedCount: costed.length }
}

// Collected-sheet totals, mirroring the spreadsheet's totals row. Only
// rows WITH a cost entered contribute to ANY total — a row with no cost
// yet contributes nothing, and missingCost says how many are still
// waiting. Draft/Void rows (H-5) are marked excludedFromProfit by the
// sheet and never contribute sale/cost/profit/labor/tax, cost or not.
// Rows whose sale counts on another day (M-5, countsHere === false)
// likewise contribute nothing here — their cash still shows on the
// row and in Net cash collected — and countedElsewhere says how many.
// % is total profit / total sale.
export function collectedTotals(rows) {
  const eligible = (rows || []).filter((r) => !r.excludedFromProfit && r.countsHere !== false)
  const costed = eligible.filter((r) => r.cost != null && Number.isFinite(Number(r.cost)) && Number(r.cost) >= 0)
  const totalSale = roundCents(costed.reduce((s, r) => s + (Number(r.sale) || 0), 0))
  const totalCost = roundCents(costed.reduce((s, r) => s + Number(r.cost), 0))
  const totalProfit = roundCents(totalSale - totalCost)
  const totalLabor = roundCents(costed.reduce((s, r) => s + (Number(r.labor) || 0), 0))
  const totalTax = roundCents(costed.reduce((s, r) => s + (Number(r.tax) || 0), 0))
  return {
    totalSale,
    totalCost,
    totalProfit,
    pct: totalSale > 0 ? totalProfit / totalSale : null,
    totalLabor,
    totalTax,
    missingCost: eligible.length - costed.length,
    countedElsewhere: (rows || []).filter((r) => !r.excludedFromProfit && r.countsHere === false).length,
    excludedCount: (rows || []).filter((r) => r.excludedFromProfit).length,
    rowCount: (rows || []).length,
  }
}

// Month calendar cells for the Past days view (Nov 25): weeks of 7,
// Sunday-first, null for blank cells. Each day: { date: 'YYYY-MM-DD',
// day, active (anything collected or billed that day), isToday }.
// Built from y/m/d numbers directly — no Date parsing, so no timezone
// surprises (the weekday of a calendar date is the same in any zone).
export function calendarCells(year, month, activeDates, todayStr) {
  const active = activeDates instanceof Set ? activeDates : new Set(activeDates || [])
  const firstWeekday = new Date(year, month, 1).getDay() // 0 = Sunday
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const pad = (n) => String(n).padStart(2, '0')
  const cells = []
  for (let i = 0; i < firstWeekday; i++) cells.push(null)
  for (let d = 1; d <= daysInMonth; d++) {
    const date = `${year}-${pad(month + 1)}-${pad(d)}`
    cells.push({ date, day: d, active: active.has(date), isToday: date === todayStr })
  }
  while (cells.length % 7 !== 0) cells.push(null)
  const weeks = []
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7))
  return weeks
}

// Past days (Nov 25): one summary per date with any activity — money
// collected or a sale counted that day (M-5: billing date, else first
// real payment day; see soldOnDate) — newest first, capped at
// the most recent 60 such days so the list never runs away. This is
// how Bill checks historically whether a day (e.g. New Year's Eve)
// was worth being open: pick the date and the sheet above loads it.
// Money figures follow the same rules as the sold square (profit only
// across costed invoices); Cash is NET collected under the shared
// rule (bug hunt C-9) — real-method payments on non-Void invoices +
// unapplied remainders received − refunds — matching the sheet's cash
// line for that date exactly.
export function dayHistory(payments, invoices, linesByInvoice, taxRate, costOf, { credits = [], refunds = [] } = {}) {
  const byDate = new Map()
  const ensure = (d) => {
    if (!byDate.has(d)) byDate.set(d, { date: d, collectedIds: new Set(), billed: [] })
    return byDate.get(d)
  }
  for (const p of payments || []) {
    const d = String(p.payment_date || '').slice(0, 10)
    if (!d) continue
    if (isCollectedPayment(p, invoices) && p.invoice_id) {
      ensure(d).collectedIds.add(p.invoice_id)
    }
  }
  // A day whose only money activity was an unapplied remainder or a
  // refund still belongs in the history (its cash line is non-zero).
  const moneyDates = new Set()
  for (const c of credits || []) {
    if (!isUnappliedRemainder(c)) continue
    const d = unappliedReceived(c, payments).date
    if (d) moneyDates.add(d)
  }
  for (const r of refunds || []) {
    const d = String(r.refund_date || '').slice(0, 10)
    if (d) moneyDates.add(d)
  }
  for (const d of moneyDates) ensure(d)
  const firstPay = firstRealPaymentDays(payments)
  for (const inv of invoices || []) {
    if (inv.status === 'Void' || inv.status === 'Draft') continue
    const d = String(inv.issue_date || '').slice(0, 10) || firstPay.get(inv.id)
    if (!d) continue
    const e = ensure(d)
    const lines = linesByInvoice && typeof linesByInvoice.get === 'function' ? linesByInvoice.get(inv.id) : undefined
    const figs = invoiceSaleFigures(inv, lines, taxRate)
    e.billed.push({ sale: figs.sale, cost: costOf(inv) })
  }
  return [...byDate.values()]
    .map((e) => {
      const s = soldSummary(e.billed)
      return {
        date: e.date,
        collectedCount: e.collectedIds.size,
        cash: cashCollectedOn(payments, e.date, { credits, refunds, invoices }),
        soldCount: s.count,
        totalSold: s.totalSold,
        totalCost: s.totalCost,
        profit: s.profit,
        pct: s.pct,
        costedCount: s.costedCount,
      }
    })
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 60)
}

// Added-invoice days still open (Nov 27): a day counts as open when it
// has added invoices and no close record, and it is in the past — today
// is never auto-closed (it closes when the day ends, i.e. the next time
// the tab loads on a later day). Oldest first, duplicates removed.
export function unclosedAddedDays(addedDays, closeDays, today) {
  const closed = new Set(closeDays || [])
  return [...new Set(addedDays || [])]
    .filter((d) => d && d < today && !closed.has(d))
    .sort()
}

// One line for a closed day, e.g. "Closed by Jeff · 11/27/2026 5:42 PM"
// or "Closed automatically at end of day" when closed_by is null (the
// day closed itself). Returns '' when there is no close record. Date
// and time are both taken from the local zone so they agree with each
// other (a UTC date slice would not).
export function closeLine(close, profiles) {
  if (!close) return ''
  if (!close.closed_by) return 'Closed automatically at end of day'
  const name = (profiles || []).find((p) => p.id === close.closed_by)?.name || 'Unknown'
  if (!close.closed_at) return `Closed by ${name}`
  const localDay = shopDayStr(close.closed_at)
  if (!localDay) return `Closed by ${name}`
  return `Closed by ${name} · ${fmtDate(localDay)} ${chatTime(close.closed_at)}`.trim()
}
