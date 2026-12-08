// Team sign-in: one shared password (a Worker secret) and a signed cookie.

const COOKIE = 'mr_session';
const DAY = 86400;
const enc = new TextEncoder();

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, c => ({'+': '-', '/': '_', '=': ''}[c]));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signIn(env, password) {
  if (!env.TEAM_PASSWORD || !env.SESSION_SECRET) throw new Error('Sign-in is not configured');
  if (!safeEqual(String(password || ''), env.TEAM_PASSWORD)) return null;
  const expires = Math.floor(Date.now() / 1000) + 30 * DAY;
  const token = `${expires}.${await hmac(env.SESSION_SECRET, String(expires))}`;
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * DAY}`;
}

export const signOutCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

export async function isSignedIn(request, env) {
  const raw = (request.headers.get('Cookie') || '').split(/;\s*/).find(c => c.startsWith(COOKIE + '='));
  if (!raw || !env.SESSION_SECRET) return false;
  const [expires, sig] = raw.slice(COOKIE.length + 1).split('.');
  if (!expires || !sig || Number(expires) < Date.now() / 1000) return false;
  return safeEqual(sig, await hmac(env.SESSION_SECRET, expires));
}
