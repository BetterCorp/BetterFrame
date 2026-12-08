# Windows installation, updates and recovery

The MSI installs an automatic **BetterFrameUpdater** LocalSystem service, independent
of the signed-in desktop agent. The service starts at boot and polls BF every two
minutes. The desktop still starts at sign-in; the service can update an installation
when the desktop is broken, stopped, unpaired or has invalid credentials.

## Publication and trust

Windows release builds embed the existing vendor Ed25519 public key in the updater.
CI signs the completed MSI and uploads it directly to the authenticated BF firmware
import endpoint as target `windows-x64`. The server verifies the signature and stores
immutable, digest-addressed bytes before registering the release. BF publication is
required before the Windows asset is advertised on GitHub. GitHub remains a build
and optional distribution source, never a device download dependency.

The service checks `/api/kiosk/firmware/check` and downloads from the corresponding
BF artifact endpoint. No HTTP redirects are followed. Download metadata cannot
select another origin. Before executing an MSI, the updater verifies bounded size,
SHA-256 and the embedded vendor signature, then checks the signed MSI's UpgradeCode,
`BF_UPDATE_TARGET` and `BF_RELEASE_VERSION`. A signature alone is insufficient to
install a different product, platform, or release. Forward updates must increase
the semantic version.

## Saved policy and authentication recovery

Authenticated checks return the schedule, server IANA timezone, channel and pin even
when already up to date. The service persists them in its own protected storage;
it does not depend on desktop heartbeats. Missing or corrupt policy never opens a
window. DST-aware evaluation uses the saved timezone.

Rejected, unavailable or malformed authenticated checks fall back to
`/api/firmware/public/check` on the same BF origin, using the saved channel and pin.
A valid up-to-date response is authoritative. Artifact downloads first use the
normal authenticated route, then the public route if control authentication fails.
HTTP 429 uses Retry-After plus jitter without consuming an installation attempt.
Previously saved identity/origin remains available if the enrollment file cannot
be read. Demo mode disables updates.

An explicit admin push is recorded on BF for the selected version and exact current
policy, expires after 30 minutes, and is returned only by authenticated checks.
It can bypass the time window. Public responses cannot authorize that override.
A changed policy invalidates the push. Desktop cancellation records suspend cached
recovery until the service receives replacement policy; cancellation acknowledgments
are persisted without deleting potentially newer cancellation records. Selection
and the maintenance window are checked again after downloads.

## Installation and rollback

Before updating, the service fetches and verifies the full installer for the
currently installed version. If BF cannot supply it, the update is deferred;
Windows Installer's stripped LocalPackage cache is not used as a rollback source.
Retain previously published Windows releases on BF. Each installer download
can take up to 30 minutes per request. Interrupted transfers resume from the
saved byte offset when BF supports range requests. Windows kiosks show download
progress at the lower left of the display while the desktop renderer is open.

The service stages installers, attempt history and an atomic recovery journal in
`<installation directory>\updates`, restricted to SYSTEM and administrators. A
standalone copy of the updater handles installation so MSI can replace the service
itself. It stops only processes whose executable path matches the installed client,
installs silently without rebooting, and restarts the client in its users' desktop
sessions with their existing Windows tokens.

The new package must pass an installation probe. A painted native display window,
or a successfully reconciled background renderer when all windows are intentionally
disabled, records local health including its build version and timestamp. This does not
require pairing or a working network; the renderer starts before server discovery.
A candidate that does not confirm within five minutes of an active desktop session
is rolled back to the retained verified MSI. With no signed-in session, display
confirmation waits for sign-in. A surviving journal lets the service recover an
interrupted installation or resume health evaluation after reboot. MSI transaction
rollback also protects failed package installations.

Failed versions are limited to three installation attempts, at least 30 minutes
apart. A newer version or a new explicit admin push resets that version's retry
budget. The service is restarted after installer failure and rollback, and SCM
restarts it after service crashes. A failure that prevents Windows itself or both
retained updater/installer copies from running still requires machine recovery.

## First deployment

Deploy the BF server migration and import-endpoint proxy limit before publishing
Windows installers. Install the first updater-enabled MSI once using an administrator
account; older Windows builds cannot acquire this service automatically. Let it
receive one valid authenticated policy. Subsequent recovery can then operate without
working enrollment. The vendor signing key and BF import URL/API key must be present
in the release environment; an unsigned build cannot auto-install updates.

