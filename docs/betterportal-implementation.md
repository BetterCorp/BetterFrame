# BetterPortal implementation and parallel testing

Implementation in progress, updated 2026-12-25 against Frame master `463ad57` and released
BP framework/plugin-bsb `12.1.0`, BSB `9.10.0` and AnyVali `1.2.0`. The legacy admin adapter remains available while
native BP operations and renderers are tested. This is not yet a cutover-ready migration.

## Implemented

- One shared admin runtime for database/secrets, artifact maintenance, camera health,
  log retention, AbleSign background sync and optional legacy Node-RED reconciliation. The BP HTTP
  adapter consumes that runtime without initializing another copy. Initialization
  failure closes resources; shutdown cancels queued reconciliation waits.
- Opt-in BP service `cloud.betterportal.frame` on port 18083, with generated registry,
  typed request/response schemas, Bootstrap5 content renderers and service contract.
  BP verifies users and per-operation grants. Frame supplies no parallel human login,
  user directory, tenant creation UI or permission assignment store.
- Verified BP tenant first-use resource initialization with a database lock and unique
  installation/tenant binding; atomic rollback on setup failure; shared local scope
  for multiple BP apps in a tenant. Inactive/suspended/archived scopes deny access.
  Existing data supports explicit operator mappings without name/email adoption.
- Overview and native resource lists/details; core cameras/devices, entities, layouts,
  labels CRUD; kiosk/ioBOX/display metadata; layout cells and display assignments;
  device power delivery; kiosk pairing; label assignment operations; cloud account
  creation/sync/removal; audit/events/diagnostic reads; log filters/detail/pagination;
  tenant update schedules and new-display defaults.
- BP identity attribution in domain audit records. Credential-bearing models are
  projected into explicit response schemas. New BP camera credentials are encrypted
  at rest, with compatible readers in admin/API/coordinator repositories.
- A sandbox mode and deployment flags for testing a cloned database without starting
  fleet listeners or background integrations. [Test setup](../deploy/betterportal-test/README.md).

Some operations have API coverage while their full editing UI still needs expansion.
Generated routes and action mounts do not by themselves demonstrate workflow parity.

## Tenant resource access

BP advertises `frame.tenant.access` with the protected tenant setting
`userIsolationEnabled` (boolean, default `false`). Frame reads the tenant service
configuration without an app override, so all apps in the tenant share one policy.

- Off: resources are shared within the tenant, subject to each BP route grant.
- On: ordinary users also need ownership, identified by verified `(iss, sub)`.
  The signed role ID `admin` can access all resources in the same tenant and still
  needs the operation's BP grant. Ownership never bypasses tenant validation.
- Node-RED entities, dashboard access and integration management require `admin`
  in either mode. Domain change notifications do not grant editor access.

Ownership is recorded even while isolation is off. Displays inherit their kiosk's
owner; device/cloud cameras inherit their source's owner; camera entities inherit
camera ownership; cells inherit their layout. When isolation is on, references must
have the same effective owner. Lists, log/event pagination and audit reads are
scoped at the database boundary. Unregistered repository capabilities fail closed.
Tenant settings are administrator-only while user isolation is enabled.

Existing rows are adopted only through an explicit operator migration. Set
`BF_BP_EXISTING_RESOURCE_OWNERS` to a JSON array of
`{bpTenantId,migrationId,issuer,subject}` after configuring the exact tenant binding.
An advisory lock and migration marker make adoption atomic and one-time. Conflicting
existing ownership aborts adoption; later unowned rows are not silently reassigned
on restart. There is no public owner reassignment or tenant creation endpoint.

## Existing Bootstrap 5 views

The current page set uses common tables, grouped navigation, responsive form widths,
readable log timestamps and separate device power controls. Settings use named days
and grouped sections; cloud account actions stay in their table rows; layout-cell
fields wrap on mobile. Content creation offers only accessible camera names and
keeps Node-RED choices administrator-only. Routes, permissions and BP shell ownership
are preserved; this visual pass does not establish full legacy workflow parity.

