# IPTV on monitoring displays

1. Open **Entities → IPTV channels**, enter a playlist name and its public HTTP or HTTPS M3U link, then choose **Load playlist**.
2. Search by group or channel. Choose **Add** for each channel you want to monitor. A repeated stream URL reuses its entity.
3. In the layout editor, select a block, choose the channel and save. Use **Contain** to keep the complete image visible.
4. Check **Play audio** only on blocks you want to hear. Cameras need a supported audio track. Web pages, dashboards and embeds also need the entity’s **Sound** permission. Autoplay and display volume remain separate settings. The viewer adds no audio badge or control.

Use a channel directory with an `#EXTM3U` header. An individual HLS manifest lists variants or segments, so it cannot serve as the directory. The portal accepts up to 64 MiB, 200,000 unique streams and 24 MiB of combined stream URLs. Only use trusted providers. The portal rejects private playlist destinations and URLs containing user information. Playlist data and selected links are encrypted in the database. Assigned displays receive playable links, which can include access tokens.

**Refresh** replaces the catalogue. Added entities keep their selected URL, even if you remove the playlist. If a provider rotates a stream URL, add the new stream and reassign its blocks. There is no scheduled synchronization.

Displays connect directly. Use HTTP(S) HLS with a .m3u8 path for cross-platform playback, or RTSP. Other HTTP media depend on the platform player. Codec support and decoder limits vary by device. Desktop playback requires GStreamer playback, adaptive streaming, codec and audio plugins. Android uses Media3. Keep WebView2 and Android System WebView current so silent web blocks can enforce mute across frames. Older Android WebViews without native audio mute use a best-effort media script. They cannot guarantee silence for all third-party frames or Web Audio. If document-start injection is unavailable, muted web playback may require a gesture. Update these devices before using them where silence is essential.

Upgrade clients before relying on silent web playback. Old clients may ignore the layout setting. Existing blocks and shared fullscreen layouts default to silent.
