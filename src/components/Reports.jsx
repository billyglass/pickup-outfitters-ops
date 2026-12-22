// Reports tab (Phase 4, Dec 21) — Admin-only. One period selector
// drives every report; each card states its date basis, exports to CSV
// with QuickBooks-style columns, and drills down to the exact records
// behind a number (footer totals reconcile to the clicked figure).
// Aggregation lives in src/lib/reports.js; this component loads the
// on-demand data (payments, refunds, AP) and renders.
//
// Date bases (also stated in the UI): sales/tax/profit on billed date
// (created date for an Open invoice not yet billed), collections net
// under the shared collected rule (src/lib/collected.js — ties to the
// Payments tab and End of Day), vendor Billed on bill date and Paid
// on payment date (the 1099 number).
import { useEffect, useMemo, useState } from 'react'
import { store } from '../lib/store.js'
import { downloadCsv } from '../lib/csv.js'
import { displayInvoiceStatus, fmtDate, money, roundCents, ticketCustomerName } from '../lib/tickets.js'
import { AGING_BUCKETS, agingBucketLabel, agingSummary } from '../lib/arAging.js'
import { AP_BUCKETS, apAgingSummary, apBucketLabel } from '../lib/ap.js'
import {
  REPORT_PERIODS,
  invoicesForMonth,
  paymentsByMethod,
  profitReport,
  reportPeriodBounds,
  salesByCustomer,
  salesBySalesman,
  salesSummary,
  salesTaxReport,
  topProducts,
  vendorSpend,
  vendorSpendTotals,
  yearPeriodKind,
} from '../lib/reports.js'
import { collectedSummary } from '../lib/collected.js'
import CollapsibleCard from './CollapsibleCard.jsx'
import DrillDown, { invoiceDrill } from './DrillDown.jsx'

const amt = (n) => roundCents(Number(n) || 0).toFixed(2)
const pct = (p) => (p == null ? '—' : `${(p * 100).toFixed(1)}%`)

