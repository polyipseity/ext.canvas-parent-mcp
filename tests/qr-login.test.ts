import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  MOBILE_USER_AGENT,
  OOB_REDIRECT_URI,
  QrLoginError,
  exchangeAuthCode,
  fetchMobileClient,
  mobileIdentity,
  parseQrLoginUrl,
  qrLogin,
  type MobileIdentity,
} from '../src/qr-login.js';

afterEach(() => vi.restoreAllMocks());

const STUDENT: MobileIdentity = { family: 'student', userAgent: MOBILE_USER_AGENT };

const VALID_QR =
  'https://sso.canvaslms.com/canvas/login?domain=cms.instructure.com&code_android=abc123';

function jsonRes(body: unknown, init: ResponseInit = {}) {
  const headers = {
    'content-type': 'application/json',
    ...((init.headers as Record<string, string>) ?? {}),
  };
  return new Response(JSON.stringify(body), { status: 200, ...init, headers });
}

describe('mobileIdentity', () => {
  it('bundles the student identity and accepts an override', () => {
    expect(mobileIdentity('student', {})).toEqual({
      family: 'student',
      userAgent: 'candroid/8.12.0 (300)',
    });
    expect(
      mobileIdentity('student', { CANVAS_MOBILE_USER_AGENT: 'candroid/9.0.0 (999)' }),
    ).toEqual({ family: 'student', userAgent: 'candroid/9.0.0 (999)' });
    expect(MOBILE_USER_AGENT).toBe('candroid/8.12.0 (300)');
  });

  it('requires an override for the teacher and parent apps', () => {
    expect(() => mobileIdentity('teacher', {})).toThrow(/CANVAS_MOBILE_USER_AGENT_TEACHER/);
    expect(() => mobileIdentity('parent', {})).toThrow(/CANVAS_MOBILE_USER_AGENT_PARENT/);
    expect(
      mobileIdentity('teacher', {
        CANVAS_MOBILE_USER_AGENT_TEACHER: 'androidTeacher/1.2.3 (45)',
      }),
    ).toEqual({ family: 'teacher', userAgent: 'androidTeacher/1.2.3 (45)' });
  });

  it('treats a placeholder override as unset', () => {
    expect(mobileIdentity('student', { CANVAS_MOBILE_USER_AGENT: '${CANVAS_UA}' })).toEqual({
      family: 'student',
      userAgent: 'candroid/8.12.0 (300)',
    });
  });
});