Mobbin references reviewed for the implementation: [Twingate device table](https://mobbin.com/screens/c4e244f2-98bc-4041-b9d2-8adeff7741f7),
[Tailscale grouped settings](https://mobbin.com/screens/8559486f-e190-4aaa-a495-3c0733d7f5a3),
[Better Stack settings](https://mobbin.com/screens/b8185ef6-65d3-43df-8c4b-2e35b8fcf230),
and [1Password activity log](https://mobbin.com/screens/4df9de3d-fe83-46ba-b832-33c3ffbc48df).
The references inform structure; Frame retains Bootstrap 5 and the BP shell.

## Verified locally

The server build, generated BP contract, and complete server suite run against a
disposable PostgreSQL 18 database. Integration tests use signed JWTs and real HTTP
requests to prove denied users do not provision tenants, method permissions are
required, wrong tenant/app/issuer/audience and expired tokens are denied, concurrent
first use initializes once, setup failure rolls back, tenant queries remain isolated,
cell parent substitution and overlap are denied, audit failure rolls back mutations,
and API responses omit camera credentials. Runtime tests cover sandbox startup and
partial-failure cleanup. The full suite has 162 passing tests with no PostgreSQL skips. Ownership tests
cover shared/isolated modes, cross-user CRUD and references, issuer collisions,
admin grants, inherited fleet resources and one-time adoption. A disposable browser
harness checks all 27 GET pages at desktop/mobile widths and in dark mode, plus
native kiosk save and both settings form submissions. It does not replace checking
the real BP shell with the owner's authenticated session.

The actual BSB process was also started with both legacy
and BP listeners and both health endpoints returned 200.

Run from the repository root:

```sh
npm ci
BF_TEST_PG_URL=postgres://<test-admin>:<test-password>@127.0.0.1:5432/postgres npm test
npm run build
npm -w server run bp:check
python3 scripts/inventory-admin-routes.py --check
```

The database account must be able to create/drop disposable databases. Tests never
migrate the database named by `BF_TEST_PG_URL` itself. Without it PostgreSQL cases
skip, which does not satisfy the migration gate. `pretest` regenerates BP route
runtime files so tests also work on a fresh checkout before the first build.

## Master integration, 2026-11-14

Merged master `bcf3f0d`, including block overlays, entity-owned web authentication,
smart URL rechecks and Linux setup fixes. The native BP overlay editor and web-auth
configuration controls remain workflow-parity items; existing legacy functionality
and machine API contracts are retained in the updated route inventory.

Master published tenant migrations 151–153 for entity authentication and overlays.
The parallel BP test build had independently used 151–166 for resource ownership.
The merged sequence preserves master's positions, makes ownership DDL idempotent,
and appends a reconciliation checkpoint after the historical BP positions. This
allows both existing histories to reach the same schema without deleting data or
renumbering applied migration records. PostgreSQL regression tests cover upgrades
from versions 153 and 166 in both the default and a registered tenant schema,
preserving configured authentication, legacy backfill, ownership and overlays.

Camera credential writes now encrypt at the repository boundary when the installation
codec is configured. Existing ciphertext is retained, blank discovery passwords omit
the password patch, and decrypted read models cannot downgrade stored credentials.
BP layout switches forward the tenant-scoped `layout.changed` notification after
successful command delivery, independently of later kiosk telemetry; rejected,
offline and sandbox requests emit no change event.

## BP refresh, 2026-12-22

Native SimpleVMS is now implemented on master and retained in this branch, including
pairing and reader access. See [automation and hosting](betterportal-automation.md)
for the declared webhook, API-only history/SSE route, admin boundary, optional
Node-RED compatibility mode and durable outbox. The stable-ID BP migration ledger
supersedes the November reconciliation checkpoint described above; frozen real
166/170 histories and current master have PostgreSQL regression coverage.

BSB 9.10.0's restricted schema extraction uses the SDK's exact-version, SHA-256-pinned
config-schema artifact rather than executing SDK imports during extraction. The
workspace uses npm's nested install strategy to keep that pinned package beside the
service; directly imported build/browser tools are declared as direct dependencies.
The runtime installs production dependencies from the original lockfile on the same
base as production, preserves separate root/server trees under `/opt/betterframe`,
and exposes the server package through BSB's standard discovery path.

## BP 12 schema and consent acceptance

The four consumer dependencies are pinned exactly. The published BP provider's
`bsb/config-schemas.json` SHA-256 is
`d2ecf0cbc468665db7f516694fffe18cf507fffc2f98be0618b91797c15c9a49`.
The object-schema artifact is unchanged from BP 12.0.0. Frame does not consume
the framework’s `UuidV7Schema`, so it does not select `bsb.schemaFragments` or tighten
existing installation/tenant mapping validators.

Nested npm installation resolves a shared BSB and AnyVali runtime across Frame and
the SDK. The restricted extractor uses that provider; AnyVali normalizes its
`inner` wrapper spelling and the runtime's `schema` spelling to identical documents.

Frame has no authored `envOverridePaths`. It composes the SDK's typed
`pveOverridable` markers, deriving only `betterportal.controlPlaneUrl`,
`betterportal.previewConfigKey` and `betterportal.serviceApiKey`. Other service
schemas derive no eligible paths. Installation IDs, tenant/resource mappings and
protected BP tenant `userIsolationEnabled` are outside the preview allowlist.
The tenant setting remains false by default.

Synthetic checks against the published Vault `9.10.0` package exercise its actual
editor, encrypted draft, copy, publication and runtime resolution methods with an
in-memory store. A version bump with unchanged eligible paths invalidates consent;
stale review is refused. Copying over an approved target strips consent and its
effective allowlist. Fresh per-target review restores exactly the derived paths.
Identity changes also invalidate consent, and runtime output excludes consent data.
These fixtures do not register Frame or grant deployed access. Catalog registration
is deferred; effective grants in an actual registered, reviewed target still need
operator acceptance. Frame does not implement a replacement consent system.

The review fixes also preserve nullable layout idle timeouts through JSON and form
edits, mirror reassigned entity content into legacy cell columns, and queue BP bundle
reloads until the outer PostgreSQL transaction commits. The separate stable-ID
`automation-cell-stream.v1`, `automation-layout-timeouts.v1` and
`automation-editable-metadata.v1` migrations add stream-selector, layout-timeout
and editable label/kiosk/entity metadata capture to existing outbox installations without
replaying rows or changing the core migration ledger. The separate
`automation-relationships.v1` step refreshes parent resources for display layout
assignments and camera/device/kiosk/layout label joins, including legacy/raw SQL
writers, without serializing relationship values.

## Remaining before full parity and cutover

- Owner links the parallel service in BP; mount pages/dependencies, assign grants,
  and configure explicit mappings to cloned existing tenant data. Verify real browser
  shell/login/logout, cross-origin behavior, navigation and forms after that link.
- Complete ONVIF discovery/actions and media transport; richer layout/display/device
  editing; ioBOX provisioning/mappings; firmware and OS upload/rollout/policy workflows;
  AbleSign screens/content/playlists/groups; managed-device configuration and remaining
  operational tools. Preserve capability checks, signatures and machine caller contracts.
- Validate external BP-managed Node-RED consumers and migrate existing FlowFuse dashboard
  URLs before removing explicit legacy compatibility hosting. Short-lived coordinator
  debug/terminal grants still need elevation, revocation and expiry coverage.
- Exercise existing-install mapping, retained fleet and CI contracts, provider account
  recovery, backup/restore, test-device command delivery and rollback with the linked app.
- Resolve every legacy route inventory disposition with test evidence before retiring
  human login or redirecting production entry points. Production cutover is deferred.

Rollback during parallel testing uses the retained legacy frontend in this compatible
server image. An older binary cannot decode newly encrypted `bf-camera:` credentials;
do not roll back those writes to an older image lacking the compatibility reader.
Retain the matching installation key and use a compatible server image for rollback.
