// Suite-wide guard: no test may touch the developer's real session cache.
//
// `createSessionCache` resolves its path from MCP_DATA_DIR/HOME, so any test
// building a session- or oauth-mode Account would read and write
// ~/.canvas-parent-mcp/session.json — non-hermetic, order-dependent, and able to
// leave a real file behind. That is not hypothetical: it happened here, and in
// ofw-mcp, before this guard existed.
//
// Two independent guards, deliberately belt-and-braces:
//   1. The cache is OFF by default, so the ordinary suite never constructs one.
//   2. The path is pinned into a temp dir anyway, so a test that turns the cache
//      ON to exercise it still cannot reach $HOME.
import { beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';

const CACHE_DIR = mkdtempSync(join(tmpdir(), 'canvas-test-cache-'));

beforeEach(() => {
  process.env.CANVAS_SESSION_CACHE = 'false';
  process.env.CANVAS_SESSION_FILE = join(CACHE_DIR, 'session.json');
  delete process.env.CANVAS_MOBILE_USER_AGENT;
  // An exported override would silently change the pinned mobile identity in
  // every test that does not set its own. Tests that exercise it set it inside
  // their own body and remove it again.
});

const REAL_CACHE = join(homedir(), '.canvas-parent-mcp');
const PREEXISTED = existsSync(REAL_CACHE);

afterAll(() => {
  rmSync(CACHE_DIR, { recursive: true, force: true });

  // Tripwire: never delete the real cache, and never tolerate one a test
  // created during the run. A pre-existing cache is left untouched.
  if (!PREEXISTED && existsSync(REAL_CACHE)) {
    throw new Error(
      `A test created ${REAL_CACHE}. The suite must never touch the real home directory — ` +
        'inject CANVAS_SESSION_CACHE=false (or a temp CANVAS_SESSION_FILE) into the env that ' +
        'test hands the client.',
    );
  }
});
