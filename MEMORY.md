# MEMORY

Long-term lessons learned, written to be reusable across projects. Add an entry whenever a
mistake, surprise, or confirmed good practice is worth not rediscovering. Newest first within
each section. Format: **lesson**, then *why / context* (date, project).

## Testing & verification

- **The backend has a pytest suite; keep its workspace-isolation pattern intact.** *`tests/conftest.py`
  sets up isolation at import time (module level, not a fixture): it copies `main.py app static` into
  a temp workspace, gives each test a fresh temp DB, and blocks outbound sockets, so the suite never
  touches the real directory or live services. Run `.venv/bin/python -m pytest tests/ -q` (deps in
  `requirements-dev.txt`). Building it exposed that `docs/database_schema.md` still documented the
  pre-split `important`/`bank` category keys — corrected to `important-otp`/`important-bank`.*
  (2026-12, sms-relay)
- **Test in an isolated copy, never in the working directory, when the app has side effects.**
  *A local settings file held real SMTP credentials; ingesting a test SMS in place would have
  emailed a real inbox. Copy code to a temp dir; copy databases via the SQLite backup API from
  a read-only source.* (2026-10, sms-relay)
- **Never configure test integrations against real third-party endpoints, and clean up
  fixtures between test runs.** *A leftover test channel defaulted to the public ntfy.sh and a
  demo Telegram channel called api.telegram.org. Both failed auth, but they were real outbound
  calls. Use a local HTTP receiver (which also verifies signatures) or a closed local port for
  failure paths.* (2026-10, sms-relay)
- **Screenshot UI changes and actually look at them.** *Syntax checks and API tests passed
  while the layout had real bugs (inline spans running together, toggles stacked above
  labels, fields of uneven height). Headless Chrome + DevTools protocol through Node's built-in
  WebSocket needs no npm install and also captures console errors.* (2026-10, sms-relay)
- **Hash-only navigation doesn't reload an SPA.** *Headless navigation to `#phones` silently
  showed the old view; the app also lacked a `hashchange` listener (which broke the back
  button). Add the listener, and navigate to a different path when a test needs a fresh load.*
  (2026-10, sms-relay)
- **Count test requests against limits carefully before calling a result a bug.** *Expected a
  429 at request 10 with a limit of 12; the 403 was correct.* (2026-10, sms-relay)
- **Mint real signed JWTs with a local RSA key to test JWT auth.** *Stub only the key fetch
  (JWKS client) so signature, audience, issuer and expiry checks are exercised for real.*
  (2026-10, sms-relay)

## Security patterns

- **Error handlers must not echo input.** *FastAPI's default 422 echoes the request; a `NaN`
  float made the error response itself unserializable, turning a validation error into a 500.
  It also leaks message content.* (2026-10, sms-relay)
- **Content-Length checks don't bound chunked bodies.** *Count bytes in an ASGI `receive`
  wrapper. Raise an `HTTPException` subclass so FastAPI's body parser re-raises it (413)
  instead of wrapping it as a 400.* (2026-10, sms-relay)
- **Rate-limit before authenticating.** *Otherwise failed token guesses are never counted.*
  (2026-10, sms-relay)
- **Machine tokens must not double as admin credentials.** *Tokens stored on devices leak
  more easily; separate the scopes.* (2026-10, sms-relay)
- **"Feature enabled but no secret configured" must fail closed.** *Allowing the remote
  dashboard with an empty admin token meant no password at all.* (2026-10, sms-relay)
- **When an update form omits blank secret fields, the server must preserve every one of
  them.** *One of four secrets was missing from the keep-if-blank list, so each save silently
  wiped it.* (2026-10, sms-relay)
- **Behind an SSO proxy (Cloudflare Access), verify the proxy's signed JWT at the origin
  instead of adding a second login.** *Check signature via JWKS, `aud`, `iss`, `exp`; never
  trust an identity header alone.* (2026-10, sms-relay)
- **Cookie-based auth needs CSRF protection; a required custom header is the simplest.**
  *Cross-site requests can't set it without a CORS preflight.* (2026-10, sms-relay)
- **No-login LAN dashboards need DNS-rebinding protection (Host allowlist).** (2026-10, sms-relay)

## Reliability & design

- **Do slow side effects after responding to device clients.** *Phones measure latency and
  retry on timeout; synchronous SMTP (10 s+) would create duplicate messages.* (2026-10, sms-relay)
- **Don't fire "offline" alerts right after your own restart.** *Measure silence from
  `max(last_seen, server_start)`.* (2026-10, sms-relay)
- **Mark existing rows as already read/processed when adding a status column.** *Otherwise
  the whole archive suddenly shows as unread.* (2026-10, sms-relay)
- **"Open the inbox" should not mean "mark everything read".** *Auto-read belongs to opening a
  specific conversation; the aggregate view keeps unread state meaningful.* (2026-10, sms-relay)
- **Mobile clients may send timestamps in ms while docs/examples use seconds.** *Normalize on
  display (`< 1e12` → seconds).* (2026-10, sms-relay)
- **`with sqlite3.connect(...) as conn` does not close the connection.** *It only commits;
  wrap it in a context manager that closes.* (2026-10, sms-relay)

## Frontend under a strict CSP

- **`default-src 'self'` blocks `style="..."` attributes in HTML strings too.** *Use classes,
  SVG presentation attributes, or `element.style.x = ...` (CSSOM is allowed). No inline scripts:
  move pre-paint theme logic to a tiny external file.* (2026-10, sms-relay)
- **PWA manifests behind an auth proxy need `crossorigin="use-credentials"`.** *Manifests are
  fetched without cookies by default.* (2026-10, sms-relay)
- **A service worker for an authenticated app should be network-first and never cache API
  responses.** (2026-10, sms-relay)

## Collaboration

- **Ask before big directional choices; otherwise proceed with sensible defaults.** *A
  platform choice (stay on FastAPI vs. Flet vs. Rust) was the user's call and was asked once;
  implementation details were not.* (2026-10, sms-relay)
- **Report unverified items explicitly.** *List what was not tested against real services
  rather than implying full coverage.* (2026-10, sms-relay)
