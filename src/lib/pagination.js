// Pagination for PostgREST reads (bug hunt H-27, Dec 21).
//
// PostgREST caps every response at 1,000 rows (Supabase default) and
// says nothing about it — a plain select('*') on a table that grows
// past 1,000 rows silently loses the overflow. Customers pass 1,000
// with the first QuickBooks import; invoices, lines, and payments
// follow at fleet volume. Every bulk read therefore pages with
// .range() until a short page comes back.
//
// The caller MUST give the query a stable total order (a unique
// tiebreaker like id) or pages can skip/duplicate rows when the sort
// key ties — e.g. line sort_order repeats on every ticket.

// fetchPage(from, to) -> Promise<{ data, error }> (the PostgREST
// result shape). Returns every row, in page order. Throws the first
// error encountered — a partial load must never look complete.
export async function fetchAllPages(fetchPage, pageSize = 1000) {
  const rows = []
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await fetchPage(from, from + pageSize - 1)
    if (error) throw error
    const page = data || []
    rows.push(...page)
    if (page.length < pageSize) return rows
  }
}