Do not remove the current installed release from BF until devices have moved on.
Use a dedicated Windows kiosk account. Uninstall removes the service and sign-in
entry; protected recovery installers/logs are retained in the installation's `updates`
directory for diagnosis and can be removed by an administrator after uninstall.

## Validation

Updater tests cover signature/hash/size rejection, origin restrictions, no redirects,
authentication recovery, saved pins, DST windows, rate-limit deferral and interrupted
downloads. Native Windows CI runs the real SYSTEM service against a local BF fixture:
it saves policy, loses enrollment and authentication, installs a signed upgrade, then
rejects a broken candidate and restores the previously working MSI and client. It
also restarts with an unfinished transaction journal and a stopped desktop to verify
recovery before any further update checks.

Windows native browser CI also runs the production WebView2 auth/action runner against
local redirect and shadow-DOM fixtures. It verifies separate blocks, path and full-URL
prefixes, periodic SPA auth checks, stale action revisions, interrupted waits, block
config refresh, disabled/re-enabled windows and fresh update health with no visible UI.

## Unattended Windows kiosk mode

Use this setting on a dedicated kiosk with an approved Windows device policy.
While signed in at the kiosk, download and run Microsoft Sysinternals Autologon
and enable automatic sign-in for the intended Windows account. Enter credentials
only in Microsoft's local dialog. Windows stores the secret locally, where a
Windows administrator can recover it. The Sysinternals utility is obtained
from Microsoft. [Microsoft Autologon](https://learn.microsoft.com/en-us/sysinternals/downloads/autologon).

Test a manual reboot to confirm automatic sign-in before enabling lock recovery.
A Microsoft Entra account can fail to sign in automatically if the device has
yet to establish network access at boot. [Windows automatic logon](https://learn.microsoft.com/en-us/troubleshoot/windows-server/user-profiles-and-logon/turn-on-automatic-logon).

1. From the physical console with the kiosk user signed in, open **Register
   BetterFrame kiosk session** from Start. Approve the Windows elevation prompt.
2. In BetterFrame Admin, open **Kiosks**, select the kiosk, then turn on
   **Windows kiosk mode** under **Windows OS management**.
3. Configure the approved Windows kiosk profile to disable idle locking and
   the screen saver if the display must remain visible indefinitely. BetterFrame
   keeps the display and system awake while the registered console is active.
   Screen-saver and sign-in policies are managed by Windows. [Windows inactivity policy](https://learn.microsoft.com/en-us/windows/security/threat-protection/security-policy-settings/interactive-logon-machine-inactivity-limit).

The service requests a restart after five minutes of continuous lock on the
registered physical console. Unlocking the session clears the timer. Monitor
standby, user switch and sign-out are separate from lock recovery. BetterFrame
defers recovery while installing or recovering an update. After a recovery
restart, the console must stay unlocked for 15 minutes before recovery re-arms.

Disable **Windows kiosk mode** to turn off BetterFrame's keep-awake request and
lock recovery. Use **Disable** in Microsoft Autologon to disable automatic
Windows sign-in. Rerun local registration after changing the kiosk account.

## Desktop visibility

Disabling a kiosk closes its display windows while preserving enrollment, cached
disabled state, background heartbeats and the independent updater. Disabling a single
display closes only that window. Re-enabling restores windows on their original
physical displays. Hardware connector identity is stored separately from editable display
titles, and Linux reconciles cached assignments when monitors reconnect. Heartbeats
report hardware without changing admin enable settings.
The hidden message-only controller is never shown on the desktop or taskbar.

## Web authentication and block actions

Entity authentication is conditional on its configured login prefix. A prefix that
starts with `/`, such as `/auth`, matches the beginning of the current path (including
its query and fragment), independently of the origin. An absolute prefix such as
`https://home.example/auth` matches the beginning of the full URL, including scheme,
host and port. Matching is literal and case-sensitive: `/auth` also matches
`/authentication`; `*` is not a wildcard. Windows and Linux share this matcher.

Authentication is rechecked on navigation, when a cached block becomes visible, and
every five seconds by default, including SPA redirects that produce no load event.
An interval of zero disables periodic checks; load and visibility checks still run.
Login attempts have the same retry cooldown as Linux. Per-block on-load and named
actions wait for authentication to settle and do not overlap entity login steps.