export default function Reports({ data, today, userId, onOpenInvoice, onOpenCustomer, onJumpTab }) {
  const [period, setPeriod] = useState('year')
  const [customStart, setCustomStart] = useState('')
  const [customEnd, setCustomEnd] = useState('')
  const [payments, setPayments] = useState([])
  const [refunds, setRefunds] = useState([])
  const [credits, setCredits] = useState([])
  const [payError, setPayError] = useState('')
  const [ap, setAp] = useState({ vendors: [], bills: [], billPayments: [] })
  const [apState, setApState] = useState('loading') // loading | ready | not-ready | error
  const [apError, setApError] = useState('')
  const [drill, setDrill] = useState(null)

  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const [pays, refs, creds] = await Promise.all([
          store.listAllPayments(),
          store.listCreditRefunds(),
          store.listAllCredits(),
        ])
        if (!live) return
        setPayments(pays)
        setRefunds(refs)
        setCredits(creds)
      } catch (err) {
        if (live) setPayError(err.message || 'Could not load payments.')
      }
    })()
    ;(async () => {
      try {
        const [vendors, bills, billPayments] = await Promise.all([
          store.listVendors(),
          store.listBills(),
          store.listAllBillPayments(),
        ])
        if (!live) return
        setAp({ vendors, bills, billPayments })
        setApState('ready')
      } catch (err) {
        if (!live) return
        if (err.notReady) setApState('not-ready')
        else { setApState('error'); setApError(err.message || 'Could not load payables.') }
      }
    })()
    return () => { live = false }
  }, [])

  const bounds = useMemo(
    () => reportPeriodBounds(period, today, { start: customStart, end: customEnd }),
    [period, today, customStart, customEnd]
  )
  const boundsLabel = !bounds.start && !bounds.end
    ? 'All time'
    : bounds.start && bounds.end
      ? `${fmtDate(bounds.start)} – ${fmtDate(bounds.end)}`
      : bounds.start
        ? `From ${fmtDate(bounds.start)}`
        : `Through ${fmtDate(bounds.end)}`
  const yearKind = yearPeriodKind(period, bounds, today)
  const paidLabel = yearKind === 'full' ? 'Paid (1099 total)' : yearKind === 'ytd' ? 'Paid (1099 YTD)' : 'Paid'

  const summary = useMemo(
    () => salesSummary(data.invoices, payments, bounds, today, { credits, refunds }),
    [data.invoices, payments, credits, refunds, bounds, today]
  )
  const bySalesman = useMemo(() => salesBySalesman(summary.invoices, data.profiles), [summary.invoices, data.profiles])
  const byCustomer = useMemo(() => salesByCustomer(summary.invoices, data.customers), [summary.invoices, data.customers])
  const products = useMemo(() => topProducts(summary.invoices, data.invoiceLines), [summary.invoices, data.invoiceLines])
  const byMethod = useMemo(
    () => paymentsByMethod(payments, refunds, bounds, { credits, invoices: data.invoices }),
    [payments, refunds, credits, data.invoices, bounds]
  )
  const tax = useMemo(() => salesTaxReport(data.invoices, data.invoiceLines, bounds, today), [data.invoices, data.invoiceLines, bounds, today])
  const profit = useMemo(
    () => profitReport(data.invoices, data.invoiceLines, bounds, today, data.settings?.tax_rate),
    [data.invoices, data.invoiceLines, bounds, today, data.settings]
  )
  const vendorRows = useMemo(
    () => (apState === 'ready' ? vendorSpend(ap.vendors, ap.bills, ap.billPayments, bounds) : []),
    [ap, apState, bounds]
  )
  const vendorTotals = useMemo(() => vendorSpendTotals(vendorRows), [vendorRows])
  const arAging = useMemo(() => agingSummary(data.invoices, today), [data.invoices, today])
  const apAging = useMemo(
    () => (apState === 'ready' ? apAgingSummary(ap.bills, today) : null),
    [ap, apState, today]
  )
  const invoiceById = useMemo(() => new Map((data.invoices || []).map((i) => [i.id, i])), [data.invoices])
  const profileName = (id) => (data.profiles || []).find((p) => p.id === id)?.name || '—'

  // --- Drill-down builders -------------------------------------------------
  const toggleDrill = (next) => setDrill((cur) => (cur?.key === next.key ? null : next))
  const drillInvoices = (source, key, title, invoices, amountLabel, amountOf, footerLabel) =>
    toggleDrill({
      source, key, title, footerLabel, countLabel: 'invoices',
      subtitle: `${boundsLabel} — click an invoice number to open it.`,
      ...invoiceDrill(invoices, data.customers, { amountLabel, amountOf, onOpenInvoice }),
    })
  const drillPayments = (source, key, title, pays, footerLabel) =>
    toggleDrill({
      source, key, title, footerLabel, countLabel: 'payments',
      subtitle: `${boundsLabel} — click an invoice number to open it.`,
      columns: [
        { label: 'Date' }, { label: 'Invoice' }, { label: 'Customer' },
        { label: 'Method' }, { label: 'Reference' }, { label: 'Recorded by' }, { label: 'Amount', num: true },
      ],
      rows: [...pays]
        .sort((a, b) => String(b.payment_date || '').localeCompare(String(a.payment_date || '')))
        .map((p) => {
          const inv = invoiceById.get(p.invoice_id)
          return {
            key: p.id,
            amount: Number(p.amount) || 0,
            cells: [
              fmtDate(p.payment_date),
              inv && onOpenInvoice
                ? <button type="button" className="metric-link" onClick={() => onOpenInvoice(inv)} title="Open invoice">{inv.number}</button>
                : inv?.number || '—',
              inv ? ticketCustomerName(inv, data.customers) : '—',
              p.method || '—',
              p.reference || '—',
              profileName(p.created_by),
              `$${money(p.amount)}`,
            ],
          }
        }),
    })
  // Collected drill-down (bug hunt C-9): the exact money behind a net
  // collected figure — real payments + unapplied remainders − refunds,
  // footer footing to the clicked number.
  const drillCollected = (source, key, title, c, footerLabel = 'Net collected') => {
    const payRows = (c.paymentItems || []).map((p) => {
      const inv = invoiceById.get(p.invoice_id)
      return {
        key: p.id,
        date: p.payment_date,
        amount: Number(p.amount) || 0,
        cells: [
          fmtDate(p.payment_date),
          inv && onOpenInvoice
            ? <button type="button" className="metric-link" onClick={() => onOpenInvoice(inv)} title="Open invoice">{inv.number}</button>
            : inv?.number || '—',
          inv ? ticketCustomerName(inv, data.customers) : '—',
          p.method || '—',
          p.reference || '—',
          profileName(p.created_by),
          `$${money(p.amount)}`,
        ],
      }
    })
    const unappliedRows = (c.unappliedItems || []).map((x) => ({
      key: `unapplied-${x.credit.id}`,
      date: x.date,
      amount: x.amount,
      cells: [
        fmtDate(x.date),
        <span className="pill">On account</span>,
        (data.customers || []).find((cu) => cu.id === x.credit.customer_id)?.company || '—',
        x.method,
        x.credit.reference || '—',
        profileName(x.credit.created_by),
        `$${money(x.amount)}`,
      ],
    }))
    const refundRows = (c.refundItems || []).map((r) => ({
      key: `refund-${r.id}`,
      date: r.refund_date,
      amount: -(Number(r.amount) || 0),
      cells: [
        fmtDate(r.refund_date),
        <span className="pill">Refund</span>,
        (data.customers || []).find((cu) => cu.id === r.customer_id)?.company || '—',
        r.method || '—',
        r.reference || '—',
        profileName(r.recorded_by),
        `−$${money(r.amount)}`,
      ],
    }))
    toggleDrill({
      source, key, title, footerLabel, countLabel: 'items',
      subtitle: `${boundsLabel} — money received, minus refunds. Credit applied and void-invoice payments never count.`,
      columns: [
        { label: 'Date' }, { label: 'Invoice' }, { label: 'Customer' },
        { label: 'Method' }, { label: 'Reference' }, { label: 'Recorded by' }, { label: 'Amount', num: true },
      ],
      rows: [...payRows, ...unappliedRows, ...refundRows]
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))),
    })
  }
  const drillRefunds = () =>
    toggleDrill({
      source: 'payments', key: 'refunds', title: `Refunds — $${money(byMethod.refunds.total)} out`,
      footerLabel: 'Refunds (money out)', countLabel: 'refunds',
      subtitle: boundsLabel,
      columns: [
        { label: 'Date' }, { label: 'Customer' }, { label: 'Method' },
        { label: 'Reference' }, { label: 'Recorded by' }, { label: 'Amount', num: true },
      ],
      rows: [...byMethod.refunds.items]
        .sort((a, b) => String(b.refund_date || '').localeCompare(String(a.refund_date || '')))
        .map((r) => ({
          key: r.id,
          amount: -(Number(r.amount) || 0),
          cells: [
            fmtDate(r.refund_date),
            (data.customers || []).find((c) => c.id === r.customer_id)?.company || '—',
            r.method || '—',
            r.reference || '—',
            profileName(r.recorded_by),
            `−$${money(r.amount)}`,
          ],
        })),
    })
  const drillBills = (row) =>
    toggleDrill({
      source: 'vendors', key: `vendor-${row.vendorId}`,
      title: `${row.name} — $${money(row.billed)} billed`,
      footerLabel: 'Total billed', countLabel: 'bills',
      subtitle: `${boundsLabel} — bills by bill date. Paid is cash-basis by payment date.`,
      columns: [
        { label: 'Bill' }, { label: 'Bill date' }, { label: 'Due date' },
        { label: 'Category' }, { label: 'Status' }, { label: 'Balance', num: true }, { label: 'Amount', num: true },
      ],
      rows: [...row.bills]
        .sort((a, b) => String(b.bill_date || '').localeCompare(String(a.bill_date || '')))
        .map((b) => ({
          key: b.id,
          amount: Number(b.amount) || 0,
          cells: [
            b.bill_number || '—',
            fmtDate(b.bill_date),
            b.due_date ? fmtDate(b.due_date) : '—',
            b.category || '—',
            displayInvoiceStatus(b.status),
            `$${money(b.balance_due ?? b.amount)}`,
            `$${money(b.amount)}`,
          ],
        })),
    })
  const drillPanel = (source) =>
    drill?.source === source ? (
      <DrillDown
        title={drill.title} subtitle={drill.subtitle} columns={drill.columns} rows={drill.rows}
        footerLabel={drill.footerLabel} countLabel={drill.countLabel} onClose={() => setDrill(null)}
      />
    ) : null

  const exportBtn = (fn, disabled) => (
    <button type="button" className="btn secondary small" onClick={fn} disabled={disabled}>Export CSV</button>
  )
  const fileTag = `${period}-${today}`

  return (
    <div>
      <div className="row-between" style={{ marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>Reports</h2>
        <span className="muted small">Admin only — {boundsLabel}</span>
      </div>
      <div className="row" role="group" aria-label="Report period" style={{ marginBottom: 16 }}>
        {REPORT_PERIODS.map((p) => (
          <button
            key={p.id} type="button"
            className={period === p.id ? 'btn small' : 'btn secondary small'}
            onClick={() => { setPeriod(p.id); setDrill(null) }}
          >
            {p.label}
          </button>
        ))}
        {period === 'custom' && (
          <>
            <input type="date" value={customStart} onChange={(e) => { setCustomStart(e.target.value); setDrill(null) }} aria-label="Custom start date" style={{ width: 'auto' }} />
            <span className="muted">to</span>
            <input type="date" value={customEnd} onChange={(e) => { setCustomEnd(e.target.value); setDrill(null) }} aria-label="Custom end date" style={{ width: 'auto' }} />
          </>
        )}
      </div>
      {payError && <div className="error">{payError}</div>}

      {/* a. Sales summary */}
      <CollapsibleCard
        id="reports-sales" userId={userId} title="Sales summary" label="Sales summary"
        headerExtra={exportBtn(() => downloadCsv(`sales-summary-${fileTag}.csv`,
          ['Month', 'Invoices', 'Billed', 'Net collected', 'Tax'],
          [...summary.months.map((m) => [m.label, m.count, amt(m.billed), amt(m.collected), amt(m.tax)]),
           ['TOTAL', summary.kpis.count, amt(summary.kpis.billed), amt(summary.kpis.collected), amt(summary.kpis.tax)]]),
          summary.months.length === 0)}
      >
        <p className="muted small">Billed, tax, and count by billed date — an Open invoice not yet billed counts on its created date; Draft and Void excluded. Net collected is money actually received in the period (real payments plus anything left on account, minus refunds; credit applied never counts again) and ties to Payments by method, the Payments tab, and End of Day. Click a figure or month for the records behind it.</p>
        <div className="stat-strip">
          <button type="button" className="stat" title="See the invoices behind this number" onClick={() => drillInvoices('sales', 'kpi-billed', `Total billed — $${money(summary.kpis.billed)}`, summary.invoices, 'Total', (i) => Number(i.total || 0), 'Total billed')}>
            <span className="num">${money(summary.kpis.billed)}</span><span className="label">Total billed</span>
          </button>
          <button type="button" className="stat" title="See the money behind this number" onClick={() => drillCollected('sales', 'kpi-collected', `Net collected — $${money(summary.kpis.collected)}`, summary.collected)}>
            <span className="num">${money(summary.kpis.collected)}</span><span className="label">Net collected</span>
          </button>
          <button type="button" className="stat" title="See the invoices behind this number" onClick={() => drillInvoices('sales', 'kpi-tax', `Tax collected — $${money(summary.kpis.tax)}`, summary.invoices.filter((i) => Number(i.tax_total || 0) !== 0), 'Tax', (i) => Number(i.tax_total || 0), 'Tax collected')}>
            <span className="num">${money(summary.kpis.tax)}</span><span className="label">Tax collected</span>
          </button>
          <div className="stat"><span className="num">${money(summary.kpis.avg)}</span><span className="label">Avg ticket</span></div>
          <button type="button" className="stat" title="See the invoices behind this number" onClick={() => drillInvoices('sales', 'kpi-count', `Invoices — ${summary.kpis.count}`, summary.invoices, 'Total', (i) => Number(i.total || 0), 'Invoices in period')}>
            <span className="num">{summary.kpis.count}</span><span className="label">Invoices</span>
          </button>
        </div>
        {summary.months.length === 0 ? (
          <p className="muted">No sales in this period yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="list report">
              <thead><tr><th>Month</th><th className="num">Invoices</th><th className="num">Billed</th><th className="num">Net collected</th><th className="num">Tax</th></tr></thead>
              <tbody>
                {summary.months.map((m) => (
                  <tr key={m.key}>
                    <td>
                      <button type="button" className="metric-link" title="See this month's invoices" onClick={() => drillInvoices('sales', `month-${m.key}`, `Billed in ${m.label} — $${money(m.billed)}`, invoicesForMonth(summary.invoices, m.key), 'Total', (i) => Number(i.total || 0), 'Total billed')}>
                        {m.label}
                      </button>
                    </td>
                    <td className="num">{m.count}</td>
                    <td className="num">${money(m.billed)}</td>
                    <td className="num">
                      <button type="button" className="metric-link" title="See this month's collected money" onClick={() => drillCollected('sales', `month-pay-${m.key}`, `Net collected in ${m.label} — $${money(m.collected)}`, collectedSummary({
                        payments, credits, refunds, invoices: data.invoices,
                        bounds: {
                          start: bounds.start && bounds.start > `${m.key}-01` ? bounds.start : `${m.key}-01`,
                          end: bounds.end && bounds.end < `${m.key}-31` ? bounds.end : `${m.key}-31`,
                        },
                      }))}>
                        ${money(m.collected)}
                      </button>
                    </td>
                    <td className="num">${money(m.tax)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td><strong>Total</strong></td>
                  <td className="num"><strong>{summary.kpis.count}</strong></td>
                  <td className="num"><strong>${money(summary.kpis.billed)}</strong></td>
                  <td className="num"><strong>${money(summary.kpis.collected)}</strong></td>
                  <td className="num"><strong>${money(summary.kpis.tax)}</strong></td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        {drillPanel('sales')}
      </CollapsibleCard>

      {/* b. Sales by salesman */}
      <CollapsibleCard
        id="reports-salesman" userId={userId} title="Sales by salesman" label="Sales by salesman"
        headerExtra={exportBtn(() => downloadCsv(`sales-by-salesman-${fileTag}.csv`,
          ['Salesman', 'Invoices', 'Billed', 'Collected', 'Open balance'],
          bySalesman.map((r) => [r.name, r.invoiceCount, amt(r.billed), amt(r.collected), amt(r.open)])),
          bySalesman.length === 0)}
      >
        <p className="muted small">Invoices by billed date (created date for an Open invoice not yet billed; Draft and Void excluded). A ticket shared by two salesmen counts in full for each of them. Collected and Open are invoice-basis — total minus balance on these invoices as of today, not money received in the period.</p>
        {bySalesman.length === 0 ? (
          <p className="muted">No sales in this period yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="list report">
              <thead><tr><th>Salesman</th><th className="num">Invoices</th><th className="num">Billed</th><th className="num">Collected</th><th className="num">Open balance</th></tr></thead>
              <tbody>
                {bySalesman.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <button type="button" className="metric-link" title="See the invoices behind this number" onClick={() => drillInvoices('salesman', `salesman-${r.id}`, `${r.name} — $${money(r.billed)} billed`, r.invoices, 'Total', (i) => Number(i.total || 0), 'Total billed')}>
                        {r.name}
                      </button>
                    </td>
                    <td className="num">{r.invoiceCount}</td>
                    <td className="num">${money(r.billed)}</td>
                    <td className="num">${money(r.collected)}</td>
                    <td className="num">${money(r.open)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {drillPanel('salesman')}
      </CollapsibleCard>

      {/* c. Sales by customer */}
      <CollapsibleCard
        id="reports-customer" userId={userId} title="Sales by customer (top 25)" label="Sales by customer"
        headerExtra={exportBtn(() => downloadCsv(`sales-by-customer-${fileTag}.csv`,
          ['Customer', 'Invoices', 'Billed', 'Collected', 'Open balance'],
          byCustomer.map((r) => [r.walkIn ? `${r.name} (Walk-in)` : r.name, r.invoiceCount, amt(r.billed), amt(r.collected), amt(r.open)])),
          byCustomer.length === 0)}
      >
        <p className="muted small">Invoices by billed date (created date for an Open invoice not yet billed; Draft and Void excluded). Click a customer for their profile, or the billed amount for the invoices. Collected and Open are invoice-basis — total minus balance on these invoices as of today, not money received in the period.</p>
        {byCustomer.length === 0 ? (
          <p className="muted">No sales in this period yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="list report">
              <thead><tr><th>Customer</th><th className="num">Invoices</th><th className="num">Billed</th><th className="num">Collected</th><th className="num">Open balance</th></tr></thead>
              <tbody>
                {byCustomer.map((r) => (
                  <tr key={r.key}>
                    <td>
                      {r.customerId && onOpenCustomer ? (
                        <button type="button" className="metric-link" title="Open customer profile" onClick={() => onOpenCustomer(r.customerId)}>
                          {r.name}
                        </button>
                      ) : (
                        <strong>{r.walkIn ? `${r.name} (Walk-in)` : r.name}</strong>
                      )}
                    </td>
                    <td className="num">{r.invoiceCount}</td>
                    <td className="num">
                      <button type="button" className="metric-link" title="See the invoices behind this number" onClick={() => drillInvoices('customer', `customer-${r.key}`, `${r.walkIn ? `${r.name} (Walk-in)` : r.name} — $${money(r.billed)} billed`, r.invoices, 'Total', (i) => Number(i.total || 0), 'Total billed')}>
                        ${money(r.billed)}
                      </button>
                    </td>
                    <td className="num">${money(r.collected)}</td>
                    <td className="num">${money(r.open)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {drillPanel('customer')}
      </CollapsibleCard>

      {/* d. Top products */}
      <CollapsibleCard
        id="reports-products" userId={userId} title="Top products (top 25)" label="Top products"
        headerExtra={exportBtn(() => downloadCsv(`top-products-${fileTag}.csv`,
          ['Description', 'Part No.', 'Units', 'Revenue'],
          products.map((r) => [r.description, r.partNumber, amt(r.units), amt(r.revenue)])),
          products.length === 0)}
      >
        <p className="muted small">Line revenue (parts only, before tax and labor) on invoices in the period by billed date (created date for an Open invoice not yet billed; Draft and Void excluded), grouped by part number when there is one.</p>
        {products.length === 0 ? (
          <p className="muted">No product lines billed in this period yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="list report">
              <thead><tr><th>Description</th><th>Part No.</th><th className="num">Units</th><th className="num">Revenue</th></tr></thead>
              <tbody>
                {products.map((r) => (
                  <tr key={r.key}>
                    <td>{r.description}</td>
                    <td>{r.partNumber || '—'}</td>
                    <td className="num">{Number.isInteger(r.units) ? r.units : r.units.toFixed(2)}</td>
                    <td className="num">${money(r.revenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CollapsibleCard>

      {/* e. Payments by method */}
      <CollapsibleCard
        id="reports-payments" userId={userId} title="Payments by method" label="Payments by method"
        headerExtra={exportBtn(() => downloadCsv(`payments-by-method-${fileTag}.csv`,
          ['Method', 'Payments', 'Collected'],
          [...byMethod.rows.map((r) => [r.method, r.count, amt(r.total)]),
           ...(byMethod.unapplied.count ? [['of which left on account (unapplied)', byMethod.unapplied.count, amt(byMethod.unapplied.total)]] : []),
           ['GROSS COLLECTED', '', amt(byMethod.collected)],
           ...(byMethod.refunds.count ? [['Refunds', byMethod.refunds.count, amt(-byMethod.refunds.total)]] : []),
           ['NET COLLECTED', '', amt(byMethod.net)],
           ...(byMethod.creditApplied.count ? [['Credit applied (not counted)', byMethod.creditApplied.count, amt(byMethod.creditApplied.total)]] : []),
           ...(byMethod.priorImport.count ? [['Prior payments in QuickBooks (not counted)', byMethod.priorImport.count, amt(byMethod.priorImport.total)]] : []),
           ...(byMethod.voidPayments.count ? [['Payments on void invoices (not counted)', byMethod.voidPayments.count, amt(byMethod.voidPayments.total)]] : [])]),
          byMethod.rows.length === 0 && byMethod.refunds.count === 0 && byMethod.creditApplied.count === 0 && byMethod.voidPayments.count === 0 && byMethod.priorImport.count === 0)}
      >
        <p className="muted small">Money actually received in the period, by the method it arrived — including anything left on account as unapplied credit. Credit applied is its own non-cash line and never counts (it was counted when the money arrived); prior payments already collected in QuickBooks and payments on void invoices are flagged and excluded. Net collected reconciles with the Payments tab and End of Day for the same dates. Click a method for the money behind it.</p>
        {byMethod.rows.length === 0 && byMethod.refunds.count === 0 && byMethod.creditApplied.count === 0 && byMethod.voidPayments.count === 0 && byMethod.priorImport.count === 0 ? (
          <p className="muted">No payments taken in this period yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="list report">
              <thead><tr><th>Method</th><th className="num">Payments</th><th className="num">Collected</th></tr></thead>
              <tbody>
                {byMethod.rows.map((r) => (
                  <tr key={r.method}>
                    <td>
                      <button type="button" className="metric-link" title="See the money behind this number" onClick={() => drillCollected('payments', `method-${r.method}`, `${r.method} — $${money(r.total)} collected`, { paymentItems: r.payments, unappliedItems: r.unapplied, refundItems: [] }, 'Collected')}>
                        {r.method}
                      </button>
                      {r.unapplied.length > 0 && (
                        <div className="muted small">incl. ${money(roundCents(r.unapplied.reduce((s, x) => s + x.amount, 0)))} left on account</div>
                      )}
                    </td>
                    <td className="num">{r.count}</td>
                    <td className="num">${money(r.total)}</td>
                  </tr>
                ))}
                {byMethod.creditApplied.count > 0 && (
                  <tr>
                    <td>
                      <button type="button" className="metric-link" title="See the credit applications behind this number" onClick={() => drillPayments('payments', 'credit-applied', `Credit applied — $${money(byMethod.creditApplied.total)} (not counted)`, byMethod.creditApplied.items, 'Credit applied (not counted)')}>
                        Credit applied (not counted)
                      </button>
                    </td>
                    <td className="num">{byMethod.creditApplied.count}</td>
                    <td className="num">${money(byMethod.creditApplied.total)}</td>
                  </tr>
                )}
                {byMethod.priorImport.count > 0 && (
                  <tr>
                    <td>
                      <button type="button" className="metric-link" title="See the prior QuickBooks payments behind this number" onClick={() => drillPayments('payments', 'prior-import', `Prior payments in QuickBooks — $${money(byMethod.priorImport.total)} (not counted)`, byMethod.priorImport.items, 'Prior payments (not counted)')}>
                        Prior payments in QuickBooks (not counted)
                      </button>
                    </td>
                    <td className="num">{byMethod.priorImport.count}</td>
                    <td className="num">${money(byMethod.priorImport.total)}</td>
                  </tr>
                )}
                {byMethod.voidPayments.count > 0 && (
                  <tr>
                    <td>
                      <button type="button" className="metric-link" title="See the void-invoice payments behind this number" onClick={() => drillPayments('payments', 'void-payments', `Payments on void invoices — $${money(byMethod.voidPayments.total)} (not counted)`, byMethod.voidPayments.items, 'Void-invoice payments (not counted)')}>
                        Payments on void invoices (not counted)
                      </button>
                    </td>
                    <td className="num">{byMethod.voidPayments.count}</td>
                    <td className="num">${money(byMethod.voidPayments.total)}</td>
                  </tr>
                )}
                {byMethod.refunds.count > 0 && (
                  <tr>
                    <td>
                      <button type="button" className="metric-link" title="See the refunds behind this number" onClick={drillRefunds}>
                        Refunds (money out)
                      </button>
                    </td>
                    <td className="num">{byMethod.refunds.count}</td>
                    <td className="num">−${money(byMethod.refunds.total)}</td>
                  </tr>
                )}
              </tbody>
              <tfoot>
                <tr>
                  <td><strong>Gross collected</strong></td>
                  <td className="num" />
                  <td className="num"><strong>${money(byMethod.collected)}</strong></td>
                </tr>
                <tr>
                  <td><strong>Net collected</strong></td>
                  <td className="num" />
                  <td className="num"><strong>${money(byMethod.net)}</strong></td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        {drillPanel('payments')}
      </CollapsibleCard>

      {/* f. Sales tax */}
      <CollapsibleCard
        id="reports-tax" userId={userId} title="Sales tax" label="Sales tax"
        headerExtra={exportBtn(() => downloadCsv(`sales-tax-${fileTag}.csv`,
          ['Month', 'Taxable sales', 'Tax collected', 'Non-taxable sales', 'Labor (not taxed)', 'Total billed'],
          [...tax.months.map((m) => [m.label, amt(m.taxable), amt(m.tax), amt(m.nonTaxable), amt(m.labor), amt(m.billed)]),
           ['TOTAL', amt(tax.totals.taxable), amt(tax.totals.tax), amt(tax.totals.nonTaxable), amt(tax.totals.labor), amt(tax.totals.billed)]]),
          tax.months.length === 0)}
      >
        <p className="muted small">For the tax filing — invoices by billed date, with an Open invoice not yet billed counting on its created date (Draft and Void excluded), so a not-yet-billed sale can appear before its terms clock starts. Taxable sales are taxable parts only; labor is never taxed. The four parts tie back to total billed. Imported QuickBooks balances carry no tax split, so they sit in non-taxable sales.</p>
        <div className="stat-strip">
          <div className="stat"><span className="num">${money(tax.totals.taxable)}</span><span className="label">Taxable sales</span></div>
          <div className="stat"><span className="num">${money(tax.totals.tax)}</span><span className="label">Tax collected</span></div>
          <div className="stat"><span className="num">${money(tax.totals.nonTaxable)}</span><span className="label">Non-taxable sales</span></div>
          <div className="stat"><span className="num">${money(tax.totals.labor)}</span><span className="label">Labor (not taxed)</span></div>
        </div>
        {tax.months.length === 0 ? (
          <p className="muted">No sales in this period yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="list report">
              <thead><tr><th>Month</th><th className="num">Taxable sales</th><th className="num">Tax collected</th><th className="num">Non-taxable sales</th><th className="num">Labor</th><th className="num">Total billed</th></tr></thead>
              <tbody>
                {tax.months.map((m) => (
                  <tr key={m.key}>
                    <td><strong>{m.label}</strong></td>
                    <td className="num">${money(m.taxable)}</td>
                    <td className="num">${money(m.tax)}</td>
                    <td className="num">${money(m.nonTaxable)}</td>
                    <td className="num">${money(m.labor)}</td>
                    <td className="num">${money(m.billed)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td><strong>Total</strong></td>
                  <td className="num"><strong>${money(tax.totals.taxable)}</strong></td>
                  <td className="num"><strong>${money(tax.totals.tax)}</strong></td>
                  <td className="num"><strong>${money(tax.totals.nonTaxable)}</strong></td>
                  <td className="num"><strong>${money(tax.totals.labor)}</strong></td>
                  <td className="num"><strong>${money(tax.totals.billed)}</strong></td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </CollapsibleCard>

      {/* g. Profit */}
      <CollapsibleCard
        id="reports-profit" userId={userId} title="Profit (End of Day costs)" label="Profit"
        headerExtra={exportBtn(() => downloadCsv(`profit-${fileTag}.csv`,
          ['Month', 'Invoices with cost', 'Invoices billed', 'Sold', 'Cost', 'Profit', 'Profit %'],
          [...profit.months.map((m) => [m.label, m.withCost, m.totalInvoices, amt(m.sold), amt(m.cost), amt(m.profit), m.pct == null ? '' : (m.pct * 100).toFixed(1)]),
           ['TOTAL', profit.totals.withCost, profit.totals.totalInvoices, amt(profit.totals.sold), amt(profit.totals.cost), amt(profit.totals.profit), profit.totals.pct == null ? '' : (profit.totals.pct * 100).toFixed(1)]]),
          profit.months.length === 0)}
      >
        <p className="muted small">Invoices by billed date (created date for an Open invoice not yet billed; Draft and Void excluded), End of Day convention: Sold is pre-tax (parts + labor), Profit = Sold − Cost. Only invoices with cost entered count — cost is entered on {profit.totals.withCost} of {profit.totals.totalInvoices} invoices billed in this period, so treat the profit as covering those {profit.totals.withCost} only.</p>
        <div className="stat-strip">
          <div className="stat"><span className="num">${money(profit.totals.sold)}</span><span className="label">Sold</span></div>
          <div className="stat"><span className="num">${money(profit.totals.cost)}</span><span className="label">Cost</span></div>
          <div className="stat"><span className="num">${money(profit.totals.profit)}</span><span className="label">Profit</span></div>
          <div className="stat"><span className="num">{pct(profit.totals.pct)}</span><span className="label">Profit %</span></div>
        </div>
        {profit.months.length === 0 ? (
          <p className="muted">No sales in this period yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="list report">
              <thead><tr><th>Month</th><th className="num">Cost on</th><th className="num">Sold</th><th className="num">Cost</th><th className="num">Profit</th><th className="num">%</th></tr></thead>
              <tbody>
                {profit.months.map((m) => (
                  <tr key={m.key}>
                    <td><strong>{m.label}</strong></td>
                    <td className="num">{m.withCost} of {m.totalInvoices}</td>
                    <td className="num">${money(m.sold)}</td>
                    <td className="num">${money(m.cost)}</td>
                    <td className="num">${money(m.profit)}</td>
                    <td className="num">{pct(m.pct)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td><strong>Total</strong></td>
                  <td className="num"><strong>{profit.totals.withCost} of {profit.totals.totalInvoices}</strong></td>
                  <td className="num"><strong>${money(profit.totals.sold)}</strong></td>
                  <td className="num"><strong>${money(profit.totals.cost)}</strong></td>
                  <td className="num"><strong>${money(profit.totals.profit)}</strong></td>
                  <td className="num"><strong>{pct(profit.totals.pct)}</strong></td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </CollapsibleCard>

      {/* h. Vendor spend */}
      <CollapsibleCard
        id="reports-vendors" userId={userId} title="Vendor spend" label="Vendor spend"
        headerExtra={exportBtn(() => downloadCsv(`vendor-spend-${fileTag}.csv`,
          ['Vendor', '1099', 'Bills', 'Billed', paidLabel, 'Open balance'],
          [...vendorRows.map((r) => [r.name, r.is1099 ? 'Yes' : 'No', r.billCount, amt(r.billed), amt(r.paid), amt(r.openBalance)]),
           ['TOTAL — all vendors', '', vendorTotals.billCount, amt(vendorTotals.billed), amt(vendorTotals.paidAll), amt(vendorTotals.openBalance)],
           ...(yearKind ? [[`${paidLabel} — 1099 vendors only`, '', '', '', amt(vendorTotals.paid1099), '']] : [])]),
          vendorRows.length === 0)}
      >
        <p className="muted small">Bills and Billed by bill date (Void excluded). {paidLabel} is by payment date — cash actually paid out, the 1099 basis{yearKind ? ', and its footer total sums 1099-flagged vendors only' : ''}. Open balance is each vendor&apos;s total open as of today; a vendor whose only open bills predate the period still appears (with $0 period activity) so the Open total is everything owed. Click a vendor for their bills in the period.</p>
        {apState === 'loading' ? (
          <p className="muted">Loading payables…</p>
        ) : apState === 'not-ready' ? (
          <p className="muted">Payables isn&apos;t ready yet — the update is still deploying. Vendor spend will appear here once it lands.</p>
        ) : apState === 'error' ? (
          <div className="error">{apError}</div>
        ) : vendorRows.length === 0 ? (
          <p className="muted">No vendor bills or payments in this period yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="list report">
              <thead><tr><th>Vendor</th><th className="num">Bills</th><th className="num">Billed</th><th className="num">{paidLabel}</th><th className="num">Open balance</th></tr></thead>
              <tbody>
                {vendorRows.map((r) => (
                  <tr key={r.vendorId}>
                    <td>
                      <button type="button" className="metric-link" title="See this vendor's bills in the period" onClick={() => drillBills(r)}>
                        {r.name}
                      </button>
                      {r.is1099 && <> <span className="pill">1099</span></>}
                    </td>
                    <td className="num">{r.billCount}</td>
                    <td className="num">${money(r.billed)}</td>
                    <td className="num">${money(r.paid)}</td>
                    <td className="num">${money(r.openBalance)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td><strong>Total — all vendors</strong></td>
                  <td className="num"><strong>{vendorTotals.billCount}</strong></td>
                  <td className="num"><strong>${money(vendorTotals.billed)}</strong></td>
                  <td className="num"><strong>${money(vendorTotals.paidAll)}</strong></td>
                  <td className="num"><strong>${money(vendorTotals.openBalance)}</strong></td>
                </tr>
                {yearKind && (
                  <tr>
                    <td><strong>{paidLabel} — 1099 vendors only</strong></td>
                    <td className="num" />
                    <td className="num" />
                    <td className="num"><strong>${money(vendorTotals.paid1099)}</strong></td>
                    <td className="num" />
                  </tr>
                )}
              </tfoot>
            </table>
          </div>
        )}
        {drillPanel('vendors')}
      </CollapsibleCard>

      {/* i. Aging snapshot */}
      <CollapsibleCard
        id="reports-aging" userId={userId} title="Aging snapshot (as of today)" label="Aging snapshot"
        headerExtra={exportBtn(() => downloadCsv(`aging-snapshot-${today}.csv`,
          ['Section', 'Bucket', 'Amount'],
          [
            ...AGING_BUCKETS.map((b) => ['Receivables', agingBucketLabel(b), amt(arAging.buckets[b])]),
            ['Receivables', 'Total open', amt(arAging.total)],
            ...(arAging.creditsTotal > 0 ? [
              ['Receivables', 'Credits (overpaid)', amt(arAging.creditsTotal)],
              ['Receivables', 'Net open after credits', amt(arAging.netTotal)],
            ] : []),
            ...(apAging ? [
              ...AP_BUCKETS.map((b) => ['Payables', apBucketLabel(b), amt(apAging.buckets[b])]),
              ['Payables', 'Total open', amt(apAging.total)],
              ['Payables', 'Overdue', amt(apAging.overdue)],
            ] : []),
          ]),
          false)}
      >
        <p className="muted small">Not period-bound — where receivables and payables stand right now.</p>
        <div className="row-between" style={{ alignItems: 'flex-start' }}>
          <div>
            <h3 style={{ margin: '0 0 8px', fontSize: 15 }}>Receivables — ${money(arAging.total)} open</h3>
            <div className="stat-strip">
              {AGING_BUCKETS.map((b) => (
                <div className="stat" key={b}><span className="num">${money(arAging.buckets[b])}</span><span className="label">{agingBucketLabel(b)}</span></div>
              ))}
              {arAging.creditsTotal > 0 && (
                <>
                  <div className="stat"><span className="num">${money(arAging.creditsTotal)}</span><span className="label">Credits (overpaid)</span></div>
                  <div className="stat"><span className="num">${money(arAging.netTotal)}</span><span className="label">Net open after credits</span></div>
                </>
              )}
            </div>
            {onJumpTab && <button type="button" className="btn secondary small" onClick={() => onJumpTab('ar')}>Open Receivables →</button>}
          </div>
          <div>
            <h3 style={{ margin: '0 0 8px', fontSize: 15 }}>Payables{apAging ? ` — $${money(apAging.total)} open` : ''}</h3>
            {apState === 'loading' ? (
              <p className="muted">Loading payables…</p>
            ) : apState === 'not-ready' ? (
              <p className="muted">Payables isn&apos;t ready yet — the update is still deploying.</p>
            ) : apState === 'error' ? (
              <div className="error">{apError}</div>
            ) : apAging && (
              <>
                <div className="stat-strip">
                  {AP_BUCKETS.map((b) => (
                    <div className="stat" key={b}><span className="num">${money(apAging.buckets[b])}</span><span className="label">{apBucketLabel(b)}</span></div>
                  ))}
                  <div className="stat"><span className="num">${money(apAging.overdue)}</span><span className="label">Overdue</span></div>
                </div>
                {onJumpTab && <button type="button" className="btn secondary small" onClick={() => onJumpTab('ap')}>Open Payables →</button>}
              </>
            )}
          </div>
        </div>
      </CollapsibleCard>
    </div>
  )
}
