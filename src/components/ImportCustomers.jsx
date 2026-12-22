import { useState } from 'react'
import { parseCsv, rowsToObjects, downloadQbTemplate, QB_TEMPLATE_HEADERS } from '../lib/csv.js'
import { customerImportDuplicateReason } from '../lib/imports.js'
import { store } from '../lib/store.js'
import CollapsibleCard from './CollapsibleCard.jsx'

// Admin-only QuickBooks customer CSV import.
// Flow: download template -> export from QuickBooks -> upload here ->
// preview + duplicate check -> select rows -> import. Nothing is imported
// until the Admin confirms in the preview. No live QuickBooks API in Phase 1.
export default function ImportCustomers({ existingCustomers, existingContacts, userId, onImported }) {
  const [rows, setRows] = useState([])
  const [selected, setSelected] = useState({})
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [busy, setBusy] = useState(false)
  const [fileName, setFileName] = useState('')
  const [failures, setFailures] = useState([])

  // Duplicate = same company/phone/email as an existing record OR as
  // an earlier row in this same file (H-21 — two identical Company
  // rows used to both show OK and both import).
  function isDuplicate(row, index, allRows) {
    return customerImportDuplicateReason(
      row, existingCustomers, existingContacts, (allRows || rows).slice(0, index)
    )
  }

  async function onFile(e) {
    const file = e.target.files?.[0]
    // L-9: clear the input so picking the SAME file again (after
    // fixing it) fires onChange instead of doing nothing.
    e.target.value = ''
    if (!file) return
    setError('')
    setSuccess('')
    setFailures([])
    setFileName(file.name)
    const text = await file.text()
    const parsed = rowsToObjects(parseCsv(text))
    const withCompany = parsed.filter((r) => String(r.Company || '').trim() !== '')
    if (!withCompany.length) {
      setError('No rows with a Company name were found. Check the column headers against the template — see docs/QUICKBOOKS_IMPORT.md.')
      setRows([])
      return
    }
    setRows(withCompany)
    const sel = {}
    withCompany.forEach((r, i) => {
      sel[i] = !isDuplicate(r, i, withCompany)
    })
    setSelected(sel)
  }

  async function doImport() {
    const chosen = rows.filter((_, i) => selected[i])
    if (!chosen.length) {
      setError('Select at least one row to import.')
      return
    }
    setBusy(true)
    setError('')
    setFailures([])
    try {
      // M-28: per-row results — one bad row no longer stops the batch
      // mid-file with the rest silently missing.
      const results = await store.importCustomers(chosen)
      const ok = results.filter((r) => r.ok)
      const bad = results.filter((r) => !r.ok)
      setSuccess(`Imported ${ok.length} customer${ok.length === 1 ? '' : 's'}${bad.length ? `; ${bad.length} row${bad.length === 1 ? '' : 's'} failed (below) — fix and re-import just those.` : '.'}`)
      setFailures(bad)
      setRows([])
      setFileName('')
      onImported()
    } catch (err) {
      setError(err.message || 'Import failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <CollapsibleCard id="import-customers" userId={userId} title="Import customers from QuickBooks (CSV)" label="Import customers">
      <p className="muted">
        Admin only. Export customers from QuickBooks as a CSV, upload it here,
        review the preview, then import. Duplicates are flagged — they are
        unchecked by default, not imported silently. Customers only here —
        open invoice balances import separately below.
      </p>
      <div className="row">
        <button className="btn secondary" type="button" onClick={downloadQbTemplate}>
          Download CSV template
        </button>
        <label className="btn secondary" style={{ cursor: 'pointer' }}>
          Choose CSV file…
          <input type="file" accept=".csv,text/csv" onChange={onFile} style={{ display: 'none' }} />
        </label>
        <span className="small muted">{fileName}</span>
      </div>
      <p className="small muted">
        Expected columns: {QB_TEMPLATE_HEADERS.join(', ')}. Full QBO / QB Desktop
        export mapping is in <code>docs/QUICKBOOKS_IMPORT.md</code>.
      </p>
      {error && <div className="error">{error}</div>}
      {success && <div className="success">{success}</div>}
      {failures.length > 0 && (
        <div className="error">
          {failures.map((f, i) => (
            <div key={i}>{f.company || '(no company)'}: {f.error}</div>
          ))}
        </div>
      )}
      {rows.length > 0 && (
        <>
          <p className="small">
            {rows.length} rows in file — {Object.values(selected).filter(Boolean).length} selected for import.
          </p>
          <div style={{ overflowX: 'auto' }}>
            <table>
              <thead>
                <tr><th></th><th>Company</th><th>Contact</th><th>Phone</th><th>Email</th><th>Terms</th><th>Tax exempt</th><th>Duplicate check</th></tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const dup = isDuplicate(r, i)
                  return (
                    <tr key={i}>
                      <td>
                        <input
                          type="checkbox"
                          checked={!!selected[i]}
                          onChange={(e) => setSelected({ ...selected, [i]: e.target.checked })}
                          style={{ width: 'auto' }}
                        />
                      </td>
                      <td>{r.Company}</td>
                      <td>{r.Contact}</td>
                      <td>{r.Phone}</td>
                      <td>{r.Email}</td>
                      <td>{r.Terms}</td>
                      <td>{r['Tax Exempt']}</td>
                      <td>{dup ? <span className="pill">⚠ {dup}</span> : <span className="pill">OK</span>}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div className="row" style={{ marginTop: 16 }}>
            <button className="btn" onClick={doImport} disabled={busy}>
              {busy ? 'Importing…' : 'Import selected customers'}
            </button>
            <button className="btn secondary" onClick={() => { setRows([]); setFileName('') }}>Clear preview</button>
          </div>
        </>
      )}
    </CollapsibleCard>
  )
}
