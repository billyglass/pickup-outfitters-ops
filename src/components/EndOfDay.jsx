import { useEffect, useMemo, useRef, useState } from 'react'
import { store, stableActionKey, clearActionKey } from '../lib/store.js'
import { fmtDate, money, roundCents, ticketCustomerName, salespersonNamesOf } from '../lib/tickets.js'
import { invoiceSaleFigures, profitFor, collectRowsForDate, findInvoiceByNumber, soldOnDate, saleDayOf, firstRealPaymentDays, soldSummary, collectedTotals, dayHistory, calendarCells, closeLine } from '../lib/endOfDay.js'
import { collectedSummary, isCreditMethod, isVoidInvoicePayment } from '../lib/collected.js'
import CollapsibleCard from './CollapsibleCard.jsx'

// End of day (Nov 25) — Bill's spreadsheet, in the app. Two parts:
//   1. Collected today: one row per invoice with money collected on the
//      selected date. Sale / Labor / Tax / rep fill in from the invoice;
//      Cost is the only thing typed in, and Profit $ / % work themselves
//      out with the sheet's math (Profit = Sale − Cost, % = Profit /
//      Sale; Labor and Tax are tracked, never in profit).
//   2. Sold today: a simple auto square — sales counting on the date
//      (M-5: billed that day, or first paid that day if never billed),
//      separate from what was collected. No typing. Invoices whose
//      sale counts on the date also appear as rows above (collected
//      $0 if unpaid) so the sale/profit lands in that sheet's totals
//      exactly once; later collection days are cash only.
// Cost lives per invoice (invoices.cost_of_goods, migration 025) and is
// entered ONLY here — never on the invoice form, lists, print, or search.
//
// ADDED INVOICES STICK (Nov 27): an invoice pulled in by number is saved
// to that day in the DB (migration 026), so it stays on the sheet all
// day and survives refreshes and tab switches. It comes off when the day
// is closed — by the Close day button, or on its own the next time the
// tab loads on a later day (auto-close). Closing only ever touches the
// added-invoice list and the close record; payments, costs, and invoices
// are never deleted or changed by closing.
//
// ACCESS (Bill's explicit decision, Nov 25): the tab is open to every
// active user — whoever is closing that day fills it out, and the day's
// rows INCLUDING per-row Profit $ and % are visible to them. The TOTALS
// strip, the cash-collected line, and the sold square's money figures
// are Admin-only (isAdmin gates below). Sales see the rows and the sold
// count only. "Total profit stays private, that day can be seen by
// whos filling it out that day."
function CostInput({ value, onSave }) {
  // value: stored cost (number) or null = not entered yet.
  const display = value == null ? '' : Number(value).toFixed(2)
  const [draft, setDraft] = useState(display)
  const [focused, setFocused] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)
  const [err, setErr] = useState('')
  useEffect(() => { if (!focused) setDraft(display) }, [display, focused])
  useEffect(() => {
    if (!savedFlash) return undefined
    const t = setTimeout(() => setSavedFlash(false), 1500)
    return () => clearTimeout(t)
  }, [savedFlash])

  async function commit(text) {
    const raw = String(text ?? '').trim()
    if (raw === '' && value == null) return
    let cost
    if (raw === '') {
      cost = null // cleared = no cost recorded
    } else {
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 0) {
        setErr('Enter a cost of $0 or more.')
        setDraft(display)
        return
      }
      cost = roundCents(n)
      if (value != null && roundCents(Number(value)) === cost) return // unchanged
    }
    setErr('')
    setSaving(true)
    const res = await onSave(cost)
    setSaving(false)
    if (res.ok) {
      setSavedFlash(true)
    } else {
      setErr(res.message || 'Could not save the cost.')
      setDraft(display)
    }
  }

  return (
    <span>
      <input
        type="text"
        inputMode="decimal"
        value={draft}
        disabled={saving}
        aria-label="Cost of goods"
        placeholder="Cost"
        style={{ width: 110, textAlign: 'right' }}
        onChange={(e) => { setDraft(e.target.value); setErr('') }}
        onFocus={() => setFocused(true)}
        onBlur={(e) => { setFocused(false); commit(e.target.value) }}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(e.target.value); e.target.blur() } }}
      />
      {savedFlash && <span className="paid-green" style={{ fontSize: 12, marginLeft: 6 }}>Saved</span>}
      {err && <div className="inline-error" style={{ fontSize: 11, marginTop: 2 }}>{err}</div>}
    </span>
  )
}

