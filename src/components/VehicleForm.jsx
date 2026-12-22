import { useEffect, useState } from 'react'
import { store, VersionConflict } from '../lib/store.js'
import { normalizeVin } from '../lib/csv.js'
import { customerTypeOf } from '../lib/tickets.js'
import ComboBox from './ComboBox.jsx'

export default function VehicleForm({ initial, customers, preselectedCustomerId, isAdmin, onSaved, onCancel, onDelete }) {
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [vehicle, setVehicle] = useState(
    initial || { customer_id: preselectedCustomerId || '', vin: '', year: '', make: '', model: '', bed_size: '', fleet_unit: '', color: '', notes: '' }
  )
  const [vinMatches, setVinMatches] = useState([])
  const [status, setStatus] = useState('saved')
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState('')

  const normalized = normalizeVin(vehicle.vin)

  // VIN duplicate check — warn, do not block. Legitimate exceptions exist.
  useEffect(() => {
    if (!normalized || normalized.length < 6) {
      setVinMatches([])
      return
    }
    const t = setTimeout(async () => {
      try {
        setVinMatches(await store.checkVin(vehicle.vin, vehicle.id))
      } catch {
        setVinMatches([])
      }
    }, 400)
    return () => clearTimeout(t)
  }, [vehicle.vin]) // eslint-disable-line react-hooks/exhaustive-deps

  function markDirty(patch) {
    setVehicle((v) => ({ ...v, ...patch }))
    setStatus('unsaved')
  }

  async function save(e) {
    e?.preventDefault()
    // Customer is optional: a walk-in ticket's vehicle has no customer
    // record (migration 003). Leave it blank for walk-in vehicles.
    setError('')
    setConflict('')
    setStatus('saving')
    try {
      const saved = await store.saveVehicle({
        ...vehicle,
        year: vehicle.year ? Number(vehicle.year) : null,
      })
      setVehicle(saved)
      setStatus('saved')
      onSaved(saved)
    } catch (err) {
      setStatus('unsaved')
      if (err instanceof VersionConflict) setConflict(err.message)
      else setError(err.message || 'Save failed.')
    }
  }

  return (
    <form className="card" onSubmit={save}>
      <div className="row-between">
        <h2 style={{ margin: 0 }}>{initial ? 'Edit vehicle' : 'New vehicle'}</h2>
        <span className={`saved ${status === 'saved' ? 'saved-ok' : status === 'saving' ? 'saving' : 'unsaved'}`}>
          {status === 'saved' ? '● Saved' : status === 'saving' ? '● Saving…' : '● Unsaved changes'}
        </span>
      </div>
      {conflict && (
        <div className="error">
          {conflict} <button type="button" className="btn secondary" onClick={onCancel}>Reload</button>
        </div>
      )}
      {error && <div className="error">{error}</div>}
      <div className="form-grid">
        <div>
          <label htmlFor="vf-customer">Customer (optional — blank for walk-in vehicles)</label>
          <ComboBox
            value={vehicle.customer_id || ''}
            onChange={(v) => markDirty({ customer_id: v || null })}
            placeholder="Type a customer name…"
            ariaLabel="Customer"
            emptyText="No customers match that — try fewer letters."
            options={[
              { value: '', label: '— No customer (walk-in vehicle) —' },
              ...customers.map((c) => ({ value: c.id, label: c.company, tag: customerTypeOf(c) })),
            ]}
          />
        </div>
        <div>
          <label htmlFor="vf-vin">VIN</label>
          <input id="vf-vin" value={vehicle.vin || ''} onChange={(e) => markDirty({ vin: e.target.value })} placeholder="Full VIN" autoComplete="off" />
          {normalized && <p className="small muted">Normalized: {normalized} ({normalized.length} chars)</p>}
        </div>
        <div>
          <label htmlFor="vf-year">Year</label>
          <input id="vf-year" type="number" min="1900" max="2100" value={vehicle.year || ''} onChange={(e) => markDirty({ year: e.target.value })} />
        </div>
        <div>
          <label htmlFor="vf-make">Make</label>
          <input id="vf-make" value={vehicle.make || ''} onChange={(e) => markDirty({ make: e.target.value })} placeholder="Ford" />
        </div>
        <div>
          <label htmlFor="vf-model">Model</label>
          <input id="vf-model" value={vehicle.model || ''} onChange={(e) => markDirty({ model: e.target.value })} placeholder="F-250" />
        </div>
        <div>
          <label htmlFor="vf-bed">Bed size</label>
          <input id="vf-bed" value={vehicle.bed_size || ''} onChange={(e) => markDirty({ bed_size: e.target.value })} placeholder="e.g. 8' bed" />
        </div>
        <div>
          <label htmlFor="vf-color">Color</label>
          <input id="vf-color" value={vehicle.color || ''} onChange={(e) => markDirty({ color: e.target.value })} placeholder="e.g. Red" />
        </div>
        <div>
          <label htmlFor="vf-fleet">Fleet / unit number</label>
          <input id="vf-fleet" value={vehicle.fleet_unit || ''} onChange={(e) => markDirty({ fleet_unit: e.target.value })} />
        </div>
      </div>
      {vinMatches.length > 0 && (
        <div className="warn">
          <strong>Possible duplicate VIN.</strong> This VIN already exists on{' '}
          {vinMatches.length} other vehicle record{vinMatches.length > 1 ? 's' : ''}:
          {vinMatches.map((m) => (
            <div key={m.id} className="small">
              {m.year || ''} {m.make || ''} {m.model || ''}{m.bed_size ? ` · ${m.bed_size}` : ''} — unit {m.fleet_unit || '—'}{m.color ? ` · ${m.color}` : ''}
            </div>
          ))}
          You can still save — this is a warning, not a block. Check it is not a
          typo or a vehicle already on file before saving.
        </div>
      )}
      <div>
        <label htmlFor="vf-notes">Notes</label>
        <textarea id="vf-notes" rows={3} value={vehicle.notes || ''} onChange={(e) => markDirty({ notes: e.target.value })} />
      </div>
      <div className="row" style={{ marginTop: 20 }}>
        <button className="btn" type="submit" disabled={status === 'saving'}>Save vehicle</button>
        <button className="btn secondary" type="button" onClick={onCancel}>Cancel</button>
      </div>
      {initial?.id && isAdmin && onDelete && (
        <div className="danger-zone">
          {!confirmDelete ? (
            <button className="btn secondary small" type="button" onClick={() => setConfirmDelete(true)}>Delete this vehicle…</button>
          ) : (
            <span>
              Delete this vehicle? This only works when no quote or invoice links to it. This cannot be undone.{' '}
              <button className="btn danger small" type="button" onClick={onDelete}>Yes, delete vehicle</button>{' '}
              <button className="btn secondary small" type="button" onClick={() => setConfirmDelete(false)}>Cancel</button>
            </span>
          )}
        </div>
      )}
    </form>
  )
}
