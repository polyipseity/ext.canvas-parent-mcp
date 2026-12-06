import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  OOB_REDIRECT_URI,
  ssoHostFor,
  normalizeDomainInput,
  buildOobAuthUrl,
  parsePastedCode,
  startOobLogin,
  finishOobLogin,
} from '../src/oob-login.js';
import { MOBILE_USER_AGENT, QrLoginError } from '../src/qr-login.js';

afterEach(() => vi.restoreAllMocks());

function jsonRes(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

const VERIFY = {
  authorized: true,
  base_url: 'https://cms.instructure.com/',
  client_id: 'mobile-cid',
  client_secret: 'mobile-csec',
};
const TOKENS = { access_token: 'at', refresh_token: 'rt', user: { id: '42', name: 'Test User' } };

describe('ssoHostFor', () => {
  it('maps a production domain to the production sso host', () => {
    expect(ssoHostFor('cms.instructure.com')).toBe('sso.canvaslms.com');
  });
  it('maps a beta domain to the beta sso host', () => {
    expect(ssoHostFor('x.beta.instructure.com')).toBe('sso.beta.canvaslms.com');
  });
  it('maps a test domain to the test sso host', () => {
    expect(ssoHostFor('x.test.instructure.com')).toBe('sso.test.canvaslms.com');
  });
  it('ignores case', () => {
    expect(ssoHostFor('X.BETA.instructure.com')).toBe('sso.beta.canvaslms.com');
  });
});

describe('normalizeDomainInput', () => {
  it('reduces a pasted URL to its host', () => {
    expect(normalizeDomainInput('https://cms.instructure.com/')).toBe('cms.instructure.com');
  });
  it('keeps a bare host unchanged', () => {
    expect(normalizeDomainInput('cms.instructure.com')).toBe('cms.instructure.com');
  });
  it('lowercases the host', () => {
    expect(normalizeDomainInput('CMS.Instructure.COM')).toBe('cms.instructure.com');
  });
  it('rejects an empty value', () => {
    expect(() => normalizeDomainInput('   ')).toThrow(QrLoginError);
  });
  it('rejects a value with a path', () => {
    expect(() => normalizeDomainInput('https://cms.instructure.com/profile')).toThrow(/host/i);
  });
  it('rejects a value with a query string', () => {
    expect(() => normalizeDomainInput('cms.instructure.com?x=1')).toThrow(/host/i);
  });
  it('rejects a bare single-label host', () => {
    expect(() => normalizeDomainInput('canvas')).toThrow(/host/i);
  });
  it('rejects a port', () => {
    expect(() => normalizeDomainInput('cms.instructure.com:8443')).toThrow(/host/i);
  });
});

describe('buildOobAuthUrl', () => {
  it('builds the oob authorization URL the official app builds', () => {
    const url = new URL(buildOobAuthUrl('https://cms.instructure.com', 'mobile-cid'));
    expect(url.origin + url.pathname).toBe('https://cms.instructure.com/login/oauth2/auth');
    expect(url.searchParams.get('client_id')).toBe('mobile-cid');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe(OOB_REDIRECT_URI);
    expect(url.searchParams.get('mobile')).toBe('1');
  });
  it('sends no state parameter', () => {
    const url = new URL(buildOobAuthUrl('https://cms.instructure.com', 'mobile-cid'));
    expect(url.searchParams.has('state')).toBe(false);
  });
});

describe('parsePastedCode', () => {
  it('accepts a bare code, trimmed', () => {
    expect(parsePastedCode('  1ed2c3b4  ')).toBe('1ed2c3b4');
  });
  it('extracts the code from a pasted callback URL', () => {
    expect(parsePastedCode('https://cms.instructure.com/login/oauth2/auth?code=abc')).toBe('abc');
  });
  it('accepts the teacher app code parameter', () => {
    expect(parsePastedCode('https://sso.canvaslms.com/canvas/login?code_ios_teacher=abc')).toBe('abc');
  });
  it('throws on an empty paste', () => {
    expect(() => parsePastedCode('   ')).toThrow(QrLoginError);
  });
  it('reports an error the user pasted back', () => {
    const pasted =
      'https://cms.instructure.com/login/oauth2/auth?error=access_denied&error_description=User+denied+access';
    expect(() => parsePastedCode(pasted)).toThrow(/access_denied.*User denied access/);
  });
  it('reports an error with no description', () => {
    expect(() => parsePastedCode('https://cms.instructure.com/login/oauth2/auth?error=access_denied')).toThrow(
      /access_denied/,
    );
  });
  it('throws when a pasted URL has neither code nor error', () => {
    expect(() => parsePastedCode('https://cms.instructure.com/login/oauth2/auth')).toThrow(/code/);
  });
  it('throws when a pasted URL is malformed', () => {
    expect(() => parsePastedCode('https://')).toThrow(QrLoginError);
  });
});

describe('startOobLogin', () => {
  it('uses the student identity for the printed flow', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ authorized: true, base_url: 'https://cms.instructure.com', client_id: 'id', client_secret: 'secret' }),
    );
    const start = await startOobLogin('cms.instructure.com');
    expect(start.client.family).toBe('student');
    expect(start.client.userAgent).toBe(MOBILE_USER_AGENT);
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      `user_agent=${encodeURIComponent(MOBILE_USER_AGENT)}`,
    );
    const [, init] = fetchMock.mock.calls[0];
    expect(((init as RequestInit).headers as Record<string, string>)['User-Agent']).toBe(
      MOBILE_USER_AGENT,
    );
  });

  it('signs in as the family it is given', async () => {
    vi.stubEnv('CANVAS_MOBILE_USER_AGENT_TEACHER', 'androidTeacher/1.2.3 (45)');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonRes({ authorized: true, base_url: 'https://cms.instructure.com', client_id: 'id', client_secret: 'secret' }),
    );
    const start = await startOobLogin('cms.instructure.com', 'teacher');
    expect(start.client.family).toBe('teacher');
    expect(start.client.userAgent).toBe('androidTeacher/1.2.3 (45)');
  });

  it('refuses a family whose User-Agent is not bundled', async () => {
    await expect(startOobLogin('cms.instructure.com', 'parent')).rejects.toThrow(
      /CANVAS_MOBILE_USER_AGENT_PARENT/,
    );
  });

  it('fetches the mobile client from the sso host and returns the auth url', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes(VERIFY));
    const start = await startOobLogin('https://cms.instructure.com/');
    expect(start.domain).toBe('cms.instructure.com');
    expect(start.client).toEqual({
      baseUrl: 'https://cms.instructure.com',
      clientId: 'mobile-cid',
      clientSecret: 'mobile-csec',
      family: 'student',
      userAgent: 'candroid/8.12.0 (300)',
    });
    expect(start.authUrl).toContain('/login/oauth2/auth?');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://sso.canvaslms.com/api/v1/mobile_verify.json?domain=cms.instructure.com' +
        '&user_agent=candroid%2F8.12.0%20(300)',
    );
  });
});

describe('finishOobLogin', () => {
  const client = {
    baseUrl: 'https://cms.instructure.com',
    clientId: 'mobile-cid',
    clientSecret: 'mobile-csec',
    family: 'student' as const,
    userAgent: 'candroid/8.12.0 (300)',
  };

  it('exchanges the pasted code form-encoded with the oob redirect uri', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes(TOKENS));
    const result = await finishOobLogin(
      client,
      '  https://cms.instructure.com/login/oauth2/auth?code=abc ',
    );
    expect(result).toEqual({
      accessToken: 'at',
      refreshToken: 'rt',
      user: { id: '42', name: 'Test User' },
    });
    const body = (fetchMock.mock.calls[0][1] as RequestInit).body as URLSearchParams;
    expect(body).toBeInstanceOf(URLSearchParams);
    expect(String(body)).toBe(
      'client_id=mobile-cid&client_secret=mobile-csec&grant_type=authorization_code' +
        '&code=abc&redirect_uri=urn%3Aietf%3Awg%3Aoauth%3A2.0%3Aoob',
    );
  });
});