describe('parseQrLoginUrl', () => {
  it('extracts domain and code from a canonical QR URL', () => {
    expect(parseQrLoginUrl(VALID_QR)).toEqual({
      ssoHost: 'sso.canvaslms.com',
      domain: 'cms.instructure.com',
      code: 'abc123',
      family: 'student',
    });
  });

  it('reports the family of the grant it took', () => {
    const qr = (params: string): string =>
      `https://sso.canvaslms.com/canvas/login?domain=cms.instructure.com&${params}`;
    expect(parseQrLoginUrl(qr('code_android=a')).family).toBe('student');
    expect(parseQrLoginUrl(qr('code_android_teacher=b')).family).toBe('teacher');
    expect(parseQrLoginUrl(qr('code_android_parent=c')).family).toBe('parent');
  });

  it('redeems the grant the caller names when the QR carries several', () => {
    const qr =
      'https://sso.canvaslms.com/canvas/login?domain=cms.instructure.com' +
      '&code_android=a&code_android_teacher=b&code_android_parent=c';
    expect(parseQrLoginUrl(qr).family).toBe('student');
    expect(parseQrLoginUrl(qr, { family: 'student' }).code).toBe('a');
    expect(parseQrLoginUrl(qr, { family: 'teacher' }).code).toBe('b');
    expect(parseQrLoginUrl(qr, { family: 'parent' }).code).toBe('c');
  });

  it('names the requested family when the QR carries only another grant', () => {
    const qr =
      'https://sso.canvaslms.com/canvas/login?domain=cms.instructure.com&code_android=a';
    expect(() => parseQrLoginUrl(qr, { family: 'teacher' })).toThrow(
      /no teacher grant \(code_android_teacher\)/,
    );
    expect(() => parseQrLoginUrl(qr, { family: 'parent' })).toThrow(
      /no parent grant \(code_android_parent\)/,
    );
  });

  it('accepts the beta SSO host', () => {
    const url =
      'https://sso.beta.canvaslms.com/canvas/login?domain=x.beta.instructure.com&code_android=c';
    expect(parseQrLoginUrl(url).ssoHost).toBe('sso.beta.canvaslms.com');
  });

  it('accepts the test SSO host', () => {
    const url =
      'https://sso.test.canvaslms.com/canvas/login?domain=x.test.instructure.com&code_android=c';
    expect(parseQrLoginUrl(url).ssoHost).toBe('sso.test.canvaslms.com');
  });

  it('throws QrLoginError on a non-URL input', () => {
    expect(() => parseQrLoginUrl('not-a-url')).toThrow(QrLoginError);
  });

  it('throws on a non-https URL', () => {
    const url = 'http://sso.canvaslms.com/canvas/login?domain=cms.instructure.com&code=x';
    expect(() => parseQrLoginUrl(url)).toThrow(/must be https/i);
  });

  it('throws on an unrecognized host', () => {
    const url = 'https://evil.example.com/canvas/login?domain=cms.instructure.com&code=x';
    expect(() => parseQrLoginUrl(url)).toThrow(/SSO host/i);
  });

  it('throws on the wrong path', () => {
    const url = 'https://sso.canvaslms.com/other/path?domain=cms.instructure.com&code=x';
    expect(() => parseQrLoginUrl(url)).toThrow(/\/canvas\/login/);
  });

  it('throws when domain is missing', () => {
    const url = 'https://sso.canvaslms.com/canvas/login?code=x';
    expect(() => parseQrLoginUrl(url)).toThrow(/domain/);
  });

  it('throws when domain is empty', () => {
    const url = 'https://sso.canvaslms.com/canvas/login?domain=&code=x';
    expect(() => parseQrLoginUrl(url)).toThrow(/domain/);
  });

  it('throws when the Android grant is missing', () => {
    const url = 'https://sso.canvaslms.com/canvas/login?domain=cms.instructure.com';
    expect(() => parseQrLoginUrl(url)).toThrow(/code_android/);
  });

  it('throws when the Android grant is empty', () => {
    const url = 'https://sso.canvaslms.com/canvas/login?domain=cms.instructure.com&code_android=';
    expect(() => parseQrLoginUrl(url)).toThrow(/code_android/);
  });

  it('strips a trailing slash and protocol from domain if present', () => {
    const url =
      'https://sso.canvaslms.com/canvas/login?domain=https://cms.instructure.com/&code_android=x';
    expect(parseQrLoginUrl(url).domain).toBe('cms.instructure.com');
  });

  it('prefers the Android student grant', () => {
    const parsed = parseQrLoginUrl(
      'https://sso.canvaslms.com/canvas/login?code=ios&code_android=android&domain=cms.instructure.com',
    );
    expect(parsed.code).toBe('android');
  });

  it('falls back to the Android teacher grant', () => {
    const parsed = parseQrLoginUrl(
      'https://sso.canvaslms.com/canvas/login?code_android_teacher=teacher&domain=cms.instructure.com',
    );
    expect(parsed.code).toBe('teacher');
  });

  it('falls back to the Android parent grant', () => {
    const parsed = parseQrLoginUrl(
      'https://sso.canvaslms.com/canvas/login?code_android_parent=parent&domain=cms.instructure.com',
    );
    expect(parsed.code).toBe('parent');
  });

  it('prefers the teacher grant over the parent grant when both are present', () => {
    const parsed = parseQrLoginUrl(
      'https://sso.canvaslms.com/canvas/login?code_android_parent=parent' +
        '&code_android_teacher=teacher&domain=cms.instructure.com',
    );
    expect(parsed.code).toBe('teacher');
  });

  it('accepts the seven-grant QR shape from a real tenant', () => {
    const url =
      'https://sso.canvaslms.com/canvas/login?code_android=a1&code_ios_teacher=b2&code_android_teacher=c3' +
      '&code_ios_parent=d4&code_android_parent=e5&code_ios_career=f6&code=g7&domain=canvas.ust.hk';
    expect(parseQrLoginUrl(url)).toEqual({
      ssoHost: 'sso.canvaslms.com',
      domain: 'canvas.ust.hk',
      code: 'a1',
      family: 'student',
    });
  });

  it('names the missing Android grant instead of redeeming an iOS one', () => {
    expect(() =>
      parseQrLoginUrl('https://sso.canvaslms.com/canvas/login?code=ios&domain=cms.instructure.com'),
    ).toThrow(/code_android/);
    expect(() =>
      parseQrLoginUrl(
        'https://sso.canvaslms.com/canvas/login?code_ios_teacher=ios&domain=cms.instructure.com',
      ),
    ).toThrow(/code_android/);
  });

  it('accepts a grant URL when a fallback domain is supplied', () => {
    const url = 'https://sso.canvaslms.com/canvas/login?code_android=abc';
    expect(parseQrLoginUrl(url, { fallbackDomain: 'https://cms.instructure.com/' })).toEqual({
      ssoHost: 'sso.canvaslms.com',
      domain: 'cms.instructure.com',
      code: 'abc',
      family: 'student',
    });
  });

  it('names CANVAS_BASE_URL when a grant URL has no fallback', () => {
    expect(() =>
      parseQrLoginUrl('https://sso.canvaslms.com/canvas/login?code_android=abc'),
    ).toThrow(/CANVAS_BASE_URL/);
  });

  it('still prefers the domain parameter over the fallback', () => {
    const url = 'https://sso.canvaslms.com/canvas/login?domain=x.instructure.com&code_android=abc';
    expect(parseQrLoginUrl(url, { fallbackDomain: 'cms.instructure.com' }).domain).toBe(
      'x.instructure.com',
    );
  });
});

