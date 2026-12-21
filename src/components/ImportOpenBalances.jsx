import { useState } from 'react'
import { parseCsv, rowsToObjects, downloadCsv } from '../lib/csv.js'
import {
  OPEN_BALANCE_TEMPLATE_HEADERS, OPEN_BALANCE_HEADER_ALIASES, importHasColumn,
  normalizeOpenInvoiceRow, matchImportCustomer, invoiceNumberTaken,
  deriveImportedInvoice,
} from '../lib/imports.js'
import { fmtDate, money, roundCents } from '../lib/tickets.js'
import { store } from '../lib/store.js'
import CollapsibleCard from './CollapsibleCard.jsx'

// Admin-only QuickBooks open-balance import (Import tab). Each row of a
// QuickBooks open-invoices / AR aging export becomes a real invoice here
// — QuickBooks number kept exactly as-is, Billed when nothing has been
// paid, Partially Paid with a prior-payments row when part was already
// collected — so Receivables and aging tie to tickets, never to a lump
// balance. Preview first: every row is Ready, Customer not found
// (Skip / Create customer), Duplicate invoice number, or Bad row, and
// nothing imports until the Admin confirms. Re-importing the same file
// imports nothing twice (duplicate numbers are skipped).
export default function ImportOpenBalances({ customers, contacts, invoices, userId, onImported }) {
  const [rows, setRows] = useState([]) // { invoice, customer, status, problem }
  const [selected, setSelected] = useState({})
  const [createChoice, setCreateChoice] = useState({}) // row index -> bool
  const [excludedNote, setExcludedNote] = useState('')
  const [error, setError] = useState('')
  const [summary, setSummary] = useState('')
  const [failures, setFailures] = useState([])
  const [busy, setBusy] = useState(false)
  const [fileName, setFileName] = useState('')

  async function onFile(e) {
    const file = e.target.files?.[0]
    if (!file) return
    setError('')
    setSummary('')
    setFailures([])
    setFileName(file.name)
    const text = await file.text()
    const parsed = rowsToObjects(parseCsv(text))
      .filter((r) => Object.values(r).some((v) => String(v || '').trim() !== ''))
    if (!parsed.length) {
      setError('No rows were found in that file. Check the column headers against the template — see docs/QUICKBOOKS_IMPORT.md.')
      setRows([])
      setExcludedNote('')
      return
    }
    const balanceColumnPresent = importHasColumn(parsed, OPEN_BALANCE_HEADER_ALIASES, 'balance')
    const preview = []
    let excluded = 0
    const seenNumbers = new Set()
    for (const raw of parsed) {
      const normalized = normalizeOpenInvoiceRow(raw, { balanceColumnPresent })
      if (normalized.skip) {
        excluded++
        continue
      }
      if (normalized.error) {
        preview.push({ status: 'bad', problem: normalized.error, raw })
        continue
      }
      const invoice = normalized.invoice
      const numberKey = invoice.number.trim().toLowerCase()
      if (invoiceNumberTaken(invoice.number, invoices) || seenNumbers.has(numberKey)) {
        preview.push({ status: 'duplicate', problem: 'Duplicate invoice number', invoice })
        continue
      }
      seenNumbers.add(numberKey)
      const customer = matchImportCustomer(invoice.customerName, customers, contacts)
      preview.push({
        status: customer ? 'ready' : 'unmatched',
        problem: customer ? '' : 'Customer not found',
        invoice,
        customer,
      })
    }
    setRows(preview)
    setExcludedNote(excluded
      ? `${excluded} row${excluded === 1 ? '' : 's'} excluded (payments, credit memos, subtotals — not open invoices).`
      : '')
    const sel = {}
    preview.forEach((r, i) => { sel[i] = r.status === 'ready' })
    setSelected(sel)
    setCreateChoice({})
    if (!preview.length) {
      setError('No open-invoice rows were found. If this is a QuickBooks aging export, make sure it includes invoice rows with an Open Balance column.')
    }
  }

  function rowImportable(r, i) {
    return r.status === 'ready' || (r.status === 'unmatched' && createChoice[i])
  }

  async function doImport() {
    const chosen = rows
      .map((r, i) => ({ r, i }))
      .filter(({ r, i }) => selected[i] && rowImportable(r, i))
    if (!chosen.length) {
      setError('Select at least one invoice to import.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const prepared = chosen.map(({ r }) => {
        const derived = deriveImportedInvoice(r.invoice, r.customer)
        return {
          customer_id: r.customer?.id || null,
          createCustomer: r.customer ? null : {
            company: r.invoice.customerName,
            payment_terms: derived.payment_terms,
          },
          number: r.invoice.number,
          date: r.invoice.date,
          due_date: derived.due_date,
          payment_terms: derived.payment_terms,
          amount: r.invoice.amount,
          balance: r.invoice.balance,
          memo: r.invoice.memo,
          status: derived.status,
          paidAlready: derived.paidAlready,
        }
      })
      const results = await store.importOpenInvoices(prepared, userId)
      const ok = results.filter((x) => x.ok)
      const bad = results.filter((x) => !x.ok)
      const importedBalance = roundCents(ok.reduce((s, x) => s + (Number(x.balance) || 0), 0))
      const skipped = rows.length - chosen.length
      setSummary(
        `Imported ${ok.length} invoice${ok.length === 1 ? '' : 's'} — $${money(importedBalance)} open balance` +
        (skipped ? ` · ${skipped} skipped` : '') +
        (bad.length ? ` · ${bad.length} failed` : '') + '.'
      )
      setFailures(bad.map((x) => `${x.number || 'Invoice'}: ${x.error}`))
      setRows([])
      setFileName('')
      setExcludedNote('')
      onImported()
    } catch (err) {
      setError(err.message || 'Import failed.')
    } finally {
      setBusy(false)
    }
  }

  const selectedCount = rows.filter((r, i) => selected[i] && rowImportable(r, i)).length
  const selectedBalance = roundCents(
    rows.filter((r, i) => selected[i] && rowImportable(r, i))
      .reduce((s, r) => s + (Number(r.invoice?.balance) || 0), 0)
  )

  return (
    <CollapsibleCard id="import-open-balances" userId={userId} title="Import open balances from QuickBooks (CSV)" label="Import open balances">
      <p className="muted">
        Admin only. Export your open invoices from QuickBooks (Accounts
        Receivable Aging Detail, or the Open Invoices report) as a CSV and
        upload it here — QuickBooks Online&apos;s own column names work as-is.
        Each row becomes a real invoice with its QuickBooks number, so
        Receivables and aging tie to tickets. Already-paid invoices are not
        imported. Duplicate numbers are skipped, so re-importing the same
        file is safe.
      </p>
      <div className="row">
        <button
          className="btn secondary" type="button"
          onClick={() => downloadCsv('quickbooks-open-balances-template.csv', OPEN_BALANCE_TEMPLATE_HEADERS, [
            ['Example Fleet LLC', '1042', '11/15/2026', '12/15/2026', 'Net 30', '2500.00', '1000.00', 'Van upfit — balance due'],
          ])}
        >
          Download CSV template
        </button>
        <label className="btn secondary" style={{ cursor: 'pointer' }}>
          Choose CSV file…
          <input type="file" accept=".csv,text/csv" onChange={onFile} style={{ display: 'none' }} />
        </label>
        <span className="small muted">{fileName}</span>
      </div>
      <p className="small muted">
        Expected columns: {OPEN_BALANCE_TEMPLATE_HEADERS.join(', ')}. Full
        QuickBooks export steps and column mapping are in <code>docs/QUICKBOOKS_IMPORT.md</code>.
      </p>
      {error && <div className="error">{error}</div>}
      {summary && <div className="success">{summary}</div>}
      {failures.length > 0 && (
        <div className="error">{failures.map((f, i) => <div key={i}>{f}</div>)}</div>
      )}
      {rows.length > 0 && (
        <>
          <p className="small">
            {rows.length} invoice rows — {selectedCount} selected
            ({`$${money(selectedBalance)}`} open balance).
            {excludedNote ? ` ${excludedNote}` : ''}
          </p>
          <div className="table-scroll">
            <table className="list wide">
              <thead>
                <tr>
                  <th></th><th>Customer</th><th>Invoice No</th><th>Date</th>
                  <th>Due</th><th className="num">Amount</th>
                  <th className="num">Open balance</th><th>Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const importable = rowImportable(r, i)
                  const derived = r.invoice ? deriveImportedInvoice(r.invoice, r.customer) : null
                  return (
                    <tr key={i}>
                      <td>
                        <input
                          type="checkbox"
                          checked={!!selected[i] && importable}
                          disabled={!importable}
                          onChange={(e) => setSelected({ ...selected, [i]: e.target.checked })}
                          style={{ width: 'auto' }}
                        />
                      </td>
                      <td>
                        {r.invoice?.customerName || '—'}
                        {r.status === 'unmatched' && (
                          <div>
                            <select
                              value={createChoice[i] ? 'create' : 'skip'}
                              onChange={(e) => {
                                const create = e.target.value === 'create'
                                setCreateChoice({ ...createChoice, [i]: create })
                                setSelected({ ...selected, [i]: create })
                              }}
                              aria-label={`Customer not found for ${r.invoice.customerName} — skip or create`}
                            >
                              <option value="skip">Skip — customer not found</option>
                              <option value="create">Create customer</option>
                            </select>
                          </div>
                        )}
                      </td>
                      <td>{r.invoice?.number || '—'}</td>
                      <td>{r.invoice ? fmtDate(r.invoice.date) : ''}</td>
                      <td>{derived?.due_date ? fmtDate(derived.due_date) : '—'}</td>
                      <td className="num">{r.invoice ? `$${money(r.invoice.amount)}` : ''}</td>
                      <td className="num">{r.invoice ? `$${money(r.invoice.balance)}` : ''}</td>
                      <td>
                        {r.status === 'ready' && <span className="pill">Ready — {derived.status}</span>}
                        {r.status === 'unmatched' && (
                          <span className="pill">⚠ Customer not found{createChoice[i] ? ' — will create' : ''}</span>
                        )}
                        {r.status === 'duplicate' && <span className="pill">⚠ Duplicate invoice number — skipped</span>}
                        {r.status === 'bad' && <span className="pill">⚠ Bad row: {r.problem}</span>}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div className="row" style={{ marginTop: 16 }}>
            <button className="btn" onClick={doImport} disabled={busy}>
              {busy ? 'Importing…' : 'Import selected invoices'}
            </button>
            <button className="btn secondary" onClick={() => { setRows([]); setFileName(''); setExcludedNote('') }}>Clear preview</button>
          </div>
        </>
      )}
    </CollapsibleCard>
  )
}
