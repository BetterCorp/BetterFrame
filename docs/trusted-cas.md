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
- Windows: the BetterFrame Updater service runs as LocalSystem and manages app
  updates. The desktop agent runs under the signed-in user's account and needs
  elevation to change the machine Root store. It journals the roots it adds and
  restarts the renderer after changes. Trust affects all users and applications on
  that machine. If the kiosk reports manual action, use a Windows administrator
  account on the kiosk. Download **Windows
  .cer** for the missing root, open it, and select **Install Certificate → Local
  Machine → Place all certificates in the following store → Trusted Root
  Certification Authorities**. To remove a previously requested root, open
  `certlm.msc`, open **Trusted Root Certification Authorities → Certificates**,
  and match the exact Windows thumbprint in the kiosk report before removing it.
  The kiosk reports **Applied** after it checks the corrected store.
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