describe('fetchMobileClient', () => {
  it('GETs the mobile_verify endpoint on the correct SSO host with the domain query', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonRes({
          authorized: true,
          base_url: 'https://cms.instructure.com/',
          client_id: 'mobile-cid',
          client_secret: 'mobile-csec',
        }),
      );
    const client = await fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT);
    expect(client).toEqual({
      baseUrl: 'https://cms.instructure.com',
      clientId: 'mobile-cid',
      clientSecret: 'mobile-csec',
      family: 'student',
      userAgent: 'candroid/8.12.0 (300)',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://sso.canvaslms.com/api/v1/mobile_verify.json?domain=cms.instructure.com' +
        '&user_agent=candroid%2F8.12.0%20(300)',
    );
    expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  it('pins the Canvas Student identity in the query, the User-Agent header and the client', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({
        authorized: true,
        base_url: 'https://cms.instructure.com',
        client_id: 'id',
        client_secret: 'secret',
      }),
    );
    const client = await fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('user_agent=candroid%2F8.12.0%20(300)');
    expect(((init as RequestInit).headers as Record<string, string>)['User-Agent']).toBe(
      'candroid/8.12.0 (300)',
    );
    expect(client).toMatchObject({ family: 'student', userAgent: 'candroid/8.12.0 (300)' });
  });

  it('reports a tenant that disables mobile sign-in', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes({ authorized: false, result: 2 }));
    await expect(fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT)).rejects.toThrow(
      /does not allow mobile app sign-in/,
    );
  });

  it('reports a rejected mobile user agent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes({ authorized: false, result: 3 }));
    await expect(fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT)).rejects.toThrow(
      /CANVAS_MOBILE_USER_AGENT/,
    );
  });

  it('reports an unrecognised mobile_verify result', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes({ authorized: false, result: 1 }));
    await expect(fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT)).rejects.toThrow(
      /mobile_verify refused 'cms.instructure.com' \(result 1\)/,
    );
  });

  it('accepts an explicit result of 0', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({
        authorized: true,
        result: 0,
        base_url: 'https://cms.instructure.com',
        client_id: 'id',
        client_secret: 'secret',
      }),
    );
    await expect(
      fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT),
    ).resolves.toMatchObject({ clientId: 'id' });
  });

  it('treats a response with no result key as authorized', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({
        authorized: true,
        base_url: 'https://cms.instructure.com',
        client_id: 'id',
        client_secret: 'secret',
      }),
    );
    await expect(
      fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT),
    ).resolves.toMatchObject({ clientId: 'id' });
  });

  it.each([
    [0, undefined],
    ['0', undefined],
    [2, /does not allow mobile app sign-in/],
    ['2', /does not allow mobile app sign-in/],
    [3, /CANVAS_MOBILE_USER_AGENT/],
    ['3', /CANVAS_MOBILE_USER_AGENT/],
    [7, /result 7/],
    ['7', /result 7/],
  ])('maps result %s', async (result, expected) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ authorized: false, result }),
    );
    const call = fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT);
    // authorized:false, so a passing result check must win first and the
    // fall-through must then report "not authorized".
    await expect(call).rejects.toThrow(expected ?? /not authorized/);
  });

  it('names a non-numeric result instead of guessing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ authorized: true, result: 'yes' }),
    );
    await expect(
      fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT),
    ).rejects.toThrow(/non-numeric result: 'yes'/);
  });

  it('rejects a string that parses to a non-finite number', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ authorized: true, result: 'Infinity' }),
    );
    await expect(
      fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT),
    ).rejects.toThrow(/non-numeric result: 'Infinity'/);
  });

  it('treats an empty string result as absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({
        authorized: true,
        result: '  ',
        base_url: 'https://cms.instructure.com',
        client_id: 'id',
        client_secret: 'secret',
      }),
    );
    await expect(
      fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT),
    ).resolves.toMatchObject({ clientId: 'id' });
  });

  it('treats a null result as absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({
        authorized: true,
        result: null,
        base_url: 'https://cms.instructure.com',
        client_id: 'id',
        client_secret: 'secret',
      }),
    );
    await expect(
      fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT),
    ).resolves.toMatchObject({ clientId: 'id' });
  });

  it('treats a non-finite number result as absent', async () => {
    // JSON cannot carry Infinity; stub json() so the runtime sees a real non-finite number.
    const res = jsonRes({
      authorized: true,
      result: 0,
      base_url: 'https://cms.instructure.com',
      client_id: 'id',
      client_secret: 'secret',
    });
    vi.spyOn(res, 'json').mockResolvedValue({
      authorized: true,
      result: Number.POSITIVE_INFINITY,
      base_url: 'https://cms.instructure.com',
      client_id: 'id',
      client_secret: 'secret',
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(res);
    await expect(
      fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT),
    ).resolves.toMatchObject({ clientId: 'id' });
  });

  it('rejects an unexpected result type', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ authorized: true, result: true }),
    );
    await expect(
      fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT),
    ).rejects.toThrow(/unexpected result type: boolean/);
  });

  it('names the status, the family env var and the redacted body on 403', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('blocked by waf', { status: 403, statusText: 'Forbidden' }),
    );
    const err: Error = await fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT).then(
      () => {
        throw new Error('expected rejection');
      },
      (e: Error) => e,
    );
    expect(err.message).toMatch(/403 Forbidden/);
    expect(err.message).toMatch(/CANVAS_MOBILE_USER_AGENT is the first thing to check/);
    expect(err.message).toMatch(/blocked by waf/);
  });

  it('names the teacher env var for a teacher identity on 401', async () => {
    const teacher = mobileIdentity('teacher', {
      CANVAS_MOBILE_USER_AGENT_TEACHER: 'androidTeacher/1.2.3 (45)',
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('denied', { status: 401, statusText: 'Unauthorized' }),
    );
    await expect(
      fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', teacher),
    ).rejects.toThrow(/CANVAS_MOBILE_USER_AGENT_TEACHER is the first thing to check/);
  });

  it('throws when authorized is false', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ authorized: false, base_url: null, client_id: null, client_secret: null }),
    );
    await expect(fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT)).rejects.toThrow(
      /not authorized/i,
    );
  });

  it('throws when client_id or client_secret is missing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ authorized: true, base_url: 'https://cms.instructure.com/' }),
    );
    await expect(fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT)).rejects.toThrow(
      /client credentials/i,
    );
  });

  it('throws when base_url is missing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ authorized: true, client_id: 'a', client_secret: 'b' }),
    );
    await expect(fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT)).rejects.toThrow(
      /base_url/,
    );
  });

  it('throws on non-OK response with status and body snippet', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('nope', { status: 503, statusText: 'unavailable' }),
    );
    await expect(fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT)).rejects.toThrow(
      /503.*nope/,
    );
  });

  it('redacts JWT-shaped secrets in the non-OK error body', async () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.TJVA95OrM7E2cBab30RMHrHDcEfxjoYZgeFONFh7HgQ';
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(`upstream error: ${jwt}`, { status: 503, statusText: 'unavailable' }),
    );
    const err: Error = await fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT).then(
      () => {
        throw new Error('expected rejection');
      },
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(QrLoginError);
    expect(err.message).not.toContain(jwt);
    expect(err.message).toContain('[REDACTED]');
  });

  it('strips a trailing slash from the returned base_url', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({
        authorized: true,
        base_url: 'https://cms.instructure.com/',
        client_id: 'a',
        client_secret: 'b',
      }),
    );
    const client = await fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', STUDENT);
    expect(client.baseUrl).toBe('https://cms.instructure.com');
  });
});

