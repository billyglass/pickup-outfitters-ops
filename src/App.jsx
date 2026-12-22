import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { supabase, supabaseConfigured } from './lib/supabase.js'
import { getSession, getProfile, signOut, enrollMfa, verifyMfaEnroll, listMfaFactors, updatePassword, isInviteOrRecoveryCallback, clearAuthHash } from './lib/auth.js'
import { store, globalSearch, stableActionKey, clearActionKey } from './lib/store.js'
import { customerTypeOf, ticketCustomerName, fmtDate, invoiceFromProduct, salespersonNamesOf, hasNewChatMessages, money, displayInvoiceStatus, canCompleteAndBill, invoiceBillingDates, todayStr as shopTodayStr, shopDayStr, ticketDateStr } from './lib/tickets.js'
import { normalizeVin } from './lib/csv.js'
import { formatPhone } from './lib/phones.js'
import { peopleRows, peopleMatchesFilter, companyMatchesFilter, primaryContact, openInvoicesSummary, sortCompaniesAlpha, sortPeopleAlpha, readCustomersViewMap, writeCustomersViewMap, getCustomersView, withCustomersView } from './lib/crm.js'
import { readDarkModeMap, writeDarkModeMap, getDarkMode, withDarkMode } from './lib/darkMode.js'
import Login, { SetPassword } from './components/Login.jsx'
import CustomerForm from './components/CustomerForm.jsx'
import CustomerNotes from './components/CustomerNotes.jsx'
import CustomerPhotos from './components/CustomerPhotos.jsx'
import CustomerMoney from './components/CustomerMoney.jsx'
import CustomerStatement from './components/CustomerStatement.jsx'
import VehicleForm from './components/VehicleForm.jsx'
import ImportCustomers from './components/ImportCustomers.jsx'
import ImportOpenBalances from './components/ImportOpenBalances.jsx'
import Quotes from './components/Quotes.jsx'
import Invoices from './components/Invoices.jsx'
import Products from './components/Products.jsx'
import ComboBox from './components/ComboBox.jsx'
import AdminMetrics from './components/AdminMetrics.jsx'
import SalesDashboard from './components/SalesDashboard.jsx'
import ShopChat from './components/ShopChat.jsx'
import Payments from './components/Payments.jsx'
import AccountsReceivable from './components/AccountsReceivable.jsx'
import AccountsPayable from './components/AccountsPayable.jsx'
import Reports from './components/Reports.jsx'
import EndOfDay from './components/EndOfDay.jsx'
import CollapsibleCard, { useCollapsed, CollapseButton } from './components/CollapsibleCard.jsx'

// Search returns every match (H-25 — no silent 20-row truncation);
// rendering is capped per group with an honest "showing X of Y" so a
// fleet customer with hundreds of tickets stays usable.
const SEARCH_RENDER_CAP = 100

const TABS = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'customers', label: 'Customers' },
  { id: 'vehicles', label: 'Vehicles' },
  { id: 'quotes', label: 'Quotes' },
  { id: 'invoices', label: 'Invoices' },
  { id: 'products', label: 'Products & services' },
  { id: 'ar', label: 'Receivables', phase: 'Phase 3', admin: true },
  { id: 'payments', label: 'Payments', admin: true },
  // End of day (Nov 25): NO admin flag on purpose — whoever is closing
  // that day fills it out, and the day's rows (including per-row profit)
  // are visible to them. Only the totals strip, the cash line, and the
  // sold square's money are Admin-only, gated inside the component.
  { id: 'endofday', label: 'End of day' },
  { id: 'ap', label: 'Payables', phase: 'Phase 3', admin: true },
  { id: 'reports', label: 'Reports', phase: 'Phase 4', admin: true },
  { id: 'import', label: 'Import', admin: true },
  { id: 'settings', label: 'Settings', admin: true },
]

