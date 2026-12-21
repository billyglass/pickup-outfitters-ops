import { useEffect, useMemo, useState } from 'react'
import { store } from '../lib/store.js'
import { fmtDate, money, roundCents, filterPayments, ticketCustomerName, todayStr } from '../lib/tickets.js'
import { paymentGroupTotals } from '../lib/arExtras.js'
import { downloadCsv } from '../lib/csv.js'
import CollapsibleCard from './CollapsibleCard.jsx'

// Payments tab (Admin-only, Nov 24) — a separate area from the Invoices
// tab, so Bill's wife can reconcile against QuickBooks. One page, every
// payment anybody has taken, newest first: date, invoice, customer,
// amount, method, reference, who recorded it, note. Recording a payment
// still happens on the invoice itself (or Receive payment on the
// customer profile) — this tab is read-only, it just shows the money in
// one place. Admin-only tab, so the "collected in this view" total is
// allowed here (Sales never sees this tab, and never sees summed
// dollars anywhere else either).
//
// AR extras (Dec 21): credit refunds merge into the same list, clearly
// marked Refund (money out) — they are NEVER counted in "Collected in
// this view"; refunds get their own total line so reconciliation stays
// clean. Rows from a split payment (one check across invoices) carry a
// "split payment — part of $X" marker with the full check total, so
// one check can be matched to its rows. CSV export respects the
// filters; refund amounts export negative so a spreadsheet sum nets.
const METHODS = ['Cash', 'Check', 'Card', 'Credit', 'Other']

