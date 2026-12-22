import { useEffect, useMemo, useRef, useState } from 'react'
import { store, VersionConflict, stableActionKey, clearActionKey, newIdempotencyKey } from '../lib/store.js'
import InvoicePayments from './InvoicePayments.jsx'
import { normalizeVin } from '../lib/csv.js'
import { titleCaseName } from '../lib/names.js'
import { formatPhone } from '../lib/phones.js'
import {
  computeTotals, money, lineTotal, laborAmount, emptyLine, normalizeLineForForm, addDays, todayStr,
  customerSnapshot,
  vehicleFieldsFromSnapshot, vehicleSnapshotFromFields, findVehicleByVin, vehicleAutofillResult,
  walkInCustomerSnapshot, isWalkInTicket, findCustomerByPhoneOrEmail, customerTypeOf, fmtDate,
  canEditTicket, salespersonNamesOf, canEditSalespeople, displayInvoiceStatus, canCompleteAndBill, isMeaningfulLine, customerPickerError, normalizedQuantity, normalizedUnitPrice, roundCents,
} from '../lib/tickets.js'

const TERMS = ['Due on receipt', 'Net 15', 'Net 30', 'Net 60', 'COD']
const TAX_RATE = 0.0774

export default function TicketForm({
  kind, initial, lines: initialLines, customers, vehicles, contacts, addresses,
  products, profiles, user, profile, isAdmin, settings, onSaved, onCancel, onView,
  prefill, onDuplicate, onConvert, onCompleteAndBill, completeAndBillBusy, onBillInvoice, billInvoiceBusy, onDelete, onRenumbered, onTicketChanged,
}) {
  const [confirmDelete, setConfirmDelete] = useState(false)
  // Admin renumber (invoices only, existing invoice only): a separate
  // action from saving — it renames this one invoice and touches nothing
  // else (no other number, no totals, no status, no dates).
  const [renumberValue, setRenumberValue] = useState(() => initial?.number || '')
  const [renumberMsg, setRenumberMsg] = useState('')
  const [renumberErr, setRenumberErr] = useState('')
  const [renumberBusy, setRenumberBusy] = useState(false)
  const isQuote = kind === 'quote'
  const taxRate = Number(settings?.tax_rate ?? TAX_RATE)
  const [ticket, setTicket] = useState(() => {
    // M-20: a walk-in ticket is always COD, even if an old saved
    // walk-in carries stale non-COD terms.
    if (initial) return { ...initial, ...(isWalkInTicket(initial) ? { payment_terms: 'COD' } : {}) }
    // Duplicate (prefill): a new ticket with no id/number — Save allocates a
    // new atomic number. The original ticket is never touched.
    if (prefill) return { ...prefill, ...(isWalkInTicket(prefill) ? { payment_terms: 'COD' } : {}) }
    const issue = todayStr()
    // A new ticket starts with NO customer picked — just the open search
    // bar. Terms start on the shop default (COD — most customers are COD,
    // Nov 23); picking a customer brings their profile terms (or COD for
    // walk-in) via the selection effect below.
    const initialTerms = settings?.default_payment_terms || 'COD'
    return {
      customer_id: '',
      vehicle_id: '',
      // Multi-salesman (Nov 23): a new ticket starts with just the
      // logged-in user — more salespeople can be added below before saving.
      salesperson_ids: user?.id ? [user.id] : [],
      created_by: user?.id || '',
      status: isQuote ? 'Open' : 'Draft',
      po_number: '',
      payment_terms: initialTerms,
      customer_notes: '',
      internal_notes: '',
      labor_lump: 0,
      issue_date: issue,
      expires_on: isQuote ? addDays(issue, settings?.quote_validity_days ?? 15) : undefined,
      follow_up_on: '',
      // Invoices carry no due_date in form state — the store sets it on
      // save (Nov 23): COD has none, terms run from the billing date.
    }
  })
  // Legacy lines are normalized for the form: a labor-kind line's charge
  // moves into Labor $, discount/product are dropped. Nothing is rewritten
  // in the DB until the ticket is saved.
  const [lines, setLines] = useState(() =>
    (initialLines?.length ? initialLines : [emptyLine()]).map((l) => normalizeLineForForm(l))
  )
  // Vehicle is entered ON the ticket — VIN + Year/Make/Model/Bed size/
  // Color on one line, Fleet/Unit on the next. No separate vehicle step:
  // on save the ticket's VIN/YMM upserts the Vehicles directory (see
  // store.saveTicket).
  // Initial fields come from the ticket snapshot first, then the linked
  // vehicle record (older tickets whose snapshot lacks YMM).
  const [veh, setVeh] = useState(() => {
    const src = initial || prefill
    const linked = src?.vehicle_id ? vehicles.find((v) => v.id === src.vehicle_id) : null
    return vehicleFieldsFromSnapshot(src?.vehicle_snapshot || null, linked)
  })
  const [status, setStatus] = useState('saved')
  // M-4: once a new invoice has saved but a staged payment (or the
  // save-as-customer step) failed, the form is editing THAT saved
  // invoice — buttons must read Save changes / Save & issue for its
  // real status, never "Create invoice" again (retry-Create used to
  // issue an invoice the user had saved as a Draft).
  const [savedTicket, setSavedTicket] = useState(null)
  const formInitial = savedTicket || initial
  // Payments staged while writing a NEW invoice (Nov 25): a payment has
  // nowhere to live until the invoice exists, so it waits here and is
  // written right after Save. Staging marks the form unsaved, so the View
  // button's unsaved-changes warning covers a staged payment too.
  const [pendingPayments, setPendingPaymentsRaw] = useState([])
  const setPendingPayments = (next) => {
    setPendingPaymentsRaw(next)
    setStatus('unsaved')
  }
  // Which save button was used (Create invoice / Save as draft / Save &
  // issue). The buttons are type="submit", so each click sets this before
  // the form's onSubmit fires; Enter submits via the first (primary)
  // button, whose onClick sets it too. Read + cleared at the top of save().
  const submitStatusRef = useRef(null)
  // Batch 3: one idempotency key per save payload, held across retries.
  const saveKeyRef = useRef(null)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState('')
  // Customer picker: type to search — matches drop below, click to pick.
  const [customerQuery, setCustomerQuery] = useState(() => {
    // Editing / duplicating shows that ticket's customer. A brand-new
    // ticket starts with an empty search bar — no customer pre-filled.
    const id = (initial || prefill)?.customer_id || null
    return customers.find((c) => c.id === id)?.company || ''
  })
  const [customerOpen, setCustomerOpen] = useState(false)
  const [customerHi, setCustomerHi] = useState(0)
  // Walk-in / one-off mode: no customer record — just a name + phone on the
  // ticket (stored in customer_snapshot, customer_id = null). No customer
  // record is created and the customer list is not polluted with one-offs.
  const [walkIn, setWalkIn] = useState(() => {
    const src = initial || prefill
    return !!src && isWalkInTicket(src)
  })
  const [walkInFields, setWalkInFields] = useState(() => {
    const src = initial || prefill
    const s = src?.customer_snapshot || {}
    return {
      name: s.contact_name || s.company || '',
      phone: s.phone || '',
      email: s.email || '',
    }
  })
  // Save this walk-in as a real customer (unchecked by default — one-offs
  // stay one-offs). On save, the buyer becomes a customer record (Retail
  // or Fleet) and the ticket links to it, so their history builds up.
  const [saveAsCustomer, setSaveAsCustomer] = useState(false)
  const [saveAsType, setSaveAsType] = useState('Retail')
  // If a customer with this phone/email already exists, saving will link
  // to them instead of creating a duplicate — say so up front.
  const walkInExistingCustomer = useMemo(
    () => (walkIn ? findCustomerByPhoneOrEmail(customers, contacts, walkInFields.phone, walkInFields.email) : null),
    [walkIn, customers, contacts, walkInFields.phone, walkInFields.email] // eslint-disable-line react-hooks/exhaustive-deps
  )

  const customer = customers.find((c) => c.id === ticket.customer_id) || null
  const vinNorm = normalizeVin(veh.vin)
  // A VIN already on file (prefer this customer's record) auto-fills the
  // YMM/unit fields — blank ones only, never overwriting what was typed.
  // Walk-ins have no customer, so any record for the VIN is the fallback.
  const vinMatch = useMemo(
    () => findVehicleByVin(vehicles, veh.vin, walkIn ? null : ticket.customer_id),
    [vehicles, veh.vin, ticket.customer_id, walkIn] // eslint-disable-line react-hooks/exhaustive-deps
  )
  const vinMatchOtherCustomer = !!(vinMatch && ticket.customer_id && vinMatch.customer_id !== ticket.customer_id)
  const lastAutofillVin = useRef('')
  useEffect(() => {
    const autofillKey = `${vinNorm}:${walkIn ? 'walk-in' : (ticket.customer_id || '')}`
    if (!vinMatch || autofillKey === lastAutofillVin.current) return
    lastAutofillVin.current = autofillKey
    // Only touch the form when the autofill actually fills something.
    // An invoice opened just to record a payment already has every field
    // filled, and marking it Unsaved here made the payment look unsaved
    // too — Record payment already saves the payment on its own, so the
    // form must stay Saved when nothing else changed.
    const { filled, changed } = vehicleAutofillResult(veh, vinMatch, ticket.vehicle_id)
    // M-15: autofill may borrow YMM from another customer's record,
    // but the ticket only LINKS to its own customer's vehicle.
    const sameCustomer = (vinMatch.customer_id || null) === (walkIn ? null : (ticket.customer_id || null))
    setTicket((t) => {
      if (sameCustomer) return t.vehicle_id === vinMatch.id ? t : { ...t, vehicle_id: vinMatch.id }
      return t.vehicle_id === vinMatch.id ? { ...t, vehicle_id: '' } : t
    })
    if (!changed) return
    setVeh((v) => ({ ...v, ...filled }))
    setStatus('unsaved')
  }, [vinMatch, vinNorm]) // eslint-disable-line react-hooks/exhaustive-deps
  const totals = useMemo(() => computeTotals(lines, taxRate, ticket.labor_lump), [lines, taxRate, ticket.labor_lump])
  // Suggestions: companies — or their contacts — starting with what was
  // typed come first, then ones that just contain it. Empty query shows
  // the first few alphabetically, so clicking the box lists customers.
  const customerSuggestions = useMemo(() => {
    const q = customerQuery.trim().toLowerCase()
    const scored = customers.map((c) => {
      const names = [c.company, ...contacts.filter((ct) => ct.customer_id === c.id).map((ct) => ct.name || '')]
      const hay = names.map((n) => (n || '').toLowerCase())
      return {
        c,
        starts: q !== '' && hay.some((n) => n.startsWith(q)),
        contains: q === '' || hay.some((n) => n.includes(q)),
      }
    }).filter((s) => s.contains)
    scored.sort((a, b) => (b.starts - a.starts) || a.c.company.localeCompare(b.c.company))
    return scored.map((s) => s.c)
  }, [customers, contacts, customerQuery])
  const shownSuggestions = customerSuggestions.slice(0, 8)

  function pickCustomer(c) {
    patch({ customer_id: c.id })
    setCustomerQuery(c.company)
    setCustomerOpen(false)
  }

  // Edit rules live in canEditTicket (lib/tickets.js) — the same rules
  // the print view uses for its Edit button, so the two can never drift.
  // New tickets are always editable; the DB invoice_guard enforces the
  // invoice side too. Admin edits to a Paid invoice keep a revision/audit
  // trail via the audit trigger.
  const editable = !formInitial ? true : canEditTicket(kind, formInitial, isAdmin)
  const readOnly = !editable
  // Salesperson lock (Nov 23): Sales may change the salespeople only
  // while creating a new ticket (no initial yet — includes duplicates
  // and "Add to invoice" prefills), or while an invoice is still Draft.
  // Once a quote is saved or an invoice leaves Draft, the picker is
  // locked for Sales and only Admin can change who's on the ticket.
  // Admin can change them on any editable ticket.
  const salespersonEditable = !readOnly && canEditSalespeople(kind, formInitial, isAdmin, !formInitial)
  // Customer lock (H-12): once an invoice leaves Draft, Sales cannot
  // change its customer (the DB guard errors — this prevents the trap
  // in the UI with an explanation). A walk-in invoice may still be
  // linked to a customer (the guard's one exception). Admin may change
  // the customer; the snapshot refreshes on save so print bills the
  // new customer.
  const customerLocked = !isAdmin && !isQuote && !!formInitial && formInitial.status !== 'Draft' && !!formInitial.customer_id

  // Salesperson picker model (Nov 23): salesperson_ids[0] is the ticket
  // OWNER — the dropdown replaces the owner outright (extras are kept);
  // salesperson_ids[1..] are extra hands, added with "Add salesman" and
  // removable as chips. The owner is never removable, only replaceable.
  // Options are active profiles; the current owner is kept in the list
  // even if inactive so the dropdown never goes blank.
  const spIds = ticket.salesperson_ids || []
  const spOwnerId = spIds[0] || ''
  const spExtras = spIds.slice(1)
  const spActiveProfiles = (profiles || []).filter((p) => p.active !== false)
  const spOwnerOptions = spActiveProfiles.some((p) => p.id === spOwnerId)
    ? spActiveProfiles
    : spOwnerId
      ? [...spActiveProfiles, (profiles || []).find((p) => p.id === spOwnerId)].filter(Boolean)
      : spActiveProfiles
  const spAddable = spActiveProfiles.filter((p) => !spIds.includes(p.id))

  function patch(p, { recomputeDates = false } = {}) {
    setTicket((t) => {
      const next = { ...t, ...p }
      // Quotes only: changing the quote date moves Valid until with it.
      // Invoices have no date pickers on the form anymore (Nov 23) — the
      // store owns issue/due dates on save, so nothing is recomputed here.
      if (recomputeDates && next.issue_date && isQuote) {
        next.expires_on = addDays(next.issue_date, settings?.quote_validity_days ?? 15)
      }
      return next
    })
    setStatus('unsaved')
  }

  function updateLine(i, p) {
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...p } : l)))
    setStatus('unsaved')
  }

  // Terms follow the selection, the moment it changes: walk-in is
  // always COD; a picked customer brings their profile terms — but
  // only when the profile actually has terms set (otherwise the terms
  // field is left alone). The Terms dropdown stays editable by hand
  // afterwards; a hand-edit never re-triggers this.
  // Tax-exempt customer: the moment one is picked, uncheck Taxable on
  // every line — tax must never be charged on their tickets. The boxes
  // stay on the form and can be re-checked by hand for a taxable line.
  // One-way only: switching to a taxable customer never re-checks lines.
  // The ref starts at the ticket's own customer, so opening an existing
  // ticket never rewrites its saved terms or lines — only a fresh pick does.
  const lastCustomerId = useRef(walkIn ? '' : (ticket.customer_id || ''))
  useEffect(() => {
    const id = walkIn ? '' : (ticket.customer_id || '')
    if (id === lastCustomerId.current) return
    lastCustomerId.current = id
    if (readOnly) return
    if (walkIn || !id) {
      if (ticket.payment_terms !== 'COD') patch({ payment_terms: 'COD' }, { recomputeDates: true })
    } else {
      const picked = customers.find((c) => c.id === id)
      if (picked?.payment_terms && picked.payment_terms !== ticket.payment_terms) {
        patch({ payment_terms: picked.payment_terms }, { recomputeDates: true })
      }
    }
    const picked = customers.find((c) => c.id === id)
    if (!picked?.tax_exempt) return
    if (!lines.some((l) => l.taxable)) return
    setLines((prev) => prev.map((l) => ({ ...l, taxable: false })))
    setStatus('unsaved')
  }, [ticket.customer_id, walkIn]) // eslint-disable-line react-hooks/exhaustive-deps

  // M-20: Complete & bill visibility follows the CURRENT mode — a
  // Fleet Draft toggled to walk-in loses the button/label at once.
  const completeTicket = walkIn
    ? { ...ticket, customer_id: null, customer_snapshot: { walk_in: true }, payment_terms: 'COD' }
    : ticket
  const completeCustomer = walkIn ? null : customer

  // M-19: if the customer's profile becomes tax-exempt while this
  // form is open (or a duplicate was made for a now-exempt customer),
  // uncheck Taxable on the working copy — one-way, Draft/Open only,
  // never rewriting a billed ticket's history.
  const prevTaxExempt = useRef(null)
  useEffect(() => {
    const exempt = !!customer?.tax_exempt
    const was = prevTaxExempt.current
    prevTaxExempt.current = exempt
    if (readOnly || walkIn || !exempt) return
    // First run is just opening the form: an existing Draft/Open ticket
    // is never rewritten on open (a manual Taxable recheck stands).
    // Only a duplicate working copy unchecks here; after that, only a
    // profile change to exempt while the form is open does.
    if (was === null && !prefill) return
    const workingCopy = !!prefill || !formInitial || ['Draft', 'Open'].includes(formInitial.status)
    if (!workingCopy) return
    if (was === true) return
    if (!lines.some((l) => l.taxable)) return
    setLines((prev) => prev.map((l) => ({ ...l, taxable: false })))
    setStatus('unsaved')
  }, [customer?.tax_exempt]) // eslint-disable-line react-hooks/exhaustive-deps

  async function applyRenumber() {
    setRenumberErr('')
    setRenumberMsg('')
    setRenumberBusy(true)
    try {
      const updated = await store.renameInvoice(formInitial.id, renumberValue, true)
      // Show the new number in the form right away; the ticket itself is
      // untouched — renumber is not an edit, so the saved/unsaved state
      // does not change.
      setTicket((t) => ({
        ...t,
        number: updated.number,
        previous_numbers: updated.previous_numbers || t.previous_numbers || [],
        // H-13: renumber bumps the DB version — adopt it (and
        // updated_at) or the next Save false-conflicts.
        version: updated.version ?? t.version,
        updated_at: updated.updated_at ?? t.updated_at,
      }))
      setRenumberValue(updated.number)
      setRenumberMsg(`Renumbered to ${updated.number}. The old number is still searchable.`)
      if (onRenumbered) await onRenumbered()
    } catch (err) {
      setRenumberErr(err.message || 'Renumber failed.')
    } finally {
      setRenumberBusy(false)
    }
  }

  async function save(e) {
    e?.preventDefault()
    // Which button was used: 'Issued' (Create invoice / Save & issue) or
    // 'Draft' (Save as draft / Save draft). Null when the form was submitted
    // without a button click — then the primary action is the default for a
    // new invoice, and an existing ticket just keeps its status.
    const requestedStatus = submitStatusRef.current
    submitStatusRef.current = null
    if (walkIn) {
      if (!walkInFields.name.trim()) { setError('Walk-in needs a name.'); return }
      if (!walkInFields.phone.trim()) { setError('Walk-in needs a phone number.'); return }
    } else {
      // H-18: typed-but-not-picked text must never save under the
      // previously selected customer.
      const pickerErr = customerPickerError(customerQuery, customer)
      if (pickerErr) { setError(pickerErr); return }
    }
    if (!lines.some(isMeaningfulLine) && !(Number(ticket.labor_lump) || 0)) { setError('Add at least one line item.'); return }
    setError('')
    setConflict('')
    setStatus('saving')
    try {
      // Blank numbers normalize here: an empty quantity means 1, an empty
      // price or labor amount means 0. (cleanLinePayload does the same as
      // a safety net, but the saved record should already be clean.)
      const saveLines = lines.map((l) => ({
        ...l,
        quantity: normalizedQuantity(l),
        unit_price: normalizedUnitPrice(l),
        labor_amount: roundCents(Number(l.labor_amount) || 0),
      }))
      // Invoices only: a new invoice can be created straight to Issued, or
      // saved as a Draft; a Draft being edited can be issued on save or stay
      // a Draft. Quotes keep their status (Open on save). The store derives
      // Billed / Issued -> Partially Paid / Paid from payments, and leaves
      // Draft untouched, so an explicit 'Issued' here lands as Issued.
      // Issuing a Draft bills it (Nov 25): the status becomes 'Billed',
      // not 'Issued' — 'Issued' (shown as Open) is only for a
      // created-but-unbilled invoice. A new invoice created straight to
      // Issued keeps 'Issued'.
      let targetStatus = !isQuote
        ? (requestedStatus || (!formInitial ? 'Issued' : ticket.status))
        : ticket.status
      if (!isQuote && formInitial && formInitial.status === 'Draft' && requestedStatus === 'Issued') targetStatus = 'Billed'
      // Snapshots freeze once a ticket leaves its open state — for quotes
      // that is any status other than Open (Lost, or already converted to
      // an invoice and won); for invoices, any status other than Draft.
      // A frozen snapshot is kept exactly as it was, so later customer /
      // vehicle edits don't rewrite history.
      const snapshotFrozen = formInitial && (formInitial.converted_invoice_id || (isQuote ? formInitial.status !== 'Open' : formInitial.status !== 'Draft'))
      // Walk-in: the snapshot IS the customer (name + phone live nowhere
      // else), built fresh from the fields — except on a frozen walk-in
      // ticket, where the snapshot is kept as it was.
      // Customer-linked: frozen snapshot on frozen tickets, fresh from
      // the customer record otherwise.
      // H-12: a frozen snapshot survives profile edits, but a DELIBERATE
      // customer change (Admin on a non-Draft invoice, walk-in linked to
      // a customer, edited walk-in identity) refreshes it — print must
      // bill whoever the ticket now belongs to, never silently keep
      // billing the old customer.
      const initialWalkIn = !!formInitial && isWalkInTicket(formInitial)
      const customerChanged = !!formInitial && !prefill && (
        walkIn !== initialWalkIn ||
        (!walkIn && (ticket.customer_id || null) !== (formInitial.customer_id || null)) ||
        (walkIn && initialWalkIn && (
          walkInFields.name.trim() !== (formInitial.customer_snapshot?.contact_name || formInitial.customer_snapshot?.company || '') ||
          walkInFields.phone.trim() !== (formInitial.customer_snapshot?.phone || '') ||
          walkInFields.email.trim() !== (formInitial.customer_snapshot?.email || '')
        ))
      )
      const snapCustomer = walkIn
        ? (formInitial && !prefill && snapshotFrozen && initialWalkIn && !customerChanged
            ? formInitial.customer_snapshot
            : walkInCustomerSnapshot(walkInFields.name, walkInFields.phone, walkInFields.email))
        : formInitial && snapshotFrozen && !customerChanged
          ? formInitial.customer_snapshot
          : customerSnapshot(customer, contacts, addresses)
      // The vehicle snapshot is ALWAYS built from this ticket's own vehicle
      // fields — these fields are the ticket, so editing them here is what
      // changes the snapshot (and, on save, upserts the Vehicles directory).
      const snapVehicle = vehicleSnapshotFromFields(veh, ticket.vehicle_id || vinMatch?.id || null)
      const saveTicketArg = { ...ticket, status: targetStatus, customer_id: walkIn ? null : ticket.customer_id, payment_terms: walkIn ? 'COD' : ticket.payment_terms, tax_rate: taxRate, customer_snapshot: snapCustomer, vehicle_snapshot: snapVehicle }
      const saved = await store.saveTicket(
        kind,
        saveTicketArg,
        saveLines,
        user?.id,
        {
          // Staged payments on a NEW invoice land in the same
          // transaction as the save (batch 3); on an existing invoice
          // they keep the record-after-save path below.
          stagedPayments: !isQuote && !formInitial ? pendingPayments : [],
          idempotencyKey: stableActionKey(saveKeyRef, JSON.stringify({
            kind, ticket: saveTicketArg, lines: saveLines,
            staged: !isQuote && !formInitial ? pendingPayments : [],
          })),
        }
      )
      clearActionKey(saveKeyRef)
      // Payments staged while writing this invoice (Nov 25): they had
      // nowhere to live until the invoice existed. Now that it does, write
      // them. If one fails, keep the form open with the failed payments
      // still staged (they show under Payments with a Retry) instead of
      // closing and losing them — the invoice itself is saved either way.
      // Hitting Save again retries them too.
      if (!isQuote && pendingPayments.length && saved._stagedPaymentsWritten) {
        setPendingPaymentsRaw([])
      } else if (!isQuote && pendingPayments.length) {
        const failed = []
        let firstErr = null
        let lastUpdated = null
        for (const p of pendingPayments) {
          try {
            // Staged payments were deliberately entered against this
            // invoice while it was being written (with an overpay
            // warning at staging time when a total existed) — they
            // carry the explicit overpay confirm into the store (H-1).
            const { invoice: updated } = await store.recordPayment(saved.id, {
              amount: p.amount, payment_date: p.payment_date, method: p.method, reference: p.reference, note: p.note,
              allow_overpay: true,
            }, user?.id, { idempotencyKey: p.idempotency_key || newIdempotencyKey() })
            if (updated) lastUpdated = updated
          } catch (payErr) {
            if (!firstErr) firstErr = payErr
            failed.push(p)
          }
        }
        setPendingPaymentsRaw(failed)
        if (failed.length) {
          setSavedTicket(lastUpdated || saved)
          setRenumberValue((lastUpdated || saved)?.number || '')
          setTicket(lastUpdated || saved)
          setStatus('saved')
          setError(`Invoice saved, but ${failed.length === 1 ? 'a payment' : `${failed.length} payments`} could not be recorded${firstErr?.message ? `: ${firstErr.message}` : ''}. ${failed.length === 1 ? 'It is' : 'They are'} still listed under Payments — hit Retry to record ${failed.length === 1 ? 'it' : 'them'}.`)
          return
        }
      }
      // Walk-in + "save as customer": the ticket is saved first (as a
      // walk-in), then the buyer becomes a customer record and the ticket
      // links to it. If that second step fails, the ticket itself is still
      // saved — say so and keep the form open so it can be retried.
      if (walkIn && saveAsCustomer) {
        try {
          const linked = await store.saveWalkInAsCustomer(kind, saved, saveAsType, user?.id)
          setTicket(linked.ticket)
          setStatus('saved')
          onSaved(linked.ticket, { savedAsCustomer: linked.customer, linkedExisting: linked.linkedExisting })
          return
        } catch (saveErr) {
          setSavedTicket(saved)
          setRenumberValue(saved?.number || '')
          setTicket(saved)
          setStatus('saved')
          setError(`Ticket saved as a walk-in, but saving the customer failed: ${saveErr.message || 'Save failed.'} Close and use "Save as customer" on the ticket to retry.`)
          return
        }
      }
      // Complete & bill (Nov 25): a Draft invoice for a fleet/terms account
      // saved with the Issue button opens the billed invoice's print view
      // afterwards (same landing as the list-row button) instead of closing
      // to the list. Same label rule as the button above — the current form
      // customer/terms. The parent (Invoices) opens the print view from
      // the extra flag; any other save closes to the list as before.
      const wasCompleteAndBill = !isQuote && formInitial && formInitial.status === 'Draft' && targetStatus === 'Billed' && canCompleteAndBill(completeTicket, completeCustomer)
      setTicket(saved)
      setStatus('saved')
      onSaved(saved, wasCompleteAndBill ? { openPrint: true } : undefined)
    } catch (err) {
      setStatus('unsaved')
      if (err instanceof VersionConflict) setConflict(err.message)
      else setError(err.message || 'Save failed.')
    }
  }

  return (
    <form className="card ticket-form" onSubmit={save}>
      <div className="row-between">
        <h2 style={{ margin: 0 }}>
          {formInitial ? `${isQuote ? 'Quote' : 'Invoice'} ${ticket.number || formInitial.number}` : prefill ? `New ${isQuote ? 'quote' : 'invoice'} (${prefill.fromProduct ? `from ${prefill.sourceLabel}` : `copy of ${prefill.sourceLabel}`})` : `New ${isQuote ? 'quote' : 'invoice'}`}
          {formInitial && <span className="pill" style={{ marginLeft: 8 }}>{displayInvoiceStatus(formInitial.status)}</span>}
          {prefill && <span className="pill" style={{ marginLeft: 8 }}>New — number assigned on save</span>}
        </h2>
        <span className={`saved ${status === 'saved' ? 'saved-ok' : status === 'saving' ? 'saving' : 'unsaved'}`}>
          {status === 'saved' ? '● Saved' : status === 'saving' ? '● Saving…' : '● Unsaved changes'}
        </span>
      </div>
      {!isQuote && formInitial && isAdmin && (
        <div style={{ marginTop: 12 }}>
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <div>
              <label>Invoice number (Admin only)</label>
              <input
                value={renumberValue} disabled={renumberBusy} autoComplete="off"
                placeholder="INV-105 or just 105" style={{ maxWidth: 170 }}
                onChange={(e) => { setRenumberValue(e.target.value); setRenumberMsg(''); setRenumberErr('') }}
              />
            </div>
            <button type="button" className="btn secondary" disabled={renumberBusy || !renumberValue.trim() || renumberValue.trim().toUpperCase().replace(/\s+/g, '') === (ticket.number || '').toUpperCase()} onClick={applyRenumber}>
              {renumberBusy ? 'Renaming…' : 'Apply new number'}
            </button>
          </div>
          <p className="muted small" style={{ marginTop: 4 }}>
            Renames this invoice only — other invoices keep their numbers and the next automatic number is not affected. The old number stays searchable.
            {ticket.previous_numbers?.length ? ` Previously: ${ticket.previous_numbers.join(', ')}.` : ''}
          </p>
          {renumberMsg && <p className="muted small" style={{ marginTop: 4 }}>{renumberMsg}</p>}
          {renumberErr && <div className="error">{renumberErr}</div>}
        </div>
      )}
      {conflict && <div className="error">{conflict} <button type="button" className="btn secondary" onClick={onCancel}>Reload</button></div>}
      {error && <div className="error">{error}</div>}
      {prefill && !prefill.fromProduct && (
        <div className="warn">
          <strong>Duplicated from {prefill.sourceLabel}.</strong> Everything is copied — customer, lines, notes, terms, PO.
          Change the VIN and Year/Make/Model below for this fleet unit, then Save. A new number is assigned on save; the original {isQuote ? 'quote' : 'invoice'} is unchanged.
        </div>
      )}
      {prefill && prefill.fromProduct && (
        <div className="warn">
          <strong>Added from product: {prefill.sourceLabel}.</strong> One line is already filled in below — sell price, part number, and taxable flag from the catalog.
          Pick the customer above, check the line, then Save. A new number is assigned on save.
        </div>
      )}
      {readOnly && (
        <div className="warn">
          {/* L-4: say what is actually true for this ticket. */}
          {formInitial?.status === 'Void'
            ? 'This invoice is void — it is locked for everyone, Admin included. Write a new invoice if the work still needs billing.'
            : <>This ticket is locked for editing ({displayInvoiceStatus(formInitial?.status)}{formInitial?.accounting_period_closed ? ' · closed period' : ''}). {isAdmin ? 'Admin: you can still correct it — the change is logged.' : 'Ask an Admin to correct it.'}</>}
        </div>
      )}
      {isQuote && formInitial?.converted_invoice_id && (
        <div className="warn"><strong>This quote was converted to an invoice.</strong> Editing the quote here does not change the invoice — make corrections on the invoice itself.</div>
      )}
      {formInitial && <p className="muted small">Created by {profiles.find((p) => p.id === formInitial.created_by)?.name || '—'} · Salesperson {salespersonNamesOf(formInitial, profiles)} · Version {formInitial.version} · {formInitial.updated_at ? `Last updated ${fmtDate(formInitial.updated_at)}` : ''}</p>}

      <section className="ticket-section">
      <h3>Customer</h3>
      <div className="form-grid">
        <div>
          <label>Customer *</label>
          <div className="row" role="group" aria-label="Customer type">
            <button type="button" className={walkIn ? 'btn secondary' : 'btn'} disabled={readOnly || customerLocked} onClick={() => { setWalkIn(false); setStatus('unsaved') }}>Pick a customer</button>
            <button type="button" className={walkIn ? 'btn' : 'btn secondary'} disabled={readOnly || customerLocked} onClick={() => { setWalkIn(true); setStatus('unsaved') }}>Walk-in — no customer record</button>
          </div>
          {walkIn ? (
            <>
              <label>Name *</label>
              <input value={walkInFields.name} disabled={readOnly} autoComplete="off" placeholder="Buyer's name" onChange={(e) => { setWalkInFields((f) => ({ ...f, name: e.target.value })); setStatus('unsaved') }} onBlur={(e) => { const v = titleCaseName(e.target.value); if (v !== e.target.value) { setWalkInFields((f) => ({ ...f, name: v })); setStatus('unsaved') } }} />
              <label>Phone *</label>
              <input value={walkInFields.phone} disabled={readOnly} autoComplete="off" placeholder="Phone number" onChange={(e) => { setWalkInFields((f) => ({ ...f, phone: e.target.value })); setStatus('unsaved') }} onBlur={(e) => { const v = formatPhone(e.target.value); if (v !== e.target.value) { setWalkInFields((f) => ({ ...f, phone: v })); setStatus('unsaved') } }} />
              <label>Email (optional)</label>
              <input value={walkInFields.email} disabled={readOnly} autoComplete="off" placeholder="Email (optional)" onChange={(e) => { setWalkInFields((f) => ({ ...f, email: e.target.value })); setStatus('unsaved') }} />
              <label style={{ marginTop: 12 }}>
                <input type="checkbox" style={{ width: 'auto' }} checked={saveAsCustomer} disabled={readOnly} onChange={(e) => { setSaveAsCustomer(e.target.checked); setStatus('unsaved') }} />{' '}
                Save this person as a customer for next time
              </label>
              {saveAsCustomer && (
                <>
                  <label>Customer type</label>
                  <div className="row" role="group" aria-label="New customer type">
                    <label style={{ margin: 0 }}>
                      <input type="radio" name="wi-type" style={{ width: 'auto' }} checked={saveAsType === 'Retail'} disabled={readOnly} onChange={() => setSaveAsType('Retail')} /> Retail
                    </label>
                    <label style={{ margin: 0 }}>
                      <input type="radio" name="wi-type" style={{ width: 'auto' }} checked={saveAsType === 'Fleet'} disabled={readOnly} onChange={() => setSaveAsType('Fleet')} /> Fleet
                    </label>
                  </div>
                  {walkInExistingCustomer ? (
                    <p className="muted small">A customer with this phone/email already exists ({walkInExistingCustomer.company} — {customerTypeOf(walkInExistingCustomer)}). Saving will link this ticket to them instead of creating a duplicate.</p>
                  ) : (
                    <p className="muted small">On save, a {saveAsType} customer record is created from this name + phone, and this ticket links to it — so next time they come back you can look up everything they've bought.</p>
                  )}
                </>
              )}
              <p className="muted small">Walk-in / one-off — no customer record is created unless you check the box above. The name and phone print on the ticket and are searchable.</p>
            </>
          ) : (
            <>
              <div className="combo" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setCustomerOpen(false) }}>
                <input
                  value={customerQuery}
                  disabled={readOnly || customerLocked}
                  autoComplete="off"
                  placeholder="Type a customer name — e.g. rei…"
                  onFocus={() => { setCustomerOpen(true); setCustomerHi(0) }}
                  onChange={(e) => {
                    const v = e.target.value
                    setCustomerQuery(v)
                    setCustomerOpen(true)
                    setCustomerHi(0)
                    if (!v.trim()) patch({ customer_id: '' })
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown') { e.preventDefault(); setCustomerOpen(true); setCustomerHi((h) => Math.min(h + 1, shownSuggestions.length - 1)) }
                    else if (e.key === 'ArrowUp') { e.preventDefault(); setCustomerHi((h) => Math.max(h - 1, 0)) }
                    else if (e.key === 'Enter') { e.preventDefault(); if (customerOpen && shownSuggestions[customerHi]) pickCustomer(shownSuggestions[customerHi]) }
                    else if (e.key === 'Escape') { setCustomerOpen(false) }
                  }}
                />
                {customerQuery && !readOnly && !customerLocked && (
                  <button type="button" className="combo-clear" aria-label="Clear customer" onClick={() => { setCustomerQuery(''); patch({ customer_id: '' }); setCustomerOpen(true) }}>×</button>
                )}
                {customerOpen && !readOnly && !customerLocked && (
                  <div className="combo-list" role="listbox">
                    {shownSuggestions.length === 0 ? (
                      <div className="combo-item muted">No customers match “{customerQuery.trim()}”. Try fewer letters, or use Walk-in below.</div>
                    ) : (
                      shownSuggestions.map((c, i) => (
                        <div
                          key={c.id} role="option" aria-selected={i === customerHi}
                          className={`combo-item${i === customerHi ? ' active' : ''}${c.id === ticket.customer_id ? ' selected' : ''}`}
                          onMouseDown={(e) => { e.preventDefault(); pickCustomer(c) }}
                          onMouseEnter={() => setCustomerHi(i)}
                        >
                          <strong>{c.company}</strong> <span className="pill">{customerTypeOf(c)}</span>{c.flag ? <span className="flag-pill" style={{ marginLeft: 6 }}>{c.flag}</span> : ''}
                          <span className="muted small"> · {c.payment_terms}{c.tax_exempt ? ' · Tax exempt' : ''}</span>
                        </div>
                      ))
                    )}
                    {customerSuggestions.length > shownSuggestions.length && (
                      <div className="combo-foot muted small">Showing {shownSuggestions.length} of {customerSuggestions.length} matches — keep typing to narrow it down.</div>
                    )}
                  </div>
                )}
              </div>
              {customer && <p className="muted small">{customer.payment_terms} · {customer.tax_exempt ? 'Tax exempt' : 'Taxable'}{customer.po_requirements ? ` · PO: ${customer.po_requirements}` : ''}</p>}
              {customerLocked && <p className="muted small">Customer is locked once the invoice leaves Draft — ask an Admin to change it.</p>}
              {!walkIn && customer && customerQuery.trim().toLowerCase() !== String(customer.company || '').trim().toLowerCase() && (
                <p className="muted small">Pick the customer from the list — saving is blocked while the typed name doesn&apos;t match the selected customer ({customer.company}).</p>
              )}
              {customer?.flag && (
                <div className="flag-banner" style={{ marginTop: 12 }}>⚠ Flag: <strong>{customer.flag}</strong>{customer.flag_note ? ` — ${customer.flag_note}` : ''}</div>
              )}
              {isAdmin && formInitial && !isQuote && formInitial.status !== 'Draft' && (ticket.customer_id || null) !== (formInitial.customer_id || null) && (
                <div className="warn">Customer changed on an issued invoice — saving re-bills this invoice to {customer?.company || 'the new customer'} and the printed invoice will show them.</div>
              )}
            </>
          )}
        </div>
        <div>
          <div className="meta-grid">
            <div>
              <label>Salesperson</label>
              <select
                value={spOwnerId}
                disabled={!salespersonEditable}
                aria-label="Salesperson (ticket owner)"
                onChange={(e) => { const v = e.target.value; if (v) patch({ salesperson_ids: [v, ...spExtras] }) }}
              >
                {!spOwnerId && <option value="">— Pick a salesperson —</option>}
                {spOwnerOptions.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.role})</option>)}
              </select>
              {spExtras.length > 0 && (
                <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                  {spExtras.map((id) => {
                    const p = profiles.find((x) => x.id === id)
                    return (
                      <span key={id} className="pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        {p?.name || '—'}
                        {salespersonEditable && (
                          <button type="button" aria-label={`Remove ${p?.name || 'salesperson'}`} onClick={() => patch({ salesperson_ids: [spOwnerId, ...spExtras.filter((x) => x !== id)].filter(Boolean) })} style={{ border: 'none', background: 'transparent', cursor: 'pointer', padding: 0, fontSize: 14, lineHeight: 1 }}>×</button>
                        )}
                      </span>
                    )
                  })}
                </div>
              )}
              {salespersonEditable && (
                <select value="" onChange={(e) => { const v = e.target.value; if (v) patch({ salesperson_ids: [...spIds, v] }) }} aria-label="Add salesman" style={{ marginTop: 6 }}>
                  <option value="">+ Add salesman</option>
                  {spAddable.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.role})</option>)}
                </select>
              )}
              <p className="muted small">The owner is whoever writes up the ticket — it starts as the logged-in user; pick a different name above to hand the ticket to someone else. “Add salesman” below adds extra hands. The owner always stays on the ticket.{salespersonEditable ? '' : ' Only an Admin can change the salespeople once this ticket is issued.'}</p>
            </div>
            <div>
              <label>P.O. number</label>
              <input value={ticket.po_number || ''} disabled={readOnly} onChange={(e) => patch({ po_number: e.target.value })} />
            </div>
            {isQuote && (
              <div>
                <label>Date</label>
                <input type="date" value={ticket.issue_date || ''} disabled={readOnly} onChange={(e) => patch({ issue_date: e.target.value }, { recomputeDates: true })} />
              </div>
            )}
            <div>
              <label>Terms</label>
              <select value={walkIn ? 'COD' : (ticket.payment_terms || 'COD')} disabled={readOnly || walkIn} onChange={(e) => patch({ payment_terms: e.target.value }, { recomputeDates: true })}>
                {/* L-7: keep a non-standard imported terms value visible. */}
                {(ticket.payment_terms && !TERMS.includes(ticket.payment_terms) ? [ticket.payment_terms, ...TERMS] : TERMS).map((t) => <option key={t}>{t}</option>)}
              </select>
            </div>
            {isQuote && (
              <>
                <div>
                  <label>Valid until (issue + {settings?.quote_validity_days ?? 15} days)</label>
                  <input type="date" value={ticket.expires_on || ''} disabled={readOnly} onChange={(e) => patch({ expires_on: e.target.value })} />
                </div>
                <div>
                  <label>Follow-up date (optional)</label>
                  <input type="date" value={ticket.follow_up_on || ''} disabled={readOnly} onChange={(e) => patch({ follow_up_on: e.target.value })} />
                </div>
              </>
            )}
          </div>
        </div>
      </div>
      </section>

      <section className="ticket-section">
      <h3>Vehicle</h3>
      <div className="vehicle-row" style={prefill && !prefill.fromProduct ? { outline: '2px solid #e67e22', outlineOffset: 4, borderRadius: 4, padding: 4 } : undefined}>
        <div>
          <label>VIN</label>
          <input
            value={veh.vin || ''} disabled={readOnly} autoFocus={!!prefill && !prefill.fromProduct} autoComplete="off"
            placeholder="Type the full VIN"
            onChange={(e) => {
              const v = normalizeVin(e.target.value)
              setVeh((prev) => ({ ...prev, vin: v }))
              if (!findVehicleByVin(vehicles, v, walkIn ? null : ticket.customer_id)) {
                setTicket((t) => (t.vehicle_id ? { ...t, vehicle_id: '' } : t))
              }
              setStatus('unsaved')
            }}
          />
        </div>
        <div>
          <label>Year</label>
          <input type="number" min="1900" max="2100" value={veh.year ?? ''} disabled={readOnly} onChange={(e) => { setVeh((v) => ({ ...v, year: e.target.value })); setStatus('unsaved') }} />
        </div>
        <div>
          <label>Make</label>
          <input value={veh.make || ''} disabled={readOnly} placeholder="Ford" onChange={(e) => { setVeh((v) => ({ ...v, make: e.target.value })); setStatus('unsaved') }} />
        </div>
        <div>
          <label>Model</label>
          <input value={veh.model || ''} disabled={readOnly} placeholder="F-250" onChange={(e) => { setVeh((v) => ({ ...v, model: e.target.value })); setStatus('unsaved') }} />
        </div>
        <div>
          <label>Bed size (optional)</label>
          <input value={veh.bed_size || ''} disabled={readOnly} placeholder="e.g. 8' bed" onChange={(e) => { setVeh((v) => ({ ...v, bed_size: e.target.value })); setStatus('unsaved') }} />
        </div>
        <div>
          <label>Color (optional)</label>
          <input value={veh.color || ''} disabled={readOnly} placeholder="e.g. Red" onChange={(e) => { setVeh((v) => ({ ...v, color: e.target.value })); setStatus('unsaved') }} />
        </div>
        <div>
          <label>Fleet / unit (optional)</label>
          <input value={veh.fleet_unit || ''} disabled={readOnly} onChange={(e) => { setVeh((v) => ({ ...v, fleet_unit: e.target.value })); setStatus('unsaved') }} />
        </div>
      </div>
      {vinMatch && <p className="muted small">Found in Vehicles — Year/Make/Model, bed size, unit and color filled in from that record. Edit anything here if it's wrong; saving updates the vehicle record too.</p>}
      {vinMatchOtherCustomer && <div className="warn">This VIN is already on file under a different customer ({vinMatch.year || ''} {vinMatch.make || ''} {vinMatch.model || ''}). You can still save — check it's not a typo or the wrong customer.</div>}
      {vinNorm && vinNorm.length !== 17 && <div className="warn">This VIN is {vinNorm.length} characters — a full VIN is 17. Check for a typo. You can still save.</div>}
      {!vinNorm && <p className="muted small">VIN can be left blank if it's not known yet — no vehicle record is created until a VIN is entered. When you save with a VIN, the vehicle shows up in the Vehicles tab automatically.</p>}
      {prefill && !prefill.fromProduct && <p className="muted small">Change the VIN above for this fleet unit — Year/Make/Model fill in if that VIN is already on file.</p>}
      </section>

      <section className="ticket-section line-items-section">
      <h3>Line items</h3>
      {lines.map((line, i) => (
        <div key={line.id || `new-${i}`} className={`card line-card${i % 2 ? ' line-alt' : ''}`} style={{ padding: 12, marginBottom: 14 }}>
          <div className="line-num">Line {i + 1}</div>
          <div className="line-fields">
            <div>
              <label>Qty</label>
              <input type="number" min="0" step="0.01" value={line.quantity ?? ''} disabled={readOnly} onChange={(e) => updateLine(i, { quantity: e.target.value === '' ? '' : Number(e.target.value) || 0 })} onBlur={() => updateLine(i, { quantity: normalizedQuantity(line) })} />
            </div>
            <div className="line-desc">
              <label>Description</label>
              <input value={line.description || ''} disabled={readOnly} onChange={(e) => updateLine(i, { description: e.target.value })} />
            </div>
            <div>
              <label>Part number</label>
              <input value={line.part_number || ''} disabled={readOnly} onChange={(e) => updateLine(i, { part_number: e.target.value })} />
            </div>
            <div>
              <label>Unit price</label>
              <input type="number" min="0" step="0.01" value={line.unit_price ?? ''} disabled={readOnly} placeholder="0.00" onChange={(e) => updateLine(i, { unit_price: e.target.value === '' ? '' : Number(e.target.value) || 0 })} onBlur={() => updateLine(i, { unit_price: normalizedUnitPrice(line) })} />
            </div>
            <div>
              <label>Labor $</label>
              <input type="number" min="0" step="0.01" value={line.labor_amount || ''} disabled={readOnly} placeholder="0.00" onChange={(e) => updateLine(i, { labor_amount: Number(e.target.value) || 0 })} />
            </div>
            <div>
              <label>Taxable</label>
              <input type="checkbox" style={{ width: 'auto' }} checked={!!line.taxable} disabled={readOnly} onChange={(e) => updateLine(i, { taxable: e.target.checked })} />
            </div>
          </div>
          <div className="row-between">
            <strong>Amount: ${money(lineTotal(line))}{laborAmount(line) ? ` + Labor $${money(laborAmount(line))}` : ''}</strong>
            {!readOnly && <button type="button" className="btn secondary" onClick={() => { setLines(lines.filter((_, idx) => idx !== i)); setStatus('unsaved') }}>Remove line</button>}
          </div>
        </div>
      ))}
      {!readOnly && <button type="button" className="btn secondary" style={{ marginTop: 6 }} onClick={() => { setLines([...lines, emptyLine(!customer?.tax_exempt)]); setStatus('unsaved') }}>+ Add line</button>}
      </section>

      <section className="ticket-section totals-section">
      <h3>Totals</h3>
      <table>
        <tbody>
          <tr><td>Subtotal</td><td style={{ textAlign: 'right' }}>${money(totals.subtotal)}</td></tr>
          <tr><td>Tax ({(taxRate * 100).toFixed(2)}%) — taxable lines only</td><td style={{ textAlign: 'right' }}>${money(totals.taxTotal)}</td></tr>
          <tr>
            <td>Lump-sum labor</td>
            <td style={{ textAlign: 'right' }}>
              <input
                type="number" min="0" step="0.01" placeholder="0.00" disabled={readOnly}
                value={ticket.labor_lump || ''} style={{ width: 110, textAlign: 'right' }}
                onChange={(e) => patch({ labor_lump: Number(e.target.value) || 0 })}
              />
            </td>
          </tr>
          <tr><td>Labor (lines ${money(totals.laborLines)} + lump ${money(totals.laborLump)})</td><td style={{ textAlign: 'right' }}>${money(totals.labor)}</td></tr>
          <tr><td><strong>Total</strong></td><td style={{ textAlign: 'right' }}><strong>${money(totals.total)}</strong></td></tr>
        </tbody>
      </table>
      </section>

      {!isQuote && (
        <InvoicePayments
          invoice={ticket}
          isAdmin={isAdmin}
          userId={user?.id}
          readOnly={readOnly}
          pendingPayments={pendingPayments}
          onPendingPaymentsChange={setPendingPayments}
          computedTotal={totals.total}
          onInvoiceUpdated={(updated) => {
            // A payment only moves balance / status / version in the DB —
            // take just those three into the form state so unsaved header
            // or line edits are never clobbered. The version is updated
            // too, so a later Save still passes the version check.
            setTicket((t) => ({
              ...t,
              balance_due: updated.balance_due,
              status: updated.status,
              version: updated.version,
            }))
            // And tell the list: the payment is saved in the DB, but the
            // Invoices list, the header totals and the print view all read
            // the App-level copy, which still holds the old balance until
            // it reloads. The parent refreshes that copy (and the open
            // ticket object the print view reads) so the due amount
            // changes everywhere the moment the payment lands — no Save
            // needed. Nov 24: Bill recorded a payment, hit Close without
            // saving, and the due amount on the list had not moved.
            if (updated && onTicketChanged) onTicketChanged(updated)
          }}
        />
      )}

      <section className="ticket-section">
      <h3>Notes</h3>
      <div className="form-grid">
        <div>
          <label>Customer notes (printed on the ticket)</label>
          <textarea rows={3} value={ticket.customer_notes || ''} disabled={readOnly} onChange={(e) => patch({ customer_notes: e.target.value })} />
        </div>
        <div>
          <label>Internal notes (never printed)</label>
          <textarea rows={3} value={ticket.internal_notes || ''} disabled={readOnly} onChange={(e) => patch({ internal_notes: e.target.value })} />
        </div>
      </div>
      </section>

      <div className="row" style={{ marginTop: 20 }}>
        {!readOnly && !isQuote && !formInitial && (
          <>
            <button className="btn" type="submit" disabled={status === 'saving'} onClick={() => { submitStatusRef.current = 'Issued' }}>{status === 'saving' ? 'Saving…' : 'Create invoice'}</button>
            <button className="btn secondary" type="submit" disabled={status === 'saving'} onClick={() => { submitStatusRef.current = 'Draft' }}>{status === 'saving' ? 'Saving…' : 'Save as draft'}</button>
          </>
        )}
        {!readOnly && !isQuote && formInitial && formInitial.status === 'Draft' && (
          <>
            {/* Complete & bill (Nov 25): a Draft invoice for a fleet/terms
                account issues under that label instead of "Save & issue".
                Same save path underneath (submitStatusRef 'Issued') — only
                the label changes, and it follows the CURRENT form
                customer/terms, so picking a different customer can show or
                hide it. "Save draft" stays as-is. */}
            <button className="btn" type="submit" disabled={status === 'saving'} onClick={() => { submitStatusRef.current = 'Issued' }}>{status === 'saving' ? 'Saving…' : canCompleteAndBill(completeTicket, completeCustomer) ? 'Complete & bill' : 'Save & issue'}</button>
            <button className="btn secondary" type="submit" disabled={status === 'saving'} onClick={() => { submitStatusRef.current = 'Draft' }}>{status === 'saving' ? 'Saving…' : 'Save draft'}</button>
          </>
        )}
        {!readOnly && (isQuote || (formInitial && formInitial.status !== 'Draft')) && <button className="btn" type="submit" disabled={status === 'saving'}>{status === 'saving' ? 'Saving…' : formInitial ? 'Save changes' : `Save ${isQuote ? 'quote' : 'invoice'}`}</button>}
        {/* Complete & bill on an already-Open invoice (Nov 25): the BILLING
            moment for a fleet/terms account — re-stamps the billing/due
            dates without touching the status. type="button", NOT a submit:
            it bills the SAVED invoice (same caveat as the quote version —
            unsaved edits are not included). Sits next to Save changes; the
            Draft form keeps its relabeled primary button. Visibility
            follows the CURRENT form customer/terms. */}
        {!readOnly && !isQuote && formInitial && ['Issued', 'Partially Paid'].includes(formInitial.status) && onBillInvoice && canCompleteAndBill(completeTicket, completeCustomer) && (
          <button className="btn" type="button" disabled={billInvoiceBusy} onClick={onBillInvoice}>Complete &amp; bill</button>
        )}
        {formInitial && onView && (
          <button
            className="btn secondary" type="button"
            onClick={() => {
              // The print view shows the SAVED ticket, so switching with
              // unsaved changes drops them — ask once first. The form
              // itself is not saved by this button.
              if (status === 'unsaved' && !window.confirm('You have unsaved changes on this ticket. The print view shows the saved version — your unsaved changes will be lost if you switch. Switch to View anyway?')) return
              onView()
            }}
          >
            View
          </button>
        )}
        {formInitial && onDuplicate && <button className="btn secondary" type="button" onClick={onDuplicate}>Duplicate</button>}
        {formInitial && onConvert && <button className="btn" type="button" onClick={onConvert}>Convert to invoice</button>}
        {/* Complete & bill (Nov 25): fleet/terms only. Visibility follows
            the CURRENT form customer/terms — picking a different customer
            can show or hide it — not just the saved values. The action
            itself converts the saved quote (same caveat as Convert). */}
        {formInitial && onCompleteAndBill && canCompleteAndBill(completeTicket, completeCustomer) && (
          <button className="btn" type="button" disabled={completeAndBillBusy} onClick={onCompleteAndBill}>Complete &amp; bill</button>
        )}
        <button
          className="btn secondary" type="button"
          onClick={() => {
            // A staged payment only exists in this form until Save — closing
            // now would lose it. Ask once; field edits close silently as
            // before (the View button already warns about unsaved changes).
            if (pendingPayments.length && !window.confirm('You have a payment staged on this invoice that has not been saved yet. Close without saving it?')) return
            onCancel()
          }}
        >Close</button>
      </div>
      {formInitial && onDelete && (
        <div className="danger-zone">
          {!confirmDelete ? (
            <button className="btn secondary small" type="button" onClick={() => setConfirmDelete(true)}>Delete this {isQuote ? 'quote' : 'invoice'}…</button>
          ) : (
            <span>
              {!isQuote && ticket.status !== 'Draft' ? (
                <>Delete {ticket.number}? This invoice is {displayInvoiceStatus(ticket.status)}{Number(ticket.balance_due) > 0 ? <> with a balance due of ${money(Number(ticket.balance_due))}</> : ''} — deleting removes it from accounts receivable, including its payment history, and cannot be undone. No other invoice's number changes.</>
              ) : (
                <>Delete this {isQuote ? 'quote' : 'draft invoice'}? This cannot be undone. No other invoice's number changes.</>
              )}{' '}
              <button className="btn danger small" type="button" onClick={onDelete}>Yes, delete</button>{' '}
              <button className="btn secondary small" type="button" onClick={() => setConfirmDelete(false)}>Cancel</button>
            </span>
          )}
        </div>
      )}
      {!formInitial && <p className="muted small">Saving assigns the number automatically ({isQuote ? 'quotes QT-A…' : 'invoices INV-…'}) — numbers are never typed in by hand.{prefill && !prefill.fromProduct ? ` This is a copy of ${prefill.sourceLabel}; the original is unchanged.` : ''}</p>}
    </form>
  )
}