export default function App() {
  const [user, setUser] = useState(null)
  const [profile, setProfile] = useState(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [tab, setTab] = useState('dashboard')
  const [data, setData] = useState({ customers: [], contacts: [], addresses: [], vehicles: [], quotes: [], invoices: [], quoteLines: [], invoiceLines: [], products: [], profiles: [], settings: null })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [customerFilter, setCustomerFilter] = useState('')
  const [customerTypeFilter, setCustomerTypeFilter] = useState('') // '' = All, 'Retail', 'Fleet'
  // Customers page CRM (Nov 27): Companies | People view, remembered per
  // user. peopleFilter is the People search box (separate from the
  // Companies filter, so switching views keeps each filter).
  const [customersView, setCustomersView] = useState('companies') // 'companies' | 'people'
  const [peopleFilter, setPeopleFilter] = useState('')
  // Alphabetical sort (Nov 27): both views sort A–Z by default; clicking
  // the Company / Name header flips to Z–A. The People view can also
  // sort by Company — clicking a different header sorts that column
  // A–Z first, clicking the same header flips its direction.
  const [companySortDir, setCompanySortDir] = useState('asc') // 'asc' | 'desc'
  const [peopleSortDir, setPeopleSortDir] = useState('asc') // 'asc' | 'desc'
  const [peopleSortKey, setPeopleSortKey] = useState('name') // 'name' | 'company'
  // Contact to spotlight in the profile's Contacts list — set only when
  // opening a company from the People view, so Bill lands on the right
  // person. Cleared by openCustomerProfile whenever a profile is opened
  // without a contact.
  const [highlightContactId, setHighlightContactId] = useState(null)
  const [vehicleFilter, setVehicleFilter] = useState('')
  const [selectedCustomerId, setSelectedCustomerId] = useState(null)
  // Customer statement print view (Dec 21, Admin-only): holds the
  // customer id whose statement is open; Close returns to the profile.
  const [statementCustomerId, setStatementCustomerId] = useState(null)
  // Customer profile: each history section (Invoices / Vehicles / Quotes)
  // shows the most recent 5, expanding to the full list independently.
  const [showAllProfileInvoices, setShowAllProfileInvoices] = useState(false)
  const [showAllProfileVehicles, setShowAllProfileVehicles] = useState(false)
  const [showAllProfileQuotes, setShowAllProfileQuotes] = useState(false)
  // Profile history sections are also collapsible (Nov 27) — the hooks
  // live here, at the top of App, because these sections render inline,
  // not in their own component. (useCollapsed re-reads when the user id
  // arrives after sign-in, so the right person's state loads.)
  const { collapsed: collapsedProfileInvoices, toggle: toggleProfileInvoices } = useCollapsed(user?.id, 'profile-invoices')
  const { collapsed: collapsedProfileVehicles, toggle: toggleProfileVehicles } = useCollapsed(user?.id, 'profile-vehicles')
  const { collapsed: collapsedProfileQuotes, toggle: toggleProfileQuotes } = useCollapsed(user?.id, 'profile-quotes')
  const [editingCustomer, setEditingCustomer] = useState(undefined) // undefined = list, null = new, object = edit
  const [editingVehicle, setEditingVehicle] = useState(undefined)
  // Vehicles tab: expanded vehicle (full ticket history) + deep-link to open
  // a specific invoice/quote clicked from a vehicle row.
  const [expandedVehicleId, setExpandedVehicleId] = useState(null)
  const [openInvoiceId, setOpenInvoiceId] = useState(null)
  const [openQuoteId, setOpenQuoteId] = useState(null)
  // How a deep-linked ticket opens: 'view' (the print version — the
  // default) or 'edit' (the form). Plus the tab we came from, so closing
  // the print view takes us back there instead of dumping us on the list.
  const [openMode, setOpenMode] = useState('view')
  const [returnTab, setReturnTab] = useState(null)
  // Bumped by the dashboard "+ New invoice" button; Invoices opens a blank
  // new-invoice form whenever this changes.
  const [newInvoiceSignal, setNewInvoiceSignal] = useState(0)
  // Added from the Products catalog: a new Draft invoice prefilled with
  // one line from the product/service. Consumed by the Invoices tab.
  const [productInvoicePrefill, setProductInvoicePrefill] = useState(null)
  const [preselectedCustomerId, setPreselectedCustomerId] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState(null)
  const [searching, setSearching] = useState(false)
  const [searchFilters, setSearchFilters] = useState({ type: '', status: '', customerId: '', customerType: '', salespersonId: '', from: '', to: '' })
  const [mfaQr, setMfaQr] = useState('')
  const [mfaFactorId, setMfaFactorId] = useState('')
  const [mfaCode, setMfaCode] = useState('')
  const [mfaMsg, setMfaMsg] = useState('')
  // Invite / password-reset callback: user has a session from the link but
  // no password yet — show Set-password instead of the Dashboard.
  const [passwordSetup, setPasswordSetup] = useState(false)
  // Settings > Change password
  const [pwNew, setPwNew] = useState('')
  const [pwConfirm, setPwConfirm] = useState('')
  const [pwBusy, setPwBusy] = useState(false)
  const [pwMsg, setPwMsg] = useState('')
  const [pwError, setPwError] = useState('')

  const isAdmin = profile?.role === 'admin'

  async function loadData() {
    setLoading(true)
    setError('')
    try {
      const d = await store.load()
      setData(d)
      // Returned so a caller can use the fresh data immediately — the
      // state update above only lands on the next render, so a handler
      // that reloads and then acts on the data (the search re-run after
      // billing) would otherwise read the stale closure copy.
      return d
    } catch (err) {
      setError(err.message || 'Failed to load data.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    async function init() {
      if (!supabaseConfigured) {
        setAuthChecked(true)
        return
      }
      const session = await getSession()
      if (session?.user) {
        // Invite / reset link landed here: session exists, but the user
        // has no password yet — show Set-password, not the Dashboard.
        // (Supabase parses the #access_token=...&type=invite|recovery
        // hash into the session on load; see lib/supabase.js.)
        if (isInviteOrRecoveryCallback()) {
          setUser(session.user)
          setPasswordSetup(true)
        } else {
          const p = await getProfile(session.user.id)
          if (p && p.active) {
            setUser(session.user)
            setProfile(p)
            // L-18: apply this user's prefs in the same render, not
            // one frame later via effect.
            setDarkMode(getDarkMode(readDarkModeMap(), session.user.id))
            setCustomersView(getCustomersView(readCustomersViewMap(), session.user.id))
          } else {
            // L-20: a live session with no (or a deactivated) profile
            // signs out instead of looping on refresh.
            await signOut()
          }
        }
      }
      setAuthChecked(true)
    }
    init()
    // A PASSWORD_RECOVERY event can also arrive after load (e.g. the
    // reset link was opened in this tab) — route it to Set-password too.
    if (!supabaseConfigured) return undefined
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'PASSWORD_RECOVERY') setPasswordSetup(true)
    })
    return () => subscription.unsubscribe()
  }, [])

  useEffect(() => {
    if (profile) loadData()
  }, [profile]) // eslint-disable-line react-hooks/exhaustive-deps

  // Shop chat new-message dot: poll the latest other-authored message
  // every 30 seconds so the Dashboard nav dot stays live even when the
  // dashboard tab is not open. Best-effort — a failed check just leaves
  // the dot off. No poll when nobody is signed in.
  const [latestOtherChatAt, setLatestOtherChatAt] = useState(null)
  useEffect(() => {
    if (!user?.id) { setLatestOtherChatAt(null); return undefined }
    let cancelled = false
    async function check() {
      const at = await store.latestOtherMessageAt(user.id)
      if (!cancelled) setLatestOtherChatAt(at)
    }
    check()
    const t = setInterval(check, 30000)
    return () => { cancelled = true; clearInterval(t) }
  }, [user?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Last-seen time for the dot: the current user's profiles row (sbLoad
  // carries chat_seen_at; pre-migration 023 the field is simply absent,
  // so the dot may show until the migration runs). Local mode keeps the
  // seen time in localStorage instead (profiles are empty there).
  const chatSeenAt = (data.profiles || []).find((p) => p.id === user?.id)?.chat_seen_at
    || (!supabaseConfigured && user?.id ? store.chatSeenAt(user.id) : null)
  const hasNewChat = hasNewChatMessages(latestOtherChatAt, chatSeenAt)

  // Mark-seen succeeded: update the local copy of my profiles row so
  // the dot clears without a full reload. (Local mode: the seen time
  // already lives in localStorage; this setData still re-renders so the
  // new value is picked up.)
  function handleChatSeen() {
    const now = new Date().toISOString()
    setData((d) => ({ ...d, profiles: (d.profiles || []).map((p) => (p.id === user?.id ? { ...p, chat_seen_at: now } : p)) }))
  }

  // Switching to another customer collapses all three history sections.
  // NOTE: this effect must live above the early returns below (Loading /
  // password setup / Login). A hook placed after an early return makes
  // React throw "Rendered more hooks than during the previous render"
  // (minified error #310) on the first render after sign-in, which
  // unmounts the whole app to a blank white page. That is what broke
  // sign-in on 2026-11-20.
  useEffect(() => {
    setShowAllProfileInvoices(false)
    setShowAllProfileVehicles(false)
    setShowAllProfileQuotes(false)
  }, [selectedCustomerId])

  // Customers page view (Companies | People) is remembered per user, so
  // someone who always works in People view stays there. Same per-user
  // localStorage map shape as the collapse state (see crm.js).
  useEffect(() => {
    setCustomersView(getCustomersView(readCustomersViewMap(), user?.id))
  }, [user?.id])

  function changeCustomersView(view) {
    setCustomersView(view)
    writeCustomersViewMap(withCustomersView(readCustomersViewMap(), user?.id, view))
  }

  // Dark mode (Dec 7): black background, white text — a toggle, not a
  // permanent change, and light stays the default. Remembered per user,
  // same localStorage map shape as the customers view above.
  const [darkMode, setDarkMode] = useState(false)
  useEffect(() => {
    setDarkMode(getDarkMode(readDarkModeMap(), user?.id))
  }, [user?.id])

  function toggleDarkMode() {
    const next = !darkMode
    setDarkMode(next)
    writeDarkModeMap(withDarkMode(readDarkModeMap(), user?.id, next))
  }

  function onAuthed(u, p) {
    setUser(u)
    setProfile(p)
    // L-18: this user's prefs apply immediately, no flash of the
    // previous user's dark mode / customers view.
    setDarkMode(getDarkMode(readDarkModeMap(), u?.id))
    setCustomersView(getCustomersView(readCustomersViewMap(), u?.id))
  }

  async function doSignOut() {
    if (supabaseConfigured) await signOut()
    // M-36: clear EVERYTHING the previous user loaded — on a shared
    // shop computer the next sign-in must not glimpse the last
    // person's data, search, or profile while the reload runs.
    setUser(null)
    setProfile(null)
    setTab('dashboard')
    setData({ customers: [], contacts: [], addresses: [], vehicles: [], quotes: [], invoices: [], quoteLines: [], invoiceLines: [], products: [], profiles: [], settings: null })
    setError('')
    setCustomerFilter('')
    setCustomerTypeFilter('')
    setPeopleFilter('')
    setVehicleFilter('')
    setSelectedCustomerId(null)
    setStatementCustomerId(null)
    setHighlightContactId(null)
    setEditingCustomer(undefined)
    setEditingVehicle(undefined)
    setExpandedVehicleId(null)
    setOpenInvoiceId(null)
    setOpenQuoteId(null)
    setReturnTab(null)
    setProductInvoicePrefill(null)
    setPreselectedCustomerId('')
    setSearchQuery('')
    setSearchResults(null)
    setSearchFilters({ type: '', status: '', customerId: '', customerType: '', salespersonId: '', from: '', to: '' })
    setSearchSuggestOpen(false)
    setDarkMode(false)
    setCustomersView('companies')
    setMfaQr('')
    setMfaCode('')
    setMfaMsg('')
    setPwNew('')
    setPwConfirm('')
    setPwMsg('')
    setPwError('')
  }

  // Opening a ticket from search, the dashboard, or a vehicle row:
  // View shows the print version first (the default); Edit opens the
  // form. The tab we came from is remembered so closing the print view
  // takes us back there. The return is only set for View opens — an Edit
  // open lands on the list when the form closes, as before.
  function openTicket(type, id, mode = 'view') {
    if (mode === 'view') setReturnTab(tab)
    setOpenMode(mode)
    if (type === 'quote') { setOpenQuoteId(id); setTab('quotes') }
    else { setOpenInvoiceId(id); setTab('invoices') }
  }
  // The print view closed: go back where the ticket was opened from, if
  // it was opened from somewhere else. Consumed once.
  function handleViewClosed() {
    if (returnTab) { const t = returnTab; setReturnTab(null); setTab(t) }
  }
  // The user left the view flow (e.g. Edit from the print view, or a nav
  // click) — the stored return is void, so a later View from the list
  // doesn't yank them back to an old tab.
  function clearReturnTab() {
    if (returnTab) setReturnTab(null)
  }

  const EMPTY_SEARCH_FILTERS = { type: '', status: '', customerId: '', customerType: '', salespersonId: '', from: '', to: '' }
  // A NEW search (header box, autocomplete pick) starts with clean
  // filters (bug hunt M-31: last search's filters silently hid tied
  // tickets, and the Retail/Fleet filter could remove the very
  // customer autocomplete just suggested). Only the search page's
  // own Apply-filters re-run keeps them.
  async function runSearchFor(q, { keepFilters = false } = {}) {
    const query = String(q || '').trim()
    if (!query) return
    const filters = keepFilters ? searchFilters : EMPTY_SEARCH_FILTERS
    if (!keepFilters) setSearchFilters(EMPTY_SEARCH_FILTERS)
    setSearchQuery(query)
    setSearching(true)
    setError('')
    setSearchSuggestOpen(false)
    setSearchHi(-1)
    setReturnTab(null)
    try {
      setSearchResults(await globalSearch(query, data, filters))
      setTab('search')
    } catch (err) {
      setError(err.message || 'Search failed.')
    } finally {
      setSearching(false)
    }
  }

  async function runSearch(e) {
    e?.preventDefault()
    await runSearchFor(searchQuery)
  }
  async function applySearchFilters() {
    await runSearchFor(searchQuery, { keepFilters: true })
  }

  // Complete & bill from a search result row (Nov 25): the same two
  // actions as the Invoices list, so Bill can search an invoice and
  // complete it without going to the Invoices tab first. A Draft issues
  // with no confirm; an already-Open (Issued / Partially Paid) invoice
  // bills with the exact same confirm wording and date math as
  // Invoices.jsx bill(). After billing, the data reloads and the search
  // re-runs against the fresh data (not the stale closure copy) so the
  // row shows its new status and the button goes away, then the billed
  // invoice's print view opens — closing it returns to the Search tab
  // via the returnTab mechanism, same as View.
  const [searchBillBusy, setSearchBillBusy] = useState('')
  const searchActionKeyRef = useRef(null) // batch 3 idempotency
  async function searchIssue(ticket) {
    setSearchBillBusy(ticket.id)
    try {
      const updated = await store.setTicketStatus('invoice', ticket, 'Billed', user?.id, undefined, {
        idempotencyKey: stableActionKey(searchActionKeyRef, JSON.stringify({ a: 'issue', id: ticket.id, v: ticket.version })),
      })
      clearActionKey(searchActionKeyRef)
      const fresh = await loadData()
      if (fresh) setSearchResults(await globalSearch(searchQuery, fresh, searchFilters))
      if (updated) openTicket('invoice', updated.id, 'view')
    } catch (err) { setError(err.message || 'Issue failed.') } finally { setSearchBillBusy('') }
  }
  async function searchBill(ticket) {
    const dates = invoiceBillingDates(ticket.payment_terms)
    const alreadyBilled = ticket.issue_date
      ? `This invoice was already billed on ${fmtDate(ticket.issue_date)}. Billing it again will move the billing date to today and the due date to ${dates.due_date ? fmtDate(dates.due_date) : 'none (COD)'}`
      : `The billing date becomes today (${fmtDate(shopToday)}) and the due date becomes ${dates.due_date ? fmtDate(dates.due_date) : 'none (COD)'}`
    const statusNote = ticket.status === 'Issued'
      ? 'The status becomes Billed.'
      : 'The status stays Partially Paid.'
    if (!window.confirm(`Bill invoice ${ticket.number} now? ${alreadyBilled}. ${statusNote}`)) return
    setSearchBillBusy(`bill-${ticket.id}`)
    try {
      const updated = await store.billInvoice(ticket, user?.id, {
        idempotencyKey: stableActionKey(searchActionKeyRef, JSON.stringify({ a: 'bill', id: ticket.id, v: ticket.version })),
      })
      clearActionKey(searchActionKeyRef)
      const fresh = await loadData()
      if (fresh) setSearchResults(await globalSearch(searchQuery, fresh, searchFilters))
      if (updated) openTicket('invoice', updated.id, 'view')
    } catch (err) { setError(err.message || 'Billing failed.') } finally { setSearchBillBusy('') }
  }

  // Dashboard search suggestions: customers matching what was typed,
  // starting-with first — click one to search that customer (their
  // quotes, invoices, and vehicles come up with them).
  const [searchSuggestOpen, setSearchSuggestOpen] = useState(false)
  // M-34: -1 = nothing highlighted. Enter searches what was TYPED;
  // a suggestion is picked only after arrowing to it (or clicking).
  // Highlight index == suggestions.length is the "all results" row.
  const [searchHi, setSearchHi] = useState(-1)
  const searchSuggestions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (q.length < 2) return []
    const scored = data.customers.map((c) => {
      const names = [c.company, ...(data.contacts || []).filter((ct) => ct.customer_id === c.id).map((ct) => ct.name || '')]
      const hay = names.map((n) => (n || '').toLowerCase())
      return { c, starts: hay.some((n) => n.startsWith(q)), contains: hay.some((n) => n.includes(q)) }
    }).filter((s) => s.contains)
    scored.sort((a, b) => (b.starts - a.starts) || a.c.company.localeCompare(b.c.company))
    return scored.map((s) => s.c).slice(0, 6)
  }, [searchQuery, data.customers, data.contacts])

  async function handleDeleteCustomer(id, company) {
    // The edit form already asks "Delete this customer and all of its
    // vehicles?" before calling this, so no second popup.
    try {
      await store.deleteCustomer(id)
      setEditingCustomer(undefined)
      openCustomerProfile(null)
      await loadData()
    } catch (err) {
      setError(err.message || 'Delete failed.')
    }
  }

  async function handleDeleteVehicle(id) {
    // The edit form already asks "Delete this vehicle?" before calling
    // this, so no second popup — one deliberate confirm is enough.
    try {
      await store.deleteVehicle(id)
      setEditingVehicle(undefined)
      await loadData()
    } catch (err) {
      setError(err.message || 'Delete failed.')
    }
  }

  if (!authChecked) return <div className="container"><p>Loading…</p></div>
  // Invite / reset callback: session exists, password not set yet.
  if (passwordSetup && user) {
    return (
      <SetPassword
        user={user}
        onDone={(u, p) => { setPasswordSetup(false); clearAuthHash(); onAuthed(u, p) }}
        onSignOut={async () => { setPasswordSetup(false); clearAuthHash(); await doSignOut() }}
      />
    )
  }
  if (!profile) {
    return (
      <div>
        {!supabaseConfigured && (
          <div className="banner">
            <strong>Local mode — Supabase not connected.</strong> Data saves only in this
            browser. Connect Supabase (see README.md) for the shared shop database.
          </div>
        )}
        <Login onAuthed={onAuthed} />
      </div>
    )
  }

  // Contacts grouped by company, for the Companies filter and the
  // Primary contact column.
  const contactsByCustomer = {}
  for (const ct of data.contacts) { (contactsByCustomer[ct.customer_id] ||= []).push(ct) }
  const customers = sortCompaniesAlpha(data.customers.filter((c) =>
    (!customerTypeFilter || customerTypeOf(c) === customerTypeFilter) &&
    (!customerFilter.trim() || companyMatchesFilter(c, contactsByCustomer[c.id] || [], customerFilter))
  ), companySortDir)
  // People view: one row per contact, A–Z. The type filter applies by
  // the person's company; the text filter is the People search box.
  // Toggle counts are type-filtered only (no text filter), so the toggle
  // says how many of each exist in the current Retail/Fleet scope.
  const companiesTypeFiltered = data.customers.filter((c) => !customerTypeFilter || customerTypeOf(c) === customerTypeFilter)
  const peopleTypeFiltered = peopleRows(data.customers, data.contacts).filter((r) => !customerTypeFilter || customerTypeOf(r.company) === customerTypeFilter)
  const people = sortPeopleAlpha(peopleTypeFiltered.filter((r) => !peopleFilter.trim() || peopleMatchesFilter(r, peopleFilter)), peopleSortDir, peopleSortKey)
  const vehicles = data.vehicles.filter((v) => {
    const q = vehicleFilter.trim().toLowerCase()
    if (!q) return true
    return [v.vin_normalized, v.vin, v.fleet_unit, v.bed_size, v.color, v.make, v.model]
      .some((f) => String(f || '').toLowerCase().includes(q))
  })
  const selectedCustomer = data.customers.find((c) => c.id === selectedCustomerId) || null
  // Profile history, newest first — Invoices and Quotes by issue date,
  // Vehicles by when they were added. The profile shows the most recent
  // 5 of each; the rest are one click away (see the expand buttons).
  const byNewestTicket = (a, b) => String(b.issue_date || b.created_at || '').localeCompare(String(a.issue_date || a.created_at || ''))
  const profileInvoices = selectedCustomer ? data.invoices.filter((i) => i.customer_id === selectedCustomer.id).sort(byNewestTicket) : []
  const profileQuotes = selectedCustomer ? data.quotes.filter((q) => q.customer_id === selectedCustomer.id).sort(byNewestTicket) : []
  const profileVehicles = selectedCustomer ? data.vehicles.filter((v) => v.customer_id === selectedCustomer.id).sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''))) : []
  const customerName = (id) => id ? data.customers.find((c) => c.id === id)?.company || '—' : 'Walk-in'
  // Open a company profile, optionally spotlighting one contact in the
  // profile's Contacts list (used when opening from the People view, so
  // Bill lands on the right person). Every other open path passes no
  // contact, which clears any stale highlight.
  function openCustomerProfile(customerId, contactId = null) {
    setSelectedCustomerId(customerId)
    setHighlightContactId(contactId)
    setStatementCustomerId(null)
  }
  // Dashboard (the sales home page): today's tickets, and the open quotes
  // to chase. Dates use the shop's local day, not UTC — an evening ticket
  // still counts as today.
  // H-4: the shop day is America/Chicago, wherever the browser is.
  const shopToday = shopTodayStr()
  // Today's tickets, split by kind (Nov 25): one list for invoices, one
  // for quotes — Bill wants them separate, not combined.
  const todaysInvoices = data.invoices
    .filter((t) => shopDayStr(t.created_at || t.issue_date) === shopToday)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
  const todaysQuotes = data.quotes
    .filter((t) => shopDayStr(t.created_at || t.issue_date) === shopToday)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
  const chaseQuotes = data.quotes
    .filter((q) => q.status === 'Open' && !q.converted_invoice_id)
    .sort((a, b) => {
      const dueA = a.follow_up_on && a.follow_up_on <= shopToday ? 0 : 1
      const dueB = b.follow_up_on && b.follow_up_on <= shopToday ? 0 : 1
      if (dueA !== dueB) return dueA - dueB
      const da = ticketDateStr(a) || ''
      const db = ticketDateStr(b) || ''
      return da < db ? -1 : da > db ? 1 : 0
    })

  // Tickets tied to a vehicle: by vehicle_id, or by the VIN in the ticket's
  // snapshot (covers older tickets saved before the link was stored).
  const ticketsForVehicle = (v) => {
    const vin = normalizeVin(v.vin || '')
    const match = (t) => t.vehicle_id === v.id || (vin !== '' && normalizeVin(t.vehicle_snapshot?.vin || '') === vin)
    const newestFirst = (a, b) =>
      String(b.issue_date || b.created_at || '').localeCompare(String(a.issue_date || a.created_at || '')) ||
      String(b.number || '').localeCompare(String(a.number || ''))
    return {
      invoices: data.invoices.filter(match).sort(newestFirst),
      quotes: data.quotes.filter(match).sort(newestFirst),
    }
  }

  return (
    <div className={darkMode ? 'dark' : ''}>
      <header className="topbar">
        <div className="brand">PICKUP <span>OUTFITTERS</span></div>
        <nav>
          {TABS.filter((t) => !t.admin || isAdmin).map((t) => (
            <button key={t.id} className={tab === t.id ? 'active' : ''} onClick={() => { setTab(t.id); setEditingCustomer(undefined); setEditingVehicle(undefined); setReturnTab(null) }}>
              {t.label}{t.phase ? ` (${t.phase})` : ''}
              {t.id === 'dashboard' && hasNewChat && <span className="chat-dot" title="New shop chat message" />}
            </button>
          ))}
        </nav>
        <div className="user">
          <span>{profile.name} <span className={`pill ${profile.role}`}>{profile.role}</span></span>
          <button onClick={toggleDarkMode}>{darkMode ? 'Light mode' : 'Dark mode'}</button>
          <button onClick={doSignOut}>Sign out</button>
        </div>
      </header>

      {!supabaseConfigured && (
        <div className="banner">
          <strong>Local mode — Supabase not connected.</strong> Data saves only in this
          browser. Connect Supabase (see README.md) for the shared shop database.
        </div>
      )}
      {isAdmin && !profile.mfa_enrolled && supabaseConfigured && (
        <div className="banner">
          <strong>Admin MFA not enrolled.</strong> Enroll TOTP in Settings before daily use.
        </div>
      )}

      <div className="container">
        <form onSubmit={runSearch} className="row global-search" style={{ marginBottom: 16 }}>
          <div className="combo" style={{ flex: '1 1 520px', maxWidth: 560 }} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setSearchSuggestOpen(false) }}>
            <input
              className="searchbox"
              value={searchQuery}
              onChange={(e) => { setSearchQuery(e.target.value); setSearchSuggestOpen(true); setSearchHi(-1) }}
              onFocus={() => { setSearchSuggestOpen(true); setSearchHi(-1) }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') { e.preventDefault(); setSearchSuggestOpen(true); setSearchHi((h) => Math.min(h + 1, searchSuggestions.length)) }
                else if (e.key === 'ArrowUp') { e.preventDefault(); setSearchHi((h) => Math.max(h - 1, -1)) }
                else if (e.key === 'Enter' && searchSuggestOpen && searchHi >= 0 && searchHi < searchSuggestions.length) { e.preventDefault(); runSearchFor(searchSuggestions[searchHi].company) }
                else if (e.key === 'Enter' && searchSuggestOpen && searchHi === searchSuggestions.length) { e.preventDefault(); runSearchFor(searchQuery) }
                else if (e.key === 'Escape') { setSearchSuggestOpen(false); setSearchHi(-1) }
              }}
              placeholder="Search customers, VIN (full / last 6 / last 8), fleet/unit, quote, invoice, PO…"
              aria-label="Global search"
              autoComplete="off"
            />
            {searchSuggestOpen && searchQuery.trim().length >= 2 && (
              <div className="combo-list" role="listbox">
                {searchSuggestions.map((c, i) => (
                  <div
                    key={c.id} role="option" aria-selected={i === searchHi}
                    className={`combo-item${i === searchHi ? ' active' : ''}`}
                    onMouseDown={(e) => { e.preventDefault(); runSearchFor(c.company) }}
                    onMouseEnter={() => setSearchHi(i)}
                  >
                    <strong>{c.company}</strong> <span className="pill">{customerTypeOf(c)}</span>
                    <span className="muted small"> · {c.payment_terms}{c.tax_exempt ? ' · Tax exempt' : ''}</span>
                  </div>
                ))}
                <div
                  className={`combo-item${searchHi === searchSuggestions.length ? ' active' : ''}`}
                  onMouseDown={(e) => { e.preventDefault(); runSearchFor(searchQuery) }}
                  onMouseEnter={() => setSearchHi(searchSuggestions.length)}
                >
                  Search for “{searchQuery.trim()}” — all results
                </div>
              </div>
            )}
          </div>
          <button className="btn" type="submit" disabled={searching}>{searching ? 'Searching…' : 'Search'}</button>
        </form>

        {error && <div className="error">{error}</div>}
        {loading && <p className="muted">Loading…</p>}

        {tab === 'dashboard' && (
          <div className="dashboard">
            <div className="row-between">
              <h1 style={{ margin: 0 }}>Dashboard</h1>
              <button className="btn" onClick={() => { setNewInvoiceSignal((n) => n + 1); setTab('invoices') }}>+ New invoice</button>
            </div>
            <p className="muted">Quotes, invoices, receivables, payables, and reports — the whole shop in one place.</p>
            <div className="stat-strip">
              <button type="button" className="stat" onClick={() => setTab('customers')} title="Open Customers"><span className="num">{data.customers.length}</span><span className="label">Customers</span></button>
              <button type="button" className="stat" onClick={() => setTab('vehicles')} title="Open Vehicles"><span className="num">{data.vehicles.length}</span><span className="label">Vehicles</span></button>
              <button type="button" className="stat" onClick={() => setTab('quotes')} title="Open Quotes"><span className="num">{data.quotes.filter((q) => q.status === 'Open' && !q.converted_invoice_id).length}</span><span className="label">Open quotes</span></button>
              <button type="button" className="stat" onClick={() => setTab('invoices')} title="Open Invoices"><span className="num">{data.invoices.filter((i) => ['Draft', 'Issued', 'Billed', 'Partially Paid'].includes(i.status)).length}</span><span className="label">Open invoices</span></button>
              {isAdmin && (
                <>
                  <button type="button" className="stat" onClick={() => setTab('quotes')} title="Open Quotes"><span className="num">${money(data.quotes.filter((q) => q.status === 'Open' && !q.converted_invoice_id).reduce((s, q) => s + Number(q.total || 0), 0))}</span><span className="label">Open quote value</span></button>
                  <button type="button" className="stat" onClick={() => setTab('invoices')} title="Open Invoices"><span className="num">${money(data.invoices.filter((i) => ['Draft', 'Issued', 'Billed', 'Partially Paid'].includes(i.status)).reduce((s, i) => s + Number(i.balance_due ?? i.total ?? 0), 0))}</span><span className="label">Open invoice balance</span></button>
                </>
              )}
            </div>
            {data.settings && (
              <p className="muted small">
                Tax rate: {(Number(data.settings.tax_rate) * 100).toFixed(2)}% · Terms: {data.settings.default_payment_terms} · Quote validity: {data.settings.quote_validity_days} days
              </p>
            )}
            <p className="muted small">
              Job costs, due dates, receivables, payables, and reports are Admin-only and blocked in the database. Product costs are shared with everyone (Nov 19) so any salesman can price a service.
            </p>
            <ShopChat data={data} user={user} isAdmin={isAdmin} hasNewChat={hasNewChat} onChatSeen={handleChatSeen} />
            <CollapsibleCard id="dashboard-today-invoices" userId={user?.id} title={<>Today's invoices ({todaysInvoices.length})</>} label="Today's invoices" headerExtra={<span className="muted small">{fmtDate(shopToday)}</span>}>
              <p className="muted small">Invoices created today — newest first. View shows the print version; Edit opens the form.</p>
              {todaysInvoices.length === 0 && <p className="muted">No invoices created today yet.</p>}
              {todaysInvoices.map((t) => (
                <div key={`invoice-${t.id}`} className="row-between zebra-row" style={{ borderTop: '1px solid #eee', padding: '8px 0' }}>
                  <span><strong>{ticketCustomerName(t, data.customers)}</strong> · {t.number} · {displayInvoiceStatus(t.status)} · {salespersonNamesOf(t, data.profiles)} · ${money(t.total)}</span>
                  <span>
                    <button className="btn small" onClick={() => openTicket('invoice', t.id, 'view')}>View</button>{' '}
                    <button className="btn secondary small" onClick={() => openTicket('invoice', t.id, 'edit')}>Edit</button>
                  </span>
                </div>
              ))}
            </CollapsibleCard>
            <CollapsibleCard id="dashboard-today-quotes" userId={user?.id} title={<>Today's quotes ({todaysQuotes.length})</>} label="Today's quotes" headerExtra={<span className="muted small">{fmtDate(shopToday)}</span>}>
              <p className="muted small">Quotes created today — newest first. View shows the print version; Edit opens the form.</p>
              {todaysQuotes.length === 0 && <p className="muted">No quotes created today yet.</p>}
              {todaysQuotes.map((t) => (
                <div key={`quote-${t.id}`} className="row-between zebra-row" style={{ borderTop: '1px solid #eee', padding: '8px 0' }}>
                  <span><strong>{ticketCustomerName(t, data.customers)}</strong> · {t.number} · {displayInvoiceStatus(t.status)} · {salespersonNamesOf(t, data.profiles)} · ${money(t.total)}</span>
                  <span>
                    <button className="btn small" onClick={() => openTicket('quote', t.id, 'view')}>View</button>{' '}
                    <button className="btn secondary small" onClick={() => openTicket('quote', t.id, 'edit')}>Edit</button>
                  </span>
                </div>
              ))}
            </CollapsibleCard>
            <CollapsibleCard id="dashboard-chase-quotes" userId={user?.id} title={<>Open quotes to chase ({chaseQuotes.length})</>} label="Open quotes to chase" headerExtra={<button className="btn secondary" onClick={() => setTab('quotes')}>All quotes →</button>}>
              <p className="muted small">Follow-up due first, then oldest — the ones waiting longest get chased first.</p>
              {chaseQuotes.length === 0 && <p className="muted">No open quotes. Nothing to chase.</p>}
              {chaseQuotes.slice(0, 8).map((q) => (
                <div key={q.id} className="row-between zebra-row" style={{ borderTop: '1px solid #eee', padding: '8px 0' }}>
                  <span><strong>{ticketCustomerName(q, data.customers)}</strong> · {q.number} · {salespersonNamesOf(q, data.profiles)} · {q.follow_up_on ? `follow up ${fmtDate(q.follow_up_on)}` : `opened ${fmtDate(ticketDateStr(q))}`} · ${money(q.total)}</span>
                  <span>
                    <button className="btn small" onClick={() => openTicket('quote', q.id, 'view')}>View</button>{' '}
                    <button className="btn secondary small" onClick={() => openTicket('quote', q.id, 'edit')}>Edit</button>
                  </span>
                </div>
              ))}
              {chaseQuotes.length > 8 && <p className="muted small">{chaseQuotes.length - 8} more open — see All quotes.</p>}
            </CollapsibleCard>
            <SalesDashboard data={data} today={shopToday} userId={user?.id} onOpenTicket={openTicket} onOpenCustomer={(id) => { openCustomerProfile(id); setTab('customers') }} onOpenProducts={() => setTab('products')} />
            {isAdmin && (
              <AdminMetrics data={data} today={shopToday} userId={user?.id} onOpenCustomer={(id) => { openCustomerProfile(id); setTab('customers') }} onOpenInvoice={(inv) => openTicket('invoice', inv.id, 'view')} />
            )}
          </div>
        )}

        {tab === 'search' && searchResults && (
          <>
          <CollapsibleCard id="search-results" userId={user?.id} title={<>Search results for “{searchQuery}”</>} label="Search results">
            <p className="muted small">Searches inside quotes and invoices too — VIN (full / last 6 / last 8), part numbers, line-item descriptions, numbers, and PO numbers.</p>
            <div className="row filters" style={{ marginBottom: 12 }}>
              <select value={searchFilters.type} onChange={(e) => setSearchFilters({ ...searchFilters, type: e.target.value })}>
                <option value="">Quotes + invoices</option>
                <option value="quote">Quotes only</option>
                <option value="invoice">Invoices only</option>
              </select>
              <select value={searchFilters.status} onChange={(e) => setSearchFilters({ ...searchFilters, status: e.target.value })}>
                <option value="">Any status</option>
                {['Open', 'Lost', 'Draft', 'Issued', 'Billed', 'Partially Paid', 'Paid', 'Void'].map((s) => <option key={s}>{s}</option>)}
              </select>
              <ComboBox
                value={searchFilters.customerId}
                onChange={(v) => setSearchFilters({ ...searchFilters, customerId: v })}
                placeholder="Search customers…"
                ariaLabel="Filter search by customer"
                emptyText="No customers match that — try fewer letters."
                options={[
                  { value: '', label: 'Any customer' },
                  { value: 'walk-in', label: 'Walk-in (no customer record)' },
                  ...data.customers.map((c) => ({ value: c.id, label: c.company, tag: customerTypeOf(c) })),
                ]}
              />
              <select value={searchFilters.customerType} onChange={(e) => setSearchFilters({ ...searchFilters, customerType: e.target.value })}>
                <option value="">Retail + Fleet</option>
                <option value="Retail">Retail only</option>
                <option value="Fleet">Fleet only</option>
              </select>
              <select value={searchFilters.salespersonId} onChange={(e) => setSearchFilters({ ...searchFilters, salespersonId: e.target.value })}>
                <option value="">Any salesperson</option>
                {(data.profiles || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <input type="date" value={searchFilters.from} onChange={(e) => setSearchFilters({ ...searchFilters, from: e.target.value })} aria-label="From date" />
              <input type="date" value={searchFilters.to} onChange={(e) => setSearchFilters({ ...searchFilters, to: e.target.value })} aria-label="To date" />
              <button className="btn secondary" onClick={applySearchFilters}>Apply filters</button>
            </div>
          <div className="result-group">
            <h3>Tickets ({(searchResults.tickets || []).length})</h3>
            {(searchResults.tickets || []).length === 0 && <p className="muted">No quotes or invoices matched.</p>}
            {(searchResults.tickets || []).length > SEARCH_RENDER_CAP && (
              <p className="muted small">Showing the {SEARCH_RENDER_CAP} newest of {(searchResults.tickets || []).length} — narrow the search or use the filters to see the rest.</p>
            )}
            {(searchResults.tickets || []).slice(0, SEARCH_RENDER_CAP).map((r) => (
              <div key={`${r.type}-${r.ticket.id}`} className="result-row">
                <div>
                  <div className="result-title"><strong>{r.ticket.number}</strong> <span className="pill">{r.type === 'quote' ? 'Quote' : 'Invoice'}</span> <span className="pill">{displayInvoiceStatus(r.ticket.status)}</span></div>
                  <div className="result-meta">{r.customer} · VIN {r.vin || '—'} · {fmtDate(ticketDateStr(r.ticket))} · {r.salesperson || '—'}</div>
                  <div className="muted small">Matched: {r.match}</div>
                </div>
                <div className="result-side">
                  <strong>${money(r.ticket.total)}</strong>
                  <span>
                    <button className="btn small" onClick={() => openTicket(r.type, r.ticket.id, 'view')}>View</button>{' '}
                    <button className="btn secondary small" onClick={() => openTicket(r.type, r.ticket.id, 'edit')}>Edit</button>{' '}
                    {r.type === 'invoice' && canCompleteAndBill(r.ticket, data.customers.find((c) => c.id === r.ticket.customer_id)) && (
                      r.ticket.status === 'Draft'
                        ? <button className="btn secondary small" style={{ whiteSpace: 'nowrap' }} disabled={searchBillBusy === r.ticket.id} onClick={() => searchIssue(r.ticket)}>Complete &amp; bill</button>
                        : <button className="btn secondary small" style={{ whiteSpace: 'nowrap' }} disabled={searchBillBusy === `bill-${r.ticket.id}`} onClick={() => searchBill(r.ticket)}>Complete &amp; bill</button>
                    )}
                  </span>
                </div>
              </div>
            ))}
          </div>
          <div className="result-group">
            <h3>Customers ({searchResults.customers.length})</h3>
            {searchResults.customers.length === 0 && <p className="muted">No customers matched.</p>}
            {searchResults.customers.length > SEARCH_RENDER_CAP && (
              <p className="muted small">Showing {SEARCH_RENDER_CAP} of {searchResults.customers.length} — narrow the search to see the rest.</p>
            )}
            {searchResults.customers.slice(0, SEARCH_RENDER_CAP).map((c) => (
              <div key={c.id} className="result-row">
                <div>
                  <div className="result-title"><strong>{c.company}</strong> <span className="pill">{customerTypeOf(c)}</span></div>
                  <div className="result-meta">{c.payment_terms}{c.tax_exempt ? ' · Tax exempt' : ''}</div>
                </div>
                <button className="btn secondary" onClick={() => { openCustomerProfile(c.id); setTab('customers') }}>Open</button>
              </div>
            ))}
          </div>
          {/* L-15: contact matches render as their own group — a person
              match with no tickets used to show "No customers matched." */}
          <div className="result-group">
            <h3>People ({(searchResults.contacts || []).length})</h3>
            {(searchResults.contacts || []).length === 0 && <p className="muted">No people matched.</p>}
            {(searchResults.contacts || []).length > SEARCH_RENDER_CAP && (
              <p className="muted small">Showing {SEARCH_RENDER_CAP} of {(searchResults.contacts || []).length} — narrow the search to see the rest.</p>
            )}
            {(searchResults.contacts || []).slice(0, SEARCH_RENDER_CAP).map((ct) => (
              <div key={ct.id} className="result-row">
                <div>
                  <div className="result-title"><strong>{ct.name}</strong>{ct.is_primary ? <span className="pill">Primary</span> : ''}</div>
                  <div className="result-meta">{customerName(ct.customer_id)}{ct.title ? ` · ${ct.title}` : ''}{ct.phone ? ` · ${formatPhone(ct.phone)}` : ''}{ct.email ? ` · ${ct.email}` : ''}</div>
                </div>
                <button className="btn secondary" onClick={() => { openCustomerProfile(ct.customer_id, ct.id); setTab('customers') }}>Open</button>
              </div>
            ))}
          </div>
          <div className="result-group">
            <h3>Vehicles ({searchResults.vehicles.length})</h3>
            {searchResults.vehicles.length === 0 && <p className="muted">No vehicles matched. Try the full VIN, or just the last 6 or 8 characters.</p>}
            {searchResults.vehicles.length > SEARCH_RENDER_CAP && (
              <p className="muted small">Showing {SEARCH_RENDER_CAP} of {searchResults.vehicles.length} — narrow the search to see the rest.</p>
            )}
            {searchResults.vehicles.slice(0, SEARCH_RENDER_CAP).map((v) => (
              <div key={v.id} className="result-row">
                <div>
                  <div className="result-title"><strong>{v.year || ''} {v.make || ''} {v.model || ''}{v.bed_size ? ` · ${v.bed_size}` : ''}</strong>{v.fleet_unit ? <span className="pill">Unit {v.fleet_unit}</span> : ''}{v.color ? <span className="pill">{v.color}</span> : ''}</div>
                  <div className="result-meta">VIN {v.vin || '—'} · {customerName(v.customer_id)}</div>
                </div>
                <button className="btn secondary" onClick={() => { setEditingVehicle(v); setTab('vehicles') }}>Open</button>
              </div>
            ))}
          </div>
          </CollapsibleCard>
          </>
        )}

        {tab === 'customers' && (
          <>
            {editingCustomer !== undefined ? (
              <CustomerForm
                key={editingCustomer?.id || 'new'}
                initial={editingCustomer}
                contacts={editingCustomer ? data.contacts.filter((c) => c.customer_id === editingCustomer.id) : []}
                addresses={editingCustomer ? data.addresses.filter((a) => a.customer_id === editingCustomer.id) : []}
                isAdmin={isAdmin}
                onSaved={async (saved) => { setEditingCustomer(undefined); openCustomerProfile(saved.id); await loadData() }}
                onCancel={() => setEditingCustomer(undefined)}
                onDelete={isAdmin && editingCustomer?.id ? () => handleDeleteCustomer(editingCustomer.id, editingCustomer.company) : undefined}
              />
            ) : selectedCustomer ? (
              statementCustomerId === selectedCustomer.id && isAdmin ? (
                <CustomerStatement
                  key={selectedCustomer.id}
                  customer={selectedCustomer}
                  contacts={data.contacts}
                  addresses={data.addresses}
                  invoices={profileInvoices}
                  today={shopToday}
                  onClose={() => setStatementCustomerId(null)}
                />
              ) : (
              <>
              <div className="profile-wrap">
                {selectedCustomer.flag && (
                  <div className="flag-banner">⚠ Flag: <strong>{selectedCustomer.flag}</strong>{selectedCustomer.flag_note ? ` — ${selectedCustomer.flag_note}` : ''}</div>
                )}
                <div className="ticket-section profile-header">
                  <div className="row-between">
                    <h2 style={{ margin: 0, fontSize: 20 }}>{selectedCustomer.company} <span className="pill">{customerTypeOf(selectedCustomer)}</span></h2>
                    <button className="btn secondary" onClick={() => openCustomerProfile(null)}>← All customers</button>
                  </div>
                  <p className="muted" style={{ marginBottom: 4 }}>
                    Terms: {selectedCustomer.payment_terms} · {selectedCustomer.tax_exempt ? 'Tax exempt' : 'Taxable'}
                    {selectedCustomer.tax_exempt_doc_note ? ` · ${selectedCustomer.tax_exempt_doc_note}` : ''}
                    {selectedCustomer.po_requirements ? ` · PO: ${selectedCustomer.po_requirements}` : ''}
                  </p>
                  <div className="profile-header-grid">
                    <div>
                      <h3>Contacts</h3>
                      {data.contacts.filter((c) => c.customer_id === selectedCustomer.id).map((c) => (
                        <div key={c.id} className={c.id === highlightContactId ? 'contact-highlight' : undefined}>{c.name} {c.title ? `(${c.title})` : ''} · {formatPhone(c.phone) || '—'} · {c.email || '—'}</div>
                      ))}
                      {data.contacts.filter((c) => c.customer_id === selectedCustomer.id).length === 0 && <p className="muted">No contacts yet.</p>}
                    </div>
                    <div>
                      <h3>Addresses</h3>
                      {data.addresses.filter((a) => a.customer_id === selectedCustomer.id).map((a) => (
                        <div key={a.id}>{a.address_type}: {a.line1 || ''} {a.city || ''} {a.state || ''} {a.zip || ''}</div>
                      ))}
                      {data.addresses.filter((a) => a.customer_id === selectedCustomer.id).length === 0 && <p className="muted">No addresses yet.</p>}
                    </div>
                  </div>
                  <div className="row" style={{ marginTop: 12 }}>
                    <button className="btn" onClick={() => setEditingCustomer(selectedCustomer)}>Edit customer</button>
                    {isAdmin && (
                      <button className="btn secondary" onClick={() => setStatementCustomerId(selectedCustomer.id)}>Statement</button>
                    )}
                  </div>
                </div>
                <div className="profile-duo">
                  <CustomerNotes key={selectedCustomer.id} customerId={selectedCustomer.id} userId={user?.id} profiles={data.profiles} />
                  <CustomerPhotos key={selectedCustomer.id} customerId={selectedCustomer.id} userId={user?.id} isAdmin={isAdmin} />
                </div>
                {/* Money (Dec 21): open balance, Receive payment, credits —
                    Admin-only (credit balances are aggregate dollars). */}
                {isAdmin && (
                  <CustomerMoney
                    key={selectedCustomer.id}
                    customer={selectedCustomer}
                    invoices={profileInvoices}
                    userId={user?.id}
                    onReload={loadData}
                  />
                )}
                <div className="ticket-section">
                  <h3 style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>Invoices ({profileInvoices.length})</span>
                    <CollapseButton collapsed={collapsedProfileInvoices} onToggle={toggleProfileInvoices} label="Customer invoices" />
                  </h3>
                  <div className="collapse-body" style={collapsedProfileInvoices ? { display: 'none' } : undefined}>
                  {(showAllProfileInvoices ? profileInvoices : profileInvoices.slice(0, 5)).map((t) => (
                    <div key={t.id} className="row-between zebra-row" style={{ borderTop: '1px solid #f0e8de', padding: '8px 0' }}>
                      <span><strong>{t.number}</strong> · {displayInvoiceStatus(t.status)} · {salespersonNamesOf(t, data.profiles)} · {fmtDate(ticketDateStr(t))} · ${money(t.total)}
                      {t.vehicle_snapshot?.vin ? <span className="muted small"> · VIN {t.vehicle_snapshot.vin}</span> : ''}</span>
                      <span>
                        <button className="btn small" onClick={() => openTicket('invoice', t.id, 'view')}>View</button>{' '}
                        <button className="btn secondary small" onClick={() => openTicket('invoice', t.id, 'edit')}>Edit</button>
                      </span>
                    </div>
                  ))}
                  {profileInvoices.length === 0 && <p className="muted">No invoices for this customer yet.</p>}
                  {profileInvoices.length > 5 && (
                    <div className="row" style={{ marginTop: 10 }}>
                      <button className="btn secondary small" onClick={() => setShowAllProfileInvoices(!showAllProfileInvoices)}>
                        {showAllProfileInvoices ? 'Show less' : `View all invoices (${profileInvoices.length})`}
                      </button>
                    </div>
                  )}
                  </div>
                </div>
                <div className="ticket-section">
                  <h3 style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>Vehicles ({profileVehicles.length})</span>
                    <CollapseButton collapsed={collapsedProfileVehicles} onToggle={toggleProfileVehicles} label="Customer vehicles" />
                  </h3>
                  <div className="collapse-body" style={collapsedProfileVehicles ? { display: 'none' } : undefined}>
                  {(showAllProfileVehicles ? profileVehicles : profileVehicles.slice(0, 5)).map((v) => (
                    <div key={v.id} className="row-between zebra-row" style={{ borderTop: '1px solid #f0e8de', padding: '8px 0' }}>
                      <span><strong>{v.year || ''} {v.make || ''} {v.model || ''}{v.bed_size ? ` · ${v.bed_size}` : ''}</strong> · VIN {v.vin || '—'} · Unit {v.fleet_unit || '—'}{v.color ? ` · ${v.color}` : ''}</span>
                      <button className="btn secondary small" onClick={() => { setEditingVehicle(v); setTab('vehicles') }}>Edit</button>
                    </div>
                  ))}
                  {profileVehicles.length === 0 && <p className="muted">No vehicles for this customer yet.</p>}
                  {profileVehicles.length > 5 && (
                    <div className="row" style={{ marginTop: 10 }}>
                      <button className="btn secondary small" onClick={() => setShowAllProfileVehicles(!showAllProfileVehicles)}>
                        {showAllProfileVehicles ? 'Show less' : `View all vehicles (${profileVehicles.length})`}
                      </button>
                    </div>
                  )}
                  </div>
                </div>
                <div className="ticket-section">
                  <h3 style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>Quotes ({profileQuotes.length})</span>
                    <CollapseButton collapsed={collapsedProfileQuotes} onToggle={toggleProfileQuotes} label="Customer quotes" />
                  </h3>
                  <div className="collapse-body" style={collapsedProfileQuotes ? { display: 'none' } : undefined}>
                  {(showAllProfileQuotes ? profileQuotes : profileQuotes.slice(0, 5)).map((t) => (
                    <div key={t.id} className="row-between zebra-row" style={{ borderTop: '1px solid #f0e8de', padding: '8px 0' }}>
                      <span><strong>{t.number}</strong> · {displayInvoiceStatus(t.status)} · {salespersonNamesOf(t, data.profiles)} · {fmtDate(ticketDateStr(t))} · ${money(t.total)}
                      {t.vehicle_snapshot?.vin ? <span className="muted small"> · VIN {t.vehicle_snapshot.vin}</span> : ''}</span>
                      <span>
                        <button className="btn small" onClick={() => openTicket('quote', t.id, 'view')}>View</button>{' '}
                        <button className="btn secondary small" onClick={() => openTicket('quote', t.id, 'edit')}>Edit</button>
                      </span>
                    </div>
                  ))}
                  {profileQuotes.length === 0 && <p className="muted">No quotes for this customer yet.</p>}
                  {profileQuotes.length > 5 && (
                    <div className="row" style={{ marginTop: 10 }}>
                      <button className="btn secondary small" onClick={() => setShowAllProfileQuotes(!showAllProfileQuotes)}>
                        {showAllProfileQuotes ? 'Show less' : `View all quotes (${profileQuotes.length})`}
                      </button>
                    </div>
                  )}
                  </div>
                </div>
              </div>
              </>
              )
            ) : (
              <CollapsibleCard id="customers-list" userId={user?.id} title={customersView === 'people' ? `People (${people.length})` : `Companies (${customers.length})`} label="Customers list" headerExtra={<button className="btn" onClick={() => setEditingCustomer(null)}>+ New customer</button>}>
                <div className="row" style={{ marginTop: 12 }} role="group" aria-label="Customers view">
                  <button type="button" className={customersView === 'companies' ? 'btn' : 'btn secondary'} onClick={() => changeCustomersView('companies')}>Companies ({companiesTypeFiltered.length})</button>
                  <button type="button" className={customersView === 'people' ? 'btn' : 'btn secondary'} onClick={() => changeCustomersView('people')}>People ({peopleTypeFiltered.length})</button>
                </div>
                <div className="row" style={{ marginTop: 12 }} role="group" aria-label="Customer type filter">
                  <button type="button" className={customerTypeFilter === '' ? 'btn' : 'btn secondary'} onClick={() => setCustomerTypeFilter('')}>All ({data.customers.length})</button>
                  <button type="button" className={customerTypeFilter === 'Retail' ? 'btn' : 'btn secondary'} onClick={() => setCustomerTypeFilter('Retail')}>Retail ({data.customers.filter((c) => customerTypeOf(c) === 'Retail').length})</button>
                  <button type="button" className={customerTypeFilter === 'Fleet' ? 'btn' : 'btn secondary'} onClick={() => setCustomerTypeFilter('Fleet')}>Fleet ({data.customers.filter((c) => customerTypeOf(c) === 'Fleet').length})</button>
                </div>
                {customersView === 'companies' ? (
                  <>
                    <input value={customerFilter} onChange={(e) => setCustomerFilter(e.target.value)} placeholder="Filter by company, contact, or phone…" style={{ marginTop: 12 }} />
                    <table>
                      <thead><tr><th onClick={() => setCompanySortDir(companySortDir === 'asc' ? 'desc' : 'asc')} style={{ cursor: 'pointer' }} title="Sort alphabetically">Company {companySortDir === 'asc' ? '▲' : '▼'}</th><th>Type</th><th>Terms</th><th>Tax</th><th>Primary contact</th><th>Vehicles</th><th>Open invoices</th><th></th></tr></thead>
                      <tbody>
                        {customers.map((c) => {
                          const pc = primaryContact(contactsByCustomer[c.id] || [])
                          const open = openInvoicesSummary(data.invoices, c.id)
                          return (
                            <tr key={c.id}>
                              <td><strong>{c.company}</strong>{c.flag ? <span className="flag-pill" style={{ marginLeft: 6 }}>{c.flag}</span> : ''}</td>
                              <td><span className="pill">{customerTypeOf(c)}</span></td>
                              <td>{c.payment_terms}</td>
                              <td>{c.tax_exempt ? 'Exempt' : 'Taxable'}</td>
                              <td>{pc ? <>{pc.name}{pc.phone ? ` · ${formatPhone(pc.phone)}` : ''}</> : '—'}</td>
                              <td>{data.vehicles.filter((v) => v.customer_id === c.id).length}</td>
                              <td>{open.count > 0 ? <>{open.count}{isAdmin ? ` · $${money(open.balance)}` : ''}</> : '—'}</td>
                              <td><button className="btn secondary" onClick={() => openCustomerProfile(c.id)}>Open</button></td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                    {customers.length === 0 && <p className="muted">No customers yet. Start fresh, or import from QuickBooks (Admin → Import tab).</p>}
                  </>
                ) : (
                  <>
                    <input value={peopleFilter} onChange={(e) => setPeopleFilter(e.target.value)} placeholder="Filter by name, title, company, phone, or email…" style={{ marginTop: 12 }} />
                    <table>
                      <thead><tr><th onClick={() => { if (peopleSortKey === 'name') setPeopleSortDir(peopleSortDir === 'asc' ? 'desc' : 'asc'); else { setPeopleSortKey('name'); setPeopleSortDir('asc') } }} style={{ cursor: 'pointer' }} title="Sort alphabetically">Name {peopleSortKey === 'name' ? (peopleSortDir === 'asc' ? '▲' : '▼') : ''}</th><th>Title</th><th onClick={() => { if (peopleSortKey === 'company') setPeopleSortDir(peopleSortDir === 'asc' ? 'desc' : 'asc'); else { setPeopleSortKey('company'); setPeopleSortDir('asc') } }} style={{ cursor: 'pointer' }} title="Sort alphabetically">Company {peopleSortKey === 'company' ? (peopleSortDir === 'asc' ? '▲' : '▼') : ''}</th><th>Phone</th><th>Email</th><th></th></tr></thead>
                      <tbody>
                        {people.map((r) => (
                          <tr key={r.contact.id}>
                            <td><strong>{r.contact.name}</strong>{r.contact.is_primary ? <span className="pill" style={{ marginLeft: 6 }}>Primary</span> : ''}</td>
                            <td>{r.contact.title || '—'}</td>
                            <td><button type="button" onClick={() => openCustomerProfile(r.company.id, r.contact.id)} style={{ background: 'none', border: 0, padding: 0, color: 'var(--orange-dark)', textDecoration: 'underline', font: 'inherit', cursor: 'pointer' }}>{r.company.company}</button></td>
                            <td>{formatPhone(r.contact.phone) || '—'}</td>
                            <td>{r.contact.email || '—'}</td>
                            <td><button className="btn secondary" onClick={() => openCustomerProfile(r.company.id, r.contact.id)}>Open</button></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {people.length === 0 && <p className="muted">No people match.</p>}
                  </>
                )}
              </CollapsibleCard>
            )}
          </>
        )}

        {tab === 'vehicles' && (
          <>
            {editingVehicle ? (
              <VehicleForm
                key={editingVehicle?.id || `new-${preselectedCustomerId}`}
                initial={editingVehicle}
                customers={data.customers}
                preselectedCustomerId={preselectedCustomerId}
                isAdmin={isAdmin}
                onSaved={async () => { setEditingVehicle(undefined); setPreselectedCustomerId(''); await loadData() }}
                onCancel={() => { setEditingVehicle(undefined); setPreselectedCustomerId('') }}
                onDelete={isAdmin && editingVehicle?.id ? () => handleDeleteVehicle(editingVehicle.id) : undefined}
              />
            ) : (
              <CollapsibleCard id="vehicles-list" userId={user?.id} title={<>Vehicles ({vehicles.length})</>} label="Vehicles list">
                <p className="muted">Vehicles are created automatically from quotes and invoices — enter the VIN and Year/Make/Model on the ticket and it shows up here. Use Edit below to correct a typo on a vehicle record.</p>
                <input value={vehicleFilter} onChange={(e) => setVehicleFilter(e.target.value)} placeholder="Filter by VIN, fleet/unit, make…" style={{ marginTop: 12 }} />
                <table>
                  <thead><tr><th>Vehicle</th><th>VIN</th><th>Fleet / unit</th><th>Customer</th><th>Invoices</th><th></th></tr></thead>
                  <tbody>
                    {vehicles.map((v) => {
                      const { invoices: vInvoices, quotes: vQuotes } = ticketsForVehicle(v)
                      const shown = vInvoices.slice(0, 3)
                      const expanded = expandedVehicleId === v.id
                      const openInvoice = (inv) => openTicket('invoice', inv.id, 'view')
                      const openQuote = (q) => openTicket('quote', q.id, 'view')
                      return (
                        <Fragment key={v.id}>
                          <tr>
                            <td>{v.year || ''} {v.make || ''} {v.model || ''}{v.bed_size ? ` · ${v.bed_size}` : ''}</td>
                            <td>{v.vin || '—'}</td>
                            <td>{v.fleet_unit ? `Unit ${v.fleet_unit}` : '—'}{v.color ? ` · ${v.color}` : ''}</td>
                            <td>{customerName(v.customer_id)}</td>
                            <td>
                              {vInvoices.length === 0 ? (
                                <span className="muted">—</span>
                              ) : (
                                <>
                                  {shown.map((inv, i) => (
                                    <span key={inv.id}>
                                      {i > 0 ? ', ' : ''}
                                      <button type="button" onClick={() => openInvoice(inv)} style={{ background: 'none', border: 0, padding: 0, color: 'var(--orange-dark)', textDecoration: 'underline', font: 'inherit', cursor: 'pointer' }}>{inv.number}</button>
                                    </span>
                                  ))}
                                  {vInvoices.length > 3 && (
                                    <button type="button" className="btn secondary" style={{ marginLeft: 6 }} onClick={() => setExpandedVehicleId(v.id)}>+{vInvoices.length - 3} more</button>
                                  )}
                                </>
                              )}
                            </td>
                            <td>
                              <button className="btn secondary" onClick={() => setExpandedVehicleId(expanded ? null : v.id)}>{expanded ? 'Hide history' : 'History'}</button>{' '}
                              <button className="btn secondary" onClick={() => setEditingVehicle(v)}>Edit</button>
                            </td>
                          </tr>
                          {expanded && (
                            <tr>
                              <td colSpan={6} className="history-cell">
                                <h3 style={{ marginTop: 0 }}>History — {v.year || ''} {v.make || ''} {v.model || ''} · VIN {v.vin || '—'}</h3>
                                <h4 style={{ margin: '8px 0 4px' }}>Invoices ({vInvoices.length})</h4>
                                {vInvoices.length === 0 && <p className="muted">No invoices tied to this vehicle yet.</p>}
                                {vInvoices.map((inv) => (
                                  <div key={inv.id} className="zebra-row" style={{ borderTop: '1px solid #eee', padding: '6px 0' }}>
                                    <button type="button" onClick={() => openInvoice(inv)} style={{ background: 'none', border: 0, padding: 0, color: 'var(--orange-dark)', textDecoration: 'underline', font: 'inherit', fontWeight: 700, cursor: 'pointer' }}>{inv.number}</button>
                                    {' '}· {displayInvoiceStatus(inv.status)} · {fmtDate(ticketDateStr(inv))} · {ticketCustomerName(inv, data.customers)} · ${money(inv.total)}
                                  </div>
                                ))}
                                <h4 style={{ margin: '12px 0 4px' }}>Quotes ({vQuotes.length})</h4>
                                {vQuotes.length === 0 && <p className="muted">No quotes tied to this vehicle yet.</p>}
                                {vQuotes.map((q) => (
                                  <div key={q.id} className="zebra-row" style={{ borderTop: '1px solid #eee', padding: '6px 0' }}>
                                    <button type="button" onClick={() => openQuote(q)} style={{ background: 'none', border: 0, padding: 0, color: 'var(--orange-dark)', textDecoration: 'underline', font: 'inherit', fontWeight: 700, cursor: 'pointer' }}>{q.number}</button>
                                    {' '}· {q.status} · {fmtDate(ticketDateStr(q))} · {ticketCustomerName(q, data.customers)} · ${money(q.total)}
                                  </div>
                                ))}
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
                {vehicles.length === 0 && <p className="muted">No vehicles yet — create a quote or invoice and enter the VIN and Year/Make/Model on the ticket, and the vehicle will appear here.</p>}
              </CollapsibleCard>
            )}
          </>
        )}

        {tab === 'quotes' && (
          <Quotes data={data} user={user} profile={profile} isAdmin={isAdmin} settings={data.settings} onReload={loadData} onError={setError} openQuoteId={openQuoteId} openMode={openMode} onOpened={() => setOpenQuoteId(null)} onOpenInvoice={(inv) => openTicket('invoice', inv.id, 'view')} onViewClosed={handleViewClosed} onClearReturn={clearReturnTab} />
        )}
        {tab === 'invoices' && (
          <Invoices data={data} user={user} profile={profile} isAdmin={isAdmin} settings={data.settings} onReload={loadData} onError={setError} openInvoiceId={openInvoiceId} openMode={openMode} onOpened={() => setOpenInvoiceId(null)} productPrefill={productInvoicePrefill} onProductPrefillConsumed={() => setProductInvoicePrefill(null)} onViewClosed={handleViewClosed} onClearReturn={clearReturnTab} createNewSignal={newInvoiceSignal} onCreateNewConsumed={() => setNewInvoiceSignal(0)} />
        )}
        {tab === 'products' && (
          <Products data={data} user={user} isAdmin={isAdmin} onReload={loadData} onError={setError} onAddToInvoice={(p) => { setProductInvoicePrefill(invoiceFromProduct(p, user?.id, data.settings)); setTab('invoices') }} />
        )}
        {tab === 'ar' && isAdmin && (
          <AccountsReceivable data={data} today={shopToday} userId={user?.id} onOpenInvoice={(inv) => openTicket('invoice', inv.id, 'view')} />
        )}
        {tab === 'payments' && isAdmin && (
          <Payments data={data} userId={user?.id} onOpenInvoice={(inv) => openTicket('invoice', inv.id, 'view')} />
        )}
        {tab === 'endofday' && (
          <EndOfDay data={data} today={shopToday} isAdmin={isAdmin} userId={user?.id} onReload={loadData} onOpenInvoice={(inv) => openTicket('invoice', inv.id, 'view')} />
        )}
        {tab === 'ap' && isAdmin && (
          <AccountsPayable data={data} today={shopToday} userId={user?.id} />
        )}
        {tab === 'reports' && isAdmin && (
          <Reports data={data} today={shopToday} userId={user?.id} onOpenInvoice={(inv) => openTicket('invoice', inv.id, 'view')} onOpenCustomer={(id) => { openCustomerProfile(id); setTab('customers') }} onJumpTab={setTab} />
        )}
        {tab === 'import' && isAdmin && (
          <>
            <ImportCustomers
              existingCustomers={data.customers}
              existingContacts={data.contacts}
              userId={user?.id}
              onImported={loadData}
            />
            <ImportOpenBalances
              customers={data.customers}
              contacts={data.contacts}
              invoices={data.invoices}
              userId={user?.id}
              onImported={loadData}
            />
          </>
        )}
        {tab === 'settings' && isAdmin && (
          <CollapsibleCard id="settings" userId={user?.id} title="Settings (Admin only)" label="Settings">
            <p className="muted">
              Tax rate: {data.settings ? `${(Number(data.settings.tax_rate) * 100).toFixed(2)}%` : '—'} ·
              Terms: {data.settings?.default_payment_terms || '—'} ·
              Quote validity: {data.settings?.quote_validity_days || '—'} days ·<br />
              Quotes and invoices have separate numbering — quotes QT-A1001…, invoices INV-1001… — so a quote and an invoice can share the same numeric part and still be different numbers.
            </p>
            <p className="muted">
              Numbering prefixes and next numbers live in the <code>settings</code> table and the
              Postgres sequences — change them with the SQL functions in <code>supabase/schema.sql</code>{' '}
              (<code>admin_set_next_invoice_number</code> / <code>admin_set_next_quote_number</code>).
              A settings editor UI is not built yet — numbering is managed with those SQL functions.
            </p>
            <h3>Admin MFA (TOTP)</h3>
            {mfaMsg && <div className="success">{mfaMsg}</div>}
            {!mfaQr ? (
              <button
                className="btn secondary"
                disabled={!supabaseConfigured}
                onClick={async () => {
                  try {
                    const d = await enrollMfa()
                    setMfaFactorId(d.id)
                    setMfaQr(d.totp?.qr_code || '')
                  } catch (err) {
                    setError(err.message || 'MFA enroll failed.')
                  }
                }}
              >
                Enroll MFA (authenticator app)
              </button>
            ) : (
              <div>
                <p>Scan this code in your authenticator app, then enter the 6-digit code.</p>
                <div dangerouslySetInnerHTML={{ __html: mfaQr }} />
                <div className="row">
                  <input value={mfaCode} onChange={(e) => setMfaCode(e.target.value)} placeholder="123456" style={{ maxWidth: 160 }} />
                  <button
                    className="btn"
                    onClick={async () => {
                      try {
                        await verifyMfaEnroll(mfaFactorId, mfaCode)
                        setMfaMsg('MFA enrolled. Mark mfa_enrolled=true on your profiles row (see README.md).')
                        setMfaQr('')
                      } catch (err) {
                        setError(err.message || 'MFA verification failed.')
                      }
                    }}
                  >
                    Verify &amp; finish
                  </button>
                </div>
              </div>
            )}
            <p className="small muted">
              MFA status is also visible via Supabase Auth. <button className="btn secondary" disabled={!supabaseConfigured} onClick={async () => { const d = await listMfaFactors(); setMfaMsg(`Enrolled factors: ${d?.totp?.length || 0}`) }}>Check enrolled factors</button>
            </p>
            <h3>Change password</h3>
            <p className="muted small">Signed in as {user?.email}. At least 8 characters.</p>
            {pwMsg && <div className="success">{pwMsg}</div>}
            {pwError && <div className="error">{pwError}</div>}
            <div className="row">
              <input
                type="password"
                autoComplete="new-password"
                placeholder="New password"
                value={pwNew}
                onChange={(e) => setPwNew(e.target.value)}
                style={{ maxWidth: 220 }}
              />
              <input
                type="password"
                autoComplete="new-password"
                placeholder="Confirm new password"
                value={pwConfirm}
                onChange={(e) => setPwConfirm(e.target.value)}
                style={{ maxWidth: 220 }}
              />
              <button
                className="btn"
                disabled={pwBusy || !supabaseConfigured}
                onClick={async () => {
                  setPwMsg('')
                  setPwError('')
                  if (pwNew.length < 8) { setPwError('Password must be at least 8 characters.'); return }
                  if (pwNew !== pwConfirm) { setPwError('Passwords do not match.'); return }
                  setPwBusy(true)
                  try {
                    await updatePassword(pwNew)
                    setPwMsg('Password changed.')
                    setPwNew('')
                    setPwConfirm('')
                  } catch (err) {
                    setPwError(err.message || 'Could not change password.')
                  } finally {
                    setPwBusy(false)
                  }
                }}
              >
                {pwBusy ? 'Saving…' : 'Change password'}
              </button>
            </div>
          </CollapsibleCard>
        )}
      </div>
    </div>
  )
}
