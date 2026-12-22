// Phone formatting (Nov 23, 2026): Bill wants every phone number to look
// the same — (314) 892-0032 — no matter how it was typed in.
// Format on BLUR only (never on every keystroke, so partial typing is never
// destroyed) and on SAVE as a safety net; format on READ at display sites so
// older unformatted numbers print the same way. Stored digits are never
// changed — only the punctuation around them.

export function digitsOnly(value) {
  return String(value == null ? '' : value).replace(/[^0-9]/g, '')
}

export function formatPhone(value) {
  const input = value == null ? '' : String(value)
  let d = digitsOnly(input)
  // A leading 1 (country code) is dropped: 13148920032 -> (314) 892-0032.
  if (d.length === 11 && d[0] === '1') d = d.slice(1)
  if (d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`
  // Anything else (too short, too long, empty) comes back unchanged, so a
  // half-typed number is never mangled.
  return input
}

// Does a search query match a phone? Digits compare, so typing 3148920032
// finds (314) 892-0032, and the last 4 digits alone find it too (M-33).
// But the query must actually BE a phone fragment (bug hunt M-38):
// extracting digits from any text made "A1" or "Route 66" digit-match
// nearly every contact. Rule: at least 4 digits, and nothing in the
// query but digits and phone punctuation (spaces, dashes, parens, dots,
// a leading +). A query with letters never phone-matches.
export function phoneMatches(query, phone) {
  const q = String(query || '').trim()
  const qd = digitsOnly(q)
  const pd = digitsOnly(phone)
  if (!qd || !pd) return false
  if (qd.length < 4) return false
  if (!/^[+()\-.\s\d]+$/.test(q)) return false
  return pd.includes(qd)
}
