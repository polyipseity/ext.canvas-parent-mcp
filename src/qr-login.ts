// Canvas mobile QR login flow — the QR and mobile_verify steps mirror the
// canvas-ios reference implementation
// (Core/Core/Features/Login/{MobileVerify,APIOAuth,GetSSOLogin}.swift); the
// token exchange follows the Canvas Android app.
//
// 1. The QR encodes:    https://sso.canvaslms.com/canvas/login?domain=<host>&code_android=<one-time>
// 2. mobile_verify.json hands out the mobile client_id/client_secret for that domain.
// 3. POST /login/oauth2/token (authorization_code grant) trades the code for access+refresh tokens.
//
// Once we have the refresh_token + client_id + client_secret, the existing CanvasClient
// OAuth refresh path takes over for ongoing use.

import { truncateErrorMessage } from '@chrischall/mcp-utils';
import { requestSignal } from './signal.js';

const SSO_HOSTS = ['sso.canvaslms.com', 'sso.beta.canvaslms.com', 'sso.test.canvaslms.com'] as const;

export class QrLoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QrLoginError';
  }
}

export interface ParsedQr {
  ssoHost: string;
  domain: string;
  code: string;
}

export interface ParseOptions {
  /**
   * Domain to use when the URL carries an Android grant but no `domain`
   * parameter. The CLI supplies CANVAS_BASE_URL here. A pasted webview
   * `<login host>/canvas/login?code=…` URL carries no Android grant; that shape
   * belongs to the `--oob` paste path, not this parser.
   */
  fallbackDomain?: string;
}

// Both queried by the official client: `code` for Student/Parent/Horizon,
// `code_ios_teacher` for the Teacher app (GetSSOLogin.codeForApp). Shared with
// oob-login.ts, which accepts the same params in a pasted URL.
export const CODE_PARAMS = ['code', 'code_ios_teacher'] as const;

// Canvas mints one grant per app per platform (canvas-android QRLogin.kt) and a
// QR carries them all at once. We sign in as the Student Android app, so only
// its family can be redeemed.
export const ANDROID_CODE_PARAMS = [
  'code_android',
  'code_android_teacher',
  'code_android_parent',
] as const;

/**
 * Canvas Student Android identity. Canvas hands the mobile OAuth client only to
 * a User-Agent it recognises, so this string is protocol, not cosmetics.
 *
 * Format: "<prefix>/<versionName> (<versionCode>)"; the student app's prefix is
 * `candroid` (canvas-android `Const.STUDENT_USER_AGENT`). The teacher and parent
 * apps send `androidTeacher` and `androidParent` instead.
 *
 * Current value: student 8.12.0, build 300 — established 2026-12-05 from traffic
 * captured by github.com/aiham4/canvas-cli-nix against Canvas Student 8.12.0.
 * Re-probe with step 3 (below) before trusting it; a result of 3 means this
 * value is stale.
 *
 * How to refresh:
 *   1. Read the current versionName/versionCode from the Play Store listing
 *      (`com.instructure.candroid`), from `aapt dump badging <apk> | head -1`,
 *      or from the release tags of github.com/instructure/canvas-android.
 *   2. Compose "candroid/<versionName> (<versionCode>)".
 *   3. Probe it: `curl -sS "https://sso.canvaslms.com/api/v1/mobile_verify.json
 *      ?domain=canvas.instructure.com&user_agent=<urlencoded UA>"` — result 0
 *      means accepted, result 3 means Canvas rejected the UA.
 *   4. Bump this constant, bump the date above, and update the test that pins
 *      it. A user stuck behind a new build can set CANVAS_MOBILE_USER_AGENT
 *      (`mobileUserAgent()` below) without waiting for a release.
 */
export const MOBILE_USER_AGENT = 'candroid/8.12.0 (300)';

export function mobileUserAgent(): string {
  const override = process.env.CANVAS_MOBILE_USER_AGENT?.trim();
  return override ? override : MOBILE_USER_AGENT;
}

export function parseQrLoginUrl(qrUrl: string, options: ParseOptions = {}): ParsedQr {
  let url: URL;
  try {
    url = new URL(qrUrl);
  } catch {
    throw new QrLoginError(`Not a valid URL: ${qrUrl}`);
  }
  if (url.protocol !== 'https:') {
    throw new QrLoginError(`QR URL must be https, got ${url.protocol}`);
  }
  if (!(SSO_HOSTS as readonly string[]).includes(url.hostname)) {
    throw new QrLoginError(
      `Unrecognized SSO host '${url.hostname}'; expected one of ${SSO_HOSTS.join(', ')}`,
    );
  }
  if (url.pathname !== '/canvas/login') {
    throw new QrLoginError(`Expected path /canvas/login, got '${url.pathname}'`);
  }
  const rawDomain = url.searchParams.get('domain');
  const fallback =
    options.fallbackDomain === undefined ? undefined : normalizeDomain(options.fallbackDomain);
  const domain = rawDomain ?? fallback;
  if (!domain) {
    throw new QrLoginError(
      "QR URL is missing 'domain' query parameter (CANVAS_BASE_URL supplies the " +
        'domain for a QR URL that carries none)',
    );
  }
  const code = ANDROID_CODE_PARAMS.map((key) => url.searchParams.get(key)).find(
    (value): value is string => value !== null && value !== '',
  );
  if (!code) {
    throw new QrLoginError(
      'QR URL has no Android grant (code_android); this helper signs in as the Canvas Android app',
    );
  }
  return { ssoHost: url.hostname, domain: normalizeDomain(domain), code };
}