export default function Payments({ data, userId, onOpenInvoice }) {
  const [payments, setPayments] = useState([])
  const [refunds, setRefunds] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [method, setMethod] = useState('')
  const [recordedBy, setRecordedBy] = useState('')

  async function load() {
    setLoading(true)
    setError('')
    try {
      const [pays, refs] = await Promise.all([
        store.listAllPayments(),
        // Fails soft to empty pre-migration (028) — the tab then works
        // exactly as before, payments only.
        store.listCreditRefunds(),
      ])
      setPayments(pays)
      setRefunds(refs)
    } catch (err) {
      setError(err.message || 'Could not load payments.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Refunds normalized to the payment row shape (payment_date /
  // created_by) so the one filter + sort handles both; kind keeps
  // money-in and money-out apart everywhere below.
  const rows = useMemo(() => [
    ...payments.map((p) => ({ ...p, kind: 'payment' })),
    ...refunds.map((r) => ({
      id: `refund-${r.id}`,
      kind: 'refund',
      invoice_id: null,
      customer_id: r.customer_id || null,
      amount: r.amount,
      payment_date: r.refund_date,
      method: r.method,
      reference: r.reference,
      note: r.note,
      created_by: r.recorded_by,
      created_at: r.created_at,
    })),
  ], [payments, refunds])

  const filtered = useMemo(
    () => filterPayments(rows, { from, to, method, recordedBy }),
    [rows, from, to, method, recordedBy]
  )
  // Collected counts payments only — a refund is money out and must
  // never inflate what was collected. Refunds total on their own line.
  const collected = roundCents(filtered.filter((p) => p.kind === 'payment').reduce((s, p) => s + (Number(p.amount) || 0), 0))
  const refunded = roundCents(filtered.filter((p) => p.kind === 'refund').reduce((s, p) => s + (Number(p.amount) || 0), 0))
  // Split-payment group totals come from ALL payments, not the filtered
  // view — the marker names the full check even when a filter hides
  // some of its rows.
  const groups = useMemo(() => paymentGroupTotals(payments), [payments])
  const invoiceById = useMemo(() => new Map((data.invoices || []).map((i) => [i.id, i])), [data.invoices])
  const profileName = (id) => (data.profiles || []).find((p) => p.id === id)?.name || '—'
  const customerName = (row) => {
    if (row.kind === 'refund') {
      return (data.customers || []).find((c) => c.id === row.customer_id)?.company || '—'
    }
    const inv = invoiceById.get(row.invoice_id)
    return inv ? ticketCustomerName(inv, data.customers) : '—'
  }
  const hasFilters = from || to || method || recordedBy
  const clearFilters = () => { setFrom(''); setTo(''); setMethod(''); setRecordedBy('') }

  function exportCsv() {
    // QuickBooks-labeled columns, plain 1234.56 amounts, current
    // filters. Refunds export negative with Type=Refund so the column
    // sums to net collected in a spreadsheet.
    const headers = ['Date', 'Invoice', 'Customer', 'Amount', 'Method', 'Reference', 'Recorded by', 'Type']
    const csvRows = filtered.map((p) => {
      const inv = p.kind === 'payment' ? invoiceById.get(p.invoice_id) : null
      const amount = roundCents(Number(p.amount) || 0)
      return [
        p.payment_date ? fmtDate(p.payment_date) : '',
        inv ? inv.number : '',
        customerName(p),
        (p.kind === 'refund' ? -amount : amount).toFixed(2),
        p.method || '',
        p.reference || '',
        profileName(p.created_by),
        p.kind === 'refund' ? 'Refund' : 'Payment',
      ]
    })
    downloadCsv(`payments-${todayStr()}.csv`, headers, csvRows)
  }

  return (
    <CollapsibleCard id="payments-list" userId={userId} title={<>Payments — {filtered.length}{filtered.length !== rows.length ? ` of ${rows.length}` : ''} · Collected in this view: ${money(collected)}{refunded > 0 ? <> · Refunds in this view: ${money(refunded)} (money out)</> : ''}</>} label="Payments list">
      <p className="muted small">Every payment taken, newest first — for reconciling against QuickBooks. Payments are recorded on the invoice itself, or with Receive payment on the customer profile; this list just shows them all in one place. Credit refunds show here too, marked Refund — they never count toward Collected. Click an invoice number to open that invoice.</p>
      {error && <div className="error">{error}</div>}
      <div className="row filters" style={{ marginTop: 12 }}>
        <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From date" />
        <input type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To date" />
        <select value={method} onChange={(e) => setMethod(e.target.value)} aria-label="Filter by method">
          <option value="">All methods</option>
          {METHODS.map((m) => <option key={m}>{m}</option>)}
        </select>
        <select value={recordedBy} onChange={(e) => setRecordedBy(e.target.value)} aria-label="Filter by who recorded it">
          <option value="">Recorded by anyone</option>
          {(data.profiles || []).filter((p) => p.active !== false).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {hasFilters && <button type="button" className="btn secondary" onClick={clearFilters}>Clear filters</button>}
        <button type="button" className="btn secondary" onClick={exportCsv} disabled={filtered.length === 0}>Export (CSV)</button>
      </div>
      {loading ? (
        <p className="muted">Loading payments…</p>
      ) : rows.length === 0 ? (
        <p className="muted">No payments recorded yet — record one from an invoice&apos;s Payments section and it will show up here.</p>
      ) : filtered.length === 0 ? (
        <p className="muted">No payments match these filters.</p>
      ) : (
        <div className="table-scroll">
          <table className="list wide">
            <thead><tr><th className="nowrap">Date</th><th className="nowrap">Invoice</th><th>Customer</th><th className="num">Amount</th><th>Method</th><th>Reference</th><th>Recorded by</th><th>Note</th></tr></thead>
            <tbody>
              {filtered.map((p) => {
                const inv = p.kind === 'payment' ? invoiceById.get(p.invoice_id) : null
                const group = p.payment_group_id ? groups.get(p.payment_group_id) : null
                return (
                  <tr key={p.id}>
                    <td className="nowrap">{fmtDate(p.payment_date)}</td>
                    <td className="nowrap">
                      {p.kind === 'refund' ? (
                        <span className="pill">Refund</span>
                      ) : inv ? (
                        <button type="button" onClick={() => onOpenInvoice && onOpenInvoice(inv)} style={{ background: 'none', border: 0, padding: 0, color: 'var(--orange-dark)', textDecoration: 'underline', font: 'inherit', fontWeight: 700, cursor: 'pointer' }}>{inv.number}</button>
                      ) : '—'}
                      {group && group.count > 1 && (
                        <div className="muted small">split payment — part of ${money(group.total)} {String(p.method || '').toLowerCase() === 'check' ? 'check' : 'payment'}</div>
                      )}
                    </td>
                    <td>{customerName(p)}</td>
                    <td className="num">{p.kind === 'refund' ? `−$${money(p.amount)}` : `$${money(p.amount)}`}</td>
                    <td>{p.method || '—'}</td>
                    <td>{p.reference || '—'}</td>
                    <td>{profileName(p.created_by)}</td>
                    <td>{p.note || '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </CollapsibleCard>
  )
}
