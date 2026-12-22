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
// (Skip / Create customer), Several customers match (explicit pick —
// H-22, never a silent first match), Duplicate invoice number, or Bad
// row, and nothing imports until the Admin confirms. Re-importing the
// same file imports nothing twice (duplicate numbers are skipped).
export default function ImportOpenBalances({ customers, contacts, invoices, userId, onImported }) {
  const [rows, setRows] = useState([]) // { invoice, customer, candidates, status, problem }
  const [selected, setSelected] = useState({})
  const [createChoice, setCreateChoice] = useState({}) // row index -> bool
  const [pickChoice, setPickChoice] = useState({}) // ambiguous row index -> customer id
  const [excludedNote, setExcludedNote] = useState('')
  const [error, setError] = useState('')
  const [summary, setSummary] = useState('')
  const [failures, setFailures] = useState([])
  const [busy, setBusy] = useState(false)
  const [fileName, setFileName] = useState('')

  async function onFile(e) {
    const file = e.target.files?.[0]
    // L-9: clear the input so picking the SAME file again (after
    // fixing it) fires onChange instead of doing nothing.
    e.target.value = ''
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
      // H-22: a name matching several customers is ambiguous — the
      // preview forces an explicit pick instead of silently taking
      // the first, which would land the receivable on the wrong record.
      const { customer, candidates } = matchImportCustomer(invoice.customerName, customers, contacts)
      preview.push({
        status: customer ? 'ready' : candidates.length ? 'ambiguous' : 'unmatched',
        problem: customer ? '' : candidates.length
          ? `${candidates.length} customers match this name — pick which one`
          : 'Customer not found',
        invoice,
        customer,
        candidates,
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
    setPickChoice({})
    if (!preview.length) {
      setError('No open-invoice rows were found. If this is a QuickBooks aging export, make sure it includes invoice rows with an Open Balance column.')
    }
  }

  // The customer a row will import against: the single match, or the
  // Admin's explicit pick on an ambiguous row (H-22).
  function effectiveCustomer(r, i) {
    if (r.customer) return r.customer
    if (r.status === 'ambiguous' && pickChoice[i]) {
      return (r.candidates || []).find((c) => c.id === pickChoice[i]) || null
    }
    return null
  }

  function rowImportable(r, i) {
    return r.status === 'ready' ||
      (r.status === 'unmatched' && createChoice[i]) ||
      (r.status === 'ambiguous' && !!effectiveCustomer(r, i))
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
      const prepared = chosen.map(({ r, i }) => {
        const customer = effectiveCustomer(r, i)
        const derived = deriveImportedInvoice(r.invoice, customer)
        return {
          customer_id: customer?.id || null,
          createCustomer: customer ? null : {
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

  // Distinguishing label for an ambiguous-match candidate: duplicate
  // companies share a name, so show type, terms, and a contact.
  function candidateLabel(c) {
    const contact = (contacts || []).find((ct) => ct.customer_id === c.id && (ct.name || ct.phone || ct.email))
    const bits = [c.customer_type || 'Retail', c.payment_terms || 'COD']
    if (contact?.name) bits.push(contact.name)
    if (contact?.phone) bits.push(contact.phone)
    else if (contact?.email) bits.push(contact.email)
    return `${c.company} — ${bits.join(' · ')}`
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
                  const derived = r.invoice ? deriveImportedInvoice(r.invoice, effectiveCustomer(r, i)) : null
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
                        {r.status === 'ambiguous' && (
                          <div>
                            <select
                              value={pickChoice[i] || ''}
                              onChange={(e) => {
                                const id = e.target.value
                                setPickChoice({ ...pickChoice, [i]: id })
                                setSelected({ ...selected, [i]: !!id })
                              }}
                              aria-label={`${r.candidates.length} customers match ${r.invoice.customerName} — pick which one, or skip`}
                            >
                              <option value="">Skip — {r.candidates.length} customers match this name</option>
                              {r.candidates.map((c) => (
                                <option key={c.id} value={c.id}>{candidateLabel(c)}</option>
                              ))}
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
                        {r.status === 'ambiguous' && (
                          <span className="pill">⚠ {r.problem}{effectiveCustomer(r, i) ? ` — ${derived.status}` : ''}</span>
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
