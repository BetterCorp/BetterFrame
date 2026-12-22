# BetterPortal automation and optional Node-RED hosting

This change targets BP framework/plugin-bsb **11.3.0**. Native SimpleVMS syncing,
pairing, reader grants and managed layouts come from current Frame master. No
BP tenant, human user, role or permission is created by Frame.

## BP integration contract

Frame declares `frame.activity` in its BP manifest, with a portable payload schema.
BP owns target registration, signed delivery, retry/backoff, authorization refresh,
and delivery diagnostics through its standard `/.well-known/bp/webhooks` APIs.
Register an **ownerless tenant target** using BP's global administrator API and an
explicit permission cap containing `automation.read`. User-owned and app-scoped
targets are rejected: BP's user-check contract reports grants, which cannot prove
Frame's required exact signed `admin` role. This is tenant administrator automation
in either mode of the `userIsolationEnabled` setting.

Mount `frame.automation.read` (`frame.automation`, GET) in the BP app and grant
`read` on that view. Requests also require the signed BP role ID `admin`, a valid
access bearer for that tenant/app and an existing ready Frame binding. The route
is API-only and excluded from navigation:

| Endpoint relative to the mounted service | Behavior |
| --- | --- |
| `GET /automation` | Most recent 200 retained events, pending/dead-letter counts and installation boundary as JSON |
| `GET /automation/__sse` | BP's generated, tenant/app-scoped live SSE stream |

Use the BP-resolved route URL when the service is mounted under another path.
SSE requires an Authorization bearer; use a streaming client capable of supplying
headers. Frame checks the signed admin role before opening the stream and checks
bearer expiry, current BP grants/mount and the Frame binding for each item. It does
not rely on the owning GET handler running for SSE: BP authenticates its policy
without executing that handler. Missing/revoked access ends delivery. Reconnect with
a fresh token after expiry.

Each payload contains `id`, `sequence` (a decimal string), `occurredAt`, `topic`,
`resourceType`, `resourceId`, `operation` and `details`. Resource changes carry IDs,
not full database rows. Device event inserts project source IDs, source type,
bounded event-topic/kind/action/code identifiers, boolean/numeric IO values and
ONVIF `IsMotion` into a boolean. Power and layout commands emit semantic signals
only after confirmed dispatch. Arbitrary event payloads, HTML, URLs, credentials,
raw camera data and audit actor information are not copied into deliveries.

