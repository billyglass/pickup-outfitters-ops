import { useEffect, useMemo, useState } from 'react'
import { store } from '../lib/store.js'
import { fmtDate, money, ticketDateStr } from '../lib/tickets.js'
import { agingBucket, agingBucketLabel } from '../lib/arAging.js'
import { openInvoicesForCustomer, invoiceBalance, statementTotals, recentPayments, totalCreditAvailable, overpaymentCreditForCustomer } from '../lib/arExtras.js'
import { isPriorImportPayment } from '../lib/collected.js'
import { formatPhone } from '../lib/phones.js'

// Customer statement (Phase 3 completion, Dec 21) — Admin-only print
// view from the customer profile: open invoices with aging, payments
// received in the last 90 days, credit on account, total balance due,
// and the aging summary. Reuses TicketPrint's print-sheet structure
// and classes so it prints as a clean B&W page on the shop printer;
// dark mode is screen-only and never reaches paper. Payments and
// credits load on demand when the statement opens.
export default function CustomerStatement({ customer, contacts, addresses, invoices, today, onClose }) {
  const [payments, setPayments] = useState([])
  const [refunds, setRefunds] = useState([])
  const [creditAvailableTotal, setCreditAvailableTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const openInvoices = useMemo(
    () => openInvoicesForCustomer(invoices, customer.id),
    [invoices, customer.id]
  )
  // C-11: an overpayment on a settled invoice is customer money — it
  // prints as its own line and nets against the balance due, so the
  // statement reconciles instead of overstating what is owed.
  const overpaymentCredit = useMemo(
    () => overpaymentCreditForCustomer(invoices, customer.id),
    [invoices, customer.id]
  )
  const totals = useMemo(
    () => statementTotals(openInvoices, today, { creditOnAccount: creditAvailableTotal, overpaymentCredit }),
    [openInvoices, today, creditAvailableTotal, overpaymentCredit]
  )
  const recent = useMemo(() => recentPayments(payments, today, 90), [payments, today])
  // L-12: refunds in the same 90-day window belong on the statement —
  // money back out is account activity the customer should see.
  const activity = useMemo(() => {
    const cutoff = new Date(`${today}T00:00:00Z`)
    cutoff.setUTCDate(cutoff.getUTCDate() - 90)
    const cutoffStr = cutoff.toISOString().slice(0, 10)
    const rows = [
      ...recent.map((p) => ({ ...p, kind: 'payment', date: p.payment_date })),
      ...(refunds || [])
        .filter((r) => r.refund_date >= cutoffStr && r.refund_date <= today)
        .map((r) => ({ ...r, kind: 'refund', date: r.refund_date })),
    ]
    return rows.sort((a, b) => String(b.date).localeCompare(String(a.date)))
  }, [recent, refunds, today])
  const invoiceById = useMemo(() => new Map((invoices || []).map((i) => [i.id, i])), [invoices])

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      try {
        const ids = new Set((invoices || []).map((i) => i.id))
        const [all, credits, customerRefunds] = await Promise.all([
          store.listAllPayments(),
          // Pre-migration (028) credits simply don't exist yet — the
          // statement still prints, just without a credit line.
          store.listCustomerCredits(customer.id).catch(() => []),
          store.listCreditRefunds(customer.id).catch(() => []),
        ])
        if (cancelled) return
        setPayments((all || []).filter((p) => ids.has(p.invoice_id)))
        setRefunds(customerRefunds || [])
        setCreditAvailableTotal(totalCreditAvailable(credits))
      } catch (err) {
        if (!cancelled) setError(err.message || 'Could not load statement activity.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [customer.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const primary = (contacts || []).find((c) => c.customer_id === customer.id && c.is_primary) ||
    (contacts || []).find((c) => c.customer_id === customer.id)
  const billing = (addresses || []).find((a) => a.customer_id === customer.id && (a.address_type === 'billing' || a.address_type === 'both')) ||
    (addresses || []).find((a) => a.customer_id === customer.id)
  const addressLines = billing
    ? [billing.line1, billing.line2, [billing.city, billing.state, billing.zip].filter(Boolean).join(' ')].filter(Boolean)
    : []
  const netDue = totals.netDue

  return (
    <div className="print-sheet">
      <div className="print-actions">
        {/* M-26: never print a half-loaded statement. */}
        <button className="btn" type="button" disabled={loading || !!error} onClick={() => window.print()}>
          {loading ? 'Loading…' : 'Print'}
        </button>
        <button className="btn secondary" type="button" onClick={onClose}>Close</button>
      </div>
      {error && <div className="error">{error}</div>}
      <div className="print-doc statement-doc">
        <div className="print-header">
          <div>
            <div className="print-logo">PICKUP OUTFITTERS</div>
            <div>2848 N. Lindbergh Blvd</div>
            <div>St. Ann, MO 63074</div>
            <div>Phone: 314-428-3730</div>
          </div>
          <div className="print-title">
            <h1>STATEMENT</h1>
            <div><strong>Statement date:</strong> {fmtDate(today)}</div>
          </div>
        </div>

        <div className="print-cols">
          <div>
            <strong>Statement For:</strong>
            <div>Company: {customer.company}</div>
            {primary?.name && <div>Name: {primary.name}</div>}
            {addressLines.map((line, i) => <div key={i}>{i === 0 ? 'Address: ' : ''}{line}</div>)}
            {primary?.phone && <div>Phone: {formatPhone(primary.phone)}</div>}
            {primary?.email && <div>Email: {primary.email}</div>}
          </div>
          <div>
            <div>Terms: {customer.payment_terms || '—'}</div>
            <div>Open invoices: {openInvoices.length}</div>
          </div>
        </div>

        <h3>Open invoices</h3>
        <table className="print-lines statement-lines">
          <thead><tr><th>Invoice</th><th>Date</th><th>Due</th><th>Amount</th><th>Balance</th><th>Aging</th></tr></thead>
          <tbody>
            {openInvoices.map((inv) => (
              <tr key={inv.id}>
                <td>{inv.number}</td>
                <td>{fmtDate(ticketDateStr(inv))}</td>
                <td>{fmtDate(inv.due_date)}</td>
                <td>${money(inv.total)}</td>
                <td>${money(invoiceBalance(inv))}</td>
                <td>{agingBucketLabel(agingBucket(inv, today))}</td>
              </tr>
            ))}
            {openInvoices.length === 0 && <tr><td colSpan="6">No open invoices — nothing is owed.</td></tr>}
          </tbody>
        </table>

        <h3>Payments received — last 90 days</h3>
        {loading ? (
          <p>Loading payments…</p>
        ) : (
          <table className="print-lines statement-lines">
            <thead><tr><th>Date</th><th>Invoice</th><th>Method</th><th>Reference</th><th>Amount</th></tr></thead>
            <tbody>
              {activity.map((p) => (
                <tr key={`${p.kind}-${p.id}`}>
                  <td>{fmtDate(p.date)}</td>
                  <td>{p.kind === 'refund' ? 'Refund' : invoiceById.get(p.invoice_id)?.number || '—'}</td>
                  <td>{p.method || '—'}</td>
                  <td>{isPriorImportPayment(p) ? 'Prior payment (in QuickBooks)' : p.reference || '—'}</td>
                  <td>{p.kind === 'refund' ? `−$${money(p.amount)}` : `$${money(p.amount)}`}</td>
                </tr>
              ))}
              {activity.length === 0 && <tr><td colSpan="5">No payments received in the last 90 days.</td></tr>}
            </tbody>
          </table>
        )}

        <div className="print-cols">
          <div>
            <strong>Aging summary</strong>
            <table className="print-totals" style={{ marginLeft: 0 }}>
              <tbody>
                {totals.buckets['not-billed'] > 0 && (
                  <tr><td>Not yet billed</td><td>${money(totals.buckets['not-billed'])}</td></tr>
                )}
                <tr><td>Current</td><td>${money(totals.buckets.current)}</td></tr>
                <tr><td>1–30 days</td><td>${money(totals.buckets['1-30'])}</td></tr>
                <tr><td>31–60 days</td><td>${money(totals.buckets['31-60'])}</td></tr>
                <tr><td>61–90 days</td><td>${money(totals.buckets['61-90'])}</td></tr>
                <tr><td>90+ days</td><td>${money(totals.buckets['90+'])}</td></tr>
              </tbody>
            </table>
          </div>
          <table className="print-totals">
            <tbody>
              <tr className="print-total-row"><td><strong>Total balance due</strong></td><td><strong>${money(totals.totalBalance)}</strong></td></tr>
              {creditAvailableTotal > 0 && (
                <tr><td>Credit on account</td><td>−${money(creditAvailableTotal)}</td></tr>
              )}
              {overpaymentCredit > 0 && (
                <tr><td>Overpayment credit</td><td>−${money(overpaymentCredit)}</td></tr>
              )}
              {(creditAvailableTotal > 0 || overpaymentCredit > 0) && (
                <tr><td><strong>Net balance due</strong></td><td><strong>${money(netDue)}</strong></td></tr>
              )}
            </tbody>
          </table>
        </div>

        <p className="print-thanks">Thank You For Your Business</p>
        <p className="print-small">Questions about this statement? Call us at 314-428-3730.</p>
      </div>
    </div>
  )
}
