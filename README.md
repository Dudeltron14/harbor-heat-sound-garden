# Harbor Heat '86 — Sound Garden

Read-only offline SFX browser, 6-lane Forge timeline, Potions FX rack, Robot Voice synthesizer, and AI-friendly search API — bundled with `cloudflared` in a multi-arch (`amd64` + `arm64`) Docker image on GHCR.

Image: `ghcr.io/dudeltron14/harbor-heat-sound-garden:latest`

## One-Shot `docker run` Commands

### 1. Named Cloudflare Tunnel (Token Mode — e.g. `sound.dudeltron14.win`)
```bash
docker run -d --name sound-garden --restart unless-stopped \
  -v /path/to/your/sounds:/sounds:ro \
  -v sound-garden-data:/data \
  -e CLOUDFLARE_TUNNEL_TOKEN="YOUR_TOKEN_HERE" \
  ghcr.io/dudeltron14/harbor-heat-sound-garden:latest
```

### 2. Quick Cloudflare Tunnel (Zero Config, Random `trycloudflare.com` URL)
```bash
docker run -d --name sound-garden --restart unless-stopped \
  -v /path/to/your/sounds:/sounds:ro \
  -v sound-garden-data:/data \
  -e CLOUDFLARE_QUICK_TUNNEL=1 \
  ghcr.io/dudeltron14/harbor-heat-sound-garden:latest
```
Check `docker logs sound-garden` for the generated `https://*.trycloudflare.com` URL.

### 3. Local / LAN Only (No Tunnel)
```bash
docker run -d --name sound-garden --restart unless-stopped \
  -p 8790:8790 \
  -v /path/to/your/sounds:/sounds:ro \
  -v sound-garden-data:/data \
  ghcr.io/dudeltron14/harbor-heat-sound-garden:latest
```

### Optional Tunnel Config File Mode
Mount a `cloudflared` config at `/cloudflared/config.yml` (along with its credentials JSON) and omit `CLOUDFLARE_TUNNEL_TOKEN` — the entrypoint detects `/cloudflared/config.yml` automatically.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `SOUND_GARDEN_HOST` | `0.0.0.0` | Bind interface |
| `SOUND_GARDEN_PORT` | `8790` | HTTP port |
| `SOUND_GARDEN_FOLDERS` | `/sounds` | Comma/semicolon-separated audio directories |
| `SOUND_GARDEN_DATA_DIR` | `/data` | Directory for `catalog_cache.json`, `tags.json`, `presets.json`, `exports/` |
| `SOUND_GARDEN_READONLY` | `1` | Set to `1` to disable all `POST` endpoints and hide folder paths |
| `CLOUDFLARE_TUNNEL_TOKEN` | *(unset)* | Named Cloudflare Tunnel token |
| `CLOUDFLARE_TUNNEL_CONFIG` | `/cloudflared/config.yml` | Path to a `cloudflared` YAML config inside the container |
| `CLOUDFLARE_QUICK_TUNNEL` | `0` | Set to `1` for a temporary `trycloudflare.com` URL |

## Read-Only API Endpoints

- `GET /llms.txt` — plain-text API manifest and bucket list for AI agents
- `GET /api/buckets` — category buckets with sound counts
- `GET /api/search?q=<terms>&bucket=<id>&ext=<fmt>&limit=<1..100>&offset=<0..>` — keyword search
- `GET /api/audio/<id>` — stream/download audio (HTTP `Range` supported)
- `GET /api/peaks/<id>` — 300-bin waveform peaks for WAV files
- `GET /api/catalog` — full catalog JSON (gzip-compressed when accepted)
