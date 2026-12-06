// Out-of-band OAuth bootstrap — the paste-code alternative to the QR flow in
// qr-login.ts, mirroring the official app's UrnIetfMobileVerifyStrategy
// (canvas-ios Core/Core/Features/Login/MobileVerify.swift):
//
//   redirectUri = "urn:ietf:wg:oauth:2.0:oob"
//
// That strategy is defined but not wired up in the app; the shipped app uses
// `<login host>/canvas/login` as the redirect and watches its webview. A CLI has
// no webview, so the code is printed by Canvas and pasted back here.
//
// Protocol details follow the official client, not the third-party reference
// script: mobile_verify carries `domain` and `user_agent`, plus a matching
// `User-Agent` header (GetMobileVerifyRequest), the auth URL carries `mobile=1`
// and no `state` (LoginWebRequest), and the token POST is form-encoded with the
// oob redirect_uri replayed.

import {
  CODE_PARAMS,
  OOB_REDIRECT_URI,
  QrLoginError,
  exchangeAuthCode,
  fetchMobileClient,
  mobileIdentity,
  normalizeDomain,
  type ExchangeResult,
  type GrantFamily,
  type MobileClient,
} from './qr-login.js';

// Canvas's registered out-of-band redirect for native clients; declared in
// qr-login.ts, which owns the token exchange that always replays it.
export { OOB_REDIRECT_URI };

// Inferring the login host: the official client only ever talks to these three
// (GetSSOLogin accepted hosts). A bare domain carries no hint, so non-prod
// Instructure suffixes pick the matching non-prod host.
const SSO_HOST = 'sso.canvaslms.com';
const SSO_HOST_BETA = 'sso.beta.canvaslms.com';
const SSO_HOST_TEST = 'sso.test.canvaslms.com';

export function ssoHostFor(domain: string): string {
  const host = domain.toLowerCase();
  if (host.endsWith('.beta.instructure.com')) return SSO_HOST_BETA;
  if (host.endsWith('.test.instructure.com')) return SSO_HOST_TEST;
  return SSO_HOST;
}

const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

/** Accepts a bare host or a pasted URL and returns the bare host. */
export function normalizeDomainInput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') throw new QrLoginError('No Canvas domain given');
  const host = normalizeDomain(trimmed).toLowerCase();
  if (!HOSTNAME.test(host)) {
    throw new QrLoginError(`Expected a bare Canvas host, got '${trimmed}'`);
  }
  return host;
}

export function buildOobAuthUrl(baseUrl: string, clientId: string): string {
  // `mobile=1` is what the official app sends (LoginWebRequest.query); there is
  // deliberately no `state` — a manual paste has no callback to correlate.
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: OOB_REDIRECT_URI,
    mobile: '1',
  });
  return `${baseUrl}/login/oauth2/auth?${params.toString()}`;
}

/**
 * Accepts a bare code or the whole URL Canvas shows, and returns the code.
 * A pasted `error`/`error_description` pair becomes a QrLoginError instead of
 * being sent to the token endpoint as a code.
 */
export function parsePastedCode(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') throw new QrLoginError('No authorization code pasted');
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new QrLoginError(`Not a valid URL: ${trimmed}`);
  }
  const error = url.searchParams.get('error');
  if (error) {
    const description = url.searchParams.get('error_description');
    throw new QrLoginError(
      `Canvas refused authorization: ${error}${description ? ` (${description})` : ''}`,
    );
  }
  const code = CODE_PARAMS.map((key) => url.searchParams.get(key)).find(
    (value): value is string => value !== null && value !== '',
  );
  if (!code) throw new QrLoginError('Pasted URL has no code parameter');
  return code;
}

export interface OobStart {
  domain: string;
  client: MobileClient;
  authUrl: string;
}

/**
 * Half of the flow: resolve the mobile client and build the URL to open. Split
 * from `finishOobLogin` because the code can only be read after the user opens
 * that URL.
 */
export async function startOobLogin(
  rawDomain: string,
  family: GrantFamily = 'student',
): Promise<OobStart> {
  const domain = normalizeDomainInput(rawDomain);
  const client = await fetchMobileClient(domain, ssoHostFor(domain), mobileIdentity(family));
  return { domain, client, authUrl: buildOobAuthUrl(client.baseUrl, client.clientId) };
}

/** Second half: parse the pasted value and exchange it, replaying the redirect URI. */
export async function finishOobLogin(
  client: MobileClient,
  pasted: string,
): Promise<ExchangeResult> {
  return exchangeAuthCode(client, parsePastedCode(pasted), OOB_REDIRECT_URI);
}
