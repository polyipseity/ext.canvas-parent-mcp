#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { qrLogin, QrLoginError, type QrLoginResult } from './qr-login.js';
import { finishOobLogin, normalizeDomainInput, startOobLogin } from './oob-login.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

function readPrompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    let answered = false;
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    });
    // Ctrl-D closes the interface without firing the question callback; an empty
    // answer then fails as "No authorization code pasted" instead of exiting 0.
    // `close()` in the question callback emits 'close' synchronously, so this
    // handler must stay inert once the question has been answered.
    rl.once('close', () => {
      if (!answered) resolve('');
    });
  });
}

function reportLogin(result: QrLoginResult): void {
  process.stderr.write(
    `Logged in as ${result.user.name} (id ${result.user.id}) on ${result.baseUrl}\n` +
      `Add the following to your .env (refresh token is sensitive — keep it secret):\n\n`,
  );
  process.stdout.write(`CANVAS_BASE_URL=${result.baseUrl}\n`);
  process.stdout.write(`CANVAS_CLIENT_ID=${result.clientId}\n`);
  process.stdout.write(`CANVAS_CLIENT_SECRET=${result.clientSecret}\n`);
  process.stdout.write(`CANVAS_REFRESH_TOKEN=${result.refreshToken}\n`);
}

/**
 * A webview-strategy QR URL carries only a code, so the domain has to come from
 * CANVAS_BASE_URL. `parseQrLoginUrl` only strips a trailing slash, so a value
 * with a path (`https://host/canvas`) would reach Canvas as `domain=host/canvas`;
 * resolving it here validates the host first, and an unusable value simply
 * leaves the fallback unset.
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

async function oobMain(domain: string | undefined): Promise<number> {
  if (!domain) {
    process.stderr.write(usage());
    return 2;
  }
  try {
    const start = await startOobLogin(domain);
    process.stderr.write(
      `Open this URL, sign in, and copy the code Canvas shows:\n\n  ${start.authUrl}\n\n`,
    );
    const pasted = process.stdin.isTTY
      ? await readPrompt('Paste the authorization code: ')
      : await readStdin();
    const result = await finishOobLogin(start.client, pasted);
    reportLogin({ ...start.client, ...result });
    return 0;
  } catch (err) {
    const msg = err instanceof QrLoginError ? err.message : (err as Error).message;
    process.stderr.write(`OAuth login failed: ${msg}\n`);
    return 1;
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args[0] === '-h' || args[0] === '--help') {
    process.stderr.write(usage());
    return 0;
  }
  if (args[0] === '--oob') return oobMain(args[1]);

  const qrUrl = args[0] ?? (process.stdin.isTTY ? '' : await readStdin());
  if (!qrUrl) {
    process.stderr.write(usage());
    return 2;
  }

  try {
    const fallbackDomain = fallbackDomainFromEnv();
    const result =
      fallbackDomain === undefined
        ? await qrLogin(qrUrl)
        : await qrLogin(qrUrl, { fallbackDomain });
    reportLogin(result);
    return 0;
  } catch (err) {
    const msg = err instanceof QrLoginError ? err.message : (err as Error).message;
    process.stderr.write(`QR login failed: ${msg}\n`);
    return 1;
  }
}

function usage(): string {
  return (
    'Usage: canvas-parent-mcp-qr-login <qr-url>\n' +
    '   or: echo "<qr-url>" | canvas-parent-mcp-qr-login\n' +
    '   or: canvas-parent-mcp-qr-login --oob <canvas-domain>\n' +
    '        (no QR needed: prints an authorization URL, then reads the code you paste)\n' +
    '\n' +
    '<qr-url> is either the decoded QR from <canvas>/profile/qr_mobile_login or the\n' +
    "URL the browser lands on after signing in (its 'code' parameter is what matters;\n" +
    'the domain then comes from CANVAS_BASE_URL).\n' +
    '\n' +
    '--oob works on domains where the QR page is disabled. It mirrors the official\n' +
    "Canvas app: a 'code' in the URL, or an authorization code pasted back. The\n" +
    'printed URL carries no state and no device spoofing.\n' +
    '\n' +
    'Outputs CANVAS_* env vars to stdout.\n'
  );
}

main().then((code) => process.exit(code));
