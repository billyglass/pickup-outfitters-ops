// Dark mode (night mode, Dec 7) — one shared pattern with the other
// per-user localStorage maps in this app (collapse.js, crm.js): one key,
// keyed by user id, so Bill testing dark mode does not change Jeff's
// view and vice versa. Dark is stored as `true`; light is the DEFAULT
// and is stored as absence (the key is removed, not stored as false),
// so the map only ever holds who actually turned dark mode on. An
// unknown user, a missing map, or corrupt stored JSON all read as
// light — never throw on a UI preference.

export const LS_DARK_MODE = 'po_ops_dark_mode_v1'
export const DARK_MODE_FALLBACK_USER = 'shared'

export function readDarkModeMap() {
  try {
    const raw = localStorage.getItem(LS_DARK_MODE)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function writeDarkModeMap(map) {
  try {
    localStorage.setItem(LS_DARK_MODE, JSON.stringify(map || {}))
  } catch {
    // Private mode / storage full / unavailable — the toggle just won't
    // persist for this session. Never throw on a UI preference.
  }
}

export function getDarkMode(map, userId) {
  return !!(map || {})[userId || DARK_MODE_FALLBACK_USER]
}

// Returns a NEW map with the user's dark mode set. Dark is stored as
// `true`; switching back to light REMOVES the entry.
export function withDarkMode(map, userId, on) {
  const key = userId || DARK_MODE_FALLBACK_USER
  const next = { ...(map || {}) }
  if (on) next[key] = true
  else delete next[key]
  return next
}
