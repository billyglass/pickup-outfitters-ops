import { useEffect, useMemo, useRef, useState } from 'react'
import { store, stableActionKey, clearActionKey } from '../lib/store.js'
import { isOverdue, duplicateTicket, ticketCustomerName, isWalkInTicket, customerTypeOf, fmtDate, isCodTicket, canEditTicket, salespersonNamesOf, money, vehicleFieldsFromSnapshot, displayInvoiceStatus, canCompleteAndBill, invoiceBillingDates, todayStr, ticketDateStr, roundCents } from '../lib/tickets.js'
import { downloadCsv } from '../lib/csv.js'
import TicketForm from './TicketForm.jsx'
import TicketPrint from './TicketPrint.jsx'
import ComboBox from './ComboBox.jsx'
import CollapsibleCard from './CollapsibleCard.jsx'
import SaveWalkInAsCustomer from './SaveWalkInAsCustomer.jsx'

const STATUSES = ['Draft', 'Issued', 'Billed', 'Partially Paid', 'Paid', 'Void']

export default function Invoices({ data, user, profile, isAdmin, settings, onReload, onError, openInvoiceId, openMode, onOpened, productPrefill, onProductPrefillConsumed, onViewClosed, onClearReturn, createNewSignal, onCreateNewConsumed }) {
  const [editing, setEditing] = useState(undefined)
  // Open a specific invoice on mount (e.g. clicked from search, the
  // dashboard, or the Vehicles tab). View-first: the print version opens
  // unless the caller asked for Edit.
  const openedRef = useRef(false)
  const actionKeyRef = useRef(null) // batch 3 idempotency
  useEffect(() => {
    if (!openInvoiceId || openedRef.current) return
    const inv = data.invoices.find((i) => i.id === openInvoiceId)
    if (inv) {
      openedRef.current = true
      if (openMode === 'edit') { setEditing(inv); onClearReturn?.() }
      else setPrinting(inv)
      onOpened?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Open a blank new-invoice form when the dashboard's "+ New invoice"
  // button is tapped (App bumps createNewSignal and switches to this tab).
  // The signal MUST be consumed here (App resets it to 0): this component
  // unmounts whenever Bill leaves the tab, so an unconsumed signal would
  // re-open a blank invoice on every later visit to the tab instead of
  // showing the list.
  // NOTE: this effect must stay above the early returns below — see App.jsx.
  useEffect(() => {
    if (createNewSignal > 0) {
      setEditing(null)
      onCreateNewConsumed?.()
    }
  }, [createNewSignal]) // eslint-disable-next-line react-hooks/exhaustive-deps
  const [duplicating, setDuplicating] = useState(null) // { ticket, lines, sourceLabel } or null
  const [printing, setPrinting] = useState(null)
  const [fCustomer, setFCustomer] = useState('')
  const [fSales, setFSales] = useState('')
  const [fStatus, setFStatus] = useState('')
  const [fFrom, setFFrom] = useState('')
  const [fTo, setFTo] = useState('')
  const [overdueOnly, setOverdueOnly] = useState(false)
  // Overdue without due dates (bug hunt batch 5, C-5): Sales rows carry
  // due_date = null (masked in the database), so overdue comes from the
  // id set the store loads via rpc_overdue_invoice_ids. Admin rows carry
  // the real due date and keep the direct check.
  const overdueIdSet = useMemo(() => new Set(data.overdueInvoiceIds || []), [data.overdueInvoiceIds])
  const invOverdue = (inv) => (inv.due_date ? isOverdue(inv) : overdueIdSet.has(inv.id))
  // Issued column sort (Nov 24): '' = the usual order, 'asc' = oldest
  // first, 'desc' = newest first. Clicking the Issued header cycles
  // through them.
  const [sortDir, setSortDir] = useState('')
  const [voiding, setVoiding] = useState(null)
  const [voidReason, setVoidReason] = useState('')
  const [busy, setBusy] = useState('')
  const [saveAs, setSaveAs] = useState(null) // walk-in invoice to save as a customer
  const [msg, setMsg] = useState('')
  // Which invoices have at least one payment — one query for the
  // "Deposit due" pill. Best effort: pre-migration the table doesn't
  // exist yet, so the list just shows no pills.
  const [paidInvoiceIds, setPaidInvoiceIds] = useState(new Set())
  const [paidByInvoice, setPaidByInvoice] = useState(new Map())
  useEffect(() => {
    let cancelled = false
    const ids = (data.invoices || []).map((i) => i.id)
    if (!ids.length) { setPaidInvoiceIds(new Set()); setPaidByInvoice(new Map()); return }
    store.listPaymentsForInvoices(ids)
      .then((rows) => {
        if (cancelled) return
        setPaidInvoiceIds(new Set((rows || []).map((r) => r.invoice_id)))
        const totals = new Map()
        for (const r of rows || []) totals.set(r.invoice_id, roundCents((totals.get(r.invoice_id) || 0) + (Number(r.amount) || 0)))
        setPaidByInvoice(totals)
      })
      .catch(() => { if (!cancelled) { setPaidInvoiceIds(new Set()); setPaidByInvoice(new Map()) } })
    return () => { cancelled = true }
  }, [data.invoices]) // eslint-disable-line react-hooks/exhaustive-deps

  const namesOf = (t) => salespersonNamesOf(t, data.profiles)
  // Walk-in invoices show the buyer's name from the snapshot, with a tag.
  const customerOf = (inv) => ticketCustomerName(inv, data.customers)
  const linesOf = (id) => (data.invoiceLines || []).filter((l) => l.invoice_id === id)

  const filtered = useMemo(() => {
    const rows = data.invoices.filter((inv) => {
      if (fCustomer === 'walk-in' && inv.customer_id) return false
      if (fCustomer && fCustomer !== 'walk-in' && inv.customer_id !== fCustomer) return false
      if (fSales && !(inv.salesperson_ids || []).includes(fSales)) return false
      if (fStatus && inv.status !== fStatus) return false
      const d = ticketDateStr(inv)
      if (fFrom && d < fFrom) return false
      if (fTo && d > fTo) return false
      if (overdueOnly && !invOverdue(inv)) return false
      return true
    })
    if (sortDir) {
      const dateOf = (inv) => ticketDateStr(inv)
      rows.sort((a, b) => (sortDir === 'asc'
        ? (dateOf(a) < dateOf(b) ? -1 : dateOf(a) > dateOf(b) ? 1 : 0)
        : (dateOf(a) > dateOf(b) ? -1 : dateOf(a) < dateOf(b) ? 1 : 0)))
    }
    return rows
  }, [data.invoices, fCustomer, fSales, fStatus, fFrom, fTo, overdueOnly, sortDir, overdueIdSet])

  const open = data.invoices.filter((i) => ['Draft', 'Issued', 'Billed', 'Partially Paid'].includes(i.status))
  const openValue = open.reduce((s, i) => s + Number(i.balance_due ?? i.total ?? 0), 0)
  const overdue = data.invoices.filter((i) => invOverdue(i))

  // CSV export (Dec 21): QuickBooks-labeled columns, plain 1234.56
  // amounts, exactly the rows the current filters show. Admin-only —
  // a spreadsheet of balances is summed dollars, and Sales never see
  // aggregate dollars (they already see each ticket's own total here).
  function exportCsv() {
    const headers = ['Invoice', 'Customer', 'Date', 'Due Date', 'Terms', 'Status', 'Total', 'Balance', 'Salesperson']
    const rows = filtered.map((inv) => [
      inv.number,
      customerOf(inv),
      fmtDate(ticketDateStr(inv)),
      inv.due_date ? fmtDate(inv.due_date) : '',
      inv.payment_terms || '',
      displayInvoiceStatus(inv.status),
      (Number(inv.total) || 0).toFixed(2),
      (Number(inv.balance_due ?? inv.total) || 0).toFixed(2),
      namesOf(inv),
    ])
    downloadCsv(`invoices-${todayStr()}.csv`, headers, rows)
  }

  // Issue a Draft invoice (billing date today, due date from terms). The
  // status becomes 'Billed' (Nov 25), not 'Issued': 'Issued' (shown as
  // Open) is only for a created-but-unbilled invoice. The same store call
  // under both labels: "Issue" for ordinary Drafts, and "Complete & bill"
  // for a fleet/terms Draft — the latter also opens the billed invoice's
  // print view afterwards, ready to print/send, the same landing as the
  // quote version. No confirm on either label, as before.
  async function issue(inv, opts = {}) {
    setBusy(inv.id)
    try {
      const updated = await store.setTicketStatus('invoice', inv, 'Billed', user?.id, undefined, {
        idempotencyKey: stableActionKey(actionKeyRef, JSON.stringify({ a: 'issue', id: inv.id, v: inv.version })),
      })
      clearActionKey(actionKeyRef)
      await onReload()
      if (opts.openPrint && updated) setPrinting(updated)
    }
    catch (err) { onError(err.message || 'Issue failed.') } finally { setBusy('') }
  }

  // Complete & bill on an already-Open invoice (Nov 25): the BILLING
  // moment. Unlike the Draft Issue action above, this MOVES dates — it
  // re-stamps the billing date to today and the due date from the terms —
  // so it needs a confirm, and it must say so plainly when the invoice
  // was already billed once before. An unbilled Open invoice becomes
  // 'Billed' — the visible change Bill asked for; a Partially Paid
  // invoice stays Partially Paid. After billing, the print view opens,
  // ready to print/send. From the open form (opts.fromForm), the same
  // caveat as the quote version: unsaved edits are not included.
  async function bill(inv, opts = {}) {
    const dates = invoiceBillingDates(inv.payment_terms)
    const alreadyBilled = inv.issue_date
      ? `This invoice was already billed on ${fmtDate(inv.issue_date)}. Billing it again will move the billing date to today and the due date to ${dates.due_date ? fmtDate(dates.due_date) : 'none (COD)'}`
      : `The billing date becomes today (${fmtDate(todayStr())}) and the due date becomes ${dates.due_date ? fmtDate(dates.due_date) : 'none (COD)'}`
    const statusNote = inv.status === 'Issued'
      ? 'The status becomes Billed.'
      : 'The status stays Partially Paid.'
    if (!window.confirm(`Bill invoice ${inv.number} now? ${alreadyBilled}. ${statusNote}${opts.fromForm ? ' Save your changes first — unsaved edits on this form won\'t be included.' : ''}`)) return
    setBusy(`bill-${inv.id}`)
    try {
      const updated = await store.billInvoice(inv, user?.id, {
        idempotencyKey: stableActionKey(actionKeyRef, JSON.stringify({ a: 'bill', id: inv.id, v: inv.version })),
      })
      clearActionKey(actionKeyRef)
      await onReload()
      // H-14: billing from the open form closes it (like quote
      // Complete & bill) — closing print must not return to the stale
      // pre-bill form with its old status/version.
      if (opts.fromForm) setEditing(undefined)
      if (updated) setPrinting(updated)
    }
    catch (err) { onError(err.message || 'Billing failed.') } finally { setBusy('') }
  }

  // Fetch the invoice's payments at void-click time so the confirm
  // always states the current paid amount (H-3), never a stale list.
  async function openVoid(inv) {
    setVoiding(inv)
    try {
      const rows = await store.listPayments(inv.id)
      const paid = roundCents((rows || []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0))
      setPaidByInvoice((m) => new Map(m).set(inv.id, paid))
    } catch { /* store.voidInvoice re-checks server-side either way */ }
  }

  async function doVoid() {
    if (!voiding || !voidReason.trim()) { onError('A reason is required to void an invoice.'); return }
    setBusy(`void-${voiding.id}`)
    try {
      // Void keeps the record, its number, and its history — it is never
      // renumbered and its number is never recycled. H-3: paid money
      // moves to customer credit in the same step, never stranded.
      const result = await store.voidInvoice(voiding, voidReason.trim(), user?.id, {
        idempotencyKey: stableActionKey(actionKeyRef, JSON.stringify({ a: 'void', id: voiding.id, v: voiding.version, reason: voidReason.trim() })),
      })
      clearActionKey(actionKeyRef)
      setVoiding(null); setVoidReason('')
      if (result?.paidMoved > 0) {
        setMsg(`Voided ${voiding.number} and moved $${money(result.paidMoved)} paid to customer credit.`)
      }
      await onReload()
    } catch (err) { onError(err.message || 'Void failed.') } finally { setBusy('') }
  }

  async function handleDelete(inv) {
    if (!isAdmin) return
    // Admin only, any status — the form already asks before calling this,
    // so no second popup. Deleting removes just this invoice; no other
    // invoice's number changes and the deleted number is never reused.
    try { await store.deleteTicket('invoice', inv.id, true); setEditing(undefined); await onReload() } catch (err) { onError(err.message || 'Delete failed.') }
  }

  // Fleet duplicate: opens a NEW Draft prefilled from the source — nothing
  // is saved until the user clicks Save, which assigns a new INV- number.
  // Void / Paid sources are fine to copy; the copy is always a fresh Draft.
  function duplicate(inv) {
    setEditing(undefined)
    setDuplicating(duplicateTicket('invoice', inv, linesOf(inv.id), user?.id, settings, data.customers.find((c) => c.id === inv.customer_id) || null))
  }

  if (printing) {
    const inv = printing
    return (
      <TicketPrint
        kind="invoice" ticket={inv} lines={linesOf(inv.id)}
        customer={data.customers.find((c) => c.id === inv.customer_id)}
        vehicle={data.vehicles.find((v) => v.id === inv.vehicle_id)}
        salespersonName={namesOf(inv)} settings={settings}
        onClose={() => { setPrinting(null); onViewClosed?.() }}
        onEdit={() => { setPrinting(null); setEditing(inv); onClearReturn?.() }}
        canEdit={canEditTicket('invoice', inv, isAdmin)}
      />
    )
  }
  if (duplicating) {
    return (
      <TicketForm
        key={`dup-${duplicating.sourceLabel}`}
        kind="invoice"
        initial={null}
        prefill={duplicating.ticket}
        lines={duplicating.lines}
        customers={data.customers} vehicles={data.vehicles} contacts={data.contacts} addresses={data.addresses}
        products={data.products || []} profiles={data.profiles || []}
        user={user} profile={profile} isAdmin={isAdmin} settings={settings}
        onSaved={async () => { setDuplicating(null); await onReload() }}
        onCancel={() => setDuplicating(null)}
      />
    )
  }
  // Added from the Products catalog: a NEW Draft invoice with one line
  // prefilled from the product/service — nothing is saved until the user
  // picks the customer and clicks Save, which assigns a new INV- number.
  if (productPrefill) {
    return (
      <TicketForm
        key={`product-${productPrefill.ticket.sourceLabel}`}
        kind="invoice"
        initial={null}
        prefill={productPrefill.ticket}
        lines={productPrefill.lines}
        customers={data.customers} vehicles={data.vehicles} contacts={data.contacts} addresses={data.addresses}
        products={data.products || []} profiles={data.profiles || []}
        user={user} profile={profile} isAdmin={isAdmin} settings={settings}
        onSaved={async () => { onProductPrefillConsumed?.(); await onReload() }}
        onCancel={() => onProductPrefillConsumed?.()}
      />
    )
  }
  if (editing !== undefined) {
    return (
      <TicketForm
        key={editing ? `edit-${editing.id}` : 'new-invoice'}
        kind="invoice"
        initial={editing}
        lines={editing ? linesOf(editing.id) : undefined}
        customers={data.customers} vehicles={data.vehicles} contacts={data.contacts} addresses={data.addresses}
        products={data.products || []} profiles={data.profiles || []}
        user={user} profile={profile} isAdmin={isAdmin} settings={settings}
        onSaved={async (saved, extra) => {
          setEditing(undefined)
          if (extra?.savedAsCustomer) {
            setMsg(extra.linkedExisting
              ? `Linked ${saved.number} to existing customer ${extra.savedAsCustomer.company} — same phone/email. Their history now includes this invoice.`
              : `Saved ${extra.savedAsCustomer.company} as a customer and linked ${saved.number} to them.`)
          }
          await onReload()
          // Complete & bill from the form (Nov 25): instead of closing to
          // the list, open the issued invoice's print view, ready to
          // print/send — the same landing as the list-row button.
          if (extra?.openPrint) setPrinting(saved)
        }}
        onCancel={() => setEditing(undefined)}
        onView={editing ? () => setPrinting(editing) : undefined}
        onBillInvoice={editing && ['Issued', 'Partially Paid'].includes(editing.status) ? () => bill(editing, { fromForm: true }) : undefined}
        billInvoiceBusy={editing ? busy === `bill-${editing.id}` : false}
        onDuplicate={editing ? () => duplicate(editing) : undefined}
        onDelete={isAdmin && editing ? () => handleDelete(editing) : undefined}
        onRenumbered={async () => { await onReload() }}
        onTicketChanged={async (updated) => { setEditing(updated); await onReload() }}
      />
    )
  }

  if (saveAs) {
    return (
      <SaveWalkInAsCustomer
        kind="invoice" ticket={saveAs} data={data} user={user}
        onDone={async (message) => { setSaveAs(null); setMsg(message); await onReload() }}
        onError={onError}
        onCancel={() => setSaveAs(null)}
      />
    )
  }

  return (
    <CollapsibleCard id="invoices-list" userId={user?.id} title={<>Invoices — Open ({open.length}){isAdmin ? <> · ${money(openValue)}</> : ''} · Overdue ({overdue.length})</>} label="Invoices list" headerExtra={<button className="btn" onClick={() => setEditing(null)}>+ New invoice</button>}>
      <details className="muted small">
        <summary>How invoices work</summary>
        <p>Numbers are assigned atomically on save from the invoice sequence (INV-1001…), separate from quotes (QT-A1001…). Voiding keeps the record, its number, and its history — numbers are never reused and other records are never renumbered. Admin can rename an invoice from inside its edit form (the old number stays searchable) or delete any invoice from there — deleting one invoice never changes any other invoice's number. Payments: open an invoice and use the Payments section — deposits and partial payments, as many as the customer makes; the balance and status update on their own, and deleting a payment is Admin-only. Duplicate opens a new Draft with everything copied — change the vehicle / VIN for the next fleet unit, then Save.</p>
      </details>
      {msg && <div className="success">{msg}</div>}
      {voiding && (() => {
        const paid = paidByInvoice.get(voiding.id) || 0
        const walkInPaid = paid > 0 && !voiding.customer_id
        return (
        <div className="card" style={{ border: '2px solid #b3261e' }}>
          <h3 style={{ marginTop: 0 }}>Void invoice {voiding.number}?</h3>
          <p className="muted">Voiding is for issued or paid invoices that must not be deleted. The record, number, and history stay in the system.</p>
          {paid > 0 && !walkInPaid && (
            <p><strong>${money(paid)} has been paid on this invoice.</strong> Voiding moves that ${money(paid)} to the customer&apos;s credit — it is never stranded. The payments stay on the voided invoice&apos;s history.</p>
          )}
          {walkInPaid && (
            <p><strong>${money(paid)} has been paid on this walk-in invoice</strong> and there is no customer record to credit. Save the walk-in as a customer first, or delete/refund the payments, then void.</p>
          )}
          <label>Reason (required)</label>
          <input value={voidReason} onChange={(e) => setVoidReason(e.target.value)} placeholder="e.g. Issued in error — reissued as INV-…" />
          <div className="row" style={{ marginTop: 10 }}>
            <button className="btn danger" disabled={busy === `void-${voiding.id}` || walkInPaid} onClick={doVoid}>
              {paid > 0 && !walkInPaid ? `Void and move $${money(paid)} paid to customer credit` : 'Void invoice'}
            </button>
            <button className="btn secondary" onClick={() => { setVoiding(null); setVoidReason('') }}>Cancel</button>
          </div>
        </div>
        )
      })()}
      <div className="row filters" style={{ marginTop: 12 }}>
        <ComboBox
          value={fCustomer}
          onChange={setFCustomer}
          placeholder="Search customers…"
          ariaLabel="Filter by customer"
          emptyText="No customers match that — try fewer letters."
          options={[
            { value: '', label: 'All customers' },
            { value: 'walk-in', label: 'Walk-in (no customer record)' },
            ...data.customers.map((c) => ({ value: c.id, label: c.company, tag: customerTypeOf(c) })),
          ]}
        />
        <select value={fSales} onChange={(e) => setFSales(e.target.value)}>
          <option value="">All salespeople</option>
          {(data.profiles || []).filter((p) => p.active !== false).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
          <option value="">All statuses</option>
          {STATUSES.map((s) => <option key={s} value={s}>{displayInvoiceStatus(s)}</option>)}
        </select>
        <input type="date" value={fFrom} onChange={(e) => setFFrom(e.target.value)} aria-label="From date" />
        <input type="date" value={fTo} onChange={(e) => setFTo(e.target.value)} aria-label="To date" />
        <label style={{ margin: 0 }}><input type="checkbox" style={{ width: 'auto' }} checked={overdueOnly} onChange={(e) => setOverdueOnly(e.target.checked)} /> Overdue only</label>
        {isAdmin && <button type="button" className="btn secondary" onClick={exportCsv} disabled={filtered.length === 0}>Export (CSV)</button>}
      </div>
      <div className="table-scroll">
      <table className="list wide">
        <thead><tr><th className="nowrap">Invoice</th><th>Customer</th><th>Vehicle / VIN</th><th className="nowrap" onClick={() => setSortDir(sortDir === '' ? 'asc' : sortDir === 'asc' ? 'desc' : '')} style={{ cursor: 'pointer' }} title="Sort by issued date">Issued {sortDir === 'asc' ? '▲' : sortDir === 'desc' ? '▼' : ''}</th>{isAdmin && <th className="nowrap">Due</th>}<th className="nowrap">Salesperson</th><th className="nowrap">Status</th><th className="num">Total</th><th className="num">Balance</th><th></th></tr></thead>
        <tbody>
          {filtered.map((inv) => {
            const v = data.vehicles.find((x) => x.id === inv.vehicle_id)
            // Vehicle shown from the ticket's own snapshot first, linked
            // record as fallback (Nov 24 — the list only read the linked
            // record, so tickets with a vehicle typed in but no VIN, and
            // therefore no linked record, showed '—' even though the
            // invoice itself carries the vehicle).
            const vf = vehicleFieldsFromSnapshot(inv.vehicle_snapshot || null, v)
            const ymm = [vf.year, vf.make, vf.model].filter(Boolean).join(' ') || '—'
            const vin = vf.vin || '—'
            const bedSize = vf.bed_size || ''
            const color = vf.color || ''
            // No vehicle at all on the ticket: one dash, not a dash plus a
            // "VIN —" line underneath it (Nov 25 cleanup).
            const hasVehicle = ymm !== '—' || vin !== '—' || bedSize !== '' || color !== ''
            const overdue = invOverdue(inv)
            const depositDue = ['Draft', 'Issued', 'Billed'].includes(inv.status) && isCodTicket(inv) && !paidInvoiceIds.has(inv.id)
            // Complete & bill (Nov 25): a Draft invoice for a fleet/terms
            // account issues under that label (same action, plus the print
            // view afterwards); any other Draft keeps "Issue".
            const completeAndBill = canCompleteAndBill(inv, data.customers.find((c) => c.id === inv.customer_id))
            return (
              <tr key={inv.id}>
                <td className="nowrap"><strong>{inv.number}</strong>{inv.quote_id && <div className="muted small">from quote</div>}{inv.previous_numbers?.length ? <div className="muted small">was {inv.previous_numbers.join(', ')}</div> : ''}</td>
                <td className="customer" title={customerOf(inv)}>{customerOf(inv)}{isWalkInTicket(inv) && <div className="muted small">Walk-in</div>}</td>
                <td className="vehicle">{hasVehicle ? <>{ymm}{bedSize ? ` · ${bedSize}` : ''}{color ? ` · ${color}` : ''}<div className="muted small sub">VIN {vin}</div></> : '—'}</td>
                <td className="nowrap">{fmtDate(ticketDateStr(inv))}</td>
                {/* Due date is Admin-only (Nov 24): Sales see the created /
                    issued date and the Overdue count in the header, not a
                    per-invoice due date. The Overdue pill lives in this
                    cell, so it goes away for Sales along with the column. */}
                {isAdmin && <td className="nowrap">{fmtDate(inv.due_date)}{overdue && <div className="pill overdue-pill">Overdue</div>}</td>}
                <td className="nowrap">{namesOf(inv)}</td>
                <td className="nowrap">{inv.status === 'Paid' ? <span className="paid-green">Paid</span> : displayInvoiceStatus(inv.status)}{inv.accounting_period_closed ? ' · closed' : ''}{depositDue && <div><span className="flag-pill">Deposit due</span></div>}</td>
                <td className="num">${money(inv.total)}</td>
                {/* Paid in full (Nov 25): the balance is $0 — show green PIF
                    instead of $0.00. An overpaid invoice (negative balance)
                    still shows the amount, so the credit isn't hidden. */}
                <td className="num">{inv.status === 'Paid' && Number(inv.balance_due ?? inv.total ?? 0) === 0 ? <span className="paid-green">PIF</span> : `$${money(inv.balance_due ?? inv.total ?? 0)}`}</td>
                <td>
                  <div className="row actions invoice-actions">
                    <button className="btn secondary small" onClick={() => setPrinting(inv)}>View</button>
                    <button className="btn secondary small" onClick={() => setEditing(inv)}>Edit</button>
                    <button className="btn secondary small" onClick={() => duplicate(inv)}>Duplicate</button>
                    {isWalkInTicket(inv) && <button className="btn secondary small" onClick={() => setSaveAs(inv)}>Save as customer</button>}
                    {inv.status === 'Draft' && <button className="btn secondary small" style={{ whiteSpace: 'nowrap' }} disabled={busy === inv.id} onClick={() => completeAndBill ? issue(inv, { openPrint: true }) : issue(inv)}>{completeAndBill ? 'Complete & bill' : 'Issue'}</button>}
                    {['Issued', 'Partially Paid'].includes(inv.status) && completeAndBill && <button className="btn secondary small" style={{ whiteSpace: 'nowrap' }} disabled={busy === `bill-${inv.id}`} onClick={() => bill(inv)}>Complete &amp; bill</button>}
                    {isAdmin && ['Issued', 'Billed', 'Partially Paid', 'Paid'].includes(inv.status) && (
                      <button className="btn danger small" onClick={() => openVoid(inv)}>Void…</button>
                    )}
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      </div>
      {filtered.length === 0 && <p className="muted">No invoices match these filters.</p>}
    </CollapsibleCard>
  )
}
