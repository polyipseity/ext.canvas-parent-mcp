import { QrLoginError, type QrLoginResult } from './qr-login.js';
import { normalizeDomainInput, type OobStart } from './oob-login.js';
import type { ExchangeResult, MobileClient } from './qr-login.js';

export interface CliIo {
  write(stream: 'out' | 'err', text: string): void;
  readStdin(): Promise<string>;
  readPrompt(question: string): Promise<string>;
  isTty: boolean;
  qrLogin: (qrUrl: string, options?: { fallbackDomain?: string }) => Promise<QrLoginResult>;
  startOobLogin: (domain: string) => Promise<OobStart>;
  finishOobLogin: (client: MobileClient, pasted: string) => Promise<ExchangeResult>;
}

function reportLogin(io: CliIo, result: QrLoginResult): void {
  io.write(
    'err',
    `Logged in as ${result.user.name} (id ${result.user.id}) on ${result.baseUrl}\n` +
      `Add the following to your .env (refresh token is sensitive — keep it secret):\n\n`,
  );
  io.write('out', `CANVAS_BASE_URL=${result.baseUrl}\n`);
  io.write('out', `CANVAS_CLIENT_ID=${result.clientId}\n`);
  io.write('out', `CANVAS_CLIENT_SECRET=${result.clientSecret}\n`);
  io.write('out', `CANVAS_REFRESH_TOKEN=${result.refreshToken}\n`);
}

/**
 * A QR usually carries `domain` next to its Android grant, but a bare code URL
 * carries the grant alone, so the domain then has to come from CANVAS_BASE_URL.
 * `parseQrLoginUrl` only strips a trailing slash, so a value with a path
 * (`https://host/canvas`) would reach Canvas as `domain=host/canvas`; resolving
 * it here validates the host first, and an unusable value simply leaves the
 * fallback unset.
 */
function fallbackDomainFromEnv(): string | undefined {
  const raw = process.env.CANVAS_BASE_URL;
  if (raw === undefined) return undefined;
  try {
    return normalizeDomainInput(raw);
  } catch {
    return undefined;
  }
}

async function oobMain(io: CliIo, domain: string | undefined): Promise<number> {
  if (!domain) {
    io.write('err', usage());
    return 2;
  }
  try {
    const start = await io.startOobLogin(domain);
    io.write(
      'err',
      `Open this URL, sign in, and copy the code Canvas shows:\n\n  ${start.authUrl}\n\n`,
    );
    const pasted = io.isTty
      ? await io.readPrompt('Paste the authorization code: ')
      : await io.readStdin();
    const result = await io.finishOobLogin(start.client, pasted);
    reportLogin(io, { ...start.client, ...result });
    return 0;
  } catch (err) {
    const msg = err instanceof QrLoginError ? err.message : (err as Error).message;
    io.write('err', `OAuth login failed: ${msg}\n`);
    return 1;
  }
}

export function usage(): string {
  return (
    'Usage: canvas-parent-mcp-qr-login <qr-url>\n' +
    '   or: echo "<qr-url>" | canvas-parent-mcp-qr-login\n' +
    '   or: canvas-parent-mcp-qr-login --oob <canvas-domain>\n' +
    '        (no QR needed: prints an authorization URL, then reads the code you paste)\n' +
    '\n' +
    '<qr-url> is the decoded QR from <canvas>/profile/qr_mobile_login. It carries\n' +
    'the Android grant this helper redeems; the domain comes from the QR, or from\n' +
    'CANVAS_BASE_URL when the QR carries none. The URL the browser lands on after\n' +
    'signing in carries only a code, so run `--oob` with your Canvas host and paste that code.\n' +
    '\n' +
    '--oob works on domains where the QR page is disabled. It mirrors the official\n' +
    "Canvas app: a 'code' in the URL, or an authorization code pasted back. The\n" +
    'printed URL carries no `state` and no device identity; the Android\n' +
    'User-Agent rides on the HTTP requests instead.\n' +
    '\n' +
    'Env: CANVAS_BASE_URL (domain when a QR URL carries none; `--oob` takes the\n' +
    '     same bare host as its argument),\n' +
    '     CANVAS_MOBILE_USER_AGENT (override the "candroid/<version> (<build>)" UA\n' +
    '     when Canvas rejects it with mobile_verify result 3),\n' +
    '     CANVAS_MOBILE_USER_AGENT_TEACHER (required for a teacher QR; the student value is bundled),\n' +
    '     CANVAS_MOBILE_USER_AGENT_PARENT (required for a parent QR; the student value is bundled).\n' +
    '\n' +
    'Outputs CANVAS_* env vars to stdout.\n'
  );
}

export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  if (argv[0] === '-h' || argv[0] === '--help') {
    io.write('err', usage());
    return 0;
  }
  if (argv[0] === '--oob') return oobMain(io, argv[1]);

  const qrUrl = argv[0] ?? (io.isTty ? '' : await io.readStdin());
  if (!qrUrl) {
    io.write('err', usage());
    return 2;
  }

  try {
    const fallbackDomain = fallbackDomainFromEnv();
    const result =
      fallbackDomain === undefined ? await io.qrLogin(qrUrl) : await io.qrLogin(qrUrl, { fallbackDomain });
    reportLogin(io, result);
    return 0;
  } catch (err) {
    const msg = err instanceof QrLoginError ? err.message : (err as Error).message;
    io.write('err', `QR login failed: ${msg}\n`);
    return 1;
  }
}
