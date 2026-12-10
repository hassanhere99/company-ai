// Login with the OAuth 2.0 Authorization Code flow + PKCE (RFC 7636), no libraries.
//
// The access token lives in a module variable, in memory only: not in localStorage, sessionStorage
// or a cookie, so a script injected later cannot read it from storage and it is gone when the tab
// closes. The price: a page reload has no token and logs in again, which is silent while the
// identity provider's own session lasts. Only the PKCE verifier and state (useless without the
// one-time code) pass through sessionStorage, to survive the redirect to the login page.
import { config } from './config.js';

const PKCE_KEY = 'acme.pkce';
const PENDING_KEY = 'acme.pending-message';
/** Treat the token as expired this long before it really is, so a request never races the expiry. */
const EARLY_MS = 10_000;

let accessToken = null;
let expiresAt = 0;

export function base64url(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const randomString = (bytes = 32) => base64url(crypto.getRandomValues(new Uint8Array(bytes)));

/** code_challenge = BASE64URL(SHA256(verifier)) (RFC 7636, method S256). */
export async function challengeFor(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export function authorizationUrl({ challenge, state, redirectUri }) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: redirectUri,
    scope: 'openid',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  return `${config.issuer}/protocol/openid-connect/auth?${params}`;
}

const redirectUri = () => `${location.origin}/`;

/** Leave for the login page. `message` is an unsent chat message to put back afterwards. */
export async function login(message) {
  if (message) sessionStorage.setItem(PENDING_KEY, message);
  const verifier = randomString(48);
  const state = randomString(16);
  sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state }));
  location.assign(
    authorizationUrl({
      challenge: await challengeFor(verifier),
      state,
      redirectUri: redirectUri(),
    }),
  );
  return new Promise(() => undefined); // the page is going away
}

/**
 * Call once at startup. Returns 'signed-in' (a token is held), 'redirecting' (we sent the browser to
 * log in) or { error } (the login failed and the user should see why).
 */
export async function start() {
  const query = new URLSearchParams(location.search);
  if (query.has('code') || query.has('error')) {
    const saved = JSON.parse(sessionStorage.getItem(PKCE_KEY) ?? 'null');
    sessionStorage.removeItem(PKCE_KEY);
    history.replaceState(null, '', location.pathname); // the one-time code must not stay in the URL
    if (query.has('error')) return { error: query.get('error_description') ?? query.get('error') };
    if (!saved || query.get('state') !== saved.state) {
      return { error: 'Login was interrupted (state mismatch). Please try again.' };
    }
    const res = await fetch(`${config.issuer}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: config.clientId,
        code: query.get('code'),
        redirect_uri: redirectUri(),
        code_verifier: saved.verifier,
      }),
    });
    if (!res.ok) return { error: 'Login failed. Please try again.' };
    const body = await res.json();
    accessToken = body.access_token;
    expiresAt = Date.now() + body.expires_in * 1000;
    return 'signed-in';
  }
  await login();
  return 'redirecting';
}

/** True while the in-memory token is still good for a request. */
export const hasValidToken = () => accessToken !== null && Date.now() < expiresAt - EARLY_MS;

/** The message the user typed before being sent to log in again, if any (and forgets it). */
export function takePendingMessage() {
  const message = sessionStorage.getItem(PENDING_KEY);
  sessionStorage.removeItem(PENDING_KEY);
  return message;
}

/** Name and roles from the token, for display only. The API never trusts what the page decoded. */
export function whoAmI() {
  if (!accessToken) return null;
  try {
    const payload = JSON.parse(
      atob(accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')),
    );
    return {
      name: payload.name ?? payload.preferred_username ?? 'you',
      roles: payload.roles ?? [],
    };
  } catch {
    return null;
  }
}

/**
 * fetch with `Authorization: Bearer`. An expired token, or a 401 from the API, sends the user to
 * log in again (keeping the message they were sending).
 */
export async function authFetch(url, init = {}, unsentMessage) {
  if (!hasValidToken()) return login(unsentMessage);
  const res = await fetch(url, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 401) return login(unsentMessage);
  return res;
}

/** Forget the token and end the identity provider's session too. */
export function logout() {
  accessToken = null;
  expiresAt = 0;
  sessionStorage.clear();
  const params = new URLSearchParams({
    client_id: config.clientId,
    post_logout_redirect_uri: redirectUri(),
  });
  location.assign(`${config.issuer}/protocol/openid-connect/logout?${params}`);
}
