import { useEffect, useMemo, useState } from 'react'
import { store } from '../lib/store.js'
import { fmtDate, money, roundCents, filterPayments, ticketCustomerName, todayStr } from '../lib/tickets.js'
import { collectedSummary, groupNeedsMarker, isCreditMethod, isPriorImportPayment, isUnappliedRemainder, paymentGroupTotals, unappliedReceived } from '../lib/collected.js'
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
// marked Refund (money out). Split-payment rows carry a marker naming
// the full check.
//
// Bug hunt batch 4 (C-9/H-24): "Collected" follows the ONE shared
// rule (src/lib/collected.js) — money actually received in the view:
// real-method payments (never Credit applications, never payments on
// Void invoices — both flagged in the list, neither counted) plus
// unapplied remainders received (shown as "On account" rows), minus
// refunds. The header number is NET collected and ties to End of Day
// and Reports for the same dates. The split marker names the full
// check including any remainder left on account. CSV export respects
// the filters and carries Type + Counts-as-collected + split-check
// total columns so a spreadsheet can reconcile the same way.
const METHODS = ['Cash', 'Check', 'Card', 'Credit', 'Other']

export default function Payments({ data, userId, onOpenInvoice }) {
  const [payments, setPayments] = useState([])
  const [refunds, setRefunds] = useState([])
  const [credits, setCredits] = useState([])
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
      const [pays, refs, creds] = await Promise.all([
        store.listAllPayments(),
        // Fails soft to empty pre-migration (028) — the tab then works
        // exactly as before, payments only.
        store.listCreditRefunds(),
        store.listAllCredits(),
      ])
      setPayments(pays)
      setRefunds(refs)
      setCredits(creds)
    } catch (err) {
      setError(err.message || 'Could not load payments.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Refunds and unapplied remainders normalized to the payment row
  // shape (payment_date / created_by) so the one filter + sort handles
  // all three; kind keeps money-in, money-on-account, and money-out
  // apart everywhere below. Credit memos never appear — they were
  // never received money.
  const rows = useMemo(() => [
    ...payments.map((p) => ({ ...p, kind: 'payment' })),
    ...credits.filter(isUnappliedRemainder).map((c) => {
      const received = unappliedReceived(c, payments)
      return {
        id: `unapplied-${c.id}`,
        kind: 'unapplied',
        credit: c,
        invoice_id: null,
        customer_id: c.customer_id || null,
        amount: c.amount,
        payment_date: received.date,
        method: received.method,
        reference: c.reference,
        note: c.note,
        payment_group_id: c.payment_group_id || null,
        created_by: c.created_by,
        created_at: c.created_at,
      }
    }),
    ...refunds.map((r) => ({
      id: `refund-${r.id}`,
      kind: 'refund',
      refund: r,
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
  ], [payments, credits, refunds])

  const filtered = useMemo(
    () => filterPayments(rows, { from, to, method, recordedBy }),
    [rows, from, to, method, recordedBy]
  )
  const invoiceById = useMemo(() => new Map((data.invoices || []).map((i) => [i.id, i])), [data.invoices])
  // Net collected in this view, under the shared rule (C-9) applied
  // to exactly the filtered rows: real-method payments on non-Void
  // invoices + unapplied remainders − refunds. Credit applications
  // and Void-invoice payments are totaled separately for the
  // breakdown line — flagged, never counted.
  const summary = useMemo(() => collectedSummary({
    payments: filtered.filter((p) => p.kind === 'payment'),
    credits: filtered.filter((p) => p.kind === 'unapplied').map((p) => ({
      ...p.credit, payment_date: p.payment_date, method: p.method,
    })),
    refunds: filtered.filter((p) => p.kind === 'refund').map((p) => p.refund),
    invoices: invoiceById,
    bounds: { start: null, end: null },
  }), [filtered, invoiceById])
  // Split-payment group totals come from ALL payments + remainder
  // credits, not the filtered view — the marker names the full check
  // even when a filter hides some of its rows (H-24).
  const groups = useMemo(() => paymentGroupTotals(payments, credits), [payments, credits])
  const profileName = (id) => (data.profiles || []).find((p) => p.id === id)?.name || '—'
  const customerName = (row) => {
    if (row.kind !== 'payment') {
      return (data.customers || []).find((c) => c.id === row.customer_id)?.company || '—'
    }
    const inv = invoiceById.get(row.invoice_id)
    return inv ? ticketCustomerName(inv, data.customers) : '—'
  }
  const hasFilters = from || to || method || recordedBy
  const clearFilters = () => { setFrom(''); setTo(''); setMethod(''); setRecordedBy('') }

  function exportCsv() {
    // QuickBooks-labeled columns, plain 1234.56 amounts, current
    // filters. Type + Counts as collected carry the shared rule into
    // the spreadsheet (C-9): summing Amount over Counts=Yes rows
    // (refunds negative) gives net collected. Split check total is
    // the full check a split row belongs to, remainder included
    // (H-24) — blank for non-split rows.
    const headers = ['Date', 'Invoice', 'Customer', 'Amount', 'Method', 'Reference', 'Recorded by', 'Type', 'Counts as collected', 'Split check total']
    const csvRows = filtered.map((p) => {
      const inv = p.kind === 'payment' ? invoiceById.get(p.invoice_id) : null
      const amount = roundCents(Number(p.amount) || 0)
      const group = p.payment_group_id ? groups.get(p.payment_group_id) : null
      const type = p.kind === 'refund'
        ? 'Refund'
        : p.kind === 'unapplied'
          ? 'Unapplied credit'
          : inv?.status === 'Void'
            ? 'Payment (void invoice)'
            : isPriorImportPayment(p)
              ? 'Prior payment (QuickBooks)'
              : isCreditMethod(p.method)
                ? 'Credit applied'
                : 'Payment'
      const counts = p.kind === 'refund' || p.kind === 'unapplied'
        || (p.kind === 'payment' && inv?.status !== 'Void' && !isCreditMethod(p.method) && !isPriorImportPayment(p))
      return [
        p.payment_date ? fmtDate(p.payment_date) : '',
        inv ? inv.number : '',
        customerName(p),
        (p.kind === 'refund' ? -amount : amount).toFixed(2),
        p.method || '',
        p.reference || '',
        profileName(p.created_by),
        type,
        counts ? 'Yes' : 'No',
        group && groupNeedsMarker(group) ? group.total.toFixed(2) : '',
      ]
    })
    downloadCsv(`payments-${todayStr()}.csv`, headers, csvRows)
  }

  const breakdown = [
    `Gross collected $${money(summary.grossCollected)}`,
    summary.unappliedTotal > 0 ? `incl. $${money(summary.unappliedTotal)} left on account` : null,
    summary.refundsTotal > 0 ? `refunds $${money(summary.refundsTotal)} out` : null,
    summary.creditAppliedTotal > 0 ? `credit applied $${money(summary.creditAppliedTotal)} (not counted — counted when received)` : null,
    summary.priorImportTotal > 0 ? `prior payments in QuickBooks $${money(summary.priorImportTotal)} (not counted — collected before this app)` : null,
    summary.voidTotal > 0 ? `payments on void invoices $${money(summary.voidTotal)} (not counted)` : null,
  ].filter(Boolean).join(' · ')

  return (
    <CollapsibleCard id="payments-list" userId={userId} title={<>Payments — {filtered.length}{filtered.length !== rows.length ? ` of ${rows.length}` : ''} · Net collected in this view: ${money(summary.netCollected)}</>} label="Payments list">
      <p className="muted small">Every payment taken, newest first — for reconciling against QuickBooks. Payments are recorded on the invoice itself, or with Receive payment on the customer profile; this list just shows them all in one place. Net collected is money actually received in this view: real payments plus anything left on account, minus refunds. Credit applied and payments on void invoices show here flagged and never count. Click an invoice number to open that invoice.</p>
      <p className="muted small">{breakdown}</p>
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
                const isVoid = inv?.status === 'Void'
                return (
                  <tr key={p.id}>
                    <td className="nowrap">{fmtDate(p.payment_date)}</td>
                    <td className="nowrap">
                      {p.kind === 'refund' ? (
                        <span className="pill">Refund</span>
                      ) : p.kind === 'unapplied' ? (
                        <span className="pill">On account</span>
                      ) : inv ? (
                        <button type="button" onClick={() => onOpenInvoice && onOpenInvoice(inv)} style={{ background: 'none', border: 0, padding: 0, color: 'var(--orange-dark)', textDecoration: 'underline', font: 'inherit', fontWeight: 700, cursor: 'pointer' }}>{inv.number}</button>
                      ) : '—'}
                      {groupNeedsMarker(group) && (
                        <div className="muted small">split payment — part of ${money(group.total)} {String(p.method || '').toLowerCase() === 'check' ? 'check' : 'payment'}{group.hasRemainder ? ` (incl. $${money(group.remainder)} on account)` : ''}</div>
                      )}
                      {isVoid && (
                        <div className="muted small">void invoice — not counted as collected</div>
                      )}
                      {p.kind === 'payment' && !isVoid && isCreditMethod(p.method) && (
                        <div className="muted small">credit applied — not counted (counted when received)</div>
                      )}
                      {p.kind === 'payment' && !isVoid && isPriorImportPayment(p) && (
                        <div className="muted small">prior payment — collected in QuickBooks, not counted</div>
                      )}
                      {p.kind === 'unapplied' && (
                        <div className="muted small">unapplied remainder — counts as collected</div>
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