Webhook delivery and SSE are **at least once**. Deduplicate using payload `id`
(and BP's delivery ID for receiver processing). `sequence` is a display order,
not a resume cursor: concurrent transactions can commit out of order. SSE is a live
feed with BP's bounded subscriber queue, not a durable replay protocol. The recent
JSON snapshot helps inspect retained activity; it does not promise complete replay.
Use BP's durable webhooks for reliable automation. Existing Frame command APIs
still require their own grants and device capability checks.

## Capture, retention and suspension

Explicit per-tenant PostgreSQL triggers capture resource writes, including direct
native SimpleVMS SQL, in the mutation transaction. Filtered heartbeat-only updates
produce no event. Event-log inserts use a fixed scalar projection into an independent
outbox; diagnostic event-log cleanup cannot erase pending deliveries. Writes made
before a ready binding are intentionally not captured or backfilled.

The relay checks the installation binding and active BP scope, locks pending rows
individually and retries SDK queue acceptance with the same event UUID after restart.
It never advances a sequence watermark. A failed enqueue backs off to 300 seconds
and becomes a dead letter after 20 attempts. Accepted history retains seven days;
dead letters retain 30 days. Pending rows expire into dead letters after seven days, including while BP or the local binding is inactive. Cleanup runs for every installation binding. SSE publishes only events from the last 60 seconds; older recovery traffic goes through durable webhooks.
The JSON endpoint explicitly reports prospective capture, the outbox installation time and pending/dead-letter counts. At first link, reconcile current resource state through the existing resource APIs before using signals to maintain a projection. Signal delivery does not recreate pre-link history. Monitor outbox counts and database capacity during the linked test deployment; treat more than 10,000 pending entries as an operator investigation threshold.

BP tenant `webhooksEnabled=false` suppresses both webhook relay and new live SSE publications.

The SDK owns deliveries after acceptance. To suspend automation, disable the BP
target/tenant as well as suspending the local Frame binding: a local binding change
alone cannot retract an already accepted SDK delivery. BP target revisions and
current authorization govern its retry queue. Restore/retry a reviewed dead letter
within the seven-day lifetime by setting `dead_letter=false, attempts=0, failure_reason=NULL, next_attempt_at=now()` for its exact UUID
in that tenant schema. Never change its UUID or timestamp. Expired entries require reconciliation from current resource state, not timestamp rewriting. Review BP delivery status separately;
Frame's accepted timestamp means SDK acceptance, not receiver success.

## Hosting

The default Compose/Coolify stack contains server, proxy and PostgreSQL. It does
not require Node-RED or `BF_NODERED_MANAGER_SECRET`. `BF_NODERED_ENABLED` defaults
to false across admin/API/coordinator. Frame does not contact the manager, provision
bridge keys or reconcile local flows in that mode. Legacy dashboard/editor discovery
returns an explicit unavailable response.

Enable BP with `BF_BP_ENABLED=true`, `BF_BP_CONTROL_PLANE_URL` and your installation
ID, then complete bootstrap/linking in BP. In Compose, BP listens on the server
container's network interface so the proxy can reach port 18083; it publishes no
server host port. Standalone installations retain a loopback default. Keep the
bootstrap state, scoped configuration and SDK delivery queue in the persistent
server data volume. The default proxy forwards BP discovery and frontend paths
with response buffering disabled for SSE; machine routes keep their existing gates.

For **legacy locally hosted** Node-RED/FlowFuse dashboards:

```sh
export BF_NODERED_MANAGER_SECRET='<at least 32 random characters>'
docker compose -f compose.yaml -f compose.nodered.yaml up -d --build
```

The compatibility override retains the `nrdata` volume and original authenticated
Node-RED proxy. On Coolify use its base file instead of `compose.yaml`. When using
that legacy proxy, give the BP service a separate ingress to server port 18083;
the dashboard catch-all continues to belong to FlowFuse. BP automation webhooks
are not a replacement for rendering FlowFuse dashboard URLs already in layouts.
Keep compatibility mode until those layouts have been migrated. For backups set `COMPOSE_FILE=compose.yaml:compose.nodered.yaml` (or the matching
Coolify base file) so the same service configuration is used. The backup script
refuses an existing orphaned Node-RED container absent from those active files,
rather than silently omitting its data.

## Database upgrade and rollback

Core master migrations remain unchanged (15 public, 180 tenant at this update).
Canonical public14/15 pairing authorization is recognized by its typed column and
contiguous ledger, with no stranded BP ownership tables. Historical BP public14
is identified separately by its bindings table; ambiguous or damaged histories
remain rejected.
BP extensions use `public.bp_schema_migrations` with stable IDs. Complete historical
BP public-14 and tenant-166/170 fingerprints are reconciled under the startup advisory
lock and outer transaction. Their original numbered records and full timestamp
precision are preserved in `public.bp_legacy_migration_history`; only verified core
watermarks remain in the canonical ledger before master upgrades run. Unknown,
partial or hybrid histories abort the whole upgrade. Resource owners are preserved.

Use an encrypted pre-upgrade database/data-volume backup for rollback to an older
binary. Older PR builds cannot understand the independent BP ledger. A compatible
current binary can continue serving the retained legacy frontend. Keep the matching
installation key for encrypted camera credentials and BP queue/bootstrap state.

This PR prepares code and hosting. It does not merge, release, deploy, link the BP
app or cut over production. Real linked-app login/browser checks and production
capacity measurements remain pre-cutover gates.

## BP contract limits and follow-up

BP 11.3 enforces each protected operation's own view grant in addition to authored
prerequisites. Refresh app mounts and role grants through BP after syncing this
manifest; Frame does not grant route access merely because a token has `admin`.

The supported webhook path above needs no BP authorization bypass. If tenant
administrators must create their own user-owned subscriptions, BP needs to extend
its verified `auth.users.check`/subscriber contract with current role IDs (or an
equivalent explicit administrator attestation). BP must preserve and reevaluate the exact `admin` role requirement before every retry as well as at enqueue. A service permission alone cannot replace that
role. BP would also need a per-attempt service authorization hook if suspending a
Frame-local binding must retract already queued SDK deliveries. Until then use
BP-managed ownerless targets and disable those BP targets during suspension.

Frame uses the SDK's current request-scope resolver and `ownsServiceBinding` for SSE
policy checks. In BP 11.3, `ctx.serviceId` is the plugin ID rather than the concrete
installation ID, and the compatibility `getPortalConfig()` projection omits
`webhooksEnabled`. BP's webhook runtime still enforces the raw scoped flag; Frame
checks the raw resolved tenant for SSE. BP should preserve the automation flags in
its compatibility projection or expose a complete typed background policy view.