describe('exchangeAuthCode', () => {
  const client = {
    baseUrl: 'https://cms.instructure.com',
    clientId: 'mobile-cid',
    clientSecret: 'mobile-csec',
    family: 'student' as const,
    userAgent: 'candroid/8.12.0 (300)',
  };

  it('posts form-encoded with the oob redirect and the Canvas identity', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({
        access_token: 'at',
        refresh_token: 'rt',
        token_type: 'Bearer',
        expires_in: 3600,
        user: { id: '42', name: 'Test User' },
      }),
    );

    const result = await exchangeAuthCode(client, 'qrcode123');
    expect(result).toEqual({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresIn: 3600,
      user: { id: '42', name: 'Test User' },
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://cms.instructure.com/login/oauth2/token');
    expect((init as RequestInit).method).toBe('POST');
    expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(headers['User-Agent']).toBe('candroid/8.12.0 (300)');
    const body = (init as RequestInit).body as URLSearchParams;
    expect(body).toBeInstanceOf(URLSearchParams);
    expect(body.get('client_id')).toBe('mobile-cid');
    expect(body.get('client_secret')).toBe('mobile-csec');
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('qrcode123');
    expect(body.get('redirect_uri')).toBe(OOB_REDIRECT_URI);
  });

  it('sends the identity that minted the client to the exchange', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonRes({
          authorized: true,
          base_url: 'https://cms.instructure.com',
          client_id: 'id',
          client_secret: 'secret',
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({ access_token: 'a', refresh_token: 'r', user: { id: '1', name: 'n' } }),
      );
    const identity = { family: 'teacher' as const, userAgent: 'androidTeacher/1.2.3 (45)' };
    const minted = await fetchMobileClient('cms.instructure.com', 'sso.canvaslms.com', identity);
    expect(minted.userAgent).toBe('androidTeacher/1.2.3 (45)');
    await exchangeAuthCode(minted, 'code');

    const [verifyUrl, verifyInit] = fetchMock.mock.calls[0];
    expect(String(verifyUrl)).toContain(
      'user_agent=' + encodeURIComponent('androidTeacher/1.2.3 (45)'),
    );
    expect(((verifyInit as RequestInit).headers as Record<string, string>)['User-Agent']).toBe(
      'androidTeacher/1.2.3 (45)',
    );

    const [exchangeUrl, exchangeInit] = fetchMock.mock.calls[1];
    expect(String(exchangeUrl)).toBe('https://cms.instructure.com/login/oauth2/token');
    expect(
      ((exchangeInit as RequestInit).headers as Record<string, string>)['User-Agent'],
    ).toBe('androidTeacher/1.2.3 (45)');
    const body = (exchangeInit as RequestInit).body as URLSearchParams;
    expect(body.get('code')).toBe('code');
    expect(body.get('redirect_uri')).toBe(OOB_REDIRECT_URI);
  });

  it('pins the oob redirect value the native client registers', () => {
    expect(OOB_REDIRECT_URI).toBe('urn:ietf:wg:oauth:2.0:oob');
  });

  it('replays an explicit redirect_uri in the form body', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonRes({ access_token: 'at', refresh_token: 'rt', user: { id: '1', name: 'x' } }),
      );
    await exchangeAuthCode(client, 'c', 'https://cms.instructure.com/login/oauth2/auth');
    const body = (fetchMock.mock.calls[0][1] as RequestInit).body as URLSearchParams;
    expect(body.get('redirect_uri')).toBe('https://cms.instructure.com/login/oauth2/auth');
  });

  it('defaults redirect_uri to the oob value when none is given', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonRes({ access_token: 'at', refresh_token: 'rt', user: { id: '1', name: 'x' } }),
      );
    await exchangeAuthCode(client, 'c');
    const body = (fetchMock.mock.calls[0][1] as RequestInit).body as URLSearchParams;
    expect(body.get('redirect_uri')).toBe('urn:ietf:wg:oauth:2.0:oob');
  });

  it('uses the user agent carried by the client', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonRes({ access_token: 'at', refresh_token: 'rt', user: { id: '1', name: 'x' } }),
      );
    await exchangeAuthCode(
      { ...client, family: 'teacher', userAgent: 'androidTeacher/9.0.0 (400)' },
      'c',
      OOB_REDIRECT_URI,
    );
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(headers['User-Agent']).toBe('androidTeacher/9.0.0 (400)');
  });

  it('throws when the response omits a refresh_token', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ access_token: 'at', token_type: 'Bearer', user: { id: '1', name: 'x' } }),
    );
    await expect(exchangeAuthCode(client, 'c')).rejects.toThrow(/refresh_token/);
  });

  it('throws when the response omits an access_token', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ refresh_token: 'rt', token_type: 'Bearer', user: { id: '1', name: 'x' } }),
    );
    await expect(exchangeAuthCode(client, 'c')).rejects.toThrow(/access_token/);
  });

  it('throws on non-OK response with status and body snippet', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('{"error":"invalid_grant"}', { status: 400, statusText: 'Bad Request' }),
    );
    await expect(exchangeAuthCode(client, 'c')).rejects.toThrow(/400.*invalid_grant/);
  });

  it('redacts Bearer-shaped secrets echoed in the non-OK error body', async () => {
    const secret = 'mobile-csec-echoed-9f8e7d6c';
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(`{"error":"invalid_grant","echo":"Authorization: Bearer ${secret}"}`, {
        status: 400,
        statusText: 'Bad Request',
      }),
    );
    const err: Error = await exchangeAuthCode(client, 'c').then(
      () => {
        throw new Error('expected rejection');
      },
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(QrLoginError);
    expect(err.message).not.toContain(secret);
    expect(err.message).toContain('Bearer [REDACTED]');
  });

  it('omits expiresIn when missing from response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({
        access_token: 'at',
        refresh_token: 'rt',
        token_type: 'Bearer',
        user: { id: '1', name: 'x' },
      }),
    );
    const result = await exchangeAuthCode(client, 'c');
    expect(result.expiresIn).toBeUndefined();
  });

  it('throws when user is missing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ access_token: 'at', refresh_token: 'rt', token_type: 'Bearer' }),
    );
    await expect(exchangeAuthCode(client, 'c')).rejects.toThrow(/user/);
  });
});