export function normalizeDomain(raw: string): string {
  const stripped = raw.replace(/^https?:\/\//, '').replace(/\/$/, '');
  return stripped;
}

export interface MobileClient {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
}

export async function fetchMobileClient(
  domain: string,
  ssoHost: string,
  userAgent = mobileUserAgent(),
): Promise<MobileClient> {
  const url =
    `https://${ssoHost}/api/v1/mobile_verify.json?domain=${encodeURIComponent(domain)}` +
    `&user_agent=${encodeURIComponent(userAgent)}`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': userAgent },
    signal: requestSignal(),
  });
  if (!res.ok) {
    // Fleet-shared sanitizer: redacts Bearer tokens/JWTs FIRST, then truncates,
    // so upstream error bodies can't leak secrets into the thrown message.
    const body = truncateErrorMessage(await res.text(), 200);
    throw new QrLoginError(`mobile_verify failed: ${res.status} ${res.statusText}: ${body}`);
  }
  const data = (await res.json()) as {
    authorized?: boolean;
    result?: number;
    base_url?: string;
    client_id?: string;
    client_secret?: string;
  };
  if (data.result === 2) {
    throw new QrLoginError(
      `'${domain}' does not allow mobile app sign-in (mobile_verify result 2). ` +
        'Use a personal access token or the browser sessions mode instead.',
    );
  }
  if (data.result === 3) {
    throw new QrLoginError(
      `Canvas rejected the mobile User-Agent (mobile_verify result 3). ` +
        'Set CANVAS_MOBILE_USER_AGENT to the current Canvas Student app value, ' +
        'e.g. "candroid/<version> (<build>)".',
    );
  }
  if (data.result !== undefined && data.result !== 0) {
    throw new QrLoginError(`mobile_verify refused '${domain}' (result ${data.result}).`);
  }
  if (data.authorized !== true) {
    throw new QrLoginError(
      `mobile_verify returned not authorized for domain '${domain}'. ` +
        'The host may not allow mobile logins.',
    );
  }
  if (!data.base_url) {
    throw new QrLoginError(`mobile_verify response is missing base_url for domain '${domain}'`);
  }
  if (!data.client_id || !data.client_secret) {
    throw new QrLoginError(
      `mobile_verify response is missing mobile client credentials for domain '${domain}'`,
    );
  }
  return {
    baseUrl: data.base_url.replace(/\/$/, ''),
    clientId: data.client_id,
    clientSecret: data.client_secret,
  };
}

export interface ExchangeResult {
  accessToken: string;
  refreshToken: string;
  expiresIn?: number;
  user: { id: string; name: string };
}

/**
 * Canvas's registered out-of-band redirect for native clients. Every exchange
 * replays it: the Canvas Android app sends it unconditionally, and the OAuth
 * doc requires the same redirect_uri at exchange as at authorization
 * (doc/api/oauth.md, step 3). Declared here because this module owns the
 * exchange; `oob-login.ts` re-exports it.
 */
export const OOB_REDIRECT_URI = 'urn:ietf:wg:oauth:2.0:oob';

export async function exchangeAuthCode(
  client: MobileClient,
  code: string,
  redirectUri = OOB_REDIRECT_URI,
  userAgent = mobileUserAgent(),
): Promise<ExchangeResult> {
  // Form-encoded, with the oob redirect always present, the way the Canvas
  // Android app posts it. Canvas only hands out the mobile OAuth client to a
  // User-Agent it recognises, so the identity rides along on the exchange too.
  const body = new URLSearchParams({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  });
  const res = await fetch(`${client.baseUrl}/login/oauth2/token`, {
    method: 'POST',
    signal: requestSignal(),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': userAgent,
    },
    body,
  });
  if (!res.ok) {
    // The token endpoint can echo the POSTed client_secret/code in its error
    // body — redact (then truncate) before surfacing, matching the client.ts
    // OAuth refresh path.
    const body = truncateErrorMessage(await res.text(), 200);
    throw new QrLoginError(`Token exchange failed: ${res.status} ${res.statusText}: ${body}`);
  }
  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    user?: { id: string; name: string };
  };
  if (!data.access_token) throw new QrLoginError('Token response missing access_token');
  if (!data.refresh_token) {
    throw new QrLoginError(
      'Token response missing refresh_token — cannot persist this session. ' +
        'The QR code may be one-shot only on this Canvas instance.',
    );
  }
  if (!data.user) throw new QrLoginError('Token response missing user');
  const result: ExchangeResult = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    user: data.user,
  };
  if (data.expires_in !== undefined) result.expiresIn = data.expires_in;
  return result;
}

export interface QrLoginResult extends MobileClient, ExchangeResult {}

// The QR is single-use and expires after 10 minutes (Canvas profile page); a
// consumed or stale code comes back as a 400 from the token endpoint. Say so,
// instead of leaving the user staring at invalid_grant.
function isExpiredCodeExchange(err: unknown): err is QrLoginError {
  return err instanceof QrLoginError && /^Token exchange failed: 400/.test(err.message);
}

export async function qrLogin(qrUrl: string, options: ParseOptions = {}): Promise<QrLoginResult> {
  const parsed = parseQrLoginUrl(qrUrl, options);
  const client = await fetchMobileClient(parsed.domain, parsed.ssoHost);
  try {
    const tokens = await exchangeAuthCode(client, parsed.code);
    return { ...client, ...tokens };
  } catch (err) {
    if (isExpiredCodeExchange(err)) {
      throw new QrLoginError(
        `${err.message}\n` +
          'The QR at /profile/qr_mobile_login is single-use and expires after 10 minutes — ' +
          'generate a fresh one and retry.',
      );
    }
    throw err;
  }
}
