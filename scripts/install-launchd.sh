#!/bin/zsh
# 맥 로그인 시 대시보드를 자동 실행하고, 죽으면 다시 띄우도록 launchd 에 등록한다.
# 사용: ./scripts/install-launchd.sh        (등록/재등록)
#       ./scripts/install-launchd.sh remove (해제)
set -e
LABEL="local.toss-dashboard"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"

if [[ "$1" == "remove" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "해제 완료"
  exit 0
fi

[[ -f "$DIR/.env" ]] || { echo ".env 가 없습니다. .env.example 을 복사해 값을 채우세요."; exit 1; }
[[ -n "$NODE" ]] || { echo "node 를 찾을 수 없습니다."; exit 1; }
mkdir -p "$DIR/data" "$HOME/Library/LaunchAgents"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$DIR/server.mjs</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$DIR/data/server.log</string>
  <key>StandardErrorPath</key><string>$DIR/data/server.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "등록 완료 — 로그: $DIR/data/server.log"
