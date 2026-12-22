#!/usr/bin/env bash
# Run the production Sway kiosk config with two virtual outputs and a GTK fixture.
set -euo pipefail

export XDG_RUNTIME_DIR
XDG_RUNTIME_DIR=$(mktemp -d)
trap 'rm -rf "$XDG_RUNTIME_DIR"' EXIT
export WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=2 WLR_RENDERER=pixman
export GDK_BACKEND=wayland GTK_A11Y=none
export BF_KIOSK_BINARY="$XDG_RUNTIME_DIR/fullscreen-fixture"
cat > "$BF_KIOSK_BINARY" <<'EOF'
#!/usr/bin/env bash
cargo test --manifest-path client/Cargo.toml fullscreen_windows_stay_on_their_assigned_outputs -- --ignored --test-threads=1
printf '%s\n' "$?" > "$XDG_RUNTIME_DIR/fixture-status"
EOF
chmod +x "$BF_KIOSK_BINARY"
timeout 120 sway --config deploy/sway/betterframe.conf
test "$(cat "$XDG_RUNTIME_DIR/fixture-status")" = 0
