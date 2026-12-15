# Security review — 2026-12-15

Reviewed local HEAD `aaedc9cc3ba9fd93bc2fb168af218ac6e74a0f3f` on the existing
`dot/BetterFrame-repo-bc09c3ddf460` branch. Latest remote master could not be
verified: `gh api user --jq .login` reports no authenticated account. No other
GitHub identity or connector was used. History is shallow (one visible commit).
This is a constrained source review, not a clean bill of health.

## Fixed finding

**Medium, conditional information disclosure: development static-file containment.**
Before this change, `server/src/plugins/service-admin-http/routes-static.ts:31`
used `resolve(STATIC_DIR, reqPath)` followed by `startsWith(STATIC_DIR)`.
A sibling directory sharing the root's name prefix passed that check, as did
symlinks pointing outside the root. This unauthenticated route reads files with
the server's privileges. Impact depends on reachable path decoding and files
present; no live HTTP exploit was attempted. Production Angie normally serves
static files itself, reducing exposure of this handler.

The route now calls `server/src/shared/static-files.ts:5`, which checks relative
directory boundaries before and after canonicalizing symlinks, requires regular
files, and returns 404 for rejected or unavailable paths. Static assets must
remain deployment-owned: concurrent filesystem mutation between validation and
read is outside this fix's threat model.

`scripts/test-static-files.mjs:8` covers normal files, internal symlinks,
prefix-sharing siblings, absolute paths outside the root, external symlinks,
directories and missing files. `.github/workflows/validate.yml:23` runs it on
Node 24. Verified locally on Node 26.12.1; full HTTP integration remains blocked
by unavailable dependencies.

## Review observations and recommendations

- **Medium hardening priority — startup key lifecycle:**
  `server/src/shared/secrets.ts:127-145` checks existence and later writes a
  newly generated key without exclusive creation. Concurrent first starts of
  separate services sharing a data directory can retain different keys in
  memory. Use exclusive creation and reload the winner; reject truncated keys
  instead of overwriting them. This is a source-level concurrency concern;
  key-file operations could not be tested under this workspace's read policy.
- **Low — URL download constraints:** `server/src/shared/os-updates.ts:50-55`
  requires HTTPS only for the initial URL, then follows fetch's default
  redirects without a deadline or size limit. Enforce HTTPS on each redirect,
  bounded redirects/time/bytes, and any deployment-specific destination policy.
  The import is privileged and RAUC independently verifies bundle signatures;
  this is not evidence of unauthenticated code execution.
- **Low — browser origin defense:** `server/src/shared/csrf.ts:14` compares host
  but not scheme; debug WebSocket cookie authentication in
  `server/src/plugins/service-coordinator-ws/index.ts:342-358` has no explicit
  Origin check. Compare the full configured external origin and validate Origin
  on browser WebSocket upgrades. Keep reverse-proxy forwarded-header trust
  explicit. SameSite cookies and existing HTTP origin checks provide mitigation.
- **Low — configuration defaults:** `server/src/shared/db/config.ts:10` retains
  a predictable database-password default. Compose and the Docker entrypoint
  require an explicit password; make native startup fail closed as well.
- Authentication uses Argon2id, signed random session IDs, active-user/tenant
  checks, expiry, TOTP pending gates and scoped bearer keys. Middleware denies
  operator access outside its allowlists and checks selected tenant ownership.
  PostgreSQL search paths use AsyncLocalStorage and validated schema identifiers.
  These observations do not replace concurrency/integration verification.
- BetterPortal appears as application identity documentation, not a native
  auth/token/bootstrap implementation in this checkout. A focused Captain Memo
  lookup found an earlier BetterPortal cross-replica permission-delivery issue;
  that issue cannot be validated against this local-auth source tree. No prior
  full review artifact was found in the local docs/history inspected. HEAD's
  PR #57 commit message records the durable Rust-action pin fix; current
  workflow references retain that SHA and explicit stable toolchain.
- Plugin services are explicitly selected in `sec-config.template.yaml`.
  The installed BSB loader/base image could not be inspected locally. Treat
  runtime config, Node-RED flows and plugin directories as executable trusted
  deployment inputs. Container base tags remain mutable; pin digests and scan
  built images. Compose exposes Angie while keeping backend ports internal.
  Runtime secret injection is used, but the generated YAML's handling of
  arbitrary secret characters deserves separate regression coverage.
- Lockfile inspection found BSB 9.6.87, h3 2.0.1-rc.22, Handlebars 4.7.10 and
  ws 8.21.0 with integrity hashes. Actions inspected are pinned to commit SHAs;
  validation uses read-only repository permissions. No current dependency
  advisory or container-vulnerability determination was possible offline.

## Verification

- PASS: new static containment regression (one test with multiple cases).
- PASS: release-version tests (6), Easy1 deployment tests (23), SimpleVMS
  private-admin tests (4), changed-file whitespace check, Docker entrypoint
  shell syntax and Node-RED manager JavaScript syntax.
- RAUC tests: 15/17 pass; two sizing failures report missing mount-table access
  from e2fsck/resize2fs in this environment.
- Trusted-CA tests: 14/15 pass; the real bundle test's update-ca-certificates
  subprocess fails. Its captured output was not exposed, so the precise cause
  is unconfirmed.
- Linux setup: 46 tests run, three error cases and one skip. Two bootstrap
  subprocesses fail; the release-staging case cannot read a policy-denied PEM.
- BLOCKED: npm test/build (`cross-env` missing), Node-RED display-scope tests
  (`socket.io` missing). Offline npm install lacks cached yaml; online install
  fails DNS resolution for registry.npmjs.org. Install attempts disabled scripts.
- NOT RUN: PostgreSQL integration, browser/client/platform builds, container
  build/scans and online advisory audits. Native client toolchain is unavailable;
  no external services or publication actions were performed.

Changes remain uncommitted on the existing dot branch. Pre-existing changes to
`.env.example`, `deploy/rauc/ca-cert.pem` and `.claude` were preserved; protected
secret/environment files were not read.
