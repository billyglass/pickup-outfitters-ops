import { useEffect, useMemo, useRef, useState } from 'react'
import { store, stableActionKey, clearActionKey } from '../lib/store.js'
import { fmtDate, money, roundCents, todayStr, displayInvoiceStatus } from '../lib/tickets.js'
import {
  openInvoicesForCustomer, autoAllocateOldestFirst, validateAllocations,
  creditAvailable, totalCreditAvailable, invoiceBalance, overpaymentCreditForCustomer,
} from '../lib/arExtras.js'
import { useCollapsed, CollapseButton } from './CollapsibleCard.jsx'

// Customer money (Phase 3 completion, Dec 21) — Admin-only section on
// the customer profile: the customer's full position (open balance +
// credit available), Receive payment (one check split across open
// invoices, remainder stays on account as a credit — the QuickBooks
// shape), and the credits list (apply to an invoice, refund back out,
// void, add a credit memo). Credit balances are aggregate dollars, so
// Sales never see this section; they still record counter payments on
// the invoice itself, and can apply credit from there. Credits load on
// demand when the profile opens — never in the app-wide load — and
// pre-migration (028) the section shows a not-ready note instead of
// breaking the profile.
const METHODS = ['Cash', 'Check', 'Card', 'Other']

export default function CustomerMoney({ customer, invoices, userId, onReload }) {
  const [credits, setCredits] = useState([])
  const [refunds, setRefunds] = useState([])
  const [loading, setLoading] = useState(true)
  const [notReady, setNotReady] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  // H-7: a ref closes the same-tick double-submit window the disabled
  // button cannot (state updates are async) — every money action here
  // runs through beginSubmit/endSubmit.
  const submittingRef = useRef(false)
  // Batch 3 idempotency keys, held across retries of the same payload.
  const receiveKeyRef = useRef(null)
  const applyKeyRef = useRef(null)
  const refundKeyRef = useRef(null)
  const beginSubmit = () => {
    if (submittingRef.current) return false
    submittingRef.current = true
    return true
  }
  const endSubmit = () => { submittingRef.current = false }
  const { collapsed, toggle } = useCollapsed(userId, 'profile-money')

  // Receive payment form
  const [showReceive, setShowReceive] = useState(false)
  const [recvAmount, setRecvAmount] = useState('')
  const [recvDate, setRecvDate] = useState(todayStr())
  const [recvMethod, setRecvMethod] = useState('Check')
  const [recvReference, setRecvReference] = useState('')
  const [recvNote, setRecvNote] = useState('')
  const [checked, setChecked] = useState({}) // invoiceId -> true
  const [allocInputs, setAllocInputs] = useState({}) // invoiceId -> string
  const [confirmOverAlloc, setConfirmOverAlloc] = useState(null) // validateAllocations result

  // Add credit memo form
  const [showAddCredit, setShowAddCredit] = useState(false)
  const [memoAmount, setMemoAmount] = useState('')
  const [memoReference, setMemoReference] = useState('')
  const [memoNote, setMemoNote] = useState('')

  // Apply credit form
  const [applyInvoiceId, setApplyInvoiceId] = useState('')
  const [applyAmount, setApplyAmount] = useState('')
  const [confirmApplyOverpay, setConfirmApplyOverpay] = useState(null) // { amount, over, number } or null

  // Refund form (one credit at a time)
  const [refundFor, setRefundFor] = useState(null)
  const [refundAmount, setRefundAmount] = useState('')
  const [refundDate, setRefundDate] = useState(todayStr())
  const [refundMethod, setRefundMethod] = useState('Check')
  const [refundReference, setRefundReference] = useState('')
  const [refundNote, setRefundNote] = useState('')
  const [voidConfirmId, setVoidConfirmId] = useState(null)

  const openInvoices = useMemo(
    () => openInvoicesForCustomer(invoices, customer.id),
    [invoices, customer.id]
  )
  const openBalance = roundCents(openInvoices.reduce((s, inv) => s + invoiceBalance(inv), 0))
  const creditTotal = totalCreditAvailable(credits)
  // C-11: overpayments sitting on Paid invoices are customer money too —
  // the position nets them so the profile agrees with the statement.
  const overpaymentCredit = overpaymentCreditForCustomer(invoices, customer.id)
  const netDue = roundCents(openBalance - creditTotal - overpaymentCredit)

  async function load() {
    setLoading(true)
    try {
      const [cs, rs] = await Promise.all([
        store.listCustomerCredits(customer.id),
        store.listCreditRefunds(customer.id),
      ])
      setCredits(cs)
      setRefunds(rs)
      setNotReady(false)
    } catch (err) {
      if (err.notReady) setNotReady(true)
      else setError(err.message || 'Could not load customer credits.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [customer.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // --- Receive payment ---------------------------------------------------
  const recvTotal = roundCents(Number(recvAmount) || 0)
  const allocations = openInvoices
    .filter((inv) => checked[inv.id])
    .map((inv) => ({ invoice_id: inv.id, amount: roundCents(Number(allocInputs[inv.id]) || 0) }))
  const allocatedTotal = roundCents(allocations.reduce((s, a) => s + a.amount, 0))
  const remaining = roundCents(recvTotal - allocatedTotal)

  function openReceive() {
    setShowReceive(true)
    setError('')
    setNotice('')
    setConfirmOverAlloc(null)
    // Allocation inputs default to each invoice's balance (unchecked —
    // checking a box is what puts the invoice into the split).
    const inputs = {}
    for (const inv of openInvoices) inputs[inv.id] = invoiceBalance(inv).toFixed(2)
    setAllocInputs(inputs)
    setChecked({})
  }

  function applyOldestFirst() {
    const { allocations: auto } = autoAllocateOldestFirst(openInvoices, recvTotal)
    const nextChecked = {}
    const nextInputs = { ...allocInputs }
    for (const a of auto) {
      nextChecked[a.invoice_id] = true
      nextInputs[a.invoice_id] = a.amount.toFixed(2)
    }
    setChecked(nextChecked)
    setAllocInputs(nextInputs)
    setConfirmOverAlloc(null)
  }

  async function saveReceive() {
    setError('')
    const check = validateAllocations(openInvoices, allocations, recvTotal)
    if (!check.ok) { setError(check.errors[0]); return }
    // Allocating more than one invoice's balance overpays that invoice —
    // allowed (credit balances are real), but warn with the numbers and
    // ask once, same as the per-invoice overpay guard.
    if (check.overAllocated.length && !confirmOverAlloc) {
      setConfirmOverAlloc(check)
      return
    }
    if (!beginSubmit()) return
    setBusy(true)
    try {
      const result = await store.receiveCustomerPayment(customer.id, {
        amount: recvTotal,
        payment_date: recvDate || todayStr(),
        method: recvMethod,
        reference: recvReference,
        note: recvNote,
        // The over-allocation confirm above is the explicit overpay
        // confirm the store now requires (H-1).
        allow_overpay: !!confirmOverAlloc,
      }, allocations, userId, {
        idempotencyKey: stableActionKey(receiveKeyRef, JSON.stringify({
          customerId: customer.id, recvTotal, recvDate, recvMethod,
          recvReference, recvNote, allocations, over: !!confirmOverAlloc,
        })),
      })
      clearActionKey(receiveKeyRef)
      const parts = []
      if (result.payments.length) {
        parts.push(`$${money(allocatedTotal)} applied to ${result.payments.length} invoice${result.payments.length === 1 ? '' : 's'}`)
      }
      if (result.credit) parts.push(`$${money(result.remainder)} left on account as credit`)
      setNotice(`Payment received — ${parts.join('; ')}.`)
      setShowReceive(false)
      setRecvAmount('')
      setRecvReference('')
      setRecvNote('')
      setChecked({})
      setConfirmOverAlloc(null)
      await load()
      if (onReload) await onReload()
    } catch (err) {
      setError(err.message || 'Could not receive the payment.')
    } finally {
      setBusy(false)
      endSubmit()
    }
  }

  // --- Credits -------------------------------------------------------------
  async function addMemo() {
    setError('')
    const amount = roundCents(Number(memoAmount) || 0)
    if (!(amount > 0)) { setError('Enter a credit amount greater than $0.'); return }
    if (!beginSubmit()) return
    setBusy(true)
    try {
      await store.addCreditMemo(customer.id, { amount, reference: memoReference, note: memoNote }, userId)
      setNotice(`Credit memo of $${money(amount)} added.`)
      setShowAddCredit(false)
      setMemoAmount('')
      setMemoReference('')
      setMemoNote('')
      await load()
    } catch (err) {
      setError(err.message || 'Could not add the credit.')
    } finally {
      setBusy(false)
      endSubmit()
    }
  }

  function pickApplyInvoice(invoiceId) {
    setApplyInvoiceId(invoiceId)
    setConfirmApplyOverpay(null)
    const inv = openInvoices.find((i) => i.id === invoiceId)
    // Default = min(available, balance) (H-1) so credit never traps
    // on a small invoice by default.
    if (inv) setApplyAmount(Math.min(creditTotal, invoiceBalance(inv)).toFixed(2))
  }

  async function applyCreditNow(confirmedOverpay = false) {
    setError('')
    const amount = roundCents(Number(applyAmount) || 0)
    if (!applyInvoiceId) { setError('Pick an invoice to apply the credit to.'); return }
    if (!(amount > 0)) { setError('Enter a credit amount greater than $0.'); return }
    if (amount > creditTotal) { setError('That is more credit than the customer has available.'); return }
    const inv = openInvoices.find((i) => i.id === applyInvoiceId)
    if (inv && amount > invoiceBalance(inv) && !confirmedOverpay) {
      setConfirmApplyOverpay({ amount, over: roundCents(amount - invoiceBalance(inv)), number: inv.number })
      return
    }
    if (!beginSubmit()) return
    setBusy(true)
    try {
      const result = await store.applyCredit(applyInvoiceId, amount, userId, {
        allowOverpay: confirmedOverpay,
        idempotencyKey: stableActionKey(applyKeyRef, JSON.stringify({ applyInvoiceId, amount, confirmedOverpay })),
      })
      clearActionKey(applyKeyRef)
      setNotice(
        `$${money(amount)} credit applied to ${result.invoice?.number || 'the invoice'}.` +
        (result.creditIdMissing ? ' (The credit link attaches once the update finishes deploying; until then, deleting this payment will not auto-restore the credit.)' : '')
      )
      setApplyInvoiceId('')
      setApplyAmount('')
      setConfirmApplyOverpay(null)
      await load()
      if (onReload) await onReload()
    } catch (err) {
      setError(err.message || 'Could not apply the credit.')
    } finally {
      setBusy(false)
      endSubmit()
    }
  }

  function openRefund(credit) {
    setRefundFor(credit.id)
    setRefundAmount(creditAvailable(credit).toFixed(2))
    setRefundDate(todayStr())
    setRefundReference('')
    setRefundNote('')
    setError('')
  }

  async function saveRefund(credit) {
    setError('')
    const amount = roundCents(Number(refundAmount) || 0)
    if (!(amount > 0)) { setError('Enter a refund amount greater than $0.'); return }
    if (amount > creditAvailable(credit)) { setError('That refund is more than the credit still available.'); return }
    if (!beginSubmit()) return
    setBusy(true)
    try {
      await store.refundCredit(credit.id, {
        amount,
        refund_date: refundDate || todayStr(),
        method: refundMethod,
        reference: refundReference,
        note: refundNote,
      }, userId, {
        idempotencyKey: stableActionKey(refundKeyRef, JSON.stringify({
          creditId: credit.id, amount, refundDate, refundMethod, refundReference, refundNote,
        })),
      })
      clearActionKey(refundKeyRef)
      setNotice(`$${money(amount)} refunded to the customer.`)
      setRefundFor(null)
      await load()
    } catch (err) {
      setError(err.message || 'Could not record the refund.')
    } finally {
      setBusy(false)
      endSubmit()
    }
  }

  async function voidNow(credit) {
    setError('')
    if (!beginSubmit()) return
    setBusy(true)
    try {
      await store.voidCredit(credit.id)
      setNotice('Credit voided.')
      setVoidConfirmId(null)
      await load()
    } catch (err) {
      setError(err.message || 'Could not void the credit.')
    } finally {
      setBusy(false)
      endSubmit()
    }
  }

  const sourceLabel = (c) => (c.source === 'credit_memo' ? 'Credit memo' : 'Unapplied payment')
  const creditStatus = (c) => (c.voided ? 'Void' : creditAvailable(c) > 0 ? 'Available' : 'Used up')

  return (
    <div className="ticket-section">
      <h3 style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span>Money — open balance &amp; credits</span>
        <CollapseButton collapsed={collapsed} onToggle={toggle} label="Customer money" />
      </h3>
      <div className="collapse-body" style={collapsed ? { display: 'none' } : undefined}>
        <p style={{ marginTop: 0 }}>
          <strong>Open balance:</strong> ${money(openBalance)} ({openInvoices.length} open invoice{openInvoices.length === 1 ? '' : 's'})
          {' · '}<strong>Credit available:</strong> ${money(creditTotal)}
          {overpaymentCredit > 0 && (
            <>{' · '}<strong>Overpayment credit:</strong> ${money(overpaymentCredit)} <span className="muted">(overpaid on a settled invoice)</span></>
          )}
          {(creditTotal > 0 || overpaymentCredit > 0) && (
            <><br /><strong>Net due:</strong> ${money(netDue)}{netDue < 0 ? ' (credit owed to customer)' : ''}</>
          )}
        </p>
        {error && <div className="error">{error}</div>}
        {notice && <div className="success">{notice}</div>}
        {loading ? (
          <p className="muted">Loading credits…</p>
        ) : notReady ? (
          <p className="muted">Customer credits aren&apos;t ready yet — the update is still deploying. Payments on individual invoices work as usual.</p>
        ) : (
          <>
            <div className="row" style={{ marginTop: 4 }}>
              {!showReceive && <button className="btn" type="button" onClick={openReceive}>Receive payment</button>}
              {!showAddCredit && <button className="btn secondary" type="button" onClick={() => { setShowAddCredit(true); setError('') }}>Add credit</button>}
            </div>

            {showReceive && (
              <div style={{ marginTop: 12 }}>
                <p className="muted small" style={{ marginTop: 0 }}>
                  One payment, split across this customer&apos;s open invoices. Whatever is left over stays on account as a credit.
                </p>
                <div className="form-grid">
                  <div>
                    <label>Amount received *</label>
                    <input type="number" min="0" step="0.01" placeholder="0.00" value={recvAmount}
                      onChange={(e) => { setRecvAmount(e.target.value); setConfirmOverAlloc(null) }} />
                  </div>
                  <div>
                    <label>Date</label>
                    <input type="date" value={recvDate} onChange={(e) => setRecvDate(e.target.value)} />
                  </div>
                  <div>
                    <label>Method</label>
                    <select value={recvMethod} onChange={(e) => setRecvMethod(e.target.value)}>
                      {METHODS.map((m) => <option key={m}>{m}</option>)}
                    </select>
                  </div>
                  <div>
                    <label>Reference (check number, optional)</label>
                    <input value={recvReference} autoComplete="off" placeholder="e.g. check 1234"
                      onChange={(e) => setRecvReference(e.target.value)} />
                  </div>
                  <div>
                    <label>Note (optional)</label>
                    <input value={recvNote} autoComplete="off" onChange={(e) => setRecvNote(e.target.value)} />
                  </div>
                </div>
                {openInvoices.length === 0 ? (
                  <p className="muted">No open invoices — the whole payment will stay on account as a credit.</p>
                ) : (
                  <>
                    <div className="row" style={{ marginTop: 12 }}>
                      <button className="btn secondary small" type="button" disabled={!(recvTotal > 0)} onClick={applyOldestFirst}>Apply oldest first</button>
                      <span className="muted small">or check invoices and set the amounts yourself</span>
                    </div>
                    <div className="table-scroll">
                      <table className="list">
                        <thead><tr><th></th><th>Invoice</th><th className="nowrap">Due</th><th>Status</th><th className="num">Balance</th><th className="num">Apply</th></tr></thead>
                        <tbody>
                          {openInvoices.map((inv) => (
                            <tr key={inv.id}>
                              <td>
                                <input type="checkbox" style={{ width: 'auto' }} checked={!!checked[inv.id]}
                                  onChange={(e) => { setChecked({ ...checked, [inv.id]: e.target.checked }); setConfirmOverAlloc(null) }}
                                  aria-label={`Apply payment to ${inv.number}`} />
                              </td>
                              <td className="nowrap"><strong>{inv.number}</strong></td>
                              <td className="nowrap">{fmtDate(inv.due_date)}</td>
                              <td className="nowrap">{displayInvoiceStatus(inv.status)}</td>
                              <td className="num">${money(invoiceBalance(inv))}</td>
                              <td className="num">
                                <input type="number" min="0" step="0.01" style={{ width: 110, textAlign: 'right' }}
                                  value={allocInputs[inv.id] ?? ''} disabled={!checked[inv.id]}
                                  onChange={(e) => { setAllocInputs({ ...allocInputs, [inv.id]: e.target.value }); setConfirmOverAlloc(null) }}
                                  aria-label={`Amount to apply to ${inv.number}`} />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
                <p style={{ marginBottom: 0 }}>
                  Payment <strong>${money(recvTotal)}</strong> · Allocated <strong>${money(allocatedTotal)}</strong> ·{' '}
                  {remaining >= 0
                    ? <>Remaining <strong>${money(remaining)}</strong>{remaining > 0 ? ' — stays on account as credit' : ''}</>
                    : <span style={{ color: 'var(--red)', fontWeight: 700 }}>${money(-remaining)} more allocated than the payment</span>}
                </p>
                {confirmOverAlloc && (
                  <div className="warn" style={{ marginTop: 12 }}>
                    {confirmOverAlloc.overAllocated.map((o) => (
                      <div key={o.invoice_id}>
                        {o.number} gets ${money(o.over)} more than its balance of ${money(o.balance)} — it will show as overpaid.
                      </div>
                    ))}
                    <div style={{ marginTop: 8 }}>
                      <button className="btn small" type="button" disabled={busy} onClick={saveReceive}>{busy ? 'Saving…' : 'Save anyway'}</button>{' '}
                      <button className="btn secondary small" type="button" onClick={() => setConfirmOverAlloc(null)}>Cancel</button>
                    </div>
                  </div>
                )}
                <div className="row" style={{ marginTop: 12 }}>
                  {!confirmOverAlloc && (
                    <button className="btn" type="button" disabled={busy || !(recvTotal > 0) || remaining < 0} onClick={saveReceive}>
                      {busy ? 'Saving…' : 'Save payment'}
                    </button>
                  )}
                  <button className="btn secondary" type="button" disabled={busy} onClick={() => setShowReceive(false)}>Cancel</button>
                </div>
              </div>
            )}

            {showAddCredit && (
              <div style={{ marginTop: 12 }}>
                <p className="muted small" style={{ marginTop: 0 }}>Credit memo — money the shop owes this customer, entered by hand.</p>
                <div className="form-grid">
                  <div>
                    <label>Amount *</label>
                    <input type="number" min="0" step="0.01" placeholder="0.00" value={memoAmount} onChange={(e) => setMemoAmount(e.target.value)} />
                  </div>
                  <div>
                    <label>Reference (optional)</label>
                    <input value={memoReference} autoComplete="off" placeholder="e.g. returned part" onChange={(e) => setMemoReference(e.target.value)} />
                  </div>
                  <div>
                    <label>Note (optional)</label>
                    <input value={memoNote} autoComplete="off" onChange={(e) => setMemoNote(e.target.value)} />
                  </div>
                </div>
                <div className="row" style={{ marginTop: 12 }}>
                  <button className="btn" type="button" disabled={busy || !(Number(memoAmount) > 0)} onClick={addMemo}>{busy ? 'Saving…' : 'Add credit'}</button>
                  <button className="btn secondary" type="button" disabled={busy} onClick={() => setShowAddCredit(false)}>Cancel</button>
                </div>
              </div>
            )}

            <h4 style={{ marginBottom: 4 }}>Credits ({credits.length})</h4>
            {credits.length === 0 ? (
              <p className="muted">No credits on this account.</p>
            ) : (
              credits.map((c) => {
                const available = creditAvailable(c)
                const canVoid = !c.voided && roundCents(Number(c.amount_used) || 0) === 0 && roundCents(Number(c.refunded_amount) || 0) === 0
                const creditRefunds = refunds.filter((r) => r.credit_id === c.id)
                return (
                  <div key={c.id} className="zebra-row" style={{ borderTop: '1px solid #eee', padding: '10px 0' }}>
                    <div className="row-between">
                      <span>
                        <strong>{fmtDate(c.created_at)}</strong> · {sourceLabel(c)}
                        {c.reference ? ` · #${c.reference}` : ''}{c.note ? ` · ${c.note}` : ''}
                        <span className="pill" style={{ marginLeft: 8 }}>{creditStatus(c)}</span>
                      </span>
                      <span>
                        {available > 0 && refundFor !== c.id && (
                          <button className="btn secondary small" type="button" onClick={() => openRefund(c)}>Refund…</button>
                        )}{' '}
                        {canVoid && (voidConfirmId === c.id ? (
                          <span>
                            Void this credit?{' '}
                            <button className="btn danger small" type="button" disabled={busy} onClick={() => voidNow(c)}>Yes, void</button>{' '}
                            <button className="btn secondary small" type="button" onClick={() => setVoidConfirmId(null)}>Cancel</button>
                          </span>
                        ) : (
                          <button className="btn secondary small" type="button" onClick={() => setVoidConfirmId(c.id)}>Void</button>
                        ))}
                      </span>
                    </div>
                    <div className="muted small">
                      Amount ${money(c.amount)} · Used ${money(c.amount_used)} · Refunded ${money(c.refunded_amount)} ·{' '}
                      <strong>Available ${money(available)}</strong>
                    </div>
                    {creditRefunds.map((r) => (
                      <div key={r.id} className="muted small">
                        Refunded {fmtDate(r.refund_date)} · ${money(r.amount)} · {r.method || '—'}{r.reference ? ` · #${r.reference}` : ''}{r.note ? ` · ${r.note}` : ''}
                      </div>
                    ))}
                    {refundFor === c.id && (
                      <div style={{ marginTop: 10 }}>
                        <div className="form-grid">
                          <div>
                            <label>Refund amount *</label>
                            <input type="number" min="0" step="0.01" value={refundAmount} onChange={(e) => setRefundAmount(e.target.value)} />
                          </div>
                          <div>
                            <label>Date</label>
                            <input type="date" value={refundDate} onChange={(e) => setRefundDate(e.target.value)} />
                          </div>
                          <div>
                            <label>Method</label>
                            <select value={refundMethod} onChange={(e) => setRefundMethod(e.target.value)}>
                              {METHODS.map((m) => <option key={m}>{m}</option>)}
                            </select>
                          </div>
                          <div>
                            <label>Reference (check number, optional)</label>
                            <input value={refundReference} autoComplete="off" placeholder="e.g. check 1234" onChange={(e) => setRefundReference(e.target.value)} />
                          </div>
                          <div>
                            <label>Note (optional)</label>
                            <input value={refundNote} autoComplete="off" onChange={(e) => setRefundNote(e.target.value)} />
                          </div>
                        </div>
                        <div className="row" style={{ marginTop: 10 }}>
                          <button className="btn" type="button" disabled={busy || !(Number(refundAmount) > 0)} onClick={() => saveRefund(c)}>{busy ? 'Saving…' : 'Record refund'}</button>
                          <button className="btn secondary" type="button" disabled={busy} onClick={() => setRefundFor(null)}>Cancel</button>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })
            )}

            {creditTotal > 0 && openInvoices.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <h4 style={{ marginBottom: 4 }}>Apply credit to an invoice</h4>
                <p className="muted small" style={{ marginTop: 0 }}>
                  ${money(creditTotal)} available — oldest credit is used first.
                </p>
                <div className="row filters">
                  <select value={applyInvoiceId} onChange={(e) => pickApplyInvoice(e.target.value)} aria-label="Invoice to apply credit to">
                    <option value="">Pick an open invoice…</option>
                    {openInvoices.map((inv) => (
                      <option key={inv.id} value={inv.id}>{inv.number} — balance ${money(invoiceBalance(inv))}</option>
                    ))}
                  </select>
                  <input type="number" min="0" step="0.01" placeholder="0.00" style={{ width: 130 }}
                    value={applyAmount} onChange={(e) => { setApplyAmount(e.target.value); setConfirmApplyOverpay(null) }} aria-label="Credit amount to apply" />
                  {!confirmApplyOverpay && (
                    <button className="btn" type="button" disabled={busy || !applyInvoiceId || !(Number(applyAmount) > 0)} onClick={() => applyCreditNow()}>
                      {busy ? 'Applying…' : 'Apply credit'}
                    </button>
                  )}
                </div>
                {confirmApplyOverpay && (
                  <div className="warn" style={{ marginTop: 12 }}>
                    This applies ${money(confirmApplyOverpay.over)} more credit than the balance due on {confirmApplyOverpay.number} —
                    the extra stays trapped on that invoice as an overpayment.{' '}
                    <button className="btn small" type="button" disabled={busy} onClick={() => applyCreditNow(true)}>{busy ? 'Applying…' : 'Apply it anyway'}</button>{' '}
                    <button className="btn secondary small" type="button" onClick={() => setConfirmApplyOverpay(null)}>Cancel</button>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
