# Trusted CA provisioning

For private names that need a kiosk-specific address, see [Hostname overrides](hostname-overrides.md).

The Trusted CAs page is an administrator-only, tenant-scoped root certificate
library. It accepts a single public PEM or DER self-signed CA, validates its
signature and validity, and shows its SHA-256 fingerprint.

Adding a root applies it to every kiosk in the tenant on its next connection,
including kiosks without displays or layouts. Up to 32 roots can be active at a
time. Removing a root from the library withdraws it from the tenant policy. The
kiosk trust status shows which kiosks have applied the current policy and which
need manual action.

Platform behavior

- Linux: a root systemd service consumes a bounded request from the player, checks
  every certificate again with OpenSSL, maintains only its own CA files, and runs
  update-ca-certificates. A path unit permits requests from the unprivileged,
  NoNewPrivileges player without sudo. Trust affects the system. The player is
  restarted after a changed trust set, so WebKit discards existing TLS sessions.
  The persisted desired set is restored before the kiosk starts after an OS update.
- Windows: the MSI-installed BetterFrame Updater runs as LocalSystem and applies
  CA policy separately from app updates. Approve the exact enrolled HTTPS
  coordinator and tenant once in the machine registry using elevated PowerShell
  or your Windows device management policy. The Trusted CAs page fills both setup
  options from the current HTTPS origin. Edit that origin if the kiosk paired
  through a different address. The service
  checks about every 30 seconds and usually reports Applied within a minute.
  For new kiosks, administrators can also supply
  `BF_TRUSTED_CA_COORDINATOR="https://kiosk-coordinator.example|TENANT_ID"`
  as a property when installing the MSI. The coordinator must already be trusted
  by Windows. The service
  reads the kiosk credential to authenticate directly over HTTPS. Its approved
  origin, tenant, ownership journal and policy receipts are protected from the
  standard Entra kiosk account. Refused or unreachable policy retains machine roots.
  The service removes roots it installed when the coordinator withdraws them and
  signals the desktop to restart its renderer. Manual roots and roots installed
  by older desktop agents remain administrator-managed. A desktop pairing reset
  clears user state. The approved machine trust policy stays in effect.
- Android: device/profile owners install and remove user CAs through
  DevicePolicyManager. The app opts into user-root trust. Unmanaged devices need
  manual installation/removal through Android Settings; the admin page provides
  certificate downloads. No SSL-error proceed handler is used.

Provisioning uses an already authenticated BF connection. It cannot bootstrap
trust in the BF server itself: provision that server's root before enrollment.
Clients must reconnect to receive removals; offline cached policies remain in
force. Browser trust extends to subresources and redirects, not just the page URL.
Back up the PostgreSQL database and client ownership state with normal fleet backups.

Heartbeats are authoritative for trust. Each client persists that policy apart
from its content cache; a stale content bundle cannot reintroduce a removed root.
The bundle's trust list is only an offline/bootstrap fallback before the first
trust-aware heartbeat. Kiosks without active layouts still receive certificate changes.

The Linux path service delegates certificate management to the configured local
runtime account. That account must be trusted to request machine CA changes; the
helper limits requests to valid self-signed public roots and fixed paths, but it
does not authenticate a different local process running under the same account.
Managed images use the dedicated, non-login bfkiosk account.

Review hardening: unreadable authoritative caches produce errors and retain live
trust. An empty trust policy withdraws BetterFrame-managed roots and is migrated with
legacy state. Linux requests are atomically claimed into root-owned processing
state; pending and interrupted claims are watched by file existence. A reset
supersedes queued additions. Invalid lifetime periods are reported per root and
do not block the other roots; the server omits expired/not-yet-valid certificates.
Windows and Android refresh browsers even after a partially failed trust change.
