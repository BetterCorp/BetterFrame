# Hostname overrides

Use **Hostname Overrides** in BetterFrame Admin to set the destination for a content hostname. Use **Kiosks → Network settings** to see a kiosk's effective destinations and set its overrides.

- **Default DNS** uses the kiosk's normal name resolution.
- **IP address** connects to an IPv4 or IPv6 address.
- **Hostname alias** resolves another hostname from the kiosk's network. If the alias has a configured destination, the kiosk uses its effective destination.
- **Inherit tenant default** removes an individual kiosk override.

Use the original hostname in layouts. BetterFrame changes the network destination while retaining the browser origin, virtual-host name, and HTTPS certificate checks. Add the issuing private root under [Trusted CAs](trusted-cas.md) when needed. Pairing, heartbeats, and update services resolve independently. The kiosk rejects mappings for its enrolled coordinator hostname.

The policy covers HTTP and HTTPS playback, WebSocket connections through those pages, and native RTSP playback. Private DNS still applies to server-side snapshots and relays. Browser peer-to-peer connections can resolve their own endpoints outside the HTTP proxy.

Windows uses the existing signed-in account. WebView2 applies routing within BetterFrame's browser profiles, and GStreamer applies it within the renderer. Adding or removing a hostname can restart the Windows renderer to refresh its profiles. Editing an existing destination reconnects traffic using that destination.

Linux applies the policy within BetterFrame's WebKit sessions and native GStreamer process. Android requires WebView support for scoped proxy overrides. Both desktop platforms keep the Windows or Linux hosts file untouched.

The kiosk reports **Pending**, **Applied**, or **Error** after a heartbeat. The last saved applied policy is available for offline playback. For a first check, assign one hostname to a test kiosk, confirm that it reaches the expected service, then select **Default DNS** to return it to ordinary name resolution.
