// Deep global search over the loaded app state (bug hunt H-17/H-25/
// H-26, Dec 21).
//
// This used to run seven parallel PostgREST queries with .limit(20),
// a 200-most-recent client scan for previous numbers / walk-ins /
// snapshot VINs, unescaped .or() filters (a comma in "Smith, John"
// broke the syntax), and errors swallowed — partial results looked
// complete, which is exactly the Nov 19 "customer shows, tickets
// don't" report. Since H-27 the whole dataset is loaded (paginated),
// so search runs in memory over ALL of it: every age of ticket,
// previous numbers, walk-in name/phone, snapshot VIN, line items,
// contacts — no truncation, no query syntax to break, no silent
// partial results. Freshness is the same as every other screen: the
// state as of the last load (the app reloads after every action, and
// re-runs search after bill/issue from a result row).
//
// Searches INSIDE quotes and invoices, not just their titles:
//  - VIN full / last 6 / last 8 — via the vehicles table AND via the
//    vehicle_snapshot stored on each ticket (so a ticket still matches
//    after the vehicle record is edited or deleted).
//  - Part number and description text in quote/invoice lines.
//  - Customer/company, contact name/email/phone (digits compare, so
//    3148920032 finds a stored (314) 892-0032).
//  - Quote number, invoice number, previous_numbers, PO number,
//    fleet/unit, salesperson name, walk-in snapshot name/phone/email.
// Returns { customers, contacts, vehicles, tickets } with tickets as
// unified previews { type, ticket, customer, vin, salesperson, match },
// newest first. Filters (date range, salesperson, customer, record
// type, status) apply client-side on the matched set. No costs,
// margins, or payments are ever returned — invoice rows come from the
// same masked invoices_read feed as the rest of the app (batch 5).
import { normalizeVin } from './csv.js'
import { phoneMatches } from './phones.js'
import { ticketCustomerName, isWalkInTicket, customerTypeOf, ticketDateStr } from './tickets.js'

