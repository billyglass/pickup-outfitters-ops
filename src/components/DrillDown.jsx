// Drill-down panel (Phase 4, Dec 21) — the exact records behind a
// clicked number. Shared by the dashboard Admin metrics and the Reports
// tab: the caller builds rows ({ key, cells, amount }) and this renders
// the table with a footer total over the FULL set, so the footer always
// reconciles to the number that was clicked even when the render is
// capped. Admin-only surfaces only — never rendered for Sales.
import { displayInvoiceStatus, fmtDate, money, roundCents, ticketCustomerName } from '../lib/tickets.js'
import { ticketDate } from '../lib/adminMetrics.js'

export const DRILL_RENDER_CAP = 200

// columns: [{ label, num }] — num right-aligns.
// rows: [{ key, cells: [node...], amount }] — amount feeds the footer.
// footerLabel: e.g. "Total billed" — footer shows count + $ total.
// countLabel: what the rows are ("invoices", "payments", "bills").
export default function DrillDown({ title, subtitle, columns, rows, footerLabel, countLabel = 'records', onClose }) {
  const list = rows || []
  const total = roundCents(list.reduce((s, r) => s + (Number(r.amount) || 0), 0))
  const shown = list.slice(0, DRILL_RENDER_CAP)
  return (
    <div className="card" style={{ marginTop: 12, marginBottom: 12 }}>
      <div className="row-between">
        <h3 style={{ margin: 0, fontSize: 15 }}>{title}</h3>
        <button type="button" className="btn secondary small" onClick={onClose}>Close</button>
      </div>
      {subtitle && <p className="muted small" style={{ marginTop: 4 }}>{subtitle}</p>}
      {list.length === 0 ? (
        <p className="muted">Nothing behind this number in the selected period.</p>
      ) : (
        <div className="table-scroll">
          <table className="list report">
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c.label} className={c.num ? 'num' : undefined}>{c.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.key}>
                  {r.cells.map((cell, i) => (
                    <td key={i} className={columns[i]?.num ? 'num' : undefined}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={Math.max(1, columns.length - 1)}>
                  <strong>{footerLabel} — {list.length} {countLabel}{list.length > shown.length ? ` (showing first ${shown.length})` : ''}</strong>
                </td>
                <td className="num"><strong>${money(total)}</strong></td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  )
}

// Standard invoice drill: Invoice (click → print view) / Customer /
// Date / Status / Total / Balance, plus the clicked amount as its own
// last column when it isn't already Total or Balance (e.g. Collected).
// Rows sort newest first; each row's amount is amountOf(invoice), so
// the DrillDown footer reconciles to the clicked number.
export function invoiceDrill(invoices, customers, { amountLabel, amountOf, onOpenInvoice }) {
  // The clicked amount is always the LAST column so the footer total
  // sits under it.
  const moneyCols = amountLabel === 'Total'
    ? [{ label: 'Balance', num: true }, { label: 'Total', num: true }]
    : amountLabel === 'Balance'
      ? [{ label: 'Total', num: true }, { label: 'Balance', num: true }]
      : [{ label: 'Total', num: true }, { label: 'Balance', num: true }, { label: amountLabel, num: true }]
  const columns = [
    { label: 'Invoice' },
    { label: 'Customer' },
    { label: 'Date' },
    { label: 'Status' },
    ...moneyCols,
  ]
  const sorted = [...(invoices || [])].sort(
    (a, b) => ticketDate(b).localeCompare(ticketDate(a)) || String(b.number || '').localeCompare(String(a.number || ''))
  )
  const rows = sorted.map((inv) => {
    const totalCell = `$${money(inv.total)}`
    const balanceCell = inv.status === 'Paid' && roundCents(Number(inv.balance_due ?? 0)) === 0
      ? <span className="paid-green">PIF</span>
      : `$${money(inv.balance_due ?? inv.total)}`
    const moneyCells = amountLabel === 'Total'
      ? [balanceCell, totalCell]
      : amountLabel === 'Balance'
        ? [totalCell, balanceCell]
        : [totalCell, balanceCell, `$${money(amountOf(inv))}`]
    return {
      key: inv.id,
      amount: amountOf(inv),
      cells: [
        onOpenInvoice ? (
          <button type="button" className="metric-link" onClick={() => onOpenInvoice(inv)} title="Open invoice">{inv.number}</button>
        ) : (
          inv.number
        ),
        ticketCustomerName(inv, customers),
        fmtDate(ticketDate(inv)),
        displayInvoiceStatus(inv.status),
        ...moneyCells,
      ],
    }
  })
  return { columns, rows }
}
