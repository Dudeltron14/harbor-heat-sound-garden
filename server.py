"""
Harbor Heat '86 — Local Sound Garden Server
Zero external dependencies (Python stdlib only).
Serves the Sound Garden / Library / Forge / Potions web app,
indexes local sound folders with auto-tags + custom persistent tags,
and streams audio with HTTP Range support.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import mimetypes
import os
import pathlib
import re
import struct
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_DIR = pathlib.Path(__file__).resolve().parent
DATA_DIR = pathlib.Path(os.environ.get("SOUND_GARDEN_DATA_DIR", str(APP_DIR))).resolve()
EXPORTS_DIR = DATA_DIR / "exports"
CONFIG_FILE = DATA_DIR / "config.json"
TAGS_FILE = DATA_DIR / "tags.json"
PRESETS_FILE = DATA_DIR / "presets.json"
CATALOG_CACHE = DATA_DIR / "catalog_cache.json"
READ_ONLY = os.environ.get("SOUND_GARDEN_READONLY", "0").strip().lower() in ("1", "true", "yes")
BIND_HOST = os.environ.get("SOUND_GARDEN_HOST", "127.0.0.1").strip() or "127.0.0.1"
ENV_FOLDERS = [
    p.strip()
    for p in re.split(r"[,;]", os.environ.get("SOUND_GARDEN_FOLDERS", ""))
    if p.strip()
]

DEFAULT_FOLDERS = ["/sounds"] if pathlib.Path("/sounds").is_dir() else []

DEFAULT_PRESETS = [
    {"name": "80s VHS Tape", "potions": {"tape": 0.22, "reverb": 0.15, "grit": 0.28, "muffle": 0.35, "echo": 0.12}},
    {"name": "Harbor Foghorn Hall", "potions": {"tape": 0.35, "reverb": 0.78, "grit": 0.10, "muffle": 0.20, "echo": 0.30}},
    {"name": "Walkie-Talkie Grit", "potions": {"tape": 0.05, "reverb": 0.05, "grit": 0.72, "muffle": 0.58, "echo": 0.00}},
    {"name": "Underwater Dock", "potions": {"tape": 0.40, "reverb": 0.45, "grit": 0.00, "muffle": 0.85, "echo": 0.20}},
    {"name": "Back-Alley Slapback", "potions": {"tape": 0.00, "reverb": 0.30, "grit": 0.15, "muffle": 0.10, "echo": 0.65}},
]

AUDIO_EXTS = {".wav", ".ogg", ".mp3", ".flac", ".aif", ".aiff", ".m4a"}
STOPWORDS = {
    "the", "and", "for", "with", "from", "into", "out", "off", "ver", "vol",
    "sfx", "wav", "mp3", "ogg", "flac", "aif", "aiff", "mono", "stereo", "mix",
    "sound", "sounds", "audio", "pack", "library", "collection", "bundle",
    "sonniss", "com", "gdc", "free", "part", "file", "loop", "ext", "int",
    "khz", "bit", "db", "ms", "sec", "min", "take", "var", "alt", "v1", "v2", "v3",
}

BUCKET_LABELS = {
    "01_vehicles_engines_traffic": "Vehicles & Traffic",
    "02_aircraft_boats_harbor": "Aircraft & Boats",
    "03_weapons_combat_explosions": "Weapons & Combat",
    "04_heist_doors_locks_security": "Heist & Security",
    "05_footsteps_movement_cloth": "Footsteps & Cloth",
    "06_fishing_water_aquaculture": "Fishing & Water",
    "07_economy_cash_items_shop": "Economy & Items",
    "08_lab_chemistry_industrial": "Lab & Industrial",
    "09_ambience_city_weather_night": "City & Weather",
    "10_civilians_animals_voice": "Voice & Animals",
    "11_ui_phone_retro80s_stingers": "UI, Phone & 80s",
}

LOCK = threading.Lock()
STATE = {
    "folders": [],
    "items": [],
    "by_id": {},
    "tags": {},       # id -> [custom tags]
    "presets": [],    # saved potion mixes
    "peaks_cache": {},  # id -> {"duration": float, "peaks": list[float]}
    "scanning": False,
    "last_scan": 0,
}

mimetypes.add_type("audio/flac", ".flac")
mimetypes.add_type("audio/ogg", ".ogg")
mimetypes.add_type("audio/wav", ".wav")
mimetypes.add_type("audio/mpeg", ".mp3")
mimetypes.add_type("audio/mp4", ".m4a")


def load_json(path: pathlib.Path, default):
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            pass
    return default


def save_json(path: pathlib.Path, data):
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    except OSError:
        if not READ_ONLY:
            raise


def extract_auto_tags(bucket: str, pack: str, filename: str) -> list[str]:
    text = f"{pack} {pathlib.Path(filename).stem}".lower()
    tokens = re.split(r"[^a-z0-9]+", text)
    seen = set()
    tags = []
    if bucket in BUCKET_LABELS:
        btag = BUCKET_LABELS[bucket].lower()
        tags.append(btag)
        seen.add(btag)
    for tok in tokens:
        if len(tok) < 3 or tok.isdigit() or tok in STOPWORDS:
            continue
        if tok not in seen:
            seen.add(tok)
            tags.append(tok)
        if len(tags) >= 8:
            break
    return tags


def read_wav_peaks(fpath: pathlib.Path, bins: int = 300) -> dict | None:
    """Fast RIFF/WAVE peak sampler: seeks across data chunk, reading ~30 KB even on 150 MB WAVs."""
    if fpath.suffix.lower() != ".wav" or not fpath.exists():
        return None
    try:
        with open(fpath, "rb") as f:
            riff = f.read(12)
            if len(riff) < 12 or riff[0:4] != b"RIFF" or riff[8:12] != b"WAVE":
                return None

            audio_fmt = None
            channels = 1
            sample_rate = 44100
            byte_rate = 0
            block_align = 2
            bits = 16
            data_offset = None
            data_size = 0

            while True:
                hdr = f.read(8)
                if len(hdr) < 8:
                    break
                cid, csize = struct.unpack("<4sI", hdr)
                if cid == b"fmt ":
                    fmt_data = f.read(csize)
                    if len(fmt_data) < 16:
                        return None
                    audio_fmt, channels, sample_rate, byte_rate, block_align, bits = struct.unpack(
                        "<HHIIHH", fmt_data[:16]
                    )
                    # Handle WAVE_FORMAT_EXTENSIBLE (0xFFFE)
                    if audio_fmt == 0xFFFE and len(fmt_data) >= 40:
                        sub_fmt = struct.unpack("<H", fmt_data[24:26])[0]
                        audio_fmt = sub_fmt
                elif cid == b"data":
                    data_offset = f.tell()
                    data_size = csize
                    f.seek(csize + (csize & 1), os.SEEK_CUR)
                else:
                    f.seek(csize + (csize & 1), os.SEEK_CUR)
                if audio_fmt is not None and data_offset is not None:
                    break

            if audio_fmt is None or data_offset is None or byte_rate <= 0 or block_align <= 0 or data_size <= 0:
                return None
            if audio_fmt not in (1, 3):  # 1 = PCM, 3 = IEEE float
                return None
            if bits not in (16, 24, 32):
                return None

            duration = data_size / float(byte_rate)
            total_frames = data_size // block_align
            if total_frames <= 0:
                return None

            bytes_per_sample = bits // 8
            frames_per_win = min(16, max(1, total_frames // max(1, bins)))
            win_bytes = frames_per_win * block_align
            peaks = []

            for i in range(bins):
                frame_idx = int((i / float(bins)) * max(0, total_frames - frames_per_win))
                f.seek(data_offset + frame_idx * block_align)
                raw = f.read(win_bytes)
                if not raw:
                    peaks.append(0.0)
                    continue
                mx = 0.0
                # Sample channel 0 across frames in this window
                if audio_fmt == 1 and bits == 16:
                    for off in range(0, len(raw) - 1, block_align):
                        val = abs(struct.unpack_from("<h", raw, off)[0]) / 32768.0
                        if val > mx:
                            mx = val
                elif audio_fmt == 1 and bits == 24:
                    for off in range(0, len(raw) - 2, block_align):
                        b0, b1, b2 = raw[off], raw[off + 1], raw[off + 2]
                        s = (b2 << 16) | (b1 << 8) | b0
                        if s & 0x800000:
                            s -= 0x1000000
                        val = abs(s) / 8388608.0
                        if val > mx:
                            mx = val
                elif audio_fmt == 1 and bits == 32:
                    for off in range(0, len(raw) - 3, block_align):
                        val = abs(struct.unpack_from("<i", raw, off)[0]) / 2147483648.0
                        if val > mx:
                            mx = val
                elif audio_fmt == 3 and bits == 32:
                    for off in range(0, len(raw) - 3, block_align):
                        val = abs(struct.unpack_from("<f", raw, off)[0])
                        if val == val and val > mx:  # ignore NaN
                            mx = val
                peaks.append(round(min(1.0, mx), 4))

            return {"duration": round(duration, 4), "peaks": peaks}
    except Exception:
        return None


def make_id(full_path: str) -> str:
    return hashlib.sha1(full_path.lower().encode("utf-8")).hexdigest()[:16]


def scan_folders(folders: list[str], use_cache: bool = False) -> tuple[list[dict], dict]:
    if use_cache and CATALOG_CACHE.exists():
        cached = load_json(CATALOG_CACHE, None)
        if cached and cached.get("folders") == folders and isinstance(cached.get("items"), list):
            items = cached["items"]
            by_id = {it["id"]: it for it in items}
            return items, by_id

    items = []
    by_id = {}
    for folder in folders:
        root = pathlib.Path(folder)
        if not root.exists():
            continue
        for dirpath, _, filenames in os.walk(root):
            dp = pathlib.Path(dirpath)
            rel_dir = dp.relative_to(root)
            parts = rel_dir.parts
            bucket = parts[0] if len(parts) >= 1 and parts[0] != "." else root.name
            pack = parts[1] if len(parts) >= 2 else (parts[0] if len(parts) == 1 else root.name)
            for fn in filenames:
                ext = pathlib.Path(fn).suffix.lower()
                if ext not in AUDIO_EXTS:
                    continue
                full = str(dp / fn)
                sid = make_id(full)
                if sid in by_id:
                    continue
                try:
                    size = os.path.getsize(full)
                except OSError:
                    continue
                item = {
                    "id": sid,
                    "name": fn,
                    "stem": pathlib.Path(fn).stem,
                    "ext": ext.lstrip("."),
                    "bucket": bucket,
                    "bucketLabel": BUCKET_LABELS.get(bucket, bucket.replace("_", " ").title()),
                    "pack": pack,
                    "path": full,
                    "size": size,
                    "autoTags": extract_auto_tags(bucket, pack, fn),
                }
                items.append(item)
                by_id[sid] = item

    items.sort(key=lambda x: (x["bucket"], x["pack"].lower(), x["name"].lower()))
    save_json(CATALOG_CACHE, {"folders": folders, "items": items, "scannedAt": time.time()})
    return items, by_id


def init_state():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not READ_ONLY:
        EXPORTS_DIR.mkdir(parents=True, exist_ok=True)
    if ENV_FOLDERS:
        STATE["folders"] = list(ENV_FOLDERS)
    else:
        cfg = load_json(CONFIG_FILE, {"folders": DEFAULT_FOLDERS})
        STATE["folders"] = cfg.get("folders", DEFAULT_FOLDERS)
        if not CONFIG_FILE.exists() and not READ_ONLY:
            save_json(CONFIG_FILE, {"folders": STATE["folders"]})
    STATE["tags"] = load_json(TAGS_FILE, {})
    presets = load_json(PRESETS_FILE, None)
    if not presets:
        bundled_presets = APP_DIR / "presets.json"
        if bundled_presets != PRESETS_FILE and bundled_presets.exists():
            presets = load_json(bundled_presets, None)
    if not presets:
        presets = list(DEFAULT_PRESETS)
        if not READ_ONLY:
            save_json(PRESETS_FILE, presets)
    STATE["presets"] = presets
    items, by_id = scan_folders(STATE["folders"], use_cache=True)
    STATE["items"] = items
    STATE["by_id"] = by_id
    STATE["last_scan"] = time.time()


def build_public_catalog():
    custom_tags = STATE["tags"]
    bucket_counts = {}
    tag_counts = {}
    out_items = []
    for it in STATE["items"]:
        ctags = custom_tags.get(it["id"], [])
        all_tags = list(dict.fromkeys(it["autoTags"] + ctags))
        bucket_counts[it["bucket"]] = bucket_counts.get(it["bucket"], 0) + 1
        for t in all_tags:
            tag_counts[t] = tag_counts.get(t, 0) + 1
        out_items.append({
            "id": it["id"],
            "name": it["name"],
            "stem": it["stem"],
            "ext": it["ext"],
            "bucket": it["bucket"],
            "bucketLabel": it["bucketLabel"],
            "pack": it["pack"],
            "size": it["size"],
            "autoTags": it["autoTags"],
            "customTags": ctags,
        })
    top_tags = sorted(tag_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:160]
    buckets = [
        {
            "id": b,
            "label": BUCKET_LABELS.get(b, b.replace("_", " ").title()),
            "count": c,
        }
        for b, c in sorted(bucket_counts.items())
    ]
    return {
        "readOnly": READ_ONLY,
        "folders": [] if READ_ONLY else STATE["folders"],
        "total": len(out_items),
        "buckets": buckets,
        "topTags": [{"tag": t, "count": c} for t, c in top_tags],
        "presets": STATE["presets"],
        "items": out_items,
    }


def build_buckets_summary():
    bucket_counts = {}
    for it in STATE["items"]:
        bucket_counts[it["bucket"]] = bucket_counts.get(it["bucket"], 0) + 1
    buckets = [
        {
            "id": b,
            "label": BUCKET_LABELS.get(b, b.replace("_", " ").title()),
            "count": c,
        }
        for b, c in sorted(bucket_counts.items())
    ]
    return {
        "total": len(STATE["items"]),
        "readOnly": READ_ONLY,
        "buckets": buckets,
    }


def build_llms_txt():
    summary = build_buckets_summary()
    lines = [
        "# Harbor Heat '86 — Sound Garden API",
        "",
        f"Offline SFX library indexed with {summary['total']} audio files"
        + (" (read-only mode)." if READ_ONLY else "."),
        "",
        "The web UI is client-side JavaScript/Canvas. Use these read-only HTTP endpoints",
        "to discover and fetch sounds without downloading the full catalog:",
        "",
        "## Endpoints",
        "- GET /api/buckets",
        "  List all category buckets with sound counts.",
        "- GET /api/search?q=<terms>&bucket=<bucket_id>&ext=<wav|ogg|mp3|flac>&limit=<1..100>&offset=<0..>",
        "  Case-insensitive keyword search across filename, pack, bucket, and tags.",
        "  All whitespace-separated terms must match. Results with hits in filename rank first.",
        "  Default limit is 25 (max 100). Each result includes audioUrl and peaksUrl.",
        "- GET /api/audio/<id>",
        "  Stream or download the audio file (supports HTTP Range / 206 Partial Content).",
        "- GET /api/peaks/<id>",
        "  Waveform peak summary (300 bins + duration) for WAV files.",
        "- GET /api/catalog",
        "  Full catalog JSON (gzip-compressed when Accept-Encoding: gzip is sent).",
        "",
        "## Examples",
        "- /api/buckets",
        "- /api/search?q=boat+horn&limit=10",
        "- /api/search?q=gunshot&bucket=03_weapons_combat_explosions&ext=wav&limit=20",
        "- /api/audio/<id>",
        "",
        "## Buckets",
    ]
    for b in summary["buckets"]:
        lines.append(f"- {b['id']}: {b['label']} ({b['count']} sounds)")
    return "\n".join(lines) + "\n"


def search_items(query: str, bucket: str, ext: str, limit: int, offset: int):
    q = (query or "").strip()
    terms = [t.lower() for t in q.split() if t]
    bucket = (bucket or "").strip()
    ext = (ext or "").strip().lower().lstrip(".")
    limit = max(1, min(100, limit))
    offset = max(0, offset)
    custom_tags = STATE["tags"]

    name_hits = []
    other_hits = []
    for it in STATE["items"]:
        if bucket and it["bucket"] != bucket:
            continue
        if ext and it["ext"].lower() != ext:
            continue
        ctags = custom_tags.get(it["id"], [])
        all_tags = list(dict.fromkeys(it["autoTags"] + ctags))
        if terms:
            name_low = it["name"].lower()
            haystack = f"{name_low} {it['pack']} {it['bucket']} {it['bucketLabel']} {' '.join(all_tags)}".lower()
            if not all(t in haystack for t in terms):
                continue
            is_name_hit = all(t in name_low for t in terms)
        else:
            is_name_hit = True
        entry = {
            "id": it["id"],
            "name": it["name"],
            "ext": it["ext"],
            "bucket": it["bucket"],
            "bucketLabel": it["bucketLabel"],
            "pack": it["pack"],
            "size": it["size"],
            "tags": all_tags,
            "audioUrl": f"/api/audio/{it['id']}",
            "peaksUrl": f"/api/peaks/{it['id']}",
        }
        if is_name_hit:
            name_hits.append(entry)
        else:
            other_hits.append(entry)

    combined = name_hits + other_hits
    return {
        "query": q,
        "bucket": bucket,
        "ext": ext,
        "totalMatches": len(combined),
        "offset": offset,
        "limit": limit,
        "results": combined[offset:offset + limit],
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return  # Keep terminal clean

    def send_text(self, text: str, code=200, ctype="text/plain; charset=utf-8"):
        data = text.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def send_json(self, obj, code=200):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        accept_enc = (self.headers.get("Accept-Encoding") or "").lower()
        use_gzip = len(data) > 4096 and "gzip" in accept_enc
        if use_gzip:
            data = gzip.compress(data, compresslevel=5)
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def read_json(self):
        ln = int(self.headers.get("Content-Length", "0"))
        if ln <= 0:
            return {}
        return json.loads(self.rfile.read(ln).decode("utf-8"))

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/llms.txt":
            with LOCK:
                return self.send_text(build_llms_txt())

        if path == "/api/buckets":
            with LOCK:
                return self.send_json(build_buckets_summary())

        if path == "/api/search":
            qs = urllib.parse.parse_qs(parsed.query)
            q = qs.get("q", [""])[0]
            bucket = qs.get("bucket", [""])[0]
            ext = qs.get("ext", [""])[0]
            try:
                limit = int(qs.get("limit", ["25"])[0])
            except ValueError:
                limit = 25
            try:
                offset = int(qs.get("offset", ["0"])[0])
            except ValueError:
                offset = 0
            with LOCK:
                return self.send_json(search_items(q, bucket, ext, limit, offset))

        if path == "/api/catalog":
            with LOCK:
                return self.send_json(build_public_catalog())

        if path.startswith("/api/peaks/"):
            sid = path.split("/api/peaks/", 1)[1].strip("/")
            with LOCK:
                item = STATE["by_id"].get(sid)
                cached = STATE["peaks_cache"].get(sid)
            if not item:
                return self.send_json({"error": "Not found"}, 404)
            if cached is not None:
                return self.send_json(cached)
            res = read_wav_peaks(pathlib.Path(item["path"]), bins=300)
            if res is None:
                res = {"duration": None, "peaks": None}
            with LOCK:
                if len(STATE["peaks_cache"]) >= 500:
                    STATE["peaks_cache"].pop(next(iter(STATE["peaks_cache"])))
                STATE["peaks_cache"][sid] = res
            return self.send_json(res)

        if path.startswith("/api/audio/"):
            sid = path.split("/api/audio/", 1)[1].strip("/")
            with LOCK:
                item = STATE["by_id"].get(sid)
            if not item:
                return self.send_json({"error": "Not found"}, 404)
            return self.serve_audio(pathlib.Path(item["path"]))

        if path == "/" or path == "/index.html":
            return self.serve_static(APP_DIR / "index.html", "text/html; charset=utf-8")
        if path == "/style.css":
            return self.serve_static(APP_DIR / "style.css", "text/css; charset=utf-8")
        if path == "/app.js":
            return self.serve_static(APP_DIR / "app.js", "application/javascript; charset=utf-8")

        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        if READ_ONLY:
            return self.send_json({"ok": False, "error": "Server is running in read-only mode"}, 403)
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/tags":
            body = self.read_json()
            sid = body.get("id", "")
            tags = [t.strip().lower() for t in body.get("tags", []) if isinstance(t, str) and t.strip()]
            with LOCK:
                if sid not in STATE["by_id"]:
                    return self.send_json({"error": "Unknown sound id"}, 404)
                if tags:
                    STATE["tags"][sid] = list(dict.fromkeys(tags))
                else:
                    STATE["tags"].pop(sid, None)
                save_json(TAGS_FILE, STATE["tags"])
            return self.send_json({"ok": True, "id": sid, "tags": tags})

        if path == "/api/folders":
            body = self.read_json()
            action = body.get("action", "add")
            folder = str(body.get("folder", "")).strip().strip('"')
            with LOCK:
                if action == "add" and folder:
                    if not pathlib.Path(folder).exists():
                        return self.send_json({"error": f"Folder not found: {folder}"}, 400)
                    if folder not in STATE["folders"]:
                        STATE["folders"].append(folder)
                elif action == "remove" and folder:
                    STATE["folders"] = [f for f in STATE["folders"] if f != folder]
                save_json(CONFIG_FILE, {"folders": STATE["folders"]})
                items, by_id = scan_folders(STATE["folders"], use_cache=False)
                STATE["items"] = items
                STATE["by_id"] = by_id
                STATE["last_scan"] = time.time()
                return self.send_json(build_public_catalog())

        if path == "/api/rescan":
            with LOCK:
                items, by_id = scan_folders(STATE["folders"], use_cache=False)
                STATE["items"] = items
                STATE["by_id"] = by_id
                STATE["last_scan"] = time.time()
                return self.send_json(build_public_catalog())

        if path == "/api/presets":
            body = self.read_json()
            name = str(body.get("name", "")).strip()
            potions = body.get("potions", {})
            if not name:
                return self.send_json({"error": "Preset name required"}, 400)
            with LOCK:
                STATE["presets"] = [p for p in STATE["presets"] if p.get("name") != name]
                STATE["presets"].append({"name": name, "potions": potions})
                save_json(PRESETS_FILE, STATE["presets"])
                return self.send_json({"ok": True, "presets": STATE["presets"]})

        if path == "/api/export":
            qs = urllib.parse.parse_qs(parsed.query)
            raw_name = qs.get("name", ["forge_export.wav"])[0]
            safe_name = re.sub(r"[^a-zA-Z0-9_\-\.]", "_", raw_name)
            if not safe_name.lower().endswith(".wav"):
                safe_name += ".wav"
            ln = int(self.headers.get("Content-Length", "0"))
            data = self.rfile.read(ln) if ln > 0 else b""
            out = EXPORTS_DIR / safe_name
            out.write_bytes(data)
            return self.send_json({"ok": True, "path": str(out), "bytes": len(data)})

        self.send_response(404)
        self.end_headers()

    def serve_static(self, fpath: pathlib.Path, ctype: str):
        if not fpath.exists():
            self.send_response(404)
            self.end_headers()
            return
        data = fpath.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def serve_audio(self, fpath: pathlib.Path):
        if not fpath.exists():
            return self.send_json({"error": "File missing on disk"}, 404)
        size = fpath.stat().st_size
        ctype, _ = mimetypes.guess_type(str(fpath))
        ctype = ctype or "application/octet-stream"
        rng = self.headers.get("Range")
        if rng:
            m = re.match(r"bytes=(\d+)-(\d*)", rng)
            if m:
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
                end = min(end, size - 1)
                if start <= end:
                    length = end - start + 1
                    self.send_response(206)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
                    self.send_header("Content-Length", str(length))
                    self.end_headers()
                    with open(fpath, "rb") as f:
                        f.seek(start)
                        self.wfile.write(f.read(length))
                    return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(size))
        self.end_headers()
        with open(fpath, "rb") as f:
            while chunk := f.read(65536):
                self.wfile.write(chunk)


def find_free_port(preferred: int) -> int:
    import socket
    for p in [preferred, *range(8790, 8850), 0]:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind((BIND_HOST, p))
                return s.getsockname()[1]
            except OSError:
                continue
    return preferred


def main():
    preferred = int(os.environ.get("SOUND_GARDEN_PORT", "8790"))
    print("Indexing sound folders...")
    init_state()
    print(f"Indexed {len(STATE['items'])} sounds across {len(STATE['folders'])} folder(s).")
    port = find_free_port(preferred)
    server = ThreadingHTTPServer((BIND_HOST, port), Handler)
    url = f"http://{BIND_HOST}:{port}/"
    mode_label = " (READ-ONLY)" if READ_ONLY else ""
    print(f"Harbor Heat Sound Garden running at {url}{mode_label}")
    print("Press Ctrl+C to stop.")
    if os.environ.get("SOUND_GARDEN_NO_OPEN") != "1":
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping server.")


if __name__ == "__main__":
    main()
