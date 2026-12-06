# canvas-parent-mcp

MCP server for Canvas LMS (Instructure). Stdio transport, read-mostly tools scoped for student self-access and parent observers (mirrors sibling `infinitecampus-mcp`'s parent-portal scope).

The npm package is `canvas-parent-mcp` because `canvas-mcp` and `canvas-lms-mcp` are both taken. Tools, env vars, and the user-facing skill stay branded `canvas` / `Canvas` because that's what users say.

## Commands

```bash
npm run build        # tsc + esbuild bundle → dist/
npm test             # tsc typecheck + vitest run (all tests)
npm run test:watch   # vitest in watch mode
npm run dev          # node --env-file=.env dist/index.js (needs prior build)
```

`dist/` is gitignored; CI rebuilds it and the published npm tarball includes it (`files` array in `package.json`).

## Bins

- `canvas-parent-mcp` → `dist/index.js` — the MCP server (stdio).
- `canvas-parent-mcp-qr-login` → `dist/qr-login-cli.js` — one-off helper that decodes a Canvas mobile-login QR or runs the QR-free `--oob` paste-code flow, and prints OAuth env vars to stdout. Used for SSO accounts that can't use username/password.

## Architecture

```
src/
  index.ts            # MCP server entry — loads dotenv, runs resolveAuth(), builds client, registers all tools
  auth.ts             # resolveAuth(): four-path priority (token → OAuth → session-scrape → fetchproxy → error). Template for sibling MCPs
  config.ts           # loadAccount(env) → discriminated union Account = TokenAccount | SessionAccount | OAuthAccount
  client.ts           # CanvasClient: auth+401-retry, pagination, download. Custom error types. Accepts a `refreshSession` browser lift from the fetchproxy path
  session-login.ts    # POSTs /login/canvas form, harvests pseudonym_credentials cookie (legacy path 3)
  qr-login.ts         # Mobile QR → mobile_verify.json → authorization_code exchange → OAuth tokens (the bootstrap oob-login.ts shares)
  oob-login.ts        # Paste-code OAuth bootstrap (mobile_verify → /login/oauth2/auth with urn:ietf:wg:oauth:2.0:oob → token exchange); mirrors the official app's UrnIetfMobileVerifyStrategy
  qr-login-cli.ts     # Thin CLI wrapper around qr-login and oob-login (printed as env vars)
  signal.ts           # requestSignal(): 30s timeout + the tool call's cancellation, on every outbound fetch (API, download, login, QR, OAuth)
  view.ts             # CV_VIEWS/viewArg/viewResponse — the `view` rung (compact default, full opt-in). compact also reads Canvas HTML bodies as Markdown on the reads that opt in (`{ html: true }`); see its docblocks for the KEEP/DROP reasoning
  tools/
    _shared.ts        # textContent(), buildPath(), userSegment(), is404(), toArray()
    profile.ts        announcements.ts   calendar.ts        conversations.ts
    courses.ts        discussions.ts     files.ts           grades.ts
    observees.ts      planner.ts         submissions.ts     assignments.ts
tests/                # Mirrors src/. Mocks CanvasClient.request/requestPaginated/download via vi.spyOn
                       # @modelcontextprotocol/client is a direct dev dependency because @chrischall/mcp-utils/test imports that optional peer at runtime.
```

Each `tools/*.ts` exports `register<Domain>Tools(server, client)`. Schemas use the const-zod pattern: `const args = z.object({...})`; SDK v2 gets the Zod object directly as `inputSchema: args`, and the handler calls `args.parse(rawArgs)`. Single source of truth for schema and runtime safety.

## Environment

Set `CANVAS_BASE_URL` plus **one** of four auth modes. Priority order (see `config.ts:loadAccount`): `CANVAS_TOKEN` > `CANVAS_USERNAME+PASSWORD` > full OAuth triple > fetchproxy fallback.

```
CANVAS_BASE_URL=https://cms.instructure.com   # required, must be https
CANVAS_NAME=cms                                # optional, defaults to host

# Mode A — fetchproxy fallback (recommended, zero-config).
# Leave all CANVAS_* auth vars unset. Install the ContextMint Bridge browser
# extension, sign into your Canvas instance once. The MCP reads
# `canvas_session` + `pseudonym_credentials` from your tab lazily on the
# first request and again on every 401 — the extension must stay reachable.
# (ContextMint Bridge = the fetchproxy extension renamed, same maintainer;
# source: github.com/nullnet-app/contextmint-bridge, each release zip has a .sha256.)
CANVAS_DISABLE_FETCHPROXY=  # set to "1" to opt out

# Mode B — username/password session-scrape (legacy). Direct Canvas
# accounts only (no SAML/Google/Microsoft SSO, no 2FA). Brittle.
CANVAS_USERNAME=
CANVAS_PASSWORD=

# Mode C — personal access token (most schools have disabled creation for non-admins).
CANVAS_TOKEN=

# Mode D — OAuth (bootstrap via `canvas-parent-mcp-qr-login "<qr-url>" >> .env`,
# or `canvas-parent-mcp-qr-login --oob <domain> >> .env` where the QR page is disabled).
CANVAS_CLIENT_ID=
CANVAS_CLIENT_SECRET=
CANVAS_REFRESH_TOKEN=

# Session cache — applies to modes B and D, the two with a login to skip.
# Mode C (token) has no session to cache, and mode A does not cache: its
# identity lives in the browser, so there is nothing to bind a record to.
CANVAS_SESSION_CACHE=false   # optional; skip the on-disk cache, re-authenticate every start
CANVAS_SESSION_FILE=         # optional; 0600 file, default $MCP_DATA_DIR/.canvas-parent-mcp/session.json
```

`config.ts:readVar` and `auth.ts:readEnv` treat empty/whitespace, the literal strings `"undefined"` / `"null"`, and unsubstituted shell placeholders (`${...}`) as unset — Claude Desktop sometimes passes these for unset user_config refs.

## Auth resolution (Pattern A template)

`src/auth.ts` is the canonical "browser-bootstrap + Node-direct" auth shape used across our MCP servers. Sibling MCPs (ofw-mcp, signupgenius-mcp, …) model their auth on the same shape — keep the structure flat, the path-selection explicit, the error messages actionable. Four paths in priority order:

1. **Token / OAuth / session-scrape (env-var paths)** → delegated to `loadAccount()` in `config.ts`. Existing behavior unchanged.
2. **fetchproxy fallback (new)** → `@fetchproxy/bootstrap` lifts `canvas_session` + `pseudonym_credentials` cookies from a signed-in Canvas tab lazily on the first request and again on every 401 (via the `refresh` function `resolveAuth()` hands the client), so the extension must stay reachable for the life of the server. Between lifts, Canvas API calls go out via direct Node fetch with `Cookie: canvas_session=…; pseudonym_credentials=…` — fetchproxy is NOT in the hot path.
3. **Error** → tells the user how to fix it (set creds, OR install the extension and sign in).

Declared domain is `instructure.com` for any `*.instructure.com` Canvas tenant (the matcher does `*.${domain}` matching), so the user pairs the extension once and any district they switch to via `CANVAS_BASE_URL` works. Non-`.instructure.com` self-hosted Canvas installations declare the literal hostname.

`pseudonym_credentials` is HttpOnly. `@fetchproxy/bootstrap` uses `chrome.cookies.get` which sees HttpOnly cookies — the security gate is the declared cookie key list, not HttpOnly status.

## Auth modes

| Mode | Loop | What can fail |
|---|---|---|
| `token` | `Authorization: Bearer <token>`. No refresh. | 401 throws `TokenExpiredError('token')` immediately. |
| `session` (env-var) | POST `/login/canvas` form, harvest `pseudonym_credentials` cookie. Re-mints on 401. | If the login response lacks `pseudonym_credentials`, the helper throws `SessionLoginError` with a hint (wrong creds, SSO redirect, or locked account). |
| `session` (fetchproxy) | Cookies lifted from the browser per mint; no form login. | 401 re-lifts the browser session and replays once. Only when that lift also fails does it surface — a form login with empty creds is never attempted. |
| `oauth` | `grant_type=refresh_token` against `/login/oauth2/token`. Refreshes proactively 60s before `expires_in`, reactively on 401. | Refresh failure throws `TokenExpiredError('oauth')` with status + first 200 chars of the error body — except a CDN/WAF refusal page, which passes through as `EdgeBlockedError` (mcp-utils' refresher raises it), so the healthcheck reports `edge_blocked` and the refresh token is kept rather than blamed on `CANVAS_CLIENT_ID`. |

`CanvasClient.authedFetch` routes every authed request through a shared `CookieSessionManager` (`@chrischall/mcp-utils/session`): it single-flights the initial `login()`, and on a 401 flagged by `isExpired` re-mints + replays the request exactly once. token 401s aren't flagged as expired (`canReauth()` is false), so they pass back as a 401 Response that `doRawRequest`/`download` map to `TokenExpiredError`; legacy session, oauth, and fetchproxy-session get the one forced re-auth — for fetchproxy that re-auth is a fresh browser lift rather than a form POST. The manager owns the single-flight semaphore and clear-on-settle (a rejected login never sticks). oauth's *proactive* 60s-before-expiry refresh isn't response-driven, so it lives in `proactivelyExpire()`, which `invalidate()`s the manager when the live token is inside the skew window.

## Tools

19 tools across profile, observees, courses, assignments, submissions, grades, calendar, planner, announcements, conversations, discussions, files, plus a credential healthcheck. All read-only except `canvas_download_file` (annotated `destructiveHint: true`).

Read tools that target a user accept an optional `observeeId`; when set, `userSegment()` swaps `users/self` → `users/${observeeId}`.

### Response shape (`view`)

Thirteen reads take `view: compact | full` (`src/view.ts`), compact by default.
This server projects nothing — every tool hands back Canvas's payload verbatim —
so compact does only what needs no field list: it removes avatar URLs, and on
the reads that carry Canvas rich-content HTML it reads that HTML as Markdown.
`full` returns Canvas untouched.

**Avatars:** wired into the reads whose payload embeds a Canvas USER object, the
only place Canvas hangs an avatar: `canvas_get_profile`, `canvas_list_observees`,
`canvas_get_course` (its `teachers`), `canvas_get_submission` /
`canvas_list_recent_submissions` (comment authors), `canvas_list_announcements`,
`canvas_list_discussion_topics` (authors), and `canvas_list_conversations` /
`canvas_get_conversation` (participants — both request
`include[]=participant_avatars`).

**HTML bodies:** the reads that pass `viewResponse(…, { html: true })` —
announcements, discussions, `canvas_get_course` (`syllabus_body`), both
submission reads (`body`, the included `assignment.description`), assignments,
missing submissions, calendar and upcoming events — convert `message`,
`description`, `syllabus_body`, `body`, `lock_explanation` and
`long_description` at any depth with `@chrischall/mcp-utils/rich`'s
`htmlToMarkdown`, and only when the value holds a tag (a rubric criterion's
plain `description` is left byte for byte). The conversation tools do NOT opt
in: an inbox message's `body` is plain text and reading it as HTML would
collapse its newlines. An `element` hook (`READ` in `view.ts`) reads an
`<iframe>` embed as a link to its http(s) `src` and drops Canvas's
screen-reader "Links to an external site.".

The rest take no `view`: courses, enrollments and planner items carry neither
(the planner has its own `brief` view, below), and a parameter that changes
nothing is worse than no parameter. The two file tools are excluded for the
opposite reason — their product is the URL. `tests/tools/view-wiring.test.ts`
pins both sets, and fails if a new tool is added without making the call.

The planner is the one exception with a DIFFERENT view: `full | brief`, `full`
by default and verbatim. `brief` is one line per item (`title — <ISO date|no
date> — <status>`, ≤ 120 chars, cut whole, title first) for mcp-host's
context-group intent tools, following the fleet brief contract: the lines ride
in the untrusted-data envelope's `data` array (`untrustedBriefResponse` in
`src/view.ts`), an empty list is exactly `["-- none"]`, and a title starting
with `-- ` or `\` is escaped with one leading `\`. It is not the avatar rung,
and the wiring test lists it separately.

### Context-group hints (`_meta.mint`)

Every tool's `registerTool` config carries `_meta: schoolMeta(intent, …)`
(`_shared.ts`), the shape mcp-host's `mintHintSchema` reads; inert for any other
host. `tests/tools/mint-hints.test.ts` holds the per-tool intent table, so a new
tool fails until it declares one. `canvas_healthcheck` is registered by
mcp-utils and carries none on purpose (a hint-less tool joins no group). The
planner's `observeeId` enum is built once at start by `loadObserveeDirectory`
(`observees.ts`, 5 s bound, null on any failure → no `enum` keyword, never an
empty one) and threaded through `registerPlannerTools`; the handler maps a
label to the id and refuses an unknown one naming the known labels.

**Both avatar fields are named explicitly in `DROP`, because the shared helper's
built-in rules miss them.** `MEDIA_KEY` anchors a media noun at the start and
allows only a `Link|Uri|Url` suffix run directly against it, so it matches
`avatarUrl` but not Canvas's snake_case `avatar_url`, and not `avatar_image_url`
under any form — Canvas names everything snake_case, so the key rule fires
nowhere here. The value rule fires only by accident: a DEFAULT avatar ends
`…/avatar-50.png` and is dropped, while an UPLOADED one is
`…/images/thumbnails/11689524/MVccGA…`, extension-less, and survives. Both
spellings came back in one live `canvas_list_conversations`, so leaving it to the
built-ins produced a payload where one participant kept their avatar and the
other lost it. `url`, `html_url` and `preview_url` are in `KEEP` for the mirror
reason: they are Canvas's link fields, and an `online_url` submission's `url` IS
the student's work.

## Canvas API quirks (handled in `client.ts`)

- **String IDs:** request `Accept: application/json+canvas-string-ids, application/json` to avoid JS 2^53 issues.
- **XSSI prefix:** some endpoints prepend `while(1);` to JSON — `parseJsonBody` strips it.
- **Pagination:** RFC 5988 `Link: <...>; rel="next"`. `requestPaginated` follows `next` until exhausted or `maxPages` (default 50). `per_page` injected if absent (default 100). A `next` link is followed only on `CANVAS_BASE_URL`'s https origin (no userinfo); anything else throws `PaginationOriginError` without being fetched, because the next hop carries the credential.
- **Downloads:** `download()` pins the URL to the `CANVAS_BASE_URL` origin (https, `/files/<id>` path, no userinfo) before any auth is attached, and confines `destinationPath` (symlink-resolved) to `CANVAS_OUTPUT_DIR` / `~/Downloads`; it requires the parent dir to exist and refuses to overwrite unless `overwrite: true`. The write itself goes through `writeConfined()` — `open(O_NOFOLLOW | (overwrite ? O_TRUNC : O_EXCL), 0o600)` — so a symlink planted at the destination during the fetch is refused (`InvalidPathError`) instead of followed. The body is streamed to that handle (never buffered whole) under a 10-minute `DOWNLOAD_TIMEOUT_MS` and a 1 GiB `MAX_DOWNLOAD_BYTES` cap (an oversize `Content-Length` is refused before the file is created); any mid-stream failure removes the partial file. `fetchFile()` is the in-memory twin for delivery to a caller with no shared disk: same URL pin, same timeout, capped at `MAX_FETCH_FILE_BYTES` (the blob store's 100 MiB object limit, never above `maxDownloadBytes`), filename from `Content-Disposition` (`filename*` first, reduced to its last path segment) else `canvas-file-<id>`. `canvas_download_file` uses `download()` only on a local install with a `destinationPath` (the original contract); otherwise it hands `fetchFile()`'s bytes to mcp-utils `deliverFile` — hosted (`isHostedEnv()`): inline image, else a signed blob link, never the runner's disk; local without `destinationPath`: a fresh never-overwriting 0600 file in the download root. Custom errors: `DownloadUrlRejectedError`, `DownloadDestinationRejectedError`, `DownloadTooLargeError`, `InvalidPathError`, `FileExistsError`, `ParentDirectoryMissingError`.
- **CDN/WAF blocks come first:** every non-OK API response and download goes through `throwIfEdgeBlocked` *before* the status mapping below. When mcp-utils' `detectEdgeBlock` recognises a refusal page (non-JSON body read from a clone, plus headers), it throws `EdgeBlockedError` (service `Canvas`, method, query-stripped path) — so a WAF 401 is never reported as an expired token and a 503 challenge is never "unreachable". Keep that call ahead of the 401/5xx checks (chrischall/mcp-host#1015).
- **401:** `TokenExpiredError(mode)` — only reached once the edge-block check has ruled out a refusal page.
- **5xx:** mapped to `CanvasUnreachableError` (again, only after the edge-block check).
- **Other 4xx (and a failed login-page GET):** the thrown error keeps its short message and carries a redacted, bounded `bodyPreview` (`withBodyPreview`). For API requests this is now a fallback — a recognised refusal page has already thrown `EdgeBlockedError` — but the session-mode login-page GET in `session-login.ts` doesn't go through `throwIfEdgeBlocked`, so there mcp-utils' credential healthcheck still reads `bodyPreview` to report `edge_blocked` instead of a credential or network failure. Don't drop it.

## Testing

```bash
npm test
```

`npm test` runs the typecheck first, then vitest — vitest transpiles with esbuild and never invokes `tsc`, so a green suite is not a green typecheck on its own.

`vitest.config.ts` enforces 100% lines/functions/branches/statements across `src/**` (excluding `src/index.ts`, `src/qr-login-cli.ts`, `src/session-login-cli.ts` — the stdio/CLI entry points). No real network calls — tests mock at the `CanvasClient` / `fetch` level. Adding a tool or a branch requires a test or CI fails.

`tests/_setup.ts` forces the session cache off, pins its path into a temp dir, and fails the suite if anything reached the real `~/.canvas-parent-mcp`.

## Plugin / marketplace

```
.claude-plugin/plugin.json       # Claude Code plugin manifest (mcp + skill ref)
.claude-plugin/marketplace.json  # Marketplace catalog entry
.mcp.json                        # Standalone MCP config
manifest.json                    # MCPB / Claude Desktop bundle manifest
server.json                      # MCP registry manifest
skills/canvas-parent/SKILL.md    # User-facing skill (when/how to invoke tools) — plugin-discovered via "./skills/"
```

## Publishing constraints

The MCP Registry's [server.schema.json](https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json) caps `server.json`'s `description` at **100 characters**. Values over that fail `mcp-publisher publish` with HTTP 422 (`validation failed: expected length <= 100, location: body.description`). The other description fields (`manifest.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`) have no published length constraint and can stay longer.

Sanity-check before committing a description change:

```bash
jq -r '.description | length' server.json
```

## Versioning

Version appears in SEVEN places — all must match:

1. `package.json` → `"version"`
2. `package-lock.json` → `npm install --package-lock-only` after changing (or `npm version` does it)
3. `src/index.ts` → `McpServer` constructor `version` field
4. `manifest.json` → `"version"`
5. `server.json` → `"version"` AND `packages[].version` (two entries)
6. `.claude-plugin/plugin.json` → `"version"`
7. `.claude-plugin/marketplace.json` → `metadata.version` AND `plugins[].version`

### Release flow

Commits land on `main` via PR. release-please (`.github/workflows/release-please.yml`) opens or updates a `chore(main): release X.Y.Z` PR whenever Conventional-Commit messages (`feat:`, `fix:`, etc.) accumulate. Merging the release PR creates the tag and a GitHub Release; the `publish` job then packs `.mcpb` + `.skill`, publishes to npm with provenance, and pushes to the MCP Registry.

### Important

Do NOT manually bump versions or create tags unless the user explicitly asks. release-please owns versioning.

<!-- pr-workflow:v3 -->
## Pull requests & release notes

Fleet policy — Conventional-Commit PR titles, labels, the auto-review /
auto-merge ladder, auto-review follow-up issues, PR timing, and release PRs —
lives in `~/.claude/CLAUDE.md`. Don't restate it here; the copies drifted.

Shared technical conventions (publishing, bundling, versioning guards,
write-verification, transport archetypes, testing traps) live in
[`chrischall/workflows`](https://github.com/chrischall/workflows):
`docs/fleet-conventions.md`, plus `README.md` for the CI pipeline contract.

## Gotchas

- **ESM + NodeNext:** imports must use `.js` extensions even for `.ts` sources (e.g. `import { db } from './db.js'`).
- **stdio transport:** server logs to **stderr** only — stdout is reserved for JSON-RPC. `dotenv` is loaded with `quiet: true` for the same reason.
- **Session-scrape mode requires direct Canvas auth:** if the login page omits `authenticity_token` or redirects to an external IdP, `SessionLoginError` is thrown with a SSO/2FA hint. There is no fallback — use the fetchproxy fallback or OAuth mode instead.
- **fetchproxy 401s renew, they don't dead-end:** the synthesized SessionAccount has empty username/password, so the client cannot re-mint via the form login — instead `refresh` re-reads the signed-in browser tab and the request replays once. `canReauth()` counts a lift as re-auth capability. Only a lift that itself fails (the user is signed out in the browser too) surfaces `TokenExpiredError('session', …, { browser: true })`, whose message asks the user to sign back into Canvas in the browser — never to check the `CANVAS_USERNAME`/`CANVAS_PASSWORD` they never set. Capturing the cookie once at startup — the pre-fix shape — is what made a 401 terminal and a restart the only cure.
- **QR login flow:** the helper redeems whichever Android grant the QR carries: student (`code_android`), teacher (`code_android_teacher`), or parent (`code_android_parent`). `--family <student|teacher|parent>` overrides the default student-first grant order on a QR, and selects the app outright for `--oob`, which has no grant to read. It signs in with that app's identity, which is what an SSO tenant accepts. `parseQrLoginUrl` accepts `https://sso[.beta|.test].canvaslms.com/canvas/login?domain=…` plus the grant it can spend; a browser-landing URL carrying only `code` is refused with a message naming the missing grant or domain. That shape belongs to `--oob`, which uses the student identity and covers domains where `/profile/qr_mobile_login` is flag-disabled. Its auth URL carries `mobile=1` and no `state`, and a pasted URL may carry `code` or `code_ios_teacher`. The token POST is form-encoded with `redirect_uri=urn:ietf:wg:oauth:2.0:oob` replayed.
- **`mobile_verify` and the mobile User-Agent:** the call carries `domain` and `user_agent` plus a matching `User-Agent` header, and must return `authorized: true` plus mobile client credentials. Result 2 means the tenant disables mobile sign-in; result 3 means Canvas rejected the UA, which `CANVAS_MOBILE_USER_AGENT` (`candroid/<version> (<build>)`) overrides. Teacher and parent QRs need `CANVAS_MOBILE_USER_AGENT_TEACHER` (`androidTeacher/<version> (<build>)`) and `CANVAS_MOBILE_USER_AGENT_PARENT` (`androidParent/<version> (<build>)`) because those builds are not bundled. The bundled `MOBILE_USER_AGENT` is protocol, not cosmetics; its build, date and refresh steps are in its docblock. The QR and `mobile_verify` shapes follow `instructure/canvas-ios`; the grant and token exchange follow `instructure/canvas-android`.
- **Bundling:** `dist/bundle.js` is the MCPB / `manifest.json` entry point (single-file via esbuild, with `dotenv` external). `dist/index.js` is the npm/`bin` entry. `npm run build` produces both.
- **vitest excludes:** `src/index.ts` and `src/qr-login-cli.ts` are excluded from coverage — both are process entry points with no unit-testable surface.
