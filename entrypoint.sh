#!/bin/sh
set -eu

PORT="${SOUND_GARDEN_PORT:-8790}"

python /app/server.py &
SERVER_PID=$!

cleanup() {
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
}
trap cleanup TERM INT EXIT

# Wait up to 15s for the local HTTP server to become ready
i=0
while [ "$i" -lt 30 ]; do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
        echo "[entrypoint] server.py exited unexpectedly." >&2
        exit 1
    fi
    if python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${PORT}/api/buckets', timeout=1).read()" >/dev/null 2>&1; then
        break
    fi
    i=$((i + 1))
    sleep 0.5
done

if [ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]; then
    echo "[entrypoint] Starting named Cloudflare Tunnel (token mode)..."
    cloudflared tunnel --no-autoupdate run --token "$CLOUDFLARE_TUNNEL_TOKEN" &
    CF_PID=$!
    trap 'kill "$CF_PID" "$SERVER_PID" 2>/dev/null || true; wait "$CF_PID" "$SERVER_PID" 2>/dev/null || true' TERM INT EXIT
    wait "$CF_PID"
elif [ -n "${CLOUDFLARE_TUNNEL_CONFIG:-}" ] || [ -f /cloudflared/config.yml ]; then
    CFG="${CLOUDFLARE_TUNNEL_CONFIG:-/cloudflared/config.yml}"
    echo "[entrypoint] Starting named Cloudflare Tunnel using ${CFG}..."
    cloudflared tunnel --no-autoupdate --config "$CFG" run &
    CF_PID=$!
    trap 'kill "$CF_PID" "$SERVER_PID" 2>/dev/null || true; wait "$CF_PID" "$SERVER_PID" 2>/dev/null || true' TERM INT EXIT
    wait "$CF_PID"
elif [ "${CLOUDFLARE_QUICK_TUNNEL:-0}" = "1" ]; then
    echo "[entrypoint] Starting Cloudflare quick tunnel -> http://127.0.0.1:${PORT}..."
    cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:${PORT}" &
    CF_PID=$!
    trap 'kill "$CF_PID" "$SERVER_PID" 2>/dev/null || true; wait "$CF_PID" "$SERVER_PID" 2>/dev/null || true' TERM INT EXIT
    wait "$CF_PID"
else
    wait "$SERVER_PID"
fi
