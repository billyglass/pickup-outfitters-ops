import { useEffect, useMemo, useRef, useState } from 'react'
import { store, stableActionKey, clearActionKey } from '../lib/store.js'
import { fmtDate, money, roundCents } from '../lib/tickets.js'
import {
  AP_BUCKETS, apBucketLabel, apAgingBucket, apAgingSummary, apDaysPastDue,
  billDueDate, billOverpaymentCredit, findDuplicateBill, isOpenBill,
  vendorCreditBalance, vendorNetBalance, vendorOpenBalance,
  vendorPaidInYear, EXPENSE_CATEGORIES,
} from '../lib/ap.js'
import { downloadCsv } from '../lib/csv.js'
import { formatPhone, phoneMatches } from '../lib/phones.js'
import ComboBox from './ComboBox.jsx'
import CollapsibleCard from './CollapsibleCard.jsx'
import ImportVendors from './ImportVendors.jsx'

// Accounts payable (Phase 3, Dec 21) — vendor bills, Admin-only end to
// end (the App.jsx gate plus is_admin() RLS on every AP table; Sales
// never reaches this tab or this data). The mirror image of Receivables:
// what the shop owes, how far past due it is, and what has to go out
// this week. Bills take partial payments like invoices do; balance and
// status derive from the payments. Categories use QuickBooks expense
// account names so the CSV export lands in the right account.
// AP data loads on demand here (never in the app-wide load), so until
// migration 027 runs live only this tab shows the not-ready message.
const METHODS = ['Check', 'Cash', 'Card', 'Other']
const TERMS_OPTIONS = ['Due on receipt', 'Net 15', 'Net 30', 'Net 60', 'COD']
const vendorName = (v) => v?.company || v?.name || '—'

// Payments on one bill — mirror of InvoicePayments. Recording saves
// immediately (no separate Save), overpayment warns with the numbers,
// Paid in full fills the remaining balance, delete walks the balance
// back up. History shows who recorded each payment.
function BillPayments({ bill, payments, profiles, today, userId, onRecorded, onDeleted }) {
  const [error, setError] = useState('')
  const [amount, setAmount] = useState('')
  const [payDate, setPayDate] = useState(today)
  const [method, setMethod] = useState('Check')
  const [reference, setReference] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  // H-7 mirror: Enter handlers must respect the same guard as the
  // button; the ref also closes the same-tick double-submit window.
  const submittingRef = useRef(false)
  const beginSubmit = () => {
    if (submittingRef.current) return false
    submittingRef.current = true
    return true
  }
  const endSubmit = () => { submittingRef.current = false }
  const recordKeyRef = useRef(null) // batch 3 idempotency
  const deleteKeyRef = useRef(null)
  const [confirmOverpay, setConfirmOverpay] = useState(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)
  const [savedMsg, setSavedMsg] = useState('')

  const paid = roundCents(payments.reduce((s, p) => s + (Number(p.amount) || 0), 0))
  const balance = roundCents((Number(bill.amount) || 0) - paid)
  const canRecord = ['Open', 'Partially Paid'].includes(bill.status)
  const profileName = (id) => (profiles || []).find((p) => p.id === id)?.name || '—'

  async function doRecord(amountToRecord) {
    if (!beginSubmit()) return
    setError('')
    setBusy(true)
    try {
      const { payment, bill: updated } = await store.recordBillPayment(bill.id, {
        amount: amountToRecord,
        payment_date: payDate || today,
        method,
        reference,
        note,
      }, userId, {
        idempotencyKey: stableActionKey(recordKeyRef, JSON.stringify({
          billId: bill.id, amountToRecord, payDate, method, reference, note,
        })),
      })
      clearActionKey(recordKeyRef)
      setAmount('')
      setReference('')
      setNote('')
      setConfirmOverpay(null)
      setSavedMsg(`Payment of $${money(amountToRecord)} recorded and saved on this bill — no need to hit Save.`)
      onRecorded(payment, updated)
    } catch (err) {
      setError(err.message || 'Could not record payment.')
    } finally {
      setBusy(false)
      endSubmit()
    }
  }

  const pifChecked = balance > 0 && roundCents(Number(amount) || 0) === balance
  function togglePif() {
    if (pifChecked) setAmount('')
    else setAmount(balance.toFixed(2))
    setConfirmOverpay(null)
    setSavedMsg('')
  }

  function record() {
    if (busy || submittingRef.current) return
    const amt = roundCents(Number(amount) || 0)
    if (!(amt > 0)) { setError('Enter a payment amount greater than $0.'); return }
    if (amt > balance) {
      setConfirmOverpay({ amount: amt, over: roundCents(amt - balance) })
      return
    }
    doRecord(amt)
  }

  async function remove(payment) {
    if (!beginSubmit()) return
    setError('')
    setBusy(true)
    try {
      const { bill: updated } = await store.deleteBillPayment(payment.id, bill.id, {
        idempotencyKey: stableActionKey(deleteKeyRef, JSON.stringify({ paymentId: payment.id })),
      })
      clearActionKey(deleteKeyRef)
      setConfirmDeleteId(null)
      setSavedMsg('Payment deleted — balance updated and saved.')
      onDeleted(payment.id, updated)
    } catch (err) {
      setError(err.message || 'Delete failed.')
    } finally {
      setBusy(false)
      endSubmit()
    }
  }

  return (
    <section className="ticket-section" style={{ marginTop: 28 }}>
      <h3>Payments</h3>
      <p style={{ marginTop: 0 }}>
        <strong>Paid so far:</strong> ${money(paid)} · <strong>Balance due:</strong> ${money(balance)}
        {balance < 0 && <span className="muted"> (overpaid by ${money(-balance)})</span>}
      </p>
      {error && <div className="error">{error}</div>}
      {savedMsg && <p className="saved saved-ok" style={{ marginTop: 0 }}>{savedMsg}</p>}
      {payments.length === 0 ? (
        <p className="muted">No payments recorded yet.</p>
      ) : (
        payments.map((p) => (
          <div key={p.id} className="zebra-row" style={{ borderTop: '1px solid var(--grey-300)', padding: '10px 0' }}>
            <div className="row-between">
              <span>
                <strong>{fmtDate(p.payment_date)}</strong> · ${money(p.amount)} · {p.method || '—'}
                {p.reference ? ` · #${p.reference}` : ''} · by {profileName(p.recorded_by)}
                {p.note ? ` · ${p.note}` : ''}
              </span>
              {confirmDeleteId === p.id ? (
                <span>
                  Delete this payment? The balance goes back up.{' '}
                  <button className="btn danger small" type="button" disabled={busy} onClick={() => remove(p)}>Yes, delete</button>{' '}
                  <button className="btn secondary small" type="button" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
                </span>
              ) : (
                <button className="btn secondary small" type="button" onClick={() => setConfirmDeleteId(p.id)}>Delete</button>
              )}
            </div>
          </div>
        ))
      )}
      {canRecord && (
        <>
          <div className="form-grid" style={{ marginTop: 12 }}>
            <div>
              <label>Amount *</label>
              <input
                type="number" min="0" step="0.01" placeholder="0.00" value={amount}
                onChange={(e) => { setAmount(e.target.value); setConfirmOverpay(null); setSavedMsg('') }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); record() } }}
              />
            </div>
            <div>
              <label>Date</label>
              <input
                type="date" value={payDate}
                onChange={(e) => setPayDate(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); record() } }}
              />
            </div>
            <div>
              <label>Method</label>
              <select value={method} onChange={(e) => setMethod(e.target.value)}>
                {METHODS.map((m) => <option key={m}>{m}</option>)}
              </select>
            </div>
            <div>
              <label>Reference (check number, optional)</label>
              <input
                value={reference} autoComplete="off" placeholder="e.g. check 1234"
                onChange={(e) => setReference(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); record() } }}
              />
            </div>
            <div>
              <label>Note (optional)</label>
              <input
                value={note} autoComplete="off" placeholder="e.g. paid with weekly check run"
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); record() } }}
              />
            </div>
          </div>
          <div className="row-between" style={{ marginTop: 12 }}>
            {balance > 0 ? (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input type="checkbox" checked={pifChecked} onChange={togglePif} />
                Paid in full — fill the remaining balance (${money(balance)})
              </label>
            ) : (
              <span />
            )}
            {!confirmOverpay && (
              <button className="btn" type="button" style={{ padding: '12px 22px', fontSize: 15 }} disabled={busy || !(Number(amount) > 0)} onClick={record}>{busy ? 'Recording…' : 'Record payment'}</button>
            )}
          </div>
          {confirmOverpay && (
            <div className="warn" style={{ marginTop: 12 }}>
              This is ${money(confirmOverpay.over)} more than the balance due of ${money(balance)}.
              The balance will show as overpaid.{' '}
              <button className="btn small" type="button" disabled={busy} onClick={() => doRecord(confirmOverpay.amount)}>{busy ? 'Recording…' : 'Record it anyway'}</button>{' '}
              <button className="btn secondary small" type="button" onClick={() => setConfirmOverpay(null)}>Cancel</button>
            </div>
          )}
        </>
      )}
      {bill.status === 'Paid' && (
        <p className="muted">Paid in full — no further payments to record.</p>
      )}
      {bill.status === 'Void' && (
        <p className="muted">Void bill — payments are history only.</p>
      )}
    </section>
  )
}

