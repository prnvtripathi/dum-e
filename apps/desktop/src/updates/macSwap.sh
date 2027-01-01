#!/bin/sh
# Replaces Dum-E after it quits, and puts the old app back if the new one does not start.
# Runs from outside the bundle. Started by MacAppReplacement.ts.
app=$1 next=$2 kept=$3 state=$4 pid=$5 quit_wait=$6 start_wait=$7
shift 7 # The rest are arguments for `open`.
# Otherwise `ps` escapes accented letters in the path, and the app looks closed.
export LC_ALL=en_US.UTF-8

exec </dev/null >>"$state/log" 2>&1

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*"; }

report() {
  log "$1"
  echo "$1" >"$state/result"
}

# Every process of the app shows its path inside the bundle first.
app_runs() {
  ps -axww -o args= | APP="$app/" awk 'index($0, ENVIRON["APP"]) == 1 { found = 1 } END { exit !found }'
}
app_quit() { ! kill -0 "$pid" 2>/dev/null && ! app_runs; }
new_app_started() { [ -e "$state/started" ]; }

wait_until() {
  tries=$(($1 * 5))
  shift
  until "$@"; do
    [ "$tries" -gt 0 ] || return 1
    tries=$((tries - 1))
    sleep 0.2
  done
}

swap() { osascript -l JavaScript - "$next" "$app" <"$state/swap.js"; }

open_app() {
  target=$1
  shift
  log "opening $target"
  open "$@" "$target"
}

# Once it is open, keep waiting for as long as it runs. It may sit behind a macOS prompt.
new_app_confirms() {
  open_app "$app" "$@" || return 1
  wait_until "$start_wait" new_app_started && return 0
  while app_runs; do
    new_app_started && return 0
    sleep 1
  done
  new_app_started
}

log "waiting for Dum-E ($pid) to quit"
if ! wait_until "$quit_wait" app_quit; then
  report still-running
  kill -0 "$pid" 2>/dev/null || open_app "$app" "$@"
  exit 1
fi

# A power cut after the swap must not find a half-written app.
sync
if ! swap; then
  report swap-refused
  open_app "$app" "$@"
  exit 1
fi

# The old app is now at $next.
rm -f "$state/started"
if new_app_confirms "$@"; then
  rm -rf "$kept"
  mv "$next" "$kept"
  log "updated"
  exit 0
fi

if swap; then
  report did-not-start
  open_app "$app" "$@"
  rm -rf "$next"
else
  report rollback-refused
  open_app "$next" "$@"
fi
exit 1