export default function EndOfDay({ data, today, isAdmin, userId, onReload, onOpenInvoice }) {
  const [date, setDate] = useState(today)
  const [addedIds, setAddedIds] = useState([]) // invoices pulled in by number for this date
  const [costOverrides, setCostOverrides] = useState({}) // invoiceId -> cost, until App data reloads
  // H-6: version each row's cost was last saved at, so re-editing a
  // cost before the reload lands doesn't false-conflict.
  const [costVersionOverrides, setCostVersionOverrides] = useState({})
  const costKeyRef = useRef(null) // batch 3 idempotency
  const [payments, setPayments] = useState([])
  const [credits, setCredits] = useState([])
  const [refunds, setRefunds] = useState([])
  const [payLoading, setPayLoading] = useState(true)
  const [payError, setPayError] = useState('')
  const [addText, setAddText] = useState('')
  const [addMsg, setAddMsg] = useState('')
  const [closeRec, setCloseRec] = useState(null) // close record for the selected date, if closed
  const [closes, setCloses] = useState([]) // all close records, for the Past days markers
  const [closeMsg, setCloseMsg] = useState('')
  const [closeBusy, setCloseBusy] = useState(false)
  const [eodNotReady, setEodNotReady] = useState(false) // migration 026 not run yet
  const autoClosedRef = useRef(false)
  // Calendar month shown in the Past days card (0 = January). Starts on
  // the current month; picking a day anywhere moves it to that day's
  // month so the calendar and the sheet stay in sync.
  const [calYear, setCalYear] = useState(() => Number(String(today).slice(0, 4)))
  const [calMonth, setCalMonth] = useState(() => Number(String(today).slice(5, 7)) - 1)

  useEffect(() => {
    let alive = true
    setPayLoading(true)
    // Credits/refunds feed only the Admin cash line (bug hunt C-9) —
    // load them for Admins only; Sales fill out the rows without them.
    Promise.all([
      store.listAllPayments(),
      isAdmin ? store.listAllCredits().catch(() => []) : Promise.resolve([]),
      isAdmin ? store.listCreditRefunds().catch(() => []) : Promise.resolve([]),
    ])
      .then(([rows, creds, refs]) => {
        if (!alive) return
        setPayments(rows || [])
        setCredits(creds || [])
        setRefunds(refs || [])
        setPayLoading(false)
      })
      .catch((err) => { if (alive) { setPayError(err.message || 'Could not load payments.'); setPayLoading(false) } })
    return () => { alive = false }
  }, [isAdmin])

  // Once per mount: close out any past day left open — that is the
  // "end of the day comes" part: a day closes itself the next time the
  // tab is opened on a later day. Then load the close records so Past
  // days can mark closed days. Best-effort: pre-migration (026 not run
  // yet) both calls just return nothing, and the tab works as before.
  useEffect(() => {
    if (autoClosedRef.current) return undefined
    autoClosedRef.current = true
    let alive = true
    store.listEndOfDayCloses().catch(() => []).then((rows) => { if (alive) setCloses(rows || []) })
    if (date === today) {
      store.autoClosePastDays(today).catch(() => []).then((closed) => {
        if (alive && closed && closed.length) {
          store.listEndOfDayCloses().catch(() => []).then((rows) => { if (alive) setCloses(rows || []) })
        }
      })
    }
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // This date's added invoices + close record. Switching dates loads
  // THAT date's list — the list is per-day in the DB now (Nov 27), so
  // it sticks all day and survives refreshes; changing the date no
  // longer wipes it.
  useEffect(() => {
    let alive = true
    Promise.all([
      store.listEndOfDayAdded(date).catch(() => []),
      store.getEndOfDayClose(date).catch(() => null),
    ]).then(([ids, close]) => {
      if (!alive) return
      setAddedIds(ids || [])
      setCloseRec(close || null)
    })
    return () => { alive = false }
  }, [date])

  const invoiceById = useMemo(() => new Map((data.invoices || []).map((i) => [i.id, i])), [data.invoices])
  const linesByInvoice = useMemo(() => {
    const m = new Map()
    for (const l of data.invoiceLines || []) {
      if (!m.has(l.invoice_id)) m.set(l.invoice_id, [])
      m.get(l.invoice_id).push(l)
    }
    return m
  }, [data.invoiceLines])
  const costOf = (inv) => (Object.prototype.hasOwnProperty.call(costOverrides, inv.id)
    ? costOverrides[inv.id]
    : (inv.cost_of_goods ?? null))

  // One row per invoice with money COLLECTED on the date (bug hunt
  // C-9: real-method payments on non-Void invoices — a credit
  // application alone gets no auto row), plus every invoice whose
  // SALE counts on the date (M-5: billed that day, or first paid that
  // day if never billed) so the sale/profit lands on that sheet's
  // totals exactly once, plus any invoice pulled in by number. An
  // invoice paid twice in one day is one row. A row collected here
  // whose sale counted on an earlier day shows its Sale/Profit muted
  // and contributes cash only.
  const firstPayDays = useMemo(() => firstRealPaymentDays(payments), [payments])
  const rows = useMemo(() => {
    const collected = collectRowsForDate(payments, date, data.invoices || [])
    const autoIds = new Set(collected.map((c) => c.invoiceId))
    const byId = new Map()
    for (const c of collected) byId.set(c.invoiceId, c)
    for (const inv of soldOnDate(data.invoices || [], firstPayDays, date)) {
      autoIds.add(inv.id)
      if (!byId.has(inv.id)) byId.set(inv.id, { invoiceId: inv.id, collected: 0, creditApplied: 0 })
    }
    // Credit applied that day, per invoice — marked on the row (or on
    // a manually added row) but never counted as collected.
    const creditByInvoice = new Map()
    for (const p of payments) {
      if (String(p.payment_date || '').slice(0, 10) !== date) continue
      if (!isCreditMethod(p.method) || isVoidInvoicePayment(p, data.invoices || [])) continue
      creditByInvoice.set(p.invoice_id, roundCents((creditByInvoice.get(p.invoice_id) || 0) + (Number(p.amount) || 0)))
    }
    for (const id of addedIds) {
      if (!byId.has(id)) byId.set(id, { invoiceId: id, collected: 0, creditApplied: 0 })
    }
    const out = []
    for (const [id, entry] of byId) {
      const inv = invoiceById.get(id)
      if (!inv) continue
      const figs = invoiceSaleFigures(inv, linesByInvoice.get(id), data.settings?.tax_rate)
      const cost = costOf(inv)
      // H-5: Draft/Void rows stay visible (cash on a Draft deposit is
      // real) but never count in sale/profit totals.
      const excludedFromProfit = inv.status === 'Draft' || inv.status === 'Void'
      // M-5: the sale counts once, on its sale day. A collection-day
      // row after that day is cash only (muted, out of the totals);
      // cost entry still writes and the profit shows on the sale
      // day's sheet.
      const saleDay = excludedFromProfit ? null : saleDayOf(inv, firstPayDays)
      const countsHere = !excludedFromProfit && saleDay === date
      out.push({
        inv, ...figs,
        collected: entry.collected,
        creditApplied: creditByInvoice.get(id) || 0,
        cost,
        ...(excludedFromProfit ? { profit: null, pct: null } : profitFor(figs.sale, cost)),
        excludedFromProfit,
        saleDay,
        countsHere,
        added: !autoIds.has(id),
      })
    }
    out.sort((a, b) => String(a.inv.number).localeCompare(String(b.inv.number)))
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payments, firstPayDays, date, addedIds, invoiceById, linesByInvoice, data.invoices, data.settings, costOverrides])

  const totals = useMemo(() => collectedTotals(rows), [rows])
  // Net cash collected (C-9): the shared rule for this date — ties to
  // the Payments tab and Reports. Breakdown rides along for the
  // Admin line under the totals.
  const cashSummary = useMemo(() => collectedSummary({
    payments, credits, refunds, invoices: data.invoices || [],
    bounds: { start: date, end: date },
  }), [payments, credits, refunds, data.invoices, date])
  const cash = cashSummary.netCollected
  const sold = useMemo(() => {
    const soldInvoices = soldOnDate(data.invoices || [], firstPayDays, date)
    return soldSummary(soldInvoices.map((inv) => {
      const figs = invoiceSaleFigures(inv, linesByInvoice.get(inv.id), data.settings?.tax_rate)
      return { sale: figs.sale, cost: costOf(inv) }
    }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.invoices, firstPayDays, date, linesByInvoice, data.settings, costOverrides])

  // Past days: every date with anything collected or billed, newest
  // first — pick one to load that day's sheet above.
  const history = useMemo(() => dayHistory(payments, data.invoices || [], linesByInvoice, data.settings?.tax_rate, costOf, { credits, refunds }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [payments, credits, refunds, data.invoices, linesByInvoice, data.settings, costOverrides])

  const activeDates = useMemo(() => new Set(history.map((d) => d.date)), [history])
  const closedDates = useMemo(() => new Set((closes || []).map((c) => c.day)), [closes])
  const calWeeks = useMemo(() => calendarCells(calYear, calMonth, activeDates, today), [calYear, calMonth, activeDates, today])
  const monthLabel = new Date(calYear, calMonth, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })

  function calStep(delta) {
    const m = calMonth + delta
    if (m < 0) { setCalYear(calYear - 1); setCalMonth(11) }
    else if (m > 11) { setCalYear(calYear + 1); setCalMonth(0) }
    else setCalMonth(m)
  }
  function calToday() {
    setCalYear(Number(String(today).slice(0, 4)))
    setCalMonth(Number(String(today).slice(5, 7)) - 1)
  }

  function changeDate(d) {
    setDate(d)
    setCalYear(Number(String(d).slice(0, 4)))
    setCalMonth(Number(String(d).slice(5, 7)) - 1)
    // Cleared here only so the old date's invoices never flash on the
    // new date — the date effect above loads the new date's own list.
    setAddedIds([])
    setCloseRec(null)
    setCloseMsg('')
    setAddMsg('')
  }

  async function addInvoice() {
    const found = findInvoiceByNumber(data.invoices || [], addText)
    if (!found) { setAddMsg(`No invoice matches "${addText.trim()}".`); return }
    if (rows.some((r) => r.inv.id === found.id)) { setAddMsg(`${found.number} is already on this sheet.`); return }
    try {
      await store.addEndOfDayInvoice(date, found.id, userId)
      setAddedIds((ids) => (ids.includes(found.id) ? ids : [...ids, found.id]))
      // Adding to a closed day reopens it — the store deleted the close
      // record, so the sheet reflects that here too.
      if (closeRec) {
        setCloseRec(null)
        setCloses((c) => c.filter((x) => x.day !== date))
      }
      setAddText('')
      setAddMsg('')
    } catch (err) {
      if (err?.notReady) {
        // Pre-migration (026 not run yet): keep today's in-memory
        // behavior — the invoice shows on the sheet now, it just won't
        // stay after a refresh.
        setEodNotReady(true)
        setAddedIds((ids) => (ids.includes(found.id) ? ids : [...ids, found.id]))
        setAddText('')
        setAddMsg('')
        return
      }
      setAddMsg(err?.message || 'Could not add that invoice.')
    }
  }

  async function removeAdded(id) {
    setAddedIds((ids) => ids.filter((x) => x !== id))
    try {
      await store.removeEndOfDayInvoice(date, id)
    } catch (err) {
      if (err?.notReady) { setEodNotReady(true); return }
      // A real failure: put it back so the sheet doesn't lie.
      setAddedIds((ids) => (ids.includes(id) ? ids : [...ids, id]))
      setAddMsg(err?.message || 'Could not remove that invoice.')
    }
  }

  async function closeDay() {
    if (!window.confirm('Close out this day? The invoices you added come off the sheet. The payments and costs stay saved.')) return
    setCloseBusy(true)
    setCloseMsg('')
    try {
      const rec = await store.closeEndOfDay(date, userId)
      setAddedIds([])
      setCloseRec(rec)
      setCloses((c) => [...c.filter((x) => x.day !== date), rec])
    } catch (err) {
      if (err?.notReady) {
        setEodNotReady(true)
        setCloseMsg("Closing the day isn't ready yet — the update is still deploying.")
      } else {
        setCloseMsg(err?.message || 'Could not close the day.')
      }
    } finally {
      setCloseBusy(false)
    }
  }

  async function reopenDay() {
    setCloseBusy(true)
    setCloseMsg('')
    try {
      await store.reopenEndOfDay(date)
      setCloseRec(null)
      setCloses((c) => c.filter((x) => x.day !== date))
    } catch (err) {
      if (err?.notReady) {
        setEodNotReady(true)
        setCloseMsg("Reopening the day isn't ready yet — the update is still deploying.")
      } else {
        setCloseMsg(err?.message || 'Could not reopen the day.')
      }
    } finally {
      setCloseBusy(false)
    }
  }

  async function saveCost(inv, cost) {
    const invoiceId = inv.id
    try {
      const expectedVersion = costVersionOverrides[invoiceId] ?? inv.version ?? null
      const updated = await store.setInvoiceCost(invoiceId, cost, {
        expectedVersion,
        idempotencyKey: stableActionKey(costKeyRef, JSON.stringify({ invoiceId, cost, expectedVersion })),
      })
      clearActionKey(costKeyRef)
      if (updated?.version != null) {
        setCostVersionOverrides((m) => ({ ...m, [invoiceId]: updated.version }))
      }
      setCostOverrides((m) => ({ ...m, [invoiceId]: cost }))
      // Refresh the App-level data so the cost is still there if the tab
      // is left and reopened; the override above already shows it now.
      // loadData only renders an additive "Loading…" line — it never
      // unmounts this tab mid-edit.
      if (onReload) onReload()
      return { ok: true }
    } catch (err) {
      const msg = err?.message || ''
      // Pre-migration (025 not run yet): PostgREST rejects the unknown
      // column. Say so plainly and revert — never crash the page.
      if (err?.code === 'PGRST204' || /cost_of_goods/i.test(msg)) {
        return { ok: false, message: "Cost saving isn't ready yet — the update is still deploying." }
      }
      return { ok: false, message: msg || 'Could not save the cost.' }
    }
  }

  const linkStyle = { background: 'none', border: 0, padding: 0, color: 'var(--orange-dark)', textDecoration: 'underline', font: 'inherit', fontWeight: 700, cursor: 'pointer' }

  return (
    <>
    <CollapsibleCard id="endofday-collected" userId={userId} title={<>End of day — {fmtDate(date)}</>} label="Collected today" headerExtra={(
      <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input type="date" value={date} onChange={(e) => changeDate(e.target.value)} aria-label="End of day date" />
        <button type="button" className="btn secondary small" disabled={closeBusy} onClick={closeRec ? reopenDay : closeDay}>
          {closeRec ? 'Reopen day' : 'Close day'}
        </button>
      </span>
    )}>
      <p className="muted small">One row per invoice with money collected on this date — real payments only; applying credit doesn&apos;t count again (it was counted when the money arrived), so a credit-only invoice can be added by number below to enter its cost. Sale, Labor, Tax and the rep fill in from the invoice — type in the Cost of the goods and Profit $ and % work themselves out. Cost is saved per invoice and never shows on the invoice itself. Sale and profit count once, on the billing day (or the first payment day if the invoice was never billed); a later collection day shows the cash only, with the sale greyed out.</p>
      {closeRec && <p className="muted small">{closeLine(closeRec, data.profiles)}</p>}
      {closeMsg && <p className="muted small">{closeMsg}</p>}
      {eodNotReady && <p className="muted small">Added invoices aren&apos;t saving to the day yet — the update is still deploying, so they&apos;ll come off the sheet if you refresh.</p>}
      {payError && <div className="error">{payError}</div>}
      {isAdmin && (
        <div className="stat-strip">
          <div className="stat"><span className="num">${money(totals.totalSale)}</span><span className="label">Total sale</span></div>
          <div className="stat"><span className="num">${money(totals.totalCost)}</span><span className="label">Total cost</span></div>
          <div className="stat"><span className="num">${money(totals.totalProfit)}</span><span className="label">Total profit</span></div>
          <div className="stat"><span className="num">{totals.pct == null ? '—' : `${(totals.pct * 100).toFixed(1)}%`}</span><span className="label">Overall %</span></div>
          <div className="stat"><span className="num">${money(totals.totalLabor)}</span><span className="label">Total labor</span></div>
          <div className="stat"><span className="num">${money(totals.totalTax)}</span><span className="label">Total tax</span></div>
        </div>
      )}
      {isAdmin && totals.missingCost > 0 && (
        <p className="muted small">Cost missing on {totals.missingCost} row{totals.missingCost === 1 ? '' : 's'} — those rows aren&apos;t in the totals yet.</p>
      )}
      {totals.excludedCount > 0 && (
        <p className="muted small">{totals.excludedCount} Draft/Void row{totals.excludedCount === 1 ? '' : 's'} excluded from sale/profit totals.</p>
      )}
      {totals.countedElsewhere > 0 && (
        <p className="muted small">{totals.countedElsewhere} row{totals.countedElsewhere === 1 ? '' : 's'} collected here had the sale counted on the billing day — cash only in this sheet&apos;s totals, so summing days never double-counts a sale.</p>
      )}
      {rows.some((r) => r.estimatedTax) && (
        <p className="muted small">QuickBooks-imported invoices carry no tax split — Sale excludes estimated embedded tax at 7.74% (assumes the full amount was taxable; labor/non-taxable portions make it approximate).</p>
      )}
      {isAdmin && (
        <p className="muted small">
          Net cash collected {fmtDate(date)}: ${money(cash)}
          {' '}(gross ${money(cashSummary.grossCollected)}
          {cashSummary.unappliedTotal > 0 && <>, incl. ${money(cashSummary.unappliedTotal)} left on account</>}
          {cashSummary.refundsTotal > 0 && <>, minus ${money(cashSummary.refundsTotal)} refunds out</>}
          {cashSummary.creditAppliedTotal > 0 && <>; ${money(cashSummary.creditAppliedTotal)} credit applied not counted</>}
          {cashSummary.voidTotal > 0 && <>; ${money(cashSummary.voidTotal)} on void invoices not counted</>}
          ) — ties to the Payments tab and Reports for this date.
        </p>
      )}
      {payLoading ? (
        <p className="muted">Loading payments…</p>
      ) : rows.length === 0 ? (
        <p className="muted">Nothing collected or sold on {fmtDate(date)} yet — add an invoice below to record its cost.</p>
      ) : (
        <div className="table-scroll">
          <table className="list wide">
            <thead><tr><th className="nowrap">Invoice</th><th>Customer</th><th className="num">Sale</th><th className="num">Labor</th><th className="num">Tax</th><th className="num">Collected</th><th className="num">Cost</th><th className="num">Profit</th><th className="num">%</th><th>Sales rep</th><th aria-label="Remove" /></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.inv.id}>
                  <td className="nowrap">
                    <button type="button" onClick={() => onOpenInvoice && onOpenInvoice(r.inv)} style={linkStyle}>{r.inv.number}</button>
                  </td>
                  <td>
                    {ticketCustomerName(r.inv, data.customers)}
                    {r.excludedFromProfit && <div><span className="flag-pill">{r.inv.status} — excluded from profit totals</span></div>}
                    {!r.excludedFromProfit && !r.countsHere && r.saleDay && (
                      <div className="muted small">Sale counted {fmtDate(r.saleDay)} — cash only here</div>
                    )}
                    {r.estimatedTax && <div className="muted small">QB import — tax estimated</div>}
                  </td>
                  <td className={r.countsHere || r.excludedFromProfit ? 'num' : 'num muted'}>${money(r.sale)}</td>
                  <td className={r.countsHere || r.excludedFromProfit ? 'num' : 'num muted'}>${money(r.labor)}</td>
                  <td className={r.countsHere || r.excludedFromProfit ? 'num' : 'num muted'}>${money(r.tax)}{r.estimatedTax ? ' (est.)' : ''}</td>
                  <td className="num">
                    ${money(r.collected)}
                    {r.creditApplied > 0 && <div className="muted small">+ ${money(r.creditApplied)} credit applied (not counted)</div>}
                  </td>
                  <td className="num"><CostInput value={r.cost} onSave={(cost) => saveCost(r.inv, cost)} /></td>
                  <td className={r.countsHere || r.excludedFromProfit ? 'num' : 'num muted'}>{r.profit == null ? '—' : `$${money(r.profit)}`}</td>
                  <td className={r.countsHere || r.excludedFromProfit ? 'num' : 'num muted'}>{r.pct == null ? '—' : `${(r.pct * 100).toFixed(1)}%`}</td>
                  <td>{salespersonNamesOf(r.inv, data.profiles)}</td>
                  <td>{r.added && <button type="button" className="btn secondary small" onClick={() => removeAdded(r.inv.id)} aria-label={`Remove ${r.inv.number} from this sheet`}>×</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="row" style={{ marginTop: 12 }}>
        <input
          type="text"
          value={addText}
          onChange={(e) => { setAddText(e.target.value); setAddMsg('') }}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addInvoice() } }}
          placeholder="Add an invoice by number, e.g. 1009"
          aria-label="Add an invoice by number"
          style={{ minWidth: 260 }}
        />
        <button type="button" className="btn secondary" onClick={addInvoice}>Add invoice</button>
        {addMsg && <span className="muted small">{addMsg}</span>}
      </div>
    </CollapsibleCard>
    <CollapsibleCard id="endofday-sold" userId={userId} title={<>Sold today — {fmtDate(date)}</>} label="Sold today">
      <p className="muted small">Invoices whose sale counts on this date — billed that day, or first paid that day if never billed. What was sold, separate from what was collected above. No typing here; it just adds up.</p>
      {sold.count === 0 ? (
        <p className="muted">No sales counted on {fmtDate(date)} yet.</p>
      ) : isAdmin ? (
        <>
          <div className="stat-strip">
            <div className="stat"><span className="num">{sold.count}</span><span className="label">Invoices sold</span></div>
            <div className="stat"><span className="num">${money(sold.totalSold)}</span><span className="label">Total sold</span></div>
            <div className="stat"><span className="num">{sold.totalCost == null ? '—' : `$${money(sold.totalCost)}`}</span><span className="label">Total cost</span></div>
            <div className="stat"><span className="num">{sold.profit == null ? '—' : `$${money(sold.profit)}`}</span><span className="label">Profit</span></div>
            <div className="stat"><span className="num">{sold.pct == null ? '—' : `${(sold.pct * 100).toFixed(1)}%`}</span><span className="label">Margin %</span></div>
          </div>
          <p className="muted small">Cost entered on {sold.costedCount} of {sold.count} sold.</p>
        </>
      ) : (
        <p>{sold.count} invoice{sold.count === 1 ? '' : 's'} sold on {fmtDate(date)}.</p>
      )}
    </CollapsibleCard>
    <CollapsibleCard id="endofday-past-days" userId={userId} title="Past days" label="Past days">
      <p className="muted small">Every day with anything collected or sold — pick a date on the calendar or in the list below to load that day&apos;s sheet above. Good for checking historically whether a day like New Year&apos;s Eve was worth being open.</p>
      <div style={{ maxWidth: 420 }}>
        <div className="row-between" style={{ marginBottom: 4 }}>
          <button type="button" className="btn secondary small" onClick={() => calStep(-1)} aria-label="Previous month">‹</button>
          <strong>{monthLabel}</strong>
          <span>
            <button type="button" className="btn secondary small" onClick={calToday} style={{ marginRight: 6 }}>Today</button>
            <button type="button" className="btn secondary small" onClick={() => calStep(1)} aria-label="Next month">›</button>
          </span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 2, textAlign: 'center' }}>
          {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => (
            <div key={i} style={{ fontSize: 11, color: 'var(--grey-700)', fontWeight: 700, padding: '4px 0' }}>{d}</div>
          ))}
          {calWeeks.flat().map((cell, i) => cell == null ? <div key={i} /> : (
            <button
              key={cell.date}
              type="button"
              onClick={() => changeDate(cell.date)}
              aria-label={`Load ${fmtDate(cell.date)}`}
              style={{
                border: 0,
                background: cell.date === date ? 'var(--orange)' : 'transparent',
                color: cell.date === date ? '#fff' : 'inherit',
                borderRadius: 8,
                width: 36, height: 38, margin: '0 auto', cursor: 'pointer',
                fontWeight: cell.isToday || cell.date === date ? 700 : 400,
                outline: cell.isToday && cell.date !== date ? '1.5px solid var(--orange)' : 'none',
                outlineOffset: 1, padding: 0,
                display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 1,
                fontSize: 14,
              }}
            >
              <span>{cell.day}</span>
              <span style={{ width: 4, height: 4, borderRadius: '50%', background: cell.active ? (cell.date === date ? '#fff' : 'var(--orange-dark)') : 'transparent' }} />
            </button>
          ))}
        </div>
        <p className="muted small" style={{ marginTop: 6 }}>Dots mark days with something collected or sold. Tap a day to load its sheet.</p>
      </div>
      {payLoading ? (
        <p className="muted">Loading payments…</p>
      ) : history.length === 0 ? (
        <p className="muted">No history yet — days show up here once something is collected or billed.</p>
      ) : (
        <div className="table-scroll">
          <table className="list">
            <thead><tr><th className="nowrap">Date</th><th className="num">Collected</th><th className="num">Sold</th>{isAdmin && <><th className="num">Cash</th><th className="num">Sold $</th><th className="num">Profit</th><th className="num">%</th></>}</tr></thead>
            <tbody>
              {history.map((d) => (
                <tr key={d.date}>
                  <td className="nowrap">
                    <button type="button" onClick={() => changeDate(d.date)} style={{ ...linkStyle, fontWeight: d.date === date ? 700 : 400 }}>{fmtDate(d.date)}</button>
                    {closedDates.has(d.date) && <span className="pill" style={{ marginLeft: 6 }}>Closed</span>}
                  </td>
                  <td className="num">{d.collectedCount} invoice{d.collectedCount === 1 ? '' : 's'}</td>
                  <td className="num">{d.soldCount} invoice{d.soldCount === 1 ? '' : 's'}</td>
                  {isAdmin && (
                    <>
                      <td className="num">${money(d.cash)}</td>
                      <td className="num">${money(d.totalSold)}</td>
                      <td className="num">{d.profit == null ? '—' : `$${money(d.profit)}`}</td>
                      <td className="num">{d.pct == null ? '—' : `${(d.pct * 100).toFixed(1)}%`}</td>
                    </>
                  )}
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
