#!/bin/sh
set -eu
umask 077

# Starting Electron from the SSH background session does not reliably create
# a native window. Use the logged-in user's Aqua domain for the isolated Eval.
if [ "${1:-}" = --aqua ]; then
  client=$2
  stage=$3
  result=0
  # A shell pipe supplies EOF reliably to Node even when the FIFO writer exits
  # before Node has started its input stream.
  /bin/cat "$stage/input" | "$client" > "$stage/output" 2>&1 || result=$?
  printf '%s\n' "$result" > "$stage/complete.pending"
  mv "$stage/complete.pending" "$stage/complete"
  exit
fi

client=$1
case "$client:$0" in
  *[!a-zA-Z0-9/_.:-]*) printf '%s\n' 'Use absolute Eval paths without spaces or special characters' >&2; exit 2 ;;
esac
case "$client" in /*) ;; *) exit 2 ;; esac
case "$0" in /*) ;; *) exit 2 ;; esac
test -x "$client"
if [ "$(launchctl managername)" = Aqua ]; then exec "$client"; fi
stage=$(mktemp -d "$(dirname "$client")/gui-stage.XXXXXXXX")
domain=gui/$(id -u)
job=local.agentroom.federated-eval.${stage##*.}
input_pid=
loaded=
cleanup() {
  if [ -n "$loaded" ]; then launchctl bootout "$domain/$job" >/dev/null 2>&1 || :; fi
  if [ -n "$input_pid" ] && jobs -pr | grep -qx "$input_pid"; then kill "$input_pid" 2>/dev/null || :; fi
  rm -f "$stage/input" "$stage/job.plist" "$stage/output" "$stage/complete" "$stage/complete.pending"
  rmdir "$stage"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

mkfifo "$stage/input"
cat > "$stage/job.plist" <<PLIST
<plist version="1.0"><dict>
<key>Label</key><string>$job</string>
<key>ProgramArguments</key><array><string>$0</string><string>--aqua</string><string>$client</string><string>$stage</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
PLIST

exec 3<&0
/bin/cat <&3 > "$stage/input" &
input_pid=$!
exec 3<&-
/usr/bin/caffeinate -i -w $$ >/dev/null 2>&1 &
launchctl bootstrap "$domain" "$stage/job.plist"
loaded=1
count=0
while [ ! -f "$stage/complete" ] && [ "$count" -lt 125 ]; do
  sleep 1
  count=$((count + 1))
done
if [ -f "$stage/output" ]; then cat "$stage/output"; fi
if [ ! -f "$stage/complete" ]; then printf '%s\n' 'The isolated macOS Eval client timed out' >&2; exit 1; fi
exit "$(cat "$stage/complete")"
