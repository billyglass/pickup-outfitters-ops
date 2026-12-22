import { useState } from 'react'
import { parseCsv, rowsToObjects, downloadCsv } from '../lib/csv.js'
import {
  VENDOR_TEMPLATE_HEADERS, normalizeVendorRow, vendorDuplicateReason,
} from '../lib/imports.js'
import { store } from '../lib/store.js'

// Admin-only QuickBooks vendor CSV import (Payables tab — the tab itself
// is Admin-gated and RLS requires is_admin()). Same flow as the customer
// import: template -> export from QuickBooks -> upload -> preview with
// duplicate check -> import selected. QuickBooks Online's own vendor
// export columns are accepted as-is; nothing imports until confirmed.
export default function ImportVendors({ existingVendors, onImported, onClose }) {
  const [rows, setRows] = useState([]) // { vendor } | { error } per CSV row
  const [selected, setSelected] = useState({})
  const [error, setError] = useState('')
  const [summary, setSummary] = useState('')
  const [failures, setFailures] = useState([])
  const [busy, setBusy] = useState(false)
  const [fileName, setFileName] = useState('')

  function duplicateReason(row, index) {
    if (!row.vendor) return ''
    const earlier = rows.slice(0, index).map((r) => r.vendor).filter(Boolean)
    return vendorDuplicateReason(row.vendor, existingVendors, earlier)
  }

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
      setError('No vendor rows were found in that file. Check the column headers against the template — see docs/QUICKBOOKS_IMPORT.md.')
      setRows([])
      return
    }
    const normalized = parsed.map((r) => normalizeVendorRow(r))
    setRows(normalized)
    const sel = {}
    normalized.forEach((r, i) => {
      const earlier = normalized.slice(0, i).map((x) => x.vendor).filter(Boolean)
      sel[i] = !!r.vendor && !vendorDuplicateReason(r.vendor, existingVendors, earlier)
    })
    setSelected(sel)
  }

  async function doImport() {
    const chosen = rows.filter((r, i) => selected[i] && r.vendor)
    if (!chosen.length) {
      setError('Select at least one vendor to import.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const results = await store.importVendors(chosen.map((r) => r.vendor))
      const ok = results.filter((r) => r.ok)
      const bad = results.filter((r) => !r.ok)
      const skipped = rows.length - chosen.length
      setSummary(
        `Imported ${ok.length} vendor${ok.length === 1 ? '' : 's'}` +
        (skipped ? ` · ${skipped} skipped` : '') +
        (bad.length ? ` · ${bad.length} failed` : '') + '.'
      )
      setFailures(bad.map((r) => `${r.company || 'Vendor'}: ${r.error}`))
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
    <div style={{ border: '1px solid var(--border, #ddd)', borderRadius: 8, padding: 12, margin: '8px 0 12px' }}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <strong>Import vendors from QuickBooks (CSV)</strong>
        <button type="button" className="btn secondary small" onClick={onClose}>Close</button>
      </div>
      <p className="muted small">
        Export vendors from QuickBooks as a CSV and upload it here — QuickBooks
        Online&apos;s own column names work as-is. Review the preview, then import.
        Vendors already on file are flagged and unchecked, so importing the
        same file twice adds nothing the second time.
      </p>
      <div className="row">
        <button
          className="btn secondary" type="button"
          onClick={() => downloadCsv('quickbooks-vendors-template.csv', VENDOR_TEMPLATE_HEADERS, [
            ['Example Parts Co', 'Sam Lee', '314-555-0100', 'sam@example.com', '456 Industrial Dr', 'St. Louis', 'MO', '63101', 'Net 30', '43-1234567', 'No'],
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
        Expected columns: {VENDOR_TEMPLATE_HEADERS.join(', ')}. Full QuickBooks
        export mapping is in <code>docs/QUICKBOOKS_IMPORT.md</code>.
      </p>
      {error && <div className="error">{error}</div>}
      {summary && <div className="success">{summary}</div>}
      {failures.length > 0 && (
        <div className="error">{failures.map((f, i) => <div key={i}>{f}</div>)}</div>
      )}
      {rows.length > 0 && (
        <>
          <p className="small">
            {rows.length} rows in file — {Object.values(selected).filter(Boolean).length} selected for import.
          </p>
          <div className="table-scroll">
            <table className="list wide">
              <thead>
                <tr><th></th><th>Vendor</th><th>Contact</th><th>Phone</th><th>Email</th><th>Terms</th><th>1099</th><th>Check</th></tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const dup = duplicateReason(r, i)
                  const problem = r.error || dup
                  return (
                    <tr key={i}>
                      <td>
                        <input
                          type="checkbox"
                          checked={!!selected[i]}
                          disabled={!r.vendor}
                          onChange={(e) => setSelected({ ...selected, [i]: e.target.checked })}
                          style={{ width: 'auto' }}
                        />
                      </td>
                      <td>{r.vendor?.company || '—'}</td>
                      <td>{r.vendor?.contact_name || ''}</td>
                      <td>{r.vendor?.phone || ''}</td>
                      <td>{r.vendor?.email || ''}</td>
                      <td>{r.vendor?.payment_terms || ''}</td>
                      <td>{r.vendor?.is_1099 ? 'Yes' : ''}</td>
                      <td>{problem ? <span className="pill">⚠ {problem}</span> : <span className="pill">OK</span>}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div className="row" style={{ marginTop: 16 }}>
            <button className="btn" onClick={doImport} disabled={busy}>
              {busy ? 'Importing…' : 'Import selected vendors'}
            </button>
            <button className="btn secondary" onClick={() => { setRows([]); setFileName('') }}>Clear preview</button>
          </div>
        </>
      )}
    </div>
  )
}
