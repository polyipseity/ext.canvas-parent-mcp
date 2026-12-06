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

import { readEnvVar, truncateErrorMessage } from '@chrischall/mcp-utils';
import { requestSignal } from './signal.js';

const SSO_HOSTS = ['sso.canvaslms.com', 'sso.beta.canvaslms.com', 'sso.test.canvaslms.com'] as const;

export class QrLoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QrLoginError';
  }
}

export type GrantFamily = 'student' | 'teacher' | 'parent';

export const GRANT_BY_FAMILY: Readonly<Record<GrantFamily, string>> = {
  student: 'code_android',
  teacher: 'code_android_teacher',
  parent: 'code_android_parent',
};

// A real QR carries all three. Order decides which identity a mixed QR uses,
// and the student grant is the one this build ships a verified User-Agent for.
const GRANT_ORDER: readonly { key: string; family: GrantFamily }[] = [
  { key: 'code_android', family: 'student' },
  { key: 'code_android_teacher', family: 'teacher' },
  { key: 'code_android_parent', family: 'parent' },
];

export const ANDROID_CODE_PARAMS: readonly string[] = GRANT_ORDER.map((grant) => grant.key);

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
 *   3. Probe it: `curl -sS "https://sso.canvaslms.com/api/v1/mobile_verify.json?domain=canvas.instructure.com&user_agent=<urlencoded UA>"` — result 0 means accepted, result 3 means Canvas rejected the UA.
 *   4. Bump this constant, bump the date above, and update the test that pins
 *      it. A user stuck behind a new build can set CANVAS_MOBILE_USER_AGENT
 *      without waiting for a release.
 */
export const MOBILE_USER_AGENT = 'candroid/8.12.0 (300)';

// Prefixes come from canvas-android Const.kt (STUDENT_USER_AGENT,
// TEACHER_USER_AGENT, PARENT_USER_AGENT); the shape is
// "<prefix>/<version> (<build>)", per Utils.generateUserAgent.
export const UA_PREFIX: Readonly<Record<GrantFamily, string>> = {
  student: 'candroid',
  teacher: 'androidTeacher',
  parent: 'androidParent',
};

export const UA_ENV: Readonly<Record<GrantFamily, string>> = {
  student: 'CANVAS_MOBILE_USER_AGENT',
  teacher: 'CANVAS_MOBILE_USER_AGENT_TEACHER',
  parent: 'CANVAS_MOBILE_USER_AGENT_PARENT',
};

export interface MobileIdentity {
  readonly family: GrantFamily;
  readonly userAgent: string;
}

export function mobileIdentity(
  family: GrantFamily,
  env: Record<string, string | undefined> = process.env,
): MobileIdentity {
  const override = readEnvVar(UA_ENV[family], { env });
  if (override) return { family, userAgent: override };
  if (family === 'student') return { family, userAgent: MOBILE_USER_AGENT };
  throw new QrLoginError(
    `The ${family} app's User-Agent is not bundled. Set ${UA_ENV[family]} to ` +
      `"${UA_PREFIX[family]}/<version> (<build>)", reading both numbers from that app's ` +
      'store listing, then run the helper again.',
  );
}

export interface ParsedQr {
  readonly ssoHost: string;
  readonly domain: string;
  readonly code: string;
  readonly family: GrantFamily;
}

export interface ParseOptions {
  /**
   * Domain to use when the URL carries an Android grant but no `domain`
   * parameter. The CLI supplies CANVAS_BASE_URL here. A pasted webview
   * `<login host>/canvas/login?code=…` URL carries no Android grant; that shape
   * belongs to the `--oob` paste path, not this parser.
   */
  fallbackDomain?: string;
  /**
   * Redeem this app's grant even when the QR carries several. A real QR carries
   * all three, so without this the first entry in GRANT_ORDER (student) wins.
   */
  family?: GrantFamily;
}

