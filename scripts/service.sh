#!/bin/sh
# Runs Lanes as a macOS LaunchAgent: starts at login, restarts if it exits.
# Usage: scripts/service.sh install | uninstall | restart | status | logs
set -eu
LABEL=com.lanes.server
DIR=$(cd "$(dirname "$0")/.." && pwd)
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$DIR/data/server.log"
DOMAIN="gui/$(id -u)"

case "${1:-}" in
  install)
    mkdir -p "$DIR/data" "$HOME/Library/LaunchAgents"
    # The server (and the agents it launches) start through an interactive login zsh,
    # so they see the same PATH and exports as a terminal (~/.zprofile and ~/.zshrc).
    cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/zsh</string><string>-lic</string><string>cd "$DIR" &amp;&amp; exec bun src/server.ts</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>EnvironmentVariables</key>
  <dict><key>LANES_AGENT_MAX_HOURS</key><string>8</string><key>LANES_AGENT_MAX</key><string>4</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$PLIST"
    echo "installed $PLIST; log: $LOG"
    ;;
  uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "removed $LABEL"
    ;;
  restart) launchctl kickstart -k "$DOMAIN/$LABEL" && echo "restarted" ;;
  status) launchctl print "$DOMAIN/$LABEL" | grep -E "state =|pid =|last exit" || echo "not installed" ;;
  logs) tail -n 50 -f "$LOG" ;;
  *) echo "usage: $0 install | uninstall | restart | status | logs" >&2; exit 2 ;;
esac
