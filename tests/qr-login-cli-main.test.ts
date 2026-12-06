import { afterEach, describe, expect, it, vi } from 'vitest';
import { QrLoginError } from '../src/qr-login.js';
import { run, usage, type CliIo } from '../src/qr-login-cli-main.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const sink = () => {
  const out: string[] = [];
  const err: string[] = [];
  const qrLogin = vi.fn<CliIo['qrLogin']>();
  const startOobLogin = vi.fn<CliIo['startOobLogin']>();
  const finishOobLogin = vi.fn<CliIo['finishOobLogin']>();
  const readStdin = vi.fn<CliIo['readStdin']>(async () => '');
  const readPrompt = vi.fn<CliIo['readPrompt']>(async () => '');
  const io: CliIo = {
    write: (stream: 'out' | 'err', text: string) => {
      if (stream === 'out') out.push(text);
      else err.push(text);
    },
    readStdin,
    readPrompt,
    isTty: false,
    qrLogin,
    startOobLogin,
    finishOobLogin,
  };
  return { out, err, io, qrLogin, startOobLogin, finishOobLogin, readStdin, readPrompt };
};

const qrResult = {
  baseUrl: 'https://cms.instructure.com',
  clientId: 'i',
  clientSecret: 's',
  family: 'student' as const,
  userAgent: 'ua',
  refreshToken: 'r',
  accessToken: 'a',
  user: { id: '1', name: 'n' },
};

describe('run', () => {
  it('prints four CANVAS lines on success and nothing else on stdout', async () => {
    const { out, err, io, qrLogin } = sink();
    vi.stubEnv('CANVAS_BASE_URL', '');
    qrLogin.mockResolvedValue(qrResult);
    await expect(
      run(['https://sso.canvaslms.com/canvas/login?domain=cms.instructure.com&code_android=x'], io),
    ).resolves.toBe(0);
    expect(out).toEqual([
      'CANVAS_BASE_URL=https://cms.instructure.com\n',
      'CANVAS_CLIENT_ID=i\n',
      'CANVAS_CLIENT_SECRET=s\n',
      'CANVAS_REFRESH_TOKEN=r\n',
    ]);
    expect(err.join('')).toMatch(/Logged in as n/);
  });

  it('exits 1 and writes nothing to stdout on a QR failure', async () => {
    const { out, err, io, qrLogin } = sink();
    vi.stubEnv('CANVAS_BASE_URL', '');
    qrLogin.mockRejectedValue(new QrLoginError('QR URL has no Android grant'));
    await expect(run(['https://sso.canvaslms.com/canvas/login?code=x'], io)).resolves.toBe(1);
    expect(out).toEqual([]);
    expect(err.join('')).toContain('QR login failed: QR URL has no Android grant');
  });

  it('exits 0 on --help and prints to stderr only', async () => {
    const { out, err, io } = sink();
    await expect(run(['--help'], io)).resolves.toBe(0);
    expect(out).toEqual([]);
    expect(err.join('')).toContain('Usage: canvas-parent-mcp-qr-login');
  });

  it('exits 2 with usage when --oob has no argument', async () => {
    const { out, err, io } = sink();
    await expect(run(['--oob'], io)).resolves.toBe(2);
    expect(out).toEqual([]);
    expect(err.join('')).toContain('Usage:');
  });

  it('exits 2 with usage when stdin is empty and there is no argument', async () => {
    const { out, err, io } = sink();
    await expect(run([], io)).resolves.toBe(2);
    expect(out).toEqual([]);
  });
});

describe('usage', () => {
  it('names the family env var in the help text', () => {
    expect(usage()).toContain('CANVAS_MOBILE_USER_AGENT_TEACHER');
    expect(usage()).toContain('CANVAS_MOBILE_USER_AGENT_PARENT');
  });
});