// Both queried by the official client: `code` for Student/Parent/Horizon,
// `code_ios_teacher` for the Teacher app (GetSSOLogin.codeForApp). Shared with
// oob-login.ts, which accepts the same params in a pasted URL.
export const CODE_PARAMS = ['code', 'code_ios_teacher'] as const;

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
  const wanted = options.family;
  const grant = GRANT_ORDER.filter((candidate) => wanted === undefined || candidate.family === wanted)
    .map((candidate) => ({
      family: candidate.family,
      value: url.searchParams.get(candidate.key),
    }))
    .find((candidate) => candidate.value !== null && candidate.value !== '');
  if (!grant || grant.value === null) {
    if (wanted !== undefined) {
      throw new QrLoginError(
        `QR URL has no ${wanted} grant (${GRANT_BY_FAMILY[wanted]}); it carries another ` +
          'Canvas app\'s grant. Drop --family to redeem whichever grant it has.',
      );
    }
    throw new QrLoginError(
      `QR URL has no Android grant (${ANDROID_CODE_PARAMS.join(', ')}); ` +
        'this helper signs in as one of the Canvas Android apps',
    );
  }
  return {
    ssoHost: url.hostname,
    domain: normalizeDomain(domain),
    code: grant.value,
    family: grant.family,
  };
}

export function normalizeDomain(raw: string): string {
  const stripped = raw.replace(/^https?:\/\//, '').replace(/\/$/, '');
  return stripped;
}

function readResult(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;
    return undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
    throw new QrLoginError(
      `mobile_verify returned a non-numeric result: '${truncateErrorMessage(trimmed, 40)}'`,
    );
  }
  throw new QrLoginError(`mobile_verify returned an unexpected result type: ${typeof value}`);
}

export interface MobileClient {
  readonly baseUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly family: GrantFamily;
  readonly userAgent: string;
}

export async function fetchMobileClient(
  domain: string,
  ssoHost: string,
  identity: MobileIdentity,
): Promise<MobileClient> {
  const url =
    `https://${ssoHost}/api/v1/mobile_verify.json?domain=${encodeURIComponent(domain)}` +
    `&user_agent=${encodeURIComponent(identity.userAgent)}`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': identity.userAgent },
    signal: requestSignal(),
  });
  if (res.status === 401 || res.status === 403) {
    const body = truncateErrorMessage(await res.text(), 200);
    throw new QrLoginError(
      `mobile_verify refused the request (${res.status} ${res.statusText}). Canvas gates the ` +
        `mobile client on the User-Agent, so ${UA_ENV[identity.family]} is the first thing to check: ` +
        `${body}`,
    );
  }
  if (!res.ok) {
    // Fleet-shared sanitizer: redacts Bearer tokens/JWTs FIRST, then truncates,
    // so upstream error bodies can't leak secrets into the thrown message.
    const body = truncateErrorMessage(await res.text(), 200);
    throw new QrLoginError(`mobile_verify failed: ${res.status} ${res.statusText}: ${body}`);
  }
  const data = (await res.json()) as {
    authorized?: boolean;
    result?: unknown;
    base_url?: string;
    client_id?: string;
    client_secret?: string;
  };
  const result = readResult(data.result);
  if (result === 2) {
    throw new QrLoginError(
      `'${domain}' does not allow mobile app sign-in (mobile_verify result 2). ` +
        'Use a personal access token or the browser sessions mode instead.',
    );
  }
  if (result === 3) {
    throw new QrLoginError(
      `Canvas rejected the mobile User-Agent (mobile_verify result 3). ` +
        'Set CANVAS_MOBILE_USER_AGENT to the current Canvas Student app value, ' +
        'e.g. "candroid/<version> (<build>)".',
    );
  }
  if (result !== undefined && result !== 0) {
    throw new QrLoginError(`mobile_verify refused '${domain}' (result ${result}).`);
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
    family: identity.family,
    userAgent: identity.userAgent,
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
      'User-Agent': client.userAgent,
    },
    body,
  });
  if (!res.ok) {
    // The token endpoint can echo the POSTed client_secret/code in its error
    // body — redact (then truncate) before surfacing, matching the client.ts
    // OAuth refresh path.
    const errorBody = truncateErrorMessage(await res.text(), 200);
    throw new QrLoginError(`Token exchange failed: ${res.status} ${res.statusText}: ${errorBody}`);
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
  const client = await fetchMobileClient(parsed.domain, parsed.ssoHost, mobileIdentity(parsed.family));
  try {
    const tokens = await exchangeAuthCode(client, parsed.code);
    return { ...client, ...tokens };
  } catch (err) {
    if (isExpiredCodeExchange(err)) {
      throw new QrLoginError(
        `${err.message}\n` +
          'A QR works once and expires after ten minutes. A fresh QR that fails the same way ' +
          'carries a grant this account cannot redeem.',
      );
    }
    throw err;
  }
}