// Add/edit one vendor. Draft state lives here; the parent owns the
// vendors list and navigation. Delete is only offered when the vendor
// has no bills — otherwise Deactivate keeps the history intact while
// taking the vendor out of the bill picker.
function VendorForm({ vendor, billCount, existingVendors, onBack, onSaved, onDeleted }) {
  const [draft, setDraft] = useState(() => ({
    id: vendor?.id || null,
    version: vendor?.version ?? null,
    company: vendorName(vendor) === '—' ? '' : vendorName(vendor),
    contact_name: vendor?.contact_name || '',
    phone: vendor?.phone || '',
    email: vendor?.email || '',
    street: vendor?.street || '',
    city: vendor?.city || '',
    state: vendor?.state || '',
    zip: vendor?.zip || '',
    payment_terms: vendor?.payment_terms || 'Net 30',
    tax_id: vendor?.tax_id || '',
    is_1099: !!vendor?.is_1099,
    notes: vendor?.notes || '',
    active: vendor ? vendor.active !== false : true,
  }))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [dupConfirmed, setDupConfirmed] = useState(false)
  const saveKeyRef = useRef(null) // batch 3 idempotency
  const deleteBillKeyRef = useRef(null)
  const patch = (p) => { setDraft((d) => ({ ...d, ...p })); if (p.company !== undefined) setDupConfirmed(false) }
  // M-30: typing an existing vendor's name again splits bills, open
  // balance, and 1099 totals across two records — warn like the
  // import does, save-anyway stays possible.
  const duplicateVendor = (existingVendors || []).find((v) =>
    v.id !== draft.id &&
    String(vendorName(v)).trim().toLowerCase() === draft.company.trim().toLowerCase() &&
    draft.company.trim() !== ''
  )
  const termsOptions = TERMS_OPTIONS.includes(draft.payment_terms)
    ? TERMS_OPTIONS
    : [draft.payment_terms, ...TERMS_OPTIONS]

  async function save(overrides = {}) {
    const next = { ...draft, ...overrides }
    if (!next.company.trim()) { setError('Enter the vendor name.'); return }
    if (duplicateVendor && !dupConfirmed && overrides.active === undefined) {
      setError(`A vendor named “${vendorName(duplicateVendor)}” already exists${duplicateVendor.active === false ? ' (inactive)' : ''} — saving creates a second record and splits bills and 1099 totals. Use the existing vendor, or save anyway below.`)
      setDupConfirmed(true)
      return
    }
    setError('')
    setBusy(true)
    try {
      const saved = await store.saveVendor(next)
      onSaved(saved)
    } catch (err) {
      setError(err.message || 'Could not save vendor.')
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    setError('')
    setBusy(true)
    try {
      await store.deleteVendor(draft.id)
      onDeleted(draft.id)
    } catch (err) {
      setError(err.message || 'Delete failed.')
      setBusy(false)
    }
  }

  return (
    <div className="card">
      <div className="row-between">
        <h2 style={{ margin: 0 }}>{draft.id ? `Edit vendor — ${draft.company || 'vendor'}` : 'New vendor'}</h2>
        <button type="button" className="btn secondary" onClick={onBack}>← Back</button>
      </div>
      {error && <div className="error">{error}</div>}
      <div className="form-grid">
        <div>
          <label>Vendor name *</label>
          <input value={draft.company} autoComplete="off" placeholder="e.g. RealTruck" onChange={(e) => patch({ company: e.target.value })} />
        </div>
        <div>
          <label>Contact name</label>
          <input value={draft.contact_name} autoComplete="off" onChange={(e) => patch({ contact_name: e.target.value })} />
        </div>
        <div>
          <label>Phone</label>
          <input
            value={draft.phone} autoComplete="off" placeholder="(314) 555-0100"
            onChange={(e) => patch({ phone: e.target.value })}
            onBlur={(e) => patch({ phone: formatPhone(e.target.value) })}
          />
        </div>
        <div>
          <label>Email</label>
          <input value={draft.email} autoComplete="off" onChange={(e) => patch({ email: e.target.value })} />
        </div>
        <div>
          <label>Street</label>
          <input value={draft.street} autoComplete="off" onChange={(e) => patch({ street: e.target.value })} />
        </div>
        <div>
          <label>City</label>
          <input value={draft.city} autoComplete="off" onChange={(e) => patch({ city: e.target.value })} />
        </div>
        <div>
          <label>State</label>
          <input value={draft.state} autoComplete="off" placeholder="MO" onChange={(e) => patch({ state: e.target.value })} />
        </div>
        <div>
          <label>ZIP</label>
          <input value={draft.zip} autoComplete="off" onChange={(e) => patch({ zip: e.target.value })} />
        </div>
        <div>
          <label>Payment terms</label>
          <select value={draft.payment_terms} onChange={(e) => patch({ payment_terms: e.target.value })}>
            {termsOptions.map((t) => <option key={t}>{t}</option>)}
          </select>
        </div>
        <div>
          <label>Tax ID (for 1099)</label>
          <input value={draft.tax_id} autoComplete="off" placeholder="EIN or SSN" onChange={(e) => patch({ tax_id: e.target.value })} />
        </div>
      </div>
      <div className="row" style={{ marginTop: 12, gap: 24 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', margin: 0 }}>
          <input type="checkbox" checked={draft.is_1099} onChange={(e) => patch({ is_1099: e.target.checked })} />
          1099 vendor
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', margin: 0 }}>
          <input type="checkbox" checked={draft.active} onChange={(e) => patch({ active: e.target.checked })} />
          Active vendor
        </label>
      </div>
      <div>
        <label>Notes</label>
        <textarea rows={3} value={draft.notes} onChange={(e) => patch({ notes: e.target.value })} />
      </div>
      <div className="row" style={{ marginTop: 16 }}>
        <button type="button" className="btn" disabled={busy} onClick={() => save()}>{busy ? 'Saving…' : duplicateVendor && dupConfirmed ? 'Save anyway' : draft.id ? 'Save changes' : 'Add vendor'}</button>
        <button type="button" className="btn secondary" onClick={onBack}>Cancel</button>
      </div>
      {draft.id && (
        <div className="danger-zone">
          {billCount === 0 ? (
            confirmDelete ? (
              <span>
                Delete {draft.company} for good? This cannot be undone.{' '}
                <button type="button" className="btn danger small" disabled={busy} onClick={remove}>Yes, delete</button>{' '}
                <button type="button" className="btn secondary small" onClick={() => setConfirmDelete(false)}>Cancel</button>
              </span>
            ) : (
              <button type="button" className="btn secondary small" onClick={() => setConfirmDelete(true)}>Delete vendor</button>
            )
          ) : (
            <span>
              This vendor has {billCount} bill{billCount === 1 ? '' : 's'} on file, so it can&apos;t be deleted —{' '}
              {draft.active ? (
                <>deactivate it instead and it leaves the bill picker while the history stays.{' '}
                  <button type="button" className="btn secondary small" disabled={busy} onClick={() => save({ active: false })}>Deactivate vendor</button>
                </>
              ) : (
                <>it is inactive and out of the bill picker; the history stays.{' '}
                  <button type="button" className="btn secondary small" disabled={busy} onClick={() => save({ active: true })}>Reactivate vendor</button>
                </>
              )}
            </span>
          )}
        </div>
      )}
    </div>
  )
}

// Add/edit one vendor bill. The draft lives in the parent so the
// "+ New vendor" round trip (add a vendor mid-bill) keeps everything
// typed so far. Status and balance are derived from payments — the
// form never writes them. Saving stays on the bill so a payment can be
// recorded right after entering it.
function BillForm({ draft, onDraftChange, vendors, bills, payments, profiles, today, userId, onBack, onSaved, onVoided, onDeleted, onNewVendor, onPaymentRecorded, onPaymentDeleted }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [dupWarning, setDupWarning] = useState(null)
  const [confirmVoid, setConfirmVoid] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const saveKeyRef = useRef(null) // batch 3 idempotency
  const deleteBillKeyRef = useRef(null)
  const [savedMsg, setSavedMsg] = useState('')
  const patch = (p) => onDraftChange({ ...draft, ...p })
  const readOnly = draft.status === 'Void'
  const vendorById = useMemo(() => new Map(vendors.map((v) => [v.id, v])), [vendors])
  // Picker: active vendors, plus this bill's vendor even if it has since
  // been deactivated — an existing bill must keep showing its vendor.
  const pickerVendors = vendors.filter((v) => v.active !== false || v.id === draft.vendor_id)

  function pickVendor(vendorId) {
    const vendor = vendorById.get(vendorId)
    const next = { ...draft, vendor_id: vendorId }
    if (draft.due_auto && vendor) next.due_date = billDueDate(draft.bill_date, vendor.payment_terms) || draft.due_date
    onDraftChange(next)
    setDupWarning(null)
  }

  function changeBillDate(billDate) {
    const next = { ...draft, bill_date: billDate }
    const vendor = vendorById.get(draft.vendor_id)
    if (draft.due_auto && vendor && billDate) next.due_date = billDueDate(billDate, vendor.payment_terms) || draft.due_date
    onDraftChange(next)
    setDupWarning(null)
  }

  const finalCategory = draft.category === 'Other'
    ? (draft.category_other.trim() || 'Other')
    : draft.category

  async function save(skipDuplicateCheck = false) {
    const amount = roundCents(Number(draft.amount) || 0)
    if (!draft.vendor_id) { setError('Pick a vendor for this bill.'); return }
    if (!draft.bill_date) { setError('Enter the bill date.'); return }
    if (!(amount > 0)) { setError('Enter a bill amount greater than $0.'); return }
    if (!skipDuplicateCheck) {
      const dup = findDuplicateBill(bills, {
        id: draft.id, vendor_id: draft.vendor_id,
        bill_number: draft.bill_number, amount, bill_date: draft.bill_date,
      })
      if (dup) { setDupWarning(dup); return }
    }
    setError('')
    setBusy(true)
    try {
      const saved = await store.saveBill({
        id: draft.id,
        version: draft.version,
        vendor_id: draft.vendor_id,
        bill_number: draft.bill_number,
        bill_date: draft.bill_date,
        due_date: draft.due_date || null,
        amount,
        category: finalCategory,
        memo: draft.memo,
      }, userId, {
        idempotencyKey: stableActionKey(saveKeyRef, JSON.stringify({
          id: draft.id, version: draft.version, vendor_id: draft.vendor_id,
          bill_number: draft.bill_number, bill_date: draft.bill_date,
          due_date: draft.due_date || null, amount, category: finalCategory, memo: draft.memo,
        })),
      })
      clearActionKey(saveKeyRef)
      setDupWarning(null)
      setSavedMsg(draft.id
        ? 'Bill saved.'
        : 'Bill saved — record a payment below, or go back to the list.')
      onSaved(saved)
    } catch (err) {
      setError(err.message || 'Could not save bill.')
    } finally {
      setBusy(false)
    }
  }

  async function voidBill() {
    setError('')
    setBusy(true)
    try {
      const updated = await store.voidBill({ id: draft.id, version: draft.version }, userId)
      setConfirmVoid(false)
      setSavedMsg('Bill voided — it is out of what the shop owes; the payment history stays.')
      onVoided(updated)
    } catch (err) {
      setError(err.message || 'Could not void bill.')
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    setError('')
    setBusy(true)
    try {
      await store.deleteBill(draft.id, {
        idempotencyKey: stableActionKey(deleteBillKeyRef, JSON.stringify({ id: draft.id })),
      })
      clearActionKey(deleteBillKeyRef)
      onDeleted(draft.id)
    } catch (err) {
      setError(err.message || 'Delete failed.')
      setBusy(false)
    }
  }

  const paidSoFar = roundCents(payments.reduce((s, p) => s + (Number(p.amount) || 0), 0))
  const dupVendor = dupWarning ? vendorById.get(dupWarning.vendor_id) : null

  return (
    <div className="card">
      <div className="row-between">
        <h2 style={{ margin: 0 }}>
          {draft.id ? `Vendor bill${draft.bill_number ? ` ${draft.bill_number}` : ''}` : 'New vendor bill'}
          {draft.id && <> · {draft.status === 'Paid' ? <span className="paid-green">Paid</span> : draft.status}</>}
        </h2>
        <button type="button" className="btn secondary" onClick={onBack}>← Back to bills</button>
      </div>
      {error && <div className="error">{error}</div>}
      {savedMsg && <p className="saved saved-ok">{savedMsg}</p>}
      {readOnly && (
        <p className="muted">This bill is void — it no longer counts in what the shop owes, and it can&apos;t be edited. The payment history below stays for the record.</p>
      )}
      <div className="form-grid">
        <div>
          <label>Vendor *</label>
          <div className="row" style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}>
            <div style={{ flex: 1 }}>
              <ComboBox
                value={draft.vendor_id}
                onChange={pickVendor}
                placeholder="Type to search vendors…"
                ariaLabel="Vendor"
                disabled={readOnly}
                emptyText="No vendors match that — add the vendor with the button beside this box."
                options={pickerVendors.map((v) => ({
                  value: v.id,
                  label: vendorName(v),
                  sub: v.active === false ? 'inactive' : (v.payment_terms || ''),
                }))}
              />
            </div>
            {!readOnly && (
              <button type="button" className="btn secondary" style={{ whiteSpace: 'nowrap' }} onClick={onNewVendor}>+ New vendor</button>
            )}
          </div>
        </div>
        <div>
          <label>Bill number</label>
          <input
            value={draft.bill_number} autoComplete="off" placeholder="Vendor's invoice number"
            disabled={readOnly}
            onChange={(e) => { patch({ bill_number: e.target.value }); setDupWarning(null) }}
          />
        </div>
        <div>
          <label>Bill date *</label>
          <input type="date" value={draft.bill_date} disabled={readOnly} onChange={(e) => changeBillDate(e.target.value)} />
        </div>
        <div>
          <label>Due date{draft.due_auto && !readOnly ? ' (auto from vendor terms)' : ''}</label>
          <input
            type="date" value={draft.due_date} disabled={readOnly}
            onChange={(e) => patch({ due_date: e.target.value, due_auto: false })}
          />
        </div>
        <div>
          <label>Amount *</label>
          <input
            type="number" min="0" step="0.01" placeholder="0.00" value={draft.amount}
            disabled={readOnly}
            onChange={(e) => { patch({ amount: e.target.value }); setDupWarning(null) }}
          />
        </div>
        <div>
          <label>Category (QuickBooks account)</label>
          <select value={draft.category} disabled={readOnly} onChange={(e) => patch({ category: e.target.value })}>
            {EXPENSE_CATEGORIES.map((c) => <option key={c}>{c}</option>)}
          </select>
          {draft.category === 'Other' && (
            <input
              style={{ marginTop: 8 }} value={draft.category_other} autoComplete="off"
              placeholder="Account name, as it reads in QuickBooks"
              disabled={readOnly}
              onChange={(e) => patch({ category_other: e.target.value })}
            />
          )}
        </div>
      </div>
      <div>
        <label>Memo</label>
        <textarea rows={2} value={draft.memo} disabled={readOnly} placeholder="What this bill is for" onChange={(e) => patch({ memo: e.target.value })} />
      </div>
      {dupWarning && (
        <div className="warn" style={{ marginTop: 12 }}>
          <strong>Possible duplicate.</strong> {vendorName(dupVendor)} already has a bill
          {dupWarning.bill_number ? <> numbered <strong>{dupWarning.bill_number}</strong></> : ''} dated{' '}
          {fmtDate(dupWarning.bill_date)} for ${money(dupWarning.amount)} ({dupWarning.status}).
          Saving anyway keeps both bills.{' '}
          <button type="button" className="btn small" disabled={busy} onClick={() => save(true)}>{busy ? 'Saving…' : 'Save anyway'}</button>{' '}
          <button type="button" className="btn secondary small" onClick={() => setDupWarning(null)}>Cancel</button>
        </div>
      )}
      {!readOnly && !dupWarning && (
        <div className="row" style={{ marginTop: 16 }}>
          <button type="button" className="btn" disabled={busy} onClick={() => save()}>{busy ? 'Saving…' : draft.id ? 'Save changes' : 'Save bill'}</button>
          <button type="button" className="btn secondary" onClick={onBack}>Cancel</button>
        </div>
      )}
      {draft.id ? (
        <BillPayments
          bill={{ id: draft.id, amount: Number(bills.find((b) => b.id === draft.id)?.amount ?? draft.amount) || 0, status: draft.status }}
          payments={payments}
          profiles={profiles}
          today={today}
          userId={userId}
          onRecorded={onPaymentRecorded}
          onDeleted={onPaymentDeleted}
        />
      ) : (
        <p className="muted" style={{ marginTop: 16 }}>Save the bill first, then record payments on it.</p>
      )}
      {draft.id && (
        <div className="danger-zone">
          {!readOnly && (
            confirmVoid ? (
              <p style={{ marginTop: 0 }}>
                Void this bill? It comes out of what the shop owes.
                {paidSoFar > 0 && <> ${money(paidSoFar)} in payments stays on the record as history.</>}{' '}
                <button type="button" className="btn danger small" disabled={busy} onClick={voidBill}>Yes, void it</button>{' '}
                <button type="button" className="btn secondary small" onClick={() => setConfirmVoid(false)}>Cancel</button>
              </p>
            ) : (
              <p style={{ marginTop: 0 }}>
                <button type="button" className="btn secondary small" onClick={() => setConfirmVoid(true)}>Void bill</button>
              </p>
            )
          )}
          {payments.length === 0 ? (
            confirmDelete ? (
              <span>
                Delete this bill for good? This cannot be undone.{' '}
                <button type="button" className="btn danger small" disabled={busy} onClick={remove}>Yes, delete</button>{' '}
                <button type="button" className="btn secondary small" onClick={() => setConfirmDelete(false)}>Cancel</button>
              </span>
            ) : (
              <button type="button" className="btn secondary small" onClick={() => setConfirmDelete(true)}>Delete bill</button>
            )
          ) : (
            <span>This bill has payments recorded, so it can&apos;t be deleted — void it instead and the payment history stays intact.</span>
          )}
        </div>
      )}
    </div>
  )
}

function blankBillDraft(today) {
  return {
    id: null, version: null, status: 'Open', balance_due: null,
    vendor_id: '', bill_number: '', bill_date: today,
    due_date: billDueDate(today, 'Net 30'), due_auto: true,
    amount: '', category: 'Cost of Goods Sold', category_other: '', memo: '',
  }
}

function draftFromBill(bill) {
  const category = bill.category || ''
  const known = EXPENSE_CATEGORIES.includes(category)
  return {
    id: bill.id, version: bill.version, status: bill.status, balance_due: bill.balance_due,
    vendor_id: bill.vendor_id,
    bill_number: bill.bill_number || bill.vendor_invoice_number || '',
    bill_date: String(bill.bill_date || '').slice(0, 10),
    due_date: String(bill.due_date || '').slice(0, 10),
    due_auto: false,
    amount: bill.amount ?? '',
    category: known ? category : 'Other',
    category_other: known ? '' : category,
    memo: bill.memo || bill.notes || '',
  }
}

export default function AccountsPayable({ data, today, userId }) {
  const [vendors, setVendors] = useState([])
  const [bills, setBills] = useState([])
  const [allPayments, setAllPayments] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [notReady, setNotReady] = useState(false)
  const [screen, setScreen] = useState('list') // list | bill | vendor | vendor-history
  const [billDraft, setBillDraft] = useState(() => blankBillDraft(today))
  const [editingVendor, setEditingVendor] = useState(null)
  const [vendorReturn, setVendorReturn] = useState('list') // list | bill
  const [historyVendorId, setHistoryVendorId] = useState(null)
  const [notice, setNotice] = useState('')
  const [fVendor, setFVendor] = useState('')
  const [fStatus, setFStatus] = useState('open')
  const [fBucket, setFBucket] = useState('')
  const [fSearch, setFSearch] = useState('')
  const [vendorSearch, setVendorSearch] = useState('')
  const [showVendorImport, setShowVendorImport] = useState(false)

  async function load() {
    setLoading(true)
    setLoadError('')
    setNotReady(false)
    try {
      const [v, b, p] = await Promise.all([
        store.listVendors(),
        store.listBills(),
        store.listAllBillPayments(),
      ])
      setVendors(v)
      setBills(b)
      setAllPayments(p)
    } catch (err) {
      if (err.notReady) setNotReady(true)
      else setLoadError(err.message || 'Could not load payables.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const vendorById = useMemo(() => new Map(vendors.map((v) => [v.id, v])), [vendors])
  const summary = useMemo(() => apAgingSummary(bills, today), [bills, today])
  const openCount = useMemo(() => bills.filter(isOpenBill).length, [bills])

  const filteredBills = useMemo(() => {
    const q = fSearch.trim().toLowerCase()
    const rows = bills.filter((bill) => {
      if (fVendor && bill.vendor_id !== fVendor) return false
      if (fStatus === 'open') {
        if (!['Open', 'Partially Paid'].includes(bill.status)) return false
      } else if (fStatus && bill.status !== fStatus) return false
      if (fBucket && (!isOpenBill(bill) || apAgingBucket(bill, today) !== fBucket)) return false
      if (q) {
        const hay = [
          bill.bill_number || bill.vendor_invoice_number || '',
          bill.memo || bill.notes || '',
          vendorName(vendorById.get(bill.vendor_id)),
        ].join(' ').toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
    // Most urgent first: open bills by due date (most overdue at the
    // top, then upcoming), Paid/Void after, newest bill first.
    return rows.sort((a, b) => {
      const aOpen = ['Open', 'Partially Paid'].includes(a.status) ? 0 : 1
      const bOpen = ['Open', 'Partially Paid'].includes(b.status) ? 0 : 1
      if (aOpen !== bOpen) return aOpen - bOpen
      if (aOpen === 0) {
        const da = a.due_date || '9999-12-31'
        const db = b.due_date || '9999-12-31'
        return String(da).localeCompare(String(db)) ||
          String(b.bill_date || '').localeCompare(String(a.bill_date || ''))
      }
      return String(b.bill_date || '').localeCompare(String(a.bill_date || ''))
    })
  }, [bills, fVendor, fStatus, fBucket, fSearch, today, vendorById])

  const filteredVendors = useMemo(() => {
    const q = vendorSearch.trim().toLowerCase()
    return vendors.filter((v) => {
      if (!q) return true
      if ([vendorName(v), v.contact_name, v.email].some((f) => String(f || '').toLowerCase().includes(q))) return true
      return phoneMatches(vendorSearch, v.phone)
    })
  }, [vendors, vendorSearch])

  const hasBillFilters = fVendor || fStatus !== 'open' || fBucket || fSearch.trim()
  const clearBillFilters = () => { setFVendor(''); setFStatus('open'); setFBucket(''); setFSearch('') }

  function upsertBill(saved) {
    setBills((rows) => {
      const idx = rows.findIndex((r) => r.id === saved.id)
      if (idx < 0) return [saved, ...rows]
      const next = [...rows]
      next[idx] = saved
      return next
    })
  }

  function openNewBill() {
    setBillDraft(blankBillDraft(today))
    setNotice('')
    setScreen('bill')
  }

  function openBill(bill) {
    setBillDraft(draftFromBill(bill))
    setNotice('')
    setScreen('bill')
  }

  // After a save/void/payment the draft re-syncs from the saved row so
  // version, status, and balance are always the database's numbers.
  function handleBillSaved(saved) {
    upsertBill(saved)
    setBillDraft(draftFromBill(saved))
  }

  function handlePaymentRecorded(payment, updatedBill) {
    setAllPayments((rows) => [payment, ...rows])
    upsertBill(updatedBill)
    setBillDraft((d) => ({ ...d, status: updatedBill.status, balance_due: updatedBill.balance_due, version: updatedBill.version }))
  }

  function handlePaymentDeleted(paymentId, updatedBill) {
    setAllPayments((rows) => rows.filter((p) => p.id !== paymentId))
    upsertBill(updatedBill)
    setBillDraft((d) => ({ ...d, status: updatedBill.status, balance_due: updatedBill.balance_due, version: updatedBill.version }))
  }

  function handleVendorSaved(saved) {
    setVendors((rows) => {
      const idx = rows.findIndex((r) => r.id === saved.id)
      const next = idx < 0 ? [...rows, saved] : rows.map((r) => (r.id === saved.id ? saved : r))
      return next.sort((a, b) => vendorName(a).localeCompare(vendorName(b)))
    })
    if (vendorReturn === 'bill') {
      setBillDraft((d) => ({
        ...d,
        vendor_id: saved.id,
        due_date: d.due_auto ? (billDueDate(d.bill_date, saved.payment_terms) || d.due_date) : d.due_date,
      }))
      setScreen('bill')
    } else {
      setNotice(`Vendor ${vendorName(saved)} saved.`)
      setScreen('list')
    }
  }

  function exportBills() {
    const headers = ['Vendor', 'Bill No', 'Bill Date', 'Due Date', 'Account/Category', 'Memo', 'Amount', 'Balance', 'Status']
    const rows = filteredBills.map((b) => [
      vendorName(vendorById.get(b.vendor_id)),
      b.bill_number || b.vendor_invoice_number || '',
      b.bill_date ? fmtDate(b.bill_date) : '',
      b.due_date ? fmtDate(b.due_date) : '',
      b.category || '',
      b.memo || b.notes || '',
      (Number(b.amount) || 0).toFixed(2),
      // M-27: a Void bill owes nothing — exporting its stored
      // balance overstated any summed Balance column.
      (b.status === 'Void' ? 0 : Number(b.balance_due ?? b.amount) || 0).toFixed(2),
      b.status,
    ])
    downloadCsv(`ap-bills-${today}.csv`, headers, rows)
  }

  function exportAging() {
    // AP aging summary, one row per vendor — the QuickBooks AP Aging
    // Summary shape. Respects the vendor/search filters; open bills
    // only, with overpayment credits as their own column netted into
    // Net Payable (M-27).
    const headers = ['Vendor', 'Current', '1-30 Days', '31-60 Days', '61-90 Days', '90+ Days', 'Total Open', 'Credits (overpaid)', 'Net Payable']
    const byVendor = new Map()
    const rowFor = (vendorId) => {
      if (!byVendor.has(vendorId)) byVendor.set(vendorId, { current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0, total: 0, credits: 0 })
      return byVendor.get(vendorId)
    }
    for (const bill of filteredBills) {
      if (!isOpenBill(bill)) continue
      const row = rowFor(bill.vendor_id)
      const bal = roundCents(Number(bill.balance_due ?? bill.amount ?? 0))
      const bucket = apAgingBucket(bill, today)
      row[bucket] = roundCents(row[bucket] + bal)
      row.total = roundCents(row.total + bal)
    }
    for (const bill of filteredBills) {
      const credit = billOverpaymentCredit(bill)
      if (!credit) continue
      const row = rowFor(bill.vendor_id)
      row.credits = roundCents(row.credits + credit)
    }
    const rows = [...byVendor.entries()]
      .map(([vendorId, r]) => ({ name: vendorName(vendorById.get(vendorId)), r }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, r }) => [name, r.current.toFixed(2), r['1-30'].toFixed(2), r['31-60'].toFixed(2), r['61-90'].toFixed(2), r['90+'].toFixed(2), r.total.toFixed(2), (-r.credits).toFixed(2), roundCents(r.total - r.credits).toFixed(2)])
    const totals = rows.reduce(
      (acc, row) => acc.map((v, i) => roundCents(v + (Number(row[i + 1]) || 0))),
      [0, 0, 0, 0, 0, 0, 0, 0]
    )
    rows.push(['TOTAL', ...totals.map((v) => v.toFixed(2))])
    downloadCsv(`ap-aging-${today}.csv`, headers, rows)
  }

  if (loading) {
    return (
      <CollapsibleCard id="ap-bills" userId={userId} title="Accounts payable" label="Accounts payable">
        <p className="muted">Loading payables…</p>
      </CollapsibleCard>
    )
  }

  if (notReady) {
    return (
      <CollapsibleCard id="ap-bills" userId={userId} title="Accounts payable" label="Accounts payable">
        <p className="muted">Payables isn&apos;t ready yet — the update is still deploying. Check back in a few minutes; nothing else in the app is affected.</p>
        <button type="button" className="btn secondary" onClick={load}>Try again</button>
      </CollapsibleCard>
    )
  }

  if (loadError) {
    return (
      <CollapsibleCard id="ap-bills" userId={userId} title="Accounts payable" label="Accounts payable">
        <div className="error">{loadError}</div>
        <button type="button" className="btn secondary" onClick={load}>Try again</button>
      </CollapsibleCard>
    )
  }

  if (screen === 'bill') {
    return (
      <BillForm
        draft={billDraft}
        onDraftChange={setBillDraft}
        vendors={vendors}
        bills={bills}
        payments={allPayments.filter((p) => p.bill_id === billDraft.id)}
        profiles={data.profiles}
        today={today}
        userId={userId}
        onBack={() => setScreen('list')}
        onSaved={handleBillSaved}
        onVoided={handleBillSaved}
        onDeleted={(id) => {
          setBills((rows) => rows.filter((r) => r.id !== id))
          setNotice('Bill deleted.')
          setScreen('list')
        }}
        onNewVendor={() => { setEditingVendor(null); setVendorReturn('bill'); setScreen('vendor') }}
        onPaymentRecorded={handlePaymentRecorded}
        onPaymentDeleted={handlePaymentDeleted}
      />
    )
  }

  if (screen === 'vendor') {
    return (
      <VendorForm
        key={editingVendor?.id || 'new-vendor'}
        vendor={editingVendor}
        existingVendors={vendors}
        billCount={editingVendor ? bills.filter((b) => b.vendor_id === editingVendor.id).length : 0}
        onBack={() => setScreen(vendorReturn === 'bill' ? 'bill' : 'list')}
        onSaved={handleVendorSaved}
        onDeleted={(id) => {
          setVendors((rows) => rows.filter((r) => r.id !== id))
          setNotice('Vendor deleted.')
          setScreen('list')
        }}
      />
    )
  }

  if (screen === 'vendor-history') {
    const vendor = vendorById.get(historyVendorId)
    const vendorBills = bills
      .filter((b) => b.vendor_id === historyVendorId)
      .sort((a, b) => String(b.bill_date || '').localeCompare(String(a.bill_date || '')))
    const year = String(today).slice(0, 4)
    return (
      <div className="card">
        <div className="row-between">
          <h2 style={{ margin: 0 }}>{vendorName(vendor)}{vendor?.is_1099 ? <> <span className="pill">1099</span></> : ''}{vendor?.active === false ? <> <span className="pill">Inactive</span></> : ''}</h2>
          <span className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
            <button type="button" className="btn secondary" onClick={() => { setEditingVendor(vendor); setVendorReturn('list'); setScreen('vendor') }}>Edit vendor</button>
            <button type="button" className="btn secondary" onClick={() => setScreen('list')}>← Back</button>
          </span>
        </div>
        <div className="stat-strip" style={{ marginTop: 12 }}>
          <div className="stat"><span className="num">${money(vendorOpenBalance(bills, historyVendorId))}</span><span className="label">Open balance</span></div>
          {vendorCreditBalance(bills, historyVendorId) > 0 && (
            <>
              <div className="stat"><span className="num">−${money(vendorCreditBalance(bills, historyVendorId))}</span><span className="label">Credit (overpaid)</span></div>
              <div className="stat"><span className="num">${money(vendorNetBalance(bills, historyVendorId))}</span><span className="label">Net owed</span></div>
            </>
          )}
          <div className="stat"><span className="num">${money(vendorPaidInYear(allPayments, bills, historyVendorId, year))}</span><span className="label">Paid in {year}</span></div>
          <div className="stat"><span className="num">{vendorBills.length}</span><span className="label">Bills on file</span></div>
        </div>
        {vendorBills.length === 0 ? (
          <p className="muted">No bills for this vendor yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="list wide">
              <thead><tr><th>Bill #</th><th className="nowrap">Bill date</th><th className="nowrap">Due</th><th>Category</th><th className="num">Amount</th><th className="num">Balance</th><th>Status</th><th></th></tr></thead>
              <tbody>
                {vendorBills.map((b) => (
                  <tr key={b.id}>
                    <td>{b.bill_number || b.vendor_invoice_number || '—'}</td>
                    <td className="nowrap">{fmtDate(b.bill_date)}</td>
                    <td className="nowrap">{fmtDate(b.due_date)}</td>
                    <td>{b.category || '—'}</td>
                    <td className="num">${money(b.amount)}</td>
                    <td className="num">{b.status === 'Paid' && Number(b.balance_due ?? b.amount ?? 0) === 0 ? <span className="paid-green">PIF</span> : `$${money(b.balance_due ?? b.amount ?? 0)}`}</td>
                    <td>{b.status === 'Paid' ? <span className="paid-green">Paid</span> : b.status}</td>
                    <td><button type="button" className="btn secondary small" onClick={() => openBill(b)}>Open</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    )
  }

  return (
    <>
      {notice && <div className="success">{notice}</div>}
      <CollapsibleCard
        id="ap-bills"
        userId={userId}
        title={<>Accounts payable — {filteredBills.length}{filteredBills.length !== bills.length ? ` of ${bills.length}` : ''} bills</>}
        label="Accounts payable"
        headerExtra={(
          <>
            <button type="button" className="btn secondary small" onClick={exportBills}>Export bills (CSV)</button>
            <button type="button" className="btn secondary small" onClick={exportAging}>Export AP aging (CSV)</button>
            <button type="button" className="btn small" onClick={openNewBill}>+ New bill</button>
          </>
        )}
      >
        <p className="muted small">What the shop owes vendors, most urgent first. Aging runs off each bill&apos;s due date (bill date + vendor terms). Click a bill to open it and record payments.</p>
        <div className="stat-strip">
          <div className="stat"><span className="num">${money(summary.total)}</span><span className="label">Total open ({openCount})</span></div>
          {summary.credits > 0 && (
            <>
              <div className="stat"><span className="num">−${money(summary.credits)}</span><span className="label">Vendor credits (overpaid)</span></div>
              <div className="stat"><span className="num">${money(summary.netPayable)}</span><span className="label">Net payable</span></div>
            </>
          )}
          <div className="stat"><span className="num">${money(summary.overdue)}</span><span className="label">Overdue</span></div>
          <div className="stat"><span className="num">${money(summary.dueNext7)}</span><span className="label">Due in next 7 days</span></div>
          {AP_BUCKETS.map((b) => (
            <div className="stat" key={b}><span className="num">${money(summary.buckets[b])}</span><span className="label">{apBucketLabel(b)}</span></div>
          ))}
        </div>
        <div className="row filters" style={{ marginTop: 12 }}>
          <select value={fVendor} onChange={(e) => setFVendor(e.target.value)} aria-label="Filter by vendor">
            <option value="">All vendors</option>
            {vendors.map((v) => (
              <option key={v.id} value={v.id}>{vendorName(v)}{v.active === false ? ' (inactive)' : ''}</option>
            ))}
          </select>
          <select value={fStatus} onChange={(e) => setFStatus(e.target.value)} aria-label="Filter by status">
            <option value="open">Open bills (unpaid)</option>
            <option value="">All statuses</option>
            <option>Open</option>
            <option>Partially Paid</option>
            <option>Paid</option>
            <option>Void</option>
          </select>
          <select value={fBucket} onChange={(e) => setFBucket(e.target.value)} aria-label="Filter by aging bucket">
            <option value="">All buckets</option>
            {AP_BUCKETS.map((b) => <option key={b} value={b}>{apBucketLabel(b)}</option>)}
          </select>
          <input
            value={fSearch} onChange={(e) => setFSearch(e.target.value)}
            placeholder="Search bill #, memo, or vendor…" aria-label="Search bills"
            style={{ flex: '1 1 200px', maxWidth: 300 }}
          />
          {hasBillFilters && <button type="button" className="btn secondary" onClick={clearBillFilters}>Clear filters</button>}
        </div>
        {vendors.length === 0 ? (
          <p className="muted">No vendors yet — add your first vendor in the Vendors section below, then enter their bills here.</p>
        ) : bills.length === 0 ? (
          <p className="muted">No bills yet — add the first vendor bill with the + New bill button.</p>
        ) : filteredBills.length === 0 ? (
          <p className="muted">No bills match these filters.</p>
        ) : (
          <div className="table-scroll">
            <table className="list wide">
              <thead><tr><th>Vendor</th><th>Bill #</th><th className="nowrap">Bill date</th><th className="nowrap">Due date</th><th className="num">Days past due</th><th>Category</th><th className="num">Amount</th><th className="num">Balance</th><th>Status</th><th></th></tr></thead>
              <tbody>
                {filteredBills.map((b) => {
                  const dpd = apDaysPastDue(b, today)
                  const overdue = isOpenBill(b) && dpd !== null && dpd > 0
                  return (
                    <tr key={b.id} onClick={() => openBill(b)} style={{ cursor: 'pointer' }}>
                      <td><strong>{vendorName(vendorById.get(b.vendor_id))}</strong></td>
                      <td>{b.bill_number || b.vendor_invoice_number || '—'}</td>
                      <td className="nowrap">{fmtDate(b.bill_date)}</td>
                      <td className="nowrap" style={overdue ? { color: 'var(--red)', fontWeight: 700 } : undefined}>{fmtDate(b.due_date)}</td>
                      <td className="num">{overdue ? dpd : '—'}</td>
                      <td>{b.category || '—'}</td>
                      <td className="num">${money(b.amount)}</td>
                      <td className="num">{b.status === 'Paid' && Number(b.balance_due ?? b.amount ?? 0) === 0 ? <span className="paid-green">PIF</span> : `$${money(b.balance_due ?? b.amount ?? 0)}`}</td>
                      <td>{b.status === 'Paid' ? <span className="paid-green">Paid</span> : b.status}</td>
                      <td><button type="button" className="btn secondary small" onClick={(e) => { e.stopPropagation(); openBill(b) }}>Edit</button></td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </CollapsibleCard>
      <CollapsibleCard
        id="ap-vendors"
        userId={userId}
        title={<>Vendors ({vendors.length})</>}
        label="Vendors"
        headerExtra={(
          <>
            <button type="button" className="btn secondary small" onClick={() => setShowVendorImport((s) => !s)}>Import vendors</button>
            <button type="button" className="btn small" onClick={() => { setEditingVendor(null); setVendorReturn('list'); setScreen('vendor') }}>+ New vendor</button>
          </>
        )}
      >
        {showVendorImport && (
          <ImportVendors
            existingVendors={vendors}
            onImported={load}
            onClose={() => setShowVendorImport(false)}
          />
        )}
        <input
          value={vendorSearch} onChange={(e) => setVendorSearch(e.target.value)}
          placeholder="Search vendors by name, contact, phone, or email…" aria-label="Search vendors"
          style={{ marginTop: 4 }}
        />
        {vendors.length === 0 ? (
          <p className="muted">No vendors yet — add the first one with the + New vendor button, or bring them over from QuickBooks with Import vendors. Their terms set each bill&apos;s due date automatically.</p>
        ) : filteredVendors.length === 0 ? (
          <p className="muted">No vendors match that search.</p>
        ) : (
          <div className="table-scroll">
            <table className="list wide">
              <thead><tr><th>Vendor</th><th>Contact</th><th>Phone</th><th>Terms</th><th className="num">Open balance</th><th></th><th></th></tr></thead>
              <tbody>
                {filteredVendors.map((v) => (
                  <tr key={v.id}>
                    <td>
                      <strong>{vendorName(v)}</strong>
                      {v.is_1099 ? <> <span className="pill">1099</span></> : ''}
                      {v.active === false ? <> <span className="pill">Inactive</span></> : ''}
                    </td>
                    <td>{v.contact_name || '—'}</td>
                    <td>{v.phone ? formatPhone(v.phone) : '—'}</td>
                    <td>{v.payment_terms || 'Net 30'}</td>
                    <td className="num">
                      ${money(vendorNetBalance(bills, v.id))}
                      {vendorCreditBalance(bills, v.id) > 0 && (
                        <div className="muted small">incl. −${money(vendorCreditBalance(bills, v.id))} credit</div>
                      )}
                    </td>
                    <td><button type="button" className="btn secondary small" onClick={() => { setHistoryVendorId(v.id); setScreen('vendor-history') }}>History</button></td>
                    <td><button type="button" className="btn secondary small" onClick={() => { setEditingVendor(v); setVendorReturn('list'); setScreen('vendor') }}>Edit</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CollapsibleCard>
    </>
  )
}