export function searchState(query, state, filters = {}) {
  const q = String(query || '').trim()
  if (!q) return { customers: [], contacts: [], vehicles: [], tickets: [] }
  const lower = q.toLowerCase()
  const vin = normalizeVin(q)
  const vinTail6 = vin.length >= 6 ? vin.slice(-6) : ''
  const vinTail8 = vin.length >= 8 ? vin.slice(-8) : ''
  const vinMatches = (candidate) => {
    const n = normalizeVin(candidate)
    if (!n || !vin) return false
    return n.includes(vin) || (vinTail6 && n.endsWith(vinTail6)) || (vinTail8 && n.endsWith(vinTail8))
  }
  const contains = (value) => !!lower && String(value || '').toLowerCase().includes(lower)
  // Walk-in tickets have no customer record — their name lives in the
  // snapshot, so the display name comes from the ticket itself.
  const customerName = (t) => ticketCustomerName(t, state.customers)
  const vehicleById = new Map((state.vehicles || []).map((v) => [v.id, v]))
  const ticketVin = (t) => t.vehicle_snapshot?.vin || vehicleById.get(t.vehicle_id)?.vin || ''
  const salespersonNames = (t) => (t.salesperson_ids || [])
    .map((id) => state.profiles?.find((p) => p.id === id)?.name || '')
    .filter(Boolean).join(', ')
  // Profiles whose name matches the query — searching a salesperson's
  // name finds their tickets (any of a ticket's salespeople counts).
  const matchedSalespersonIds = lower
    ? new Set((state.profiles || []).filter((p) => contains(p.name)).map((p) => p.id))
    : new Set()
  const isSalespersonMatch = (t) => (t.salesperson_ids || []).some((id) => matchedSalespersonIds.has(id))
  // Does the query match a walk-in ticket's snapshot name / phone?
  const walkInMatches = (t) => {
    if (!isWalkInTicket(t) || !lower) return false
    const s = t.customer_snapshot || {}
    // The phone compares on digits, so typing 3148920032 finds a stored
    // (314) 892-0032; names and email compare as plain text.
    if (phoneMatches(q, s.phone)) return true
    return [s.contact_name, s.company, s.email].some(contains)
  }

  // Customers by company name. A customer-name match must also pull
  // that customer's tickets and vehicles — otherwise searching a
  // customer shows the customer but none of their quotes, invoices,
  // or vehicles (the Nov 19 report).
  const customers = (state.customers || []).filter((c) =>
    contains(c.company) &&
    (!filters.customerType || customerTypeOf(c) === filters.customerType)
  )
  const matchedCustomerIds = new Set(customers.map((c) => c.id))
  // Contacts by name / email / phone — their customer's tickets come
  // with them.
  const contacts = (state.contacts || []).filter((c) =>
    contains(c.name) || contains(c.email) || contains(c.phone) || phoneMatches(q, c.phone)
  )
  const contactCustomerIds = new Set(contacts.map((c) => c.customer_id).filter(Boolean))

  const vehicles = (state.vehicles || []).filter((v) =>
    (vinMatches(v.vin) ||
    contains(v.fleet_unit) ||
    contains(v.bed_size) ||
    contains(v.color) ||
    matchedCustomerIds.has(v.customer_id)) &&
    // M-17: the Retail/Fleet filter applies to vehicles and tickets
    // too, not just the customer group.
    (!filters.customerType ||
      customerTypeOf((state.customers || []).find((c) => c.id === v.customer_id)) === filters.customerType)
  )
  // Only VIN-matched vehicles pull their tickets in as a VIN match —
  // a vehicle that matched by color or by belonging to the searched
  // customer must not relabel that customer's tickets.
  const vinVehicleIds = new Set(
    (state.vehicles || []).filter((v) => vinMatches(v.vin)).map((v) => v.id)
  )

  // Line items indexed by parent ticket. Local-mode tickets also
  // carry embedded lines; the flat arrays exist in both modes.
  const linesByParent = new Map()
  const indexLines = (lines, key) => {
    for (const l of lines || []) {
      const parentId = l[key]
      if (!parentId) continue
      if (!linesByParent.has(parentId)) linesByParent.set(parentId, [])
      linesByParent.get(parentId).push(l)
    }
  }
  indexLines(state.quoteLines, 'quote_id')
  indexLines(state.invoiceLines, 'invoice_id')
  const matchedLine = (t) => (linesByParent.get(t.id) || t.lines || [])
    .find((l) => contains(l.description) || contains(l.part_number))

  const tickets = []
  const pushTicket = (type, t, match) =>
    tickets.push({ type, ticket: t, customer: customerName(t), vin: ticketVin(t), salesperson: salespersonNames(t), match })
  // Most specific match wins the label: the thing the user typed
  // (VIN, number, PO) before the things it merely relates to
  // (customer, salesperson, a line that mentions it).
  const classify = (type, t) => {
    if (vinMatches(ticketVin(t)) || (t.vehicle_id && vinVehicleIds.has(t.vehicle_id))) return 'VIN'
    if (contains(t.vehicle_snapshot?.fleet_unit) || contains(vehicleById.get(t.vehicle_id)?.fleet_unit)) return 'Fleet/unit'
    if ((t.previous_numbers || []).some(contains)) return 'Previous invoice number'
    if (contains(t.number) || contains(t.po_number)) return 'Number / PO'
    if (walkInMatches(t)) return 'Walk-in name / phone'
    if (t.customer_id && matchedCustomerIds.has(t.customer_id)) return 'Customer'
    if (t.customer_id && contactCustomerIds.has(t.customer_id)) return 'Contact'
    if (isSalespersonMatch(t)) return 'Salesperson'
    const line = matchedLine(t)
    if (line) return `Line item: ${line.description || line.part_number || ''}`.trim()
    return ''
  }
  for (const t of state.quotes || []) {
    const match = classify('quote', t)
    if (match) pushTicket('quote', t, match)
  }
  for (const t of state.invoices || []) {
    const match = classify('invoice', t)
    if (match) pushTicket('invoice', t, match)
  }
  // Deterministic order: newest first (the old .limit(20) queries had
  // no ORDER BY at all — an arbitrary 20, the rest looked nonexistent).
  tickets.sort((a, b) =>
    String(ticketDateStr(b.ticket)).localeCompare(String(ticketDateStr(a.ticket))) ||
    String(b.ticket.created_at || '').localeCompare(String(a.ticket.created_at || '')) ||
    String(a.ticket.number || '').localeCompare(String(b.ticket.number || ''))
  )
  customers.sort((a, b) => String(a.company || '').localeCompare(String(b.company || '')))
  vehicles.sort((a, b) =>
    String(b.created_at || '').localeCompare(String(a.created_at || '')) ||
    String(a.vin || '').localeCompare(String(b.vin || ''))
  )
  return { customers, contacts, vehicles, tickets: applyTicketFilters(tickets, filters, state.customers) }
}

export function applyTicketFilters(tickets, filters = {}, customers = []) {
  const typeByCustomerId = new Map((customers || []).map((c) => [c.id, customerTypeOf(c)]))
  return (tickets || []).filter((r) => {
    const t = r.ticket
    if (filters.type && r.type !== filters.type) return false
    if (filters.status && t.status !== filters.status) return false
    // M-17: Retail/Fleet filters tickets by their customer's type.
    // A walk-in ticket has no customer record — walk-ins are retail.
    if (filters.customerType) {
      const type = t.customer_id ? typeByCustomerId.get(t.customer_id) : 'Retail'
      if (type !== filters.customerType) return false
    }
    if (filters.customerId === 'walk-in' && t.customer_id) return false
    if (filters.customerId && filters.customerId !== 'walk-in' && t.customer_id !== filters.customerId) return false
    if (filters.salespersonId && !(t.salesperson_ids || []).includes(filters.salespersonId)) return false
    const d = ticketDateStr(t)
    if (filters.from && d < filters.from) return false
    if (filters.to && d > filters.to) return false
    return true
  })
}
