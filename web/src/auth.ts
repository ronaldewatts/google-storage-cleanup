// Google sign-in for a static site, using Google Identity Services (GIS).
//
// Two separate pieces, because Google splits them:
//  * Sign In With Google  -> who the user is (openid/email/profile). Persisted by
//    remembering the account locally and letting GIS auto-select it on the next
//    visit, so returning users are signed in without clicking.
//  * Token client          -> a short-lived (1h) access token for the Drive
//    "about" endpoint, which reports the account's storage quota. Uses the
//    non-sensitive drive.file scope, so no Google verification is needed.
// There is no server, so there are no refresh tokens and nothing is stored
// anywhere but this browser.

declare const google: any;

export interface Account { email: string; name: string; picture: string }
export interface Quota { usage: number; limit: number; driveTrash?: number }

export const CLIENT_ID: string = import.meta.env.VITE_GOOGLE_CLIENT_ID ?? "";
const KEY = "account";

let gisReady: Promise<void> | null = null;
function loadGis(): Promise<void> {
  return gisReady ??= new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client"; s.async = true;
    s.onload = () => res(); s.onerror = () => rej(new Error("could not load Google sign-in"));
    document.head.append(s);
  });
}

export const savedAccount = (): Account | null => JSON.parse(localStorage.getItem(KEY) ?? "null");

function decodeJwt(jwt: string): any {
  const b64 = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(decodeURIComponent(escape(atob(b64))));
}

/** Render the Google button and silently re-sign-in a remembered account. */
export async function initSignIn(buttonEl: HTMLElement, onChange: (a: Account | null) => void) {
  if (!CLIENT_ID) return;
  await loadGis();
  google.accounts.id.initialize({
    client_id: CLIENT_ID,
    auto_select: true,                   // returning user: no click needed
    use_fedcm_for_prompt: true,
    callback: (resp: { credential: string }) => {
      const c = decodeJwt(resp.credential);
      const a: Account = { email: c.email, name: c.name ?? c.email, picture: c.picture ?? "" };
      localStorage.setItem(KEY, JSON.stringify(a));
      onChange(a);
    },
  });
  google.accounts.id.renderButton(buttonEl, { theme: "outline", size: "medium", text: "signin_with" });
  if (savedAccount()) google.accounts.id.prompt();   // refresh the session quietly
}

export function signOut(onChange: (a: Account | null) => void) {
  const a = savedAccount();
  localStorage.removeItem(KEY);
  if (a) forgetAccount(a.email);   // sign-out revokes consent, so drop it all
  if (typeof google !== "undefined") {
    google.accounts.id.disableAutoSelect();
    if (a) google.accounts.oauth2.revoke?.(a.email, () => {});
  }
  onChange(null);
}

// Per-account state kept in localStorage so a return visit can check storage
// without asking again:
//   token:<email>    the 1-hour access token (drive.file scope only) and its expiry
//   consent:<email>  set once the user has approved the Drive permission
//   quota:<email>    the last reading, shown immediately on return
const tokenKey = (e: string) => `token:${e}`, consentKey = (e: string) => `consent:${e}`, quotaKey = (e: string) => `quota:${e}`;
type Token = { value: string; expires: number };

export interface SavedQuota extends Quota { at: number }
export const savedQuota = (email: string): SavedQuota | null => JSON.parse(localStorage.getItem(quotaKey(email)) ?? "null");
export const hasConsent = (email: string) => !!localStorage.getItem(consentKey(email));

function validToken(email: string): Token | null {
  const t: Token | null = JSON.parse(localStorage.getItem(tokenKey(email)) ?? "null");
  return t && Date.now() < t.expires ? t : null;
}

export function forgetAccount(email: string) {
  for (const k of [tokenKey(email), consentKey(email), quotaKey(email)]) localStorage.removeItem(k);
}

/** Why a check could not run without the user: they must click. */
export class NeedsClick extends Error {}

function requestToken(email: string): Promise<Token> {
  return new Promise((res, rej) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: "https://www.googleapis.com/auth/drive.file",
      login_hint: email,
      prompt: "",                         // no consent screen once granted
      callback: (r: any) => r.error ? rej(new Error(r.error_description ?? r.error))
        : res({ value: r.access_token, expires: Date.now() + (r.expires_in - 60) * 1000 }),
      // popup_failed_to_open: the browser blocked it because there was no click.
      error_callback: (e: any) => rej(e?.type === "popup_failed_to_open"
        ? new NeedsClick("popup blocked") : new Error(e?.message ?? e?.type ?? "cancelled")),
    });
    client.requestAccessToken();
  });
}

/**
 * Read the account's storage quota.
 *  interactive=false: only proceeds if it can without new consent — a saved
 *    token, or (after first consent) a popup the browser may block.
 *  interactive=true: from a click; shows Google's consent window if needed.
 */
export async function fetchQuota(email: string, interactive: boolean): Promise<SavedQuota> {
  let t = validToken(email);
  if (!t) {
    if (!interactive && !hasConsent(email)) throw new NeedsClick("first-time consent");
    await loadGis();
    t = await requestToken(email);
    localStorage.setItem(tokenKey(email), JSON.stringify(t));
    localStorage.setItem(consentKey(email), "1");
  }
  const r = await fetch("https://www.googleapis.com/drive/v3/about?fields=storageQuota",
    { headers: { Authorization: `Bearer ${t.value}` } });
  if (r.status === 401) { localStorage.removeItem(tokenKey(email)); return fetchQuota(email, interactive); }
  if (!r.ok) throw new Error(`Drive returned ${r.status}`);
  const q = (await r.json()).storageQuota;
  // usageInDriveTrash: space Drive's Trash still uses (it counts toward the same 15 GB).
  const out = { usage: Number(q.usage), limit: Number(q.limit), driveTrash: Number(q.usageInDriveTrash ?? 0), at: Date.now() };
  localStorage.setItem(quotaKey(email), JSON.stringify(out));
  return out;
}