describe('qrLogin orchestrator', () => {
  it('parses QR, fetches mobile client, exchanges code, and returns combined result', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonRes({
          authorized: true,
          base_url: 'https://cms.instructure.com/',
          client_id: 'mobile-cid',
          client_secret: 'mobile-csec',
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          access_token: 'at',
          refresh_token: 'rt',
          token_type: 'Bearer',
          expires_in: 3600,
          user: { id: '42', name: 'Test User' },
        }),
      );

    const result = await qrLogin(VALID_QR);
    expect(result).toEqual({
      baseUrl: 'https://cms.instructure.com',
      clientId: 'mobile-cid',
      clientSecret: 'mobile-csec',
      family: 'student',
      userAgent: 'candroid/8.12.0 (300)',
      accessToken: 'at',
      refreshToken: 'rt',
      expiresIn: 3600,
      user: { id: '42', name: 'Test User' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain('mobile_verify.json');
    expect(String(fetchMock.mock.calls[1][0])).toContain('/login/oauth2/token');
  });

  it('uses the matching SSO host (beta) when fetching mobile_verify', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonRes({
          authorized: true,
          base_url: 'https://x.beta.instructure.com',
          client_id: 'a',
          client_secret: 'b',
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          access_token: 'at',
          refresh_token: 'rt',
          token_type: 'Bearer',
          user: { id: '1', name: 'x' },
        }),
      );

    await qrLogin(
      'https://sso.beta.canvaslms.com/canvas/login?domain=x.beta.instructure.com&code_android=c',
    );
    expect(fetchMock.mock.calls[0][0]).toContain('sso.beta.canvaslms.com');
  });

  it('names both causes of a refused exchange', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonRes({
          authorized: true,
          base_url: 'https://cms.instructure.com',
          client_id: 'id',
          client_secret: 'secret',
        }),
      )
      .mockResolvedValueOnce(
        new Response('{"error":"invalid_grant"}', { status: 400, statusText: 'Bad Request' }),
      );
    await expect(
      qrLogin('https://sso.canvaslms.com/canvas/login?domain=cms.instructure.com&code_android=x'),
    ).rejects.toThrow(/expires after ten minutes[\s\S]*account cannot redeem/);
  });

  it('appends the QR expiry hint to a 400 token exchange failure', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonRes({
          authorized: true,
          base_url: 'https://cms.instructure.com/',
          client_id: 'a',
          client_secret: 'b',
        }),
      )
      .mockResolvedValueOnce(
        new Response('{"error":"invalid_grant"}', { status: 400, statusText: 'Bad Request' }),
      );
    const err: Error = await qrLogin(VALID_QR).then(
      () => {
        throw new Error('expected rejection');
      },
      (e: Error) => e,
    );
    expect(err.message).toMatch(/expires after ten minutes/);
    expect(err.message).toMatch(/account cannot redeem/);
    expect(err.message).not.toMatch(/profile\/qr_mobile_login/);
  });

  it('leaves a non-400 exchange failure unhinted', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonRes({
          authorized: true,
          base_url: 'https://cms.instructure.com/',
          client_id: 'a',
          client_secret: 'b',
        }),
      )
      .mockResolvedValueOnce(new Response('nope', { status: 401, statusText: 'Unauthorized' }));
    const err: Error = await qrLogin(VALID_QR).then(
      () => {
        throw new Error('expected rejection');
      },
      (e: Error) => e,
    );
    expect(err.message).toMatch(/401/);
    expect(err.message).not.toMatch(/10 minutes/);
  });
});

describe('QrLoginError', () => {
  it('exposes a stable name', () => {
    const err = new QrLoginError('boom');
    expect(err.name).toBe('QrLoginError');
    expect(err.message).toBe('boom');
  });
});
