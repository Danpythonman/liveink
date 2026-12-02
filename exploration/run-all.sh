#!/usr/bin/env bash
# Start a round of ink-canvas variant demos on localhost. Ctrl+C stops them all.
# Usage: ./run-all.sh [fill|base|eraser|g1] [room]
#   fill (default) — paint-bucket variants F1–F4 on localhost:8401–8404
#   base           — original variants A–D   on localhost:8405–8408
#   eraser         — E1 (F3 + cut eraser), E2 (F1 + erase marks), E3 (F3 + exact cuts) on localhost:8401–8403
#   g1             — E3 on 8403 and G1 (E3 + SPEC §16–19) on 8404, for side-by-side comparison
# localhost is a secure context, so no https is needed for full-fidelity pen input.
#
# Optional: a reverse SSH tunnel per started demo (port P on a host you control → localhost:P here).
# Set TUNNEL=user@host in exploration/.env (git-ignored; see .env.example) or in the environment.
# Unset or TUNNEL=off: no tunnels. The remote port is bound per the remote sshd's GatewayPorts
# setting (default: its localhost only).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$here/.env" ]; then set -a; . "$here/.env"; set +a; fi
cd "$here/variants"
SET="${1:-fill}"
ROOM="${2:-test}"
HOST=127.0.0.1
TUNNEL="${TUNNEL:-off}"

pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null; }
trap cleanup EXIT INT TERM

start() { # dir port label
  local dir="$1" port="$2" label="$3"
  if ss -ltn | grep -q ":$port "; then
    echo "  ! port $port is busy, skipping $label ($dir)"; return
  fi
  ( cd "$dir"
    if [ ! -d node_modules ]; then npm install --silent; fi
    if [ ! -d dist ]; then npm run build --silent; fi
    exec env HOST="$HOST" PORT="$port" npm start --silent ) > "/tmp/ink-$dir.log" 2>&1 &
  pids+=($!)
  urls+="  $label  http://localhost:$port/?room=$ROOM\n"
  tunnel "$port"
}

tunnels=() # "pid port"
tunnel() { # port: remote port on $TUNNEL → localhost:port
  [ "$TUNNEL" = off ] && return
  local port="$1"
  # BatchMode: never hang on a password prompt in the background (needs key auth).
  # accept-new: trust the host key on first connection, refuse if it ever changes.
  ssh -N -R "$port:127.0.0.1:$port" \
      -o BatchMode=yes -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=accept-new \
      -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
      "$TUNNEL" > "/tmp/ink-tunnel-$port.log" 2>&1 &
  pids+=($!)
  tunnels+=("$! $port")
}

urls=""
if [ "$SET" = eraser ]; then
  start e1-f3-cut   8401 "E1  F3 geometry + cut eraser  "
  start e2-f1-marks 8402 "E2  F1 trace + erase marks    "
  start e3-f3-outline 8403 "E3  F3 geometry + exact cuts  "
elif [ "$SET" = g1 ]; then
  start e3-f3-outline  8403 "E3  F3 geometry + exact cuts  "
  start g1-e3-complete 8404 "G1  E3 + §16–19               "
elif [ "$SET" = base ]; then
  start a-canvas-oplog     8405 "A  canvas + op log + sticky pen  "
  start b-svg-crdt         8406 "B  SVG + Yjs + time-window palm  "
  start c-canvas-crdt-fast 8407 "C  fast canvas + Yjs             "
  start d-svg-oplog        8408 "D  SVG + op log + heuristic palm "
else
  start f1-trace    8401 "F1  raster -> vector trace "
  start f2-mask     8402 "F2  raster mask            "
  start f3-geometry 8403 "F3  pure geometry          "
  start f4-gapclose 8404 "F4  trace + gap closing    "
fi

sleep 3
printf "\n%b\n" "$urls"
for t in "${tunnels[@]}"; do
  read -r tpid tport <<< "$t"
  if kill -0 "$tpid" 2>/dev/null; then echo "  tunnel  $TUNNEL:$tport → localhost:$tport"
  else echo "  ! tunnel for $tport failed: $(tail -1 "/tmp/ink-tunnel-$tport.log")"; fi
done
[ "${#tunnels[@]}" -gt 0 ] && echo
[ "$SET" = base ] || echo '  Tap "Load fill test" in each, then pick the bucket tool.'
echo "  Logs: /tmp/ink-<variant>.log      Ctrl+C to stop all."
wait
