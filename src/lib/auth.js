import { supabase, supabaseConfigured } from './supabase.js'

// Auth: Supabase Auth, email + password only. No public signup — an Admin
// creates the Auth user (Supabase Dashboard -> Authentication -> Add user),
// then inserts the matching profiles row. See README.md.
// Admin MFA is TOTP via Supabase Auth (enroll / verify below). Admins must
// enroll before daily use; the app shows a reminder until mfa_enrolled.

export async function getSession() {
  if (!supabaseConfigured) return null
  const { data } = await supabase.auth.getSession()
  return data.session ?? null
}

// Returns the profile row, or null when there is no row for this
// login. A missing row and a deactivated row are different problems
// (bug hunt L-2) — callers that need to tell them apart use
// requireActiveProfile, which reads the row itself.
export async function getProfile(userId) {
  if (!supabaseConfigured || !userId) return null
  // profiles_read masks email/mfa/chat-seen for other people
  // (migration 036, M-10); for your own row it returns everything.
  // Pre-migration the view doesn't exist — fall back to the table.
  let { data, error } = await supabase
    .from('profiles_read')
    .select('*')
    .eq('id', userId)
    .single()
  if (error && (error.code === 'PGRST205' || error.code === '42P01')) {
    ;({ data, error } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .single())
  }
  if (error) return null
  return data
}

export async function signIn(email, password) {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password })
  if (error) throw error
  return data
}

export async function signOut() {
  await supabase.auth.signOut()
}

// --- Set / change password --------------------------------------------------
// Used by (a) an invited user arriving via the Supabase invite link — they
// have a session but no password yet, so they must set one before they can
// sign in normally; (b) "Forgot password?" (see requestPasswordReset below);
// (c) Settings > Change password for a signed-in user.
// Never invent a password for a user — they always choose their own.
export async function updatePassword(newPassword) {
  if (!supabaseConfigured) throw new Error('Supabase is not connected.')
  if (!newPassword || newPassword.length < 8) {
    throw new Error('Password must be at least 8 characters.')
  }
  const { data, error } = await supabase.auth.updateUser({ password: newPassword })
  if (error) throw error
  return data
}

// Sends a password-reset email. The link returns to THIS app's origin
// (bug hunt L-19 — it was hardcoded to the production domain, which
// breaks silently if the domain ever moves). Requesting the reset
// from the live app gives the live origin, so it still works on a
// phone. The app shows the Set-password screen when that link lands
// (see isInviteOrRecoveryCallback).
export async function requestPasswordReset(email) {
  if (!supabaseConfigured) throw new Error('Supabase is not connected.')
  const origin = typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : 'https://pickup-outfitters-ops.vercel.app'
  const { data, error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
    redirectTo: `${origin}/`,
  })
  if (error) throw error
  return data
}

// True when the current URL is a Supabase invite / recovery callback:
// Supabase puts the session in the URL hash, e.g.
// #access_token=...&type=invite or #access_token=...&type=recovery
// (supabase-js parses that hash into a session on load).
export function isInviteOrRecoveryCallback() {
  if (typeof window === 'undefined') return false
  const hash = window.location.hash || ''
  return hash.includes('type=invite') || hash.includes('type=recovery')
}

// Remove the auth tokens from the address bar after handling a callback,
// so a refresh does not re-trigger the set-password screen.
export function clearAuthHash() {
  if (typeof window === 'undefined') return
  if (!window.location.hash) return
  window.history.replaceState(null, '', window.location.pathname + window.location.search)
}

// Throws if the profile is missing or deactivated — with different
// messages for each (L-2), and signs the session out either way so a
// refresh doesn't loop back into a half-signed-in state (L-20). RLS
// also blocks data for deactivated users; this is the visible check.
export async function requireActiveProfile(user) {
  const profile = await getProfile(user.id)
  if (!profile) {
    await supabase.auth.signOut()
    throw new Error(
      'This login has no shop profile yet. An Admin must add you before you can sign in (see README.md).'
    )
  }
  if (!profile.active) {
    await supabase.auth.signOut()
    throw new Error('This account has been deactivated. Contact an Admin.')
  }
  return profile
}

// --- Admin MFA (TOTP) -------------------------------------------------------
// Enroll returns { factorId, qrCode, secret } — show qrCode to the Admin,
// have them scan it in an authenticator app, then call verifyMfaEnroll.
export async function enrollMfa() {
  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: 'totp',
    friendlyName: 'Pickup Outfitters Admin',
  })
  if (error) throw error
  return data // data.totp.qr_code (SVG), data.totp.secret, data.id
}

export async function verifyMfaEnroll(factorId, code) {
  const { data, error } = await supabase.auth.mfa.challengeAndVerify({
    factorId,
    code,
  })
  if (error) throw error
  return data
}

export async function verifyMfa(factorId, code) {
  const { data, error } = await supabase.auth.mfa.verify({
    factorId,
    code,
  })
  if (error) throw error
  return data
}

export async function listMfaFactors() {
  const { data, error } = await supabase.auth.mfa.listFactors()
  if (error) throw error
  return data
}