describe('run (full coverage)', () => {
  it('exits 0 on -h and prints usage to stderr', async () => {
    const { out, err, io } = sink();
    await expect(run(['-h'], io)).resolves.toBe(0);
    expect(out).toEqual([]);
    expect(err.join('')).toContain('Usage:');
  });

  it('reads QR URL from stdin when no arg and not a tty', async () => {
    const { out, err, io, qrLogin, readStdin } = sink();
    vi.stubEnv('CANVAS_BASE_URL', '');
    readStdin.mockResolvedValue('https://sso.canvaslms.com/canvas/login?domain=cms.instructure.com&code_android=x');
    qrLogin.mockResolvedValue(qrResult);
    await expect(run([], io)).resolves.toBe(0);
    expect(readStdin).toHaveBeenCalledOnce();
    expect(qrLogin).toHaveBeenCalledWith(
      'https://sso.canvaslms.com/canvas/login?domain=cms.instructure.com&code_android=x',
    );
    expect(out[0]).toBe('CANVAS_BASE_URL=https://cms.instructure.com\n');
    expect(err.join('')).toContain('Logged in as n');
  });

  it('returns 2 when no arg and tty', async () => {
    const { out, err, io } = sink();
    io.isTty = true;
    await expect(run([], io)).resolves.toBe(2);
    expect(out).toEqual([]);
    expect(err.join('')).toContain('Usage:');
  });

  it('treats CANVAS_BASE_URL as unset when the env var is absent', async () => {
    const { io, qrLogin } = sink();
    qrLogin.mockResolvedValue(qrResult);
    vi.stubEnv('CANVAS_BASE_URL', undefined);
    await expect(run(['https://sso.canvaslms.com/canvas/login?code_android=x'], io)).resolves.toBe(0);
    expect(qrLogin).toHaveBeenCalledWith('https://sso.canvaslms.com/canvas/login?code_android=x');
  });

  it('passes fallback domain from CANVAS_BASE_URL when set', async () => {
    const { io, qrLogin } = sink();
    qrLogin.mockResolvedValue(qrResult);
    vi.stubEnv('CANVAS_BASE_URL', 'https://cms.instructure.com/');
    await expect(run(['https://sso.canvaslms.com/canvas/login?code_android=x'], io)).resolves.toBe(0);
    expect(qrLogin).toHaveBeenCalledWith(
      'https://sso.canvaslms.com/canvas/login?code_android=x',
      { fallbackDomain: 'cms.instructure.com' },
    );
  });

  it('passes the fallback domain and the selected family together', async () => {
    const { io, qrLogin } = sink();
    qrLogin.mockResolvedValue(qrResult);
    vi.stubEnv('CANVAS_BASE_URL', 'https://cms.instructure.com/');
    await expect(
      run(['https://sso.canvaslms.com/canvas/login?code_android_teacher=x', '--family', 'teacher'], io),
    ).resolves.toBe(0);
    expect(qrLogin).toHaveBeenCalledWith(
      'https://sso.canvaslms.com/canvas/login?code_android_teacher=x',
      { fallbackDomain: 'cms.instructure.com', family: 'teacher' },
    );
  });

  it('ignores an unusable CANVAS_BASE_URL fallback', async () => {
    const { io, qrLogin } = sink();
    qrLogin.mockResolvedValue(qrResult);
    vi.stubEnv('CANVAS_BASE_URL', 'not a host!!!');
    await expect(run(['https://sso.canvaslms.com/canvas/login?code_android=x'], io)).resolves.toBe(0);
    expect(qrLogin).toHaveBeenCalledWith('https://sso.canvaslms.com/canvas/login?code_android=x');
  });

  it('reports non-QrLoginError message on QR failure', async () => {
    const { out, err, io, qrLogin } = sink();
    vi.stubEnv('CANVAS_BASE_URL', '');
    qrLogin.mockRejectedValue(new Error('boom'));
    await expect(run(['https://sso.canvaslms.com/canvas/login?code_android=x'], io)).resolves.toBe(1);
    expect(out).toEqual([]);
    expect(err.join('')).toContain('QR login failed: boom');
  });

  it('runs oob flow with prompt when tty', async () => {
    const { out, err, io, startOobLogin, finishOobLogin, readPrompt } = sink();
    io.isTty = true;
    startOobLogin.mockResolvedValue({
      domain: 'cms.instructure.com',
      client: {
        baseUrl: 'https://cms.instructure.com',
        clientId: 'i',
        clientSecret: 's',
        family: 'student',
        userAgent: 'ua',
      },
      authUrl: 'https://cms.instructure.com/login/oauth2/auth?x=1',
    });
    readPrompt.mockResolvedValue('code123');
    finishOobLogin.mockResolvedValue({
      accessToken: 'a',
      refreshToken: 'r',
      user: { id: '1', name: 'n' },
    });
    await expect(run(['--oob', 'cms.instructure.com'], io)).resolves.toBe(0);
    expect(startOobLogin).toHaveBeenCalledWith('cms.instructure.com', 'student');
    expect(readPrompt).toHaveBeenCalledWith('Paste the authorization code: ');
    expect(finishOobLogin).toHaveBeenCalledWith(
      {
        baseUrl: 'https://cms.instructure.com',
        clientId: 'i',
        clientSecret: 's',
        family: 'student',
        userAgent: 'ua',
      },
      'code123',
    );
    expect(err.join('')).toContain('Open this URL, sign in');
    expect(err.join('')).toContain('https://cms.instructure.com/login/oauth2/auth?x=1');
    expect(out).toEqual([
      'CANVAS_BASE_URL=https://cms.instructure.com\n',
      'CANVAS_CLIENT_ID=i\n',
      'CANVAS_CLIENT_SECRET=s\n',
      'CANVAS_REFRESH_TOKEN=r\n',
    ]);
  });

  it('runs oob flow with stdin when not tty', async () => {
    const { out, io, startOobLogin, finishOobLogin, readStdin } = sink();
    startOobLogin.mockResolvedValue({
      domain: 'cms.instructure.com',
      client: {
        baseUrl: 'https://cms.instructure.com',
        clientId: 'i',
        clientSecret: 's',
        family: 'student',
        userAgent: 'ua',
      },
      authUrl: 'https://cms.instructure.com/login/oauth2/auth?x=1',
    });
    readStdin.mockResolvedValue('code123');
    finishOobLogin.mockResolvedValue({
      accessToken: 'a',
      refreshToken: 'r',
      user: { id: '1', name: 'n' },
    });
    await expect(run(['--oob', 'cms.instructure.com'], io)).resolves.toBe(0);
    expect(startOobLogin).toHaveBeenCalledWith('cms.instructure.com', 'student');
    expect(readStdin).toHaveBeenCalledOnce();
    expect(out.length).toBe(4);
  });

  it('reports oob QrLoginError and returns 1', async () => {
    const { out, err, io, startOobLogin } = sink();
    startOobLogin.mockRejectedValue(new QrLoginError('bad domain'));
    await expect(run(['--oob', 'cms.instructure.com'], io)).resolves.toBe(1);
    expect(out).toEqual([]);
    expect(err.join('')).toContain('OAuth login failed: bad domain');
  });

  it('reports oob non-QrLoginError and returns 1', async () => {
    const { out, err, io, startOobLogin } = sink();
    startOobLogin.mockRejectedValue(new Error('network down'));
    await expect(run(['--oob', 'cms.instructure.com'], io)).resolves.toBe(1);
    expect(out).toEqual([]);
    expect(err.join('')).toContain('OAuth login failed: network down');
  });

  it('passes --family to the oob flow', async () => {
    const { io, startOobLogin, finishOobLogin } = sink();
    io.isTty = true;
    startOobLogin.mockResolvedValue({
      domain: 'cms.instructure.com',
      client: {
        baseUrl: 'https://cms.instructure.com',
        clientId: 'i',
        clientSecret: 's',
        family: 'teacher',
        userAgent: 'androidTeacher/1.2.3 (45)',
      },
      authUrl: 'https://cms.instructure.com/login/oauth2/auth?x=1',
    });
    finishOobLogin.mockResolvedValue({
      accessToken: 'a',
      refreshToken: 'r',
      user: { id: '1', name: 'n' },
    });
    await expect(run(['--oob', 'cms.instructure.com', '--family', 'teacher'], io)).resolves.toBe(0);
    expect(startOobLogin).toHaveBeenCalledWith('cms.instructure.com', 'teacher');
  });

  it('passes --family to the QR path', async () => {
    const { io, qrLogin } = sink();
    vi.stubEnv('CANVAS_BASE_URL', undefined);
    qrLogin.mockResolvedValue(qrResult);
    const qr = 'https://sso.canvaslms.com/canvas/login?domain=cms.instructure.com&code_android_parent=x';
    await expect(run([qr, '--family', 'parent'], io)).resolves.toBe(0);
    expect(qrLogin).toHaveBeenCalledWith(qr, { family: 'parent' });
  });

  it('rejects an unknown --family with usage and exit 2', async () => {
    const { out, err, io } = sink();
    await expect(run(['--oob', 'cms.instructure.com', '--family', 'guardian'], io)).resolves.toBe(2);
    expect(out).toEqual([]);
    expect(err.join('')).toContain("Unknown --family 'guardian'");
    expect(err.join('')).toContain('student, teacher, parent');
  });

  it('rejects --family with no value', async () => {
    const { out, err, io } = sink();
    await expect(run(['--oob', 'cms.instructure.com', '--family'], io)).resolves.toBe(2);
    expect(out).toEqual([]);
    expect(err.join('')).toContain('--family needs a value');
  });
});
