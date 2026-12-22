# -*- coding: utf-8 -*-
"""
Backend routes for the danbooru autocomplete extension.

READ-ONLY on the dataset except for the v0.5.2 image-pack installer
(POST /dbtags/imgpack/download), which downloads a release asset and unpacks
it into the dataset root. Serves:
  GET  /dbtags/status   -> json status (index info, manifest info, uptime)
  GET  /dbtags/image    -> example image for a tag (whitelisted via manifest)
  GET  /dbtags/fonts    -> font file names in the plugin fonts/ dir
  GET  /dbtags/font     -> one font file (?name=, extension whitelisted)
  POST /dbtags/imgpack  -> batch exists probe for the image-pack card
  POST /dbtags/imgpack/download -> start auto-install of one pack
  GET  /dbtags/imgpack/download -> installer progress/state

The dataset root (manifest.json + tag_images/ + tag_images_large/) is
resolved with no configuration:
  1. $DBTAGS_DATASET environment variable (absolute path)
  2. <plugin>/dataset
  3. <plugin> itself
  4. $DBTAGS_LEGACY_BASE env var (author opt-in dev path; empty by default)
Each request re-verifies the resolved file, so a missing image pack simply
404s (the frontend hides the image slot) instead of breaking anything.

Optional debug log (only when $DBTAGS_DEBUG is set) writes to debug.log.
"""

import asyncio
import datetime
import hashlib
import json
import math
import mimetypes
import os
import re
import shutil
import struct
import subprocess
import time
import uuid
import urllib.parse
import zipfile

import aiohttp
from aiohttp import web
from server import PromptServer

_PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
_LEGACY_BASE = os.environ.get("DBTAGS_LEGACY_BASE", "").strip()


def _resolve_base():
    env = os.environ.get("DBTAGS_DATASET", "").strip()
    if env:
        return env
    for cand in (os.path.join(_PLUGIN_DIR, "dataset"),
                 _PLUGIN_DIR):
        if os.path.isfile(os.path.join(cand, "manifest.json")):
            return cand
    # author opt-in dev path via $DBTAGS_LEGACY_BASE (empty by default)
    if _LEGACY_BASE and os.path.isfile(os.path.join(_LEGACY_BASE, "manifest.json")):
        return _LEGACY_BASE
    return _PLUGIN_DIR


BASE = _resolve_base()
MANIFEST_FILE = os.path.join(BASE, "manifest.json")
DATA_DIR = os.path.join(_PLUGIN_DIR, "web", "js", "data")
# multi-category: 0_general.json is the primary library; other categories are
# separate files (5_meta.json, ...) enumerated by catalog.json. Legacy single
# file tags_index.json is still read for /status if the new name is absent.
INDEX_FILE = os.path.join(DATA_DIR, "0_general.json")
if not os.path.exists(INDEX_FILE):
    INDEX_FILE = os.path.join(DATA_DIR, "tags_index.json")
CATALOG_FILE = os.path.join(DATA_DIR, "catalog.json")
FONT_DIR = os.path.join(_PLUGIN_DIR, "fonts")
FONT_EXTS = (".ttf", ".otf", ".woff", ".woff2")
FONT_MIME = {
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
}

DEBUG = bool(os.environ.get("DBTAGS_DEBUG", ""))
DEBUG_LOG = os.path.join(_PLUGIN_DIR, "debug.log")

_started = time.time()
_manifest = None
_index_meta = None


def _log(msg):
    if not DEBUG:
        return
    line = "[%s] %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
    print("(dbtags) " + line, flush=True)
    try:
        with open(DEBUG_LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def _load_manifest():
    global _manifest
    if _manifest is None:
        if os.path.exists(MANIFEST_FILE):
            try:
                with open(MANIFEST_FILE, "r", encoding="utf-8") as f:
                    _manifest = json.load(f)
            except Exception as e:
                _log("manifest load failed: %r" % e)
                _manifest = {}
        else:
            _manifest = {}
    return _manifest


def _load_index_meta():
    global _index_meta
    if _index_meta is None:
        if os.path.exists(INDEX_FILE):
            try:
                with open(INDEX_FILE, "r", encoding="utf-8") as f:
                    idx = json.load(f)
                _index_meta = {
                    "version": idx.get("version"),
                    "count": idx.get("count"),
                    "source_total": idx.get("source_total"),
                    "built_at": idx.get("built_at"),
                }
            except Exception as e:
                _log("index load failed: %r" % e)
                _index_meta = {}
        else:
            _index_meta = {}
    return _index_meta


def _load_catalog():
    """Category list from build-emitted catalog.json; falls back to a bare
    'general' entry so /status never breaks before a multi-category rebuild."""
    if os.path.exists(CATALOG_FILE):
        try:
            with open(CATALOG_FILE, "r", encoding="utf-8") as f:
                return json.load(f).get("categories") or []
        except Exception as e:
            _log("catalog load failed: %r" % e)
    return [{"key": "0_general", "file": "0_general.json", "label": "通用",
             "cat": 0, "default": True}]


@PromptServer.instance.routes.get("/dbtags/status")
async def get_status(request):
    manifest = _load_manifest()
    meta = _load_index_meta()
    return web.json_response({
        "ok": True,
        "started": time.strftime("%Y-%m-%d %H:%M:%S",
                                  time.localtime(_started)),
        "debug": DEBUG,
        "index": meta,
        "categories": _load_catalog(),
        "manifest_entries": len(manifest),
        "fonts": _list_fonts(),
        "dataset_dir": BASE,
        "img_cache": _cache_stats(),
    })


_NO_STORE = {"Cache-Control": "no-store"}
# success payloads are versioned by URL (?tag&size&v= / ?name&mtime) and
# effectively immutable -> safe to keep in the browser cache for a while
_CACHE_IMAGE = {"Cache-Control": "public, max-age=86400"}
_CACHE_FONT = {"Cache-Control": "public, max-age=604800"}


@PromptServer.instance.routes.get("/dbtags/image")
async def get_image(request):
    tag = request.query.get("tag", "").strip()
    if not tag:
        return web.Response(status=400, text="missing tag",
                            headers=_NO_STORE)
    size = request.query.get("size", "small")
    ratings = _norm_ratings(request.query.get("r", ""))
    manifest = _load_manifest()
    entry = manifest.get(tag) if isinstance(manifest.get(tag), dict) else None
    cache = _cache_get(tag, ratings)
    path = None
    downgraded = False
    served_cache = False

    # 1) exact pack file
    if entry:
        small = entry.get("small")
        large = entry.get("large")
        wanted = large if size == "large" else small
        if wanted and os.path.isfile(os.path.join(BASE, wanted)):
            path = wanted
    # 2) exact cache file (wins over a downgraded pack file; also covers the
    # "manifest has a path but the file is missing" case)
    if not path and cache:
        wanted = cache.get("large") if size == "large" else cache.get("small")
        if wanted and os.path.isfile(_cache_abs(wanted) or ""):
            path = wanted
            served_cache = True
    # 3) pack other size -> downgraded, never cached
    if not path and entry:
        other = entry.get("small") if size == "large" else entry.get("large")
        if other and os.path.isfile(os.path.join(BASE, other)):
            path = other
            downgraded = True
    # 4) cache other size -> downgraded, never cached
    if not path and cache:
        other = cache.get("small") if size == "large" else cache.get("large")
        if other and os.path.isfile(_cache_abs(other) or ""):
            path = other
            served_cache = True
            downgraded = True

    if not path:
        _log("image 404: tag=%s size=%s r=%s" % (tag, size, ratings))
        return web.Response(status=404, text="no image for tag",
                            headers=_NO_STORE)
    full = os.path.abspath(os.path.join(BASE, path))
    base_abs = os.path.abspath(BASE)
    if not full.startswith(base_abs + os.sep):
        _log("path escape blocked: tag=%s path=%s" % (tag, path))
        return web.Response(status=403, text="blocked")
    if not os.path.isfile(full):
        _log("image 404: tag=%s file missing=%s" % (tag, path))
        return web.Response(status=404, text="file missing",
                            headers=_NO_STORE)
    _log("image 200: tag=%s size=%s %s%s%s" % (
        tag, size, path, " [cache]" if served_cache else "",
        " [downgraded]" if downgraded else ""))
    resp = web.FileResponse(full)
    ext = os.path.splitext(path)[1].lower()
    mime = {".webp": "image/webp", ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg", ".png": "image/png",
            ".gif": "image/gif"}.get(ext) or mimetypes.guess_type(full)[0]
    if mime:
        resp.headers["Content-Type"] = mime
    resp.headers["Cache-Control"] = (
        _NO_STORE if downgraded else _CACHE_IMAGE)["Cache-Control"]
    return resp


def _list_fonts():
    if not os.path.isdir(FONT_DIR):
        return []
    return sorted(n for n in os.listdir(FONT_DIR)
                  if n.lower().endswith(FONT_EXTS))


@PromptServer.instance.routes.get("/dbtags/fonts")
async def get_fonts(request):
    return web.json_response(_list_fonts())


@PromptServer.instance.routes.get("/dbtags/font")
async def get_font(request):
    name = request.query.get("name", "")
    base = os.path.basename(name)
    full = os.path.abspath(os.path.join(FONT_DIR, base))
    if (not base or not base.lower().endswith(FONT_EXTS)
            or not full.startswith(os.path.abspath(FONT_DIR) + os.sep)
            or not os.path.isfile(full)):
        _log("font 404: name=%s" % name)
        return web.Response(status=404, text="no such font")
    resp = web.FileResponse(full)
    resp.headers["Content-Type"] = FONT_MIME[os.path.splitext(base)[1].lower()]
    resp.headers["Cache-Control"] = _CACHE_FONT["Cache-Control"]
    _log("font 200: %s" % base)
    return resp


@PromptServer.instance.routes.get("/dbtags/temp/latest")
async def get_temp_latest(request):
    """v0.6.1: metadata for the newest image in ComfyUI's temp directory
    (usually the image that was just generated); no-store."""
    info = _latest_temp_image()
    if not info:
        return web.json_response({"ok": False, "error": "no image"},
                                 headers=_NO_STORE)
    url = "/dbtags/temp/image?" + urllib.parse.urlencode({
        "name": info["name"], "v": str(info["mtime_ns"])})
    return web.json_response({
        "ok": True, "name": info["name"], "mtime": info["mtime"],
        "mtime_ns": info["mtime_ns"], "size": info["size"], "url": url,
    }, headers=_NO_STORE)


@PromptServer.instance.routes.get("/dbtags/temp/image")
async def get_temp_image(request):
    """Serve one image from ComfyUI's temp directory (basename + image
    extension whitelist, path-escape guarded, no-store)."""
    name = str(request.query.get("name", "") or "")
    if (not name or name != os.path.basename(name) or "/" in name
            or "\\" in name or name in (".", "..") or "\x00" in name
            or any(ord(c) < 32 for c in name)):
        return web.Response(status=400, text="bad name", headers=_NO_STORE)
    ext = os.path.splitext(name)[1].lower()
    if ext not in _TEMP_IMAGE_EXTS:
        return web.Response(status=400, text="bad type", headers=_NO_STORE)
    base = _comfy_temp_dir()
    path = os.path.join(base, name)
    if not _is_within_path(path, base) or not os.path.isfile(path):
        return web.Response(status=404, text="no such image", headers=_NO_STORE)
    resp = web.FileResponse(path)
    mime = _TEMP_IMAGE_MIME.get(ext) or mimetypes.guess_type(path)[0]
    if mime:
        resp.headers["Content-Type"] = mime
    resp.headers["Cache-Control"] = "no-store"
    return resp


@PromptServer.instance.routes.post("/dbtags/imgpack")
async def probe_imgpack(request):
    """v0.5 image-pack status probe. The frontend owns the full index (each
    tag carries cat + images), so it computes the per-category stats itself;
    this route only does the disk-side half: batch existence checks over the
    paths posted as JSON {"paths": ["tag_images/..", ..]} -> {"hits": {..}}.
    POST, not GET: the probe list runs ~140 long paths (~8.6KB) and aiohttp
    caps the request line at 8190 bytes - an URL that size is rejected with
    "Status line is too long" before the handler even runs. Max 512 paths,
    read-only, path-escape guarded like /image."""
    try:
        data = await request.json()
    except Exception:
        data = None
    paths = data.get("paths") if isinstance(data, dict) else None
    paths = [p for p in paths if isinstance(p, str) and p][:512] \
        if isinstance(paths, list) else []
    base_abs = os.path.abspath(BASE)
    out = {}
    for p in paths:
        full = os.path.abspath(os.path.join(BASE, p))
        out[p] = full.startswith(base_abs + os.sep) and os.path.isfile(full)
    return web.json_response({"ok": True, "hits": out}, headers=_NO_STORE)


# ---- v0.5.2 image-pack auto-install -----------------------------------------
# The card used to deep-link the release page; installing then meant a manual
# download + unzip + restart. This pair of routes does the download server-side
# (the browser cannot write into dataset/), unpacks it in place and lets the
# frontend re-probe the disk when the job finishes.
#
# Keep these two tag/base values in sync with IMGPACK_RELEASE / IMGPACK_DIRECT
# in web/js/dbtags_autocomplete.js (assets are cut per release, not per code
# version - the v0.5.1 release also carries the v0.5.2 installer's payload).
IMG_RELEASE_TAG = "v0.5.1"
IMG_RELEASE_BASE = ("https://github.com/SANLVZHETANG/ComfyUI-Easy-DanWiki"
                    "/releases/download/%s/" % IMG_RELEASE_TAG)
# Large packs are 600MB .7z volumes; the v0.5.1 cut has these counts.
IMG_LARGE_VOLUMES = {"0_general": 3, "4_character": 3, "5_meta": 1}
IMG_DL_TMP = os.path.join(BASE, ".imgpack_dl")
IMG_7Z_ENV = "DBTAGS_7Z"
# Official standalone 7zr (7-Zip 26.04, public domain per its banner). It is
# cached under dataset/.tools/ so users without 7-Zip installed can still
# unpack large packs; pin the hash so a changed URL can never ship a different
# binary silently.
IMG_7Z_URL = "https://www.7-zip.org/a/7zr.exe"
IMG_7Z_SHA256 = ("256feca8e274e5da655e2a284fabafd9f554365eb164862089dacd4e"
                 "8276d282")
IMG_7Z_DIR = os.path.join(BASE, ".tools")
IMG_7Z_EXE = os.path.join(IMG_7Z_DIR, "7zr.exe")
IMG_PROXY_ENV = "DBTAGS_IMG_PROXY"
IMG_PROXY_FILE = os.path.join(BASE, "imgpack_proxy.txt")
IMG_PROXY_JSON = os.path.join(BASE, "imgpack_proxy.json")
# peak disk need: archive(s) on disk + the unpacked copy (unpacked is ~same
# size, images are already compressed); keep a small margin on top.
IMG_DISK_NEED = {"small": 400 * 1024 ** 2, "large": 3200 * 1024 ** 2}

_dl = {
    "state": "idle",       # idle | downloading | extracting | done | error | cancelled
    "pack": None,
    "file": None,
    "files_done": 0,
    "files_total": 0,
    "bytes": 0,            # cumulative, all files in this job
    "total_bytes": 0,      # cumulative, grows as each file's length is known
    "file_bytes": 0,
    "file_total": 0,
    "sha256": {},          # file name -> digest of what we downloaded
    "cancel": False,
    "error": None,
    "started": None,
    "finished": None,
}
_dl_task = None


class _DownloadCancelled(Exception):
    pass


def _pack_files(pack):
    """'<catalog key>_<small|large>' -> release asset names, else None.
    Whitelisted on purpose: the route must never become an open proxy that
    downloads arbitrary URLs onto the user's disk."""
    if not isinstance(pack, str):
        return None
    key, _, size = pack.rpartition("_")
    if not key or size not in ("small", "large"):
        return None
    keys = {c.get("key") for c in _load_catalog() if isinstance(c, dict)}
    if key not in keys:
        return None
    if size == "small":
        return ["%s_small_example-img.zip" % key]
    n = IMG_LARGE_VOLUMES.get(key)
    if not n:
        return None
    return ["%s_large_example-img.7z.%03d" % (key, i + 1) for i in range(n)]


def _safe_member_path(name):
    """Archive member -> absolute path under BASE, rejecting absolute paths,
    drive letters and any '..' component (zip-slip)."""
    name = name.replace("\\", "/")
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        raise RuntimeError("unsafe archive path: %s" % name)
    parts = [p for p in name.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        raise RuntimeError("unsafe archive path: %s" % name)
    base_abs = os.path.abspath(BASE)
    full = os.path.abspath(os.path.join(base_abs, *parts))
    if not full.startswith(base_abs + os.sep):
        raise RuntimeError("unsafe archive path: %s" % name)
    return full


def _valid_proxy_url(url):
    try:
        u = urllib.parse.urlparse(url)
        return u.scheme in ("http", "https") and bool(u.hostname)
    except Exception:
        return False


def _read_proxy_file():
    try:
        if os.path.isfile(IMG_PROXY_FILE):
            with open(IMG_PROXY_FILE, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#"):
                        return line
    except OSError:
        pass
    return ""


def _proxy_config():
    """UI-managed proxy config. JSON wins; the old txt file is migrated as
    mode=manual so existing installs keep working without a restart."""
    cfg = {"mode": "auto", "url": ""}
    try:
        if os.path.isfile(IMG_PROXY_JSON):
            with open(IMG_PROXY_JSON, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and data.get("mode") in ("auto", "off", "manual"):
                cfg["mode"] = data["mode"]
                cfg["url"] = str(data.get("url") or "").strip()
                return cfg
    except Exception as e:
        _log("proxy json load failed: %r" % e)
    legacy = _read_proxy_file()
    if legacy:
        return {"mode": "manual", "url": legacy}
    return cfg


def _resolve_proxy_cfg(cfg):
    if not isinstance(cfg, dict):
        cfg = {"mode": "auto", "url": ""}
    if cfg.get("mode") == "off":
        return None
    if cfg.get("mode") == "manual":
        url = str(cfg.get("url") or "").strip()
        return url if _valid_proxy_url(url) else None
    for name in (IMG_PROXY_ENV, "HTTPS_PROXY", "https_proxy",
                 "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
        val = os.environ.get(name, "").strip()
        if val:
            return val
    if os.name == "nt":
        try:
            import winreg
            key = winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
            enabled = winreg.QueryValueEx(key, "ProxyEnable")[0]
            if enabled:
                server = winreg.QueryValueEx(key, "ProxyServer")[0]
                parts = dict(p.split("=", 1) for p in server.split(";") if "=" in p)
                server = parts.get("https") or parts.get("http") or server
                if server:
                    return server if "://" in server else "http://" + server
        except Exception:
            pass
    legacy = _read_proxy_file()
    return legacy or None


def _resolve_fetch_proxy():
    """Proxy for the release downloader, resolved per request.

    auto: DBTAGS_IMG_PROXY -> standard proxy env -> Windows system proxy
          (only when ProxyEnable=1) -> legacy imgpack_proxy.txt
    manual: the URL saved by the UI
    off: never use a proxy
    """
    return _resolve_proxy_cfg(_proxy_config())


def _find_7z():
    env = os.environ.get(IMG_7Z_ENV, "").strip()
    if env and os.path.isfile(env):
        return env
    if os.path.isfile(IMG_7Z_EXE):
        return IMG_7Z_EXE
    found = shutil.which("7z") or shutil.which("7za") or shutil.which("7z.exe")
    if found:
        return found
    for cand in (r"C:\Program Files\7-Zip\7z.exe",
                 r"C:\Program Files (x86)\7-Zip\7z.exe",
                 os.path.expandvars(r"%LOCALAPPDATA%\Programs\7-Zip\7z.exe"),
                 # the NVIDIA app bundles a full 7z 22.01 on this machine
                 r"C:\Program Files\NVIDIA Corporation\NVIDIA app\7z.exe",
                 "/usr/bin/7z", "/usr/local/bin/7z"):
        if os.path.isfile(cand):
            return cand
    return None


async def _ensure_7z(proxy=None):
    """Return a system 7z, else download the official portable 7zr into
    dataset/.tools/ and verify its pinned SHA256. Keeps large-pack installs
    zero-install for users without 7-Zip."""
    if os.path.isfile(IMG_7Z_EXE):
        return IMG_7Z_EXE
    system = _find_7z()
    if system:
        return system
    if os.name != "nt":
        raise RuntimeError("7-Zip/p7zip not found; install it or set %s"
                           % IMG_7Z_ENV)
    os.makedirs(IMG_7Z_DIR, exist_ok=True)
    part = IMG_7Z_EXE + ".part"
    h = hashlib.sha256()
    timeout = aiohttp.ClientTimeout(total=90, sock_connect=15, sock_read=60)
    try:
        async with aiohttp.ClientSession() as sess:
            async with sess.get(IMG_7Z_URL, proxy=proxy,
                                timeout=timeout) as r:
                if r.status != 200:
                    raise RuntimeError("HTTP %s downloading 7zr"
                                       % r.status)
                with open(part, "wb") as f:
                    async for chunk in r.content.iter_chunked(1 << 16):
                        f.write(chunk)
                        h.update(chunk)
        if h.hexdigest().lower() != IMG_7Z_SHA256.lower():
            raise RuntimeError("7zr checksum mismatch")
        os.replace(part, IMG_7Z_EXE)
        try:
            os.chmod(IMG_7Z_EXE, 0o755)
        except OSError:
            pass
        _log("portable 7zr downloaded: %s" % IMG_7Z_EXE)
        return IMG_7Z_EXE
    except Exception:
        try:
            os.remove(part)
        except OSError:
            pass
        raise


def _unpack_zip(zpath):
    # explicit CRC pass before touching dataset/: a corrupted member should
    # fail here, not leave a half-written image pack behind
    with zipfile.ZipFile(zpath) as z:
        bad = z.testzip()
        if bad:
            raise RuntimeError("zip CRC mismatch: %s" % bad)
    count = 0
    with zipfile.ZipFile(zpath) as z:
        for info in z.infolist():
            if info.is_dir():
                continue
            target = _safe_member_path(info.filename)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with z.open(info) as src, open(target, "wb") as dst:
                shutil.copyfileobj(src, dst, 1 << 20)
            count += 1
    return count


def _unpack_7z(tmp, first):
    exe = _find_7z()
    if not exe:
        raise RuntimeError("7-Zip not found: install 7-Zip (or set %s) and "
                           "retry, or download the volumes manually" % IMG_7Z_ENV)
    r = subprocess.run([exe, "x", os.path.join(tmp, first), "-o" + BASE, "-y"],
                       capture_output=True, text=True, errors="replace",
                       timeout=1800, cwd=tmp)
    if r.returncode != 0:
        tail = (r.stderr or r.stdout or "").strip().splitlines()[-3:]
        raise RuntimeError("7z failed (rc=%d): %s" % (r.returncode, " | ".join(tail)))
    return 0


def _unpack_pack(tmp, files):
    first = files[0]
    if first.endswith(".zip"):
        return _unpack_zip(os.path.join(tmp, first))
    if ".7z." in first:
        return _unpack_7z(tmp, first)
    raise RuntimeError("unknown pack format: %s" % first)


async def _fetch_pack_file(sess, name, proxy=None):
    url = IMG_RELEASE_BASE + urllib.parse.quote(name)
    dest = os.path.join(IMG_DL_TMP, name)
    part = dest + ".part"
    if os.path.isfile(dest):
        size = os.path.getsize(dest)
        _dl["file_total"] = size
        _dl["file_bytes"] = size
        _dl["bytes"] = _dl.get("bytes", 0) + size
        _dl["total_bytes"] = _dl.get("total_bytes", 0) + size
        _log("imgpack reuse complete file: %s (%d bytes)" % (name, size))
        return size
    offset = os.path.getsize(part) if os.path.isfile(part) else 0
    headers = {"Range": "bytes=%d-" % offset} if offset else {}
    timeout = aiohttp.ClientTimeout(total=None, sock_connect=30, sock_read=120)
    h = hashlib.sha256()
    if offset:
        with open(part, "rb") as f:
            for b in iter(lambda: f.read(1 << 20), b""):
                h.update(b)
    if _dl.get("cancel"):
        raise _DownloadCancelled()
    async with sess.get(url, timeout=timeout, proxy=proxy,
                        headers=headers) as r:
        if r.status == 416 and offset:
            raise RuntimeError("range not satisfiable for %s; remove %s.part "
                               "and retry" % (name, name))
        if r.status not in (200, 206):
            raise RuntimeError("HTTP %s for %s (release not published yet?)"
                               % (r.status, name))
        if r.status == 206:
            m = re.search(r"/(\d+)\s*$", r.headers.get("Content-Range", ""))
            total = (int(m.group(1)) if m
                     else offset + int(r.headers.get("Content-Length") or 0))
            mode = "ab" if offset else "wb"
        else:
            # server ignored Range -> restart this file from zero
            offset = 0
            h = hashlib.sha256()
            total = int(r.headers.get("Content-Length") or 0)
            mode = "wb"
        _dl["file_total"] = total
        _dl["file_bytes"] = offset
        _dl["bytes"] = _dl.get("bytes", 0) + offset
        _dl["total_bytes"] = _dl.get("total_bytes", 0) + total
        with open(part, mode) as f:
            async for chunk in r.content.iter_chunked(1 << 20):
                if _dl.get("cancel"):
                    raise _DownloadCancelled()
                f.write(chunk)
                h.update(chunk)
                _dl["file_bytes"] += len(chunk)
                _dl["bytes"] = _dl.get("bytes", 0) + len(chunk)
    got = os.path.getsize(part)
    if total and got != total:
        raise RuntimeError("size mismatch for %s: got %d expected %d"
                           % (name, got, total))
    _dl.setdefault("sha256", {})[name] = h.hexdigest()
    os.replace(part, dest)
    return got


async def _imgpack_job(pack, files):
    proxy = _resolve_fetch_proxy()
    extract_failed = False
    try:
        os.makedirs(IMG_DL_TMP, exist_ok=True)
        # keep only this pack's files/partials; a cancelled job for another
        # pack must not keep eating disk
        keep = set(files) | {n + ".part" for n in files}
        for n in os.listdir(IMG_DL_TMP):
            if n not in keep:
                p = os.path.join(IMG_DL_TMP, n)
                if os.path.isdir(p):
                    shutil.rmtree(p, ignore_errors=True)
                else:
                    os.remove(p)
        async with aiohttp.ClientSession() as sess:
            for i, name in enumerate(files):
                if _dl.get("cancel"):
                    raise _DownloadCancelled()
                _dl["file"] = name
                _dl["files_done"] = i
                await _fetch_pack_file(sess, name, proxy)
        if _dl.get("cancel"):
            raise _DownloadCancelled()
        if files and ".7z." in files[0]:
            try:
                await _ensure_7z(proxy)
            except Exception as e:
                raise RuntimeError(
                    "no 7-Zip found and portable 7zr download failed: %s" % e)
        _dl["state"] = "extracting"
        _dl["files_done"] = len(files)
        count = await asyncio.to_thread(_unpack_pack, IMG_DL_TMP, files)
        _dl.update(state="done", file=None, finished=time.time())
        _log("imgpack install done: %s (%d files unpacked)" % (pack, count))
    except _DownloadCancelled:
        _dl.update(state="cancelled", finished=time.time())
        _log("imgpack install cancelled: %s" % pack)
    except Exception as e:
        msg = str(e)
        if not proxy and any(k in msg.lower() for k in
                             ("cannot connect", "timeout", "timed out", "超时")):
            msg += (" - GitHub is unreachable directly; set the download "
                    "proxy in the image-pack card (or dataset/imgpack_proxy.txt)")
        if _dl.get("state") == "extracting":
            extract_failed = True
        _dl.update(state="error", error=msg, finished=time.time())
        _log("imgpack install failed: %s: %r" % (pack, e))
    finally:
        if _dl.get("state") == "done" or extract_failed:
            shutil.rmtree(IMG_DL_TMP, ignore_errors=True)


@PromptServer.instance.routes.post("/dbtags/imgpack/download")
async def start_imgpack_download(request):
    global _dl_task
    try:
        data = await request.json()
    except Exception:
        data = None
    pack = data.get("pack") if isinstance(data, dict) else None
    files = _pack_files(pack)
    if not files:
        return web.json_response({"ok": False, "error": "unknown pack"},
                                 status=400, headers=_NO_STORE)
    if _dl.get("state") in ("downloading", "extracting"):
        return web.json_response({"ok": False, "error": "busy",
                                  "pack": _dl.get("pack")},
                                 status=409, headers=_NO_STORE)
    size = "large" if pack.endswith("_large") else "small"
    try:
        free = shutil.disk_usage(BASE).free
    except OSError:
        free = 0
    if free and free < IMG_DISK_NEED[size]:
        return web.json_response(
            {"ok": False, "error": "not enough disk space (need ~%dMB free)"
                                   % (IMG_DISK_NEED[size] // (1024 ** 2))},
            status=507, headers=_NO_STORE)
    _dl.update(state="downloading", pack=pack, file=None, files_done=0,
               files_total=len(files), bytes=0, total_bytes=0,
               file_bytes=0, file_total=0, sha256={}, cancel=False,
               error=None, started=time.time(), finished=None)
    _dl_task = asyncio.create_task(_imgpack_job(pack, files))
    return web.json_response({"ok": True, "pack": pack, "files": files},
                             headers=_NO_STORE)


@PromptServer.instance.routes.post("/dbtags/imgpack/download/cancel")
async def cancel_imgpack_download(request):
    """Stop after the current chunk; keep .part files so the next click
    resumes instead of re-downloading 600MB volumes."""
    if _dl.get("state") == "extracting":
        return web.json_response(
            {"ok": False, "error": "extracting; cannot cancel now"},
            status=409, headers=_NO_STORE)
    if _dl.get("state") != "downloading":
        return web.json_response(
            {"ok": False, "error": "no active download"},
            status=409, headers=_NO_STORE)
    _dl["cancel"] = True
    return web.json_response({"ok": True, "state": "cancelling"},
                             headers=_NO_STORE)


@PromptServer.instance.routes.get("/dbtags/imgpack/download")
async def imgpack_download_status(request):
    out = dict(_dl)
    if out.get("started") and not out.get("finished"):
        out["elapsed"] = round(time.time() - out["started"], 1)
    return web.json_response(out, headers=_NO_STORE)


@PromptServer.instance.routes.get("/dbtags/imgpack/proxy")
async def get_imgpack_proxy(request):
    cfg = _proxy_config()
    out = dict(cfg)
    out["resolved"] = _resolve_fetch_proxy()
    return web.json_response(out, headers=_NO_STORE)


@PromptServer.instance.routes.post("/dbtags/imgpack/proxy")
async def set_imgpack_proxy(request):
    try:
        data = await request.json()
    except Exception:
        data = None
    if not isinstance(data, dict) or data.get("mode") not in (
            "auto", "off", "manual"):
        return web.json_response({"ok": False, "error": "bad mode"},
                                 status=400, headers=_NO_STORE)
    mode = data["mode"]
    url = str(data.get("url") or "").strip()
    if mode == "manual" and not _valid_proxy_url(url):
        return web.json_response(
            {"ok": False, "error": "manual proxy must be http(s)://host:port"},
            status=400, headers=_NO_STORE)
    if mode != "manual":
        url = ""
    try:
        tmp = IMG_PROXY_JSON + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"mode": mode, "url": url}, f, ensure_ascii=False)
        os.replace(tmp, IMG_PROXY_JSON)
    except OSError as e:
        return web.json_response({"ok": False, "error": str(e)},
                                 status=500, headers=_NO_STORE)
    cfg = _proxy_config()
    out = dict(cfg)
    out["resolved"] = _resolve_fetch_proxy()
    _log("imgpack proxy set: mode=%s url=%s" % (mode, url))
    return web.json_response(out, headers=_NO_STORE)


@PromptServer.instance.routes.post("/dbtags/imgpack/proxy/test")
async def test_imgpack_proxy(request):
    """HEAD the release asset through the proxy currently in the form (not
    necessarily saved): proves reachability without downloading the pack."""
    try:
        data = await request.json()
    except Exception:
        data = None
    if isinstance(data, dict) and data.get("mode") in ("auto", "off", "manual"):
        cfg = {"mode": data["mode"], "url": str(data.get("url") or "").strip()}
        if cfg["mode"] == "manual" and not _valid_proxy_url(cfg["url"]):
            return web.json_response(
                {"ok": False, "error": "manual proxy must be http(s)://host:port"},
                status=400, headers=_NO_STORE)
    else:
        cfg = _proxy_config()
    proxy = _resolve_proxy_cfg(cfg)
    url = IMG_RELEASE_BASE + urllib.parse.quote(
        "5_meta_small_example-img.zip")
    t0 = time.time()
    try:
        timeout = aiohttp.ClientTimeout(total=15, sock_connect=8, sock_read=8)
        async with aiohttp.ClientSession() as sess:
            async with sess.head(url, proxy=proxy, timeout=timeout,
                                 allow_redirects=True) as r:
                status = r.status
        ms = int((time.time() - t0) * 1000)
        return web.json_response({
            "ok": True, "status": status, "asset_ok": status == 200,
            "ms": ms, "proxy": proxy,
        }, headers=_NO_STORE)
    except Exception as e:
        ms = int((time.time() - t0) * 1000)
        return web.json_response({
            "ok": False, "error": str(e), "ms": ms, "proxy": proxy,
        }, status=502, headers=_NO_STORE)


# ---- v0.5.3 missing-image fetch --------------------------------------------
# The pack is optional; for tags with no image at all this fetches ONE
# representative Danbooru post (720 WebP + derived 180 JPEG) and caches it
# locally. No cache cap / LRU: the user clears it explicitly.
IMG_CACHE_DIR = os.path.join(BASE, "img_cache")
IMG_CACHE_FILE = os.path.join(IMG_CACHE_DIR, "cache.json")
IMG_FETCH_UA = "danwiki-tag-image-fetcher/1.0"   # must not contain "ComfyUI"
IMG_FETCH_V = "v0.5.3"
IMG_RATINGS = ("general", "sensitive", "questionable", "explicit")
IMG_RATING_ALIASES = {"g": "general", "s": "sensitive",
                      "q": "questionable", "e": "explicit"}
IMG_FETCH_MULTI = {"2girls", "2boys", "3girls", "3boys", "4girls", "4boys",
                   "5girls", "5boys", "6+girls", "6+boys", "multiple_girls",
                   "multiple_boys", "group", "crowd", "duo"}
IMG_FETCH_ONLY = ("id,score,fav_count,rating,image_width,image_height,"
                  "file_ext,file_size,is_banned,is_deleted,is_flagged,"
                  "is_pending,has_children,md5,media_asset,"
                  "tag_count_character,tag_string_general")
# general tags do not need the big tag strings -> much smaller/faster responses
IMG_FETCH_ONLY_LEAN = ("id,score,fav_count,rating,image_width,image_height,"
                       "file_ext,file_size,is_banned,is_deleted,is_flagged,"
                       "is_pending,has_children,md5,media_asset")
IMG_NEG_TTL = {"noresults": 14 * 86400, "filtered": 7 * 86400,
               "network": 6 * 3600, "forbidden": 6 * 3600}

mimetypes.add_type("image/webp", ".webp")

_img_cache = None
_fetch_jobs = {}
_fetch_sem = None
_fetch_blocked_until = 0.0   # 403 (Cloudflare): global 10 min breaker
_fetch_rate_until = 0.0      # 429: global cooldown from Retry-After (default 60s)
IMG_FETCH_BLOCK_COOLDOWN = 600.0
IMG_FETCH_RATE_COOLDOWN = 60.0
IMG_FETCH_MAX_IMAGE_BYTES = 800 * 1024
_IMG_CACHE_NAME_RE = re.compile(r"^[0-9a-f]{32}(?:_s)?\.(?:webp|jpg|jpeg|png)$")


class _FetchMiss(Exception):
    def __init__(self, reason, detail=""):
        super().__init__(detail or reason)
        self.reason = reason
        self.detail = detail


def _norm_ratings(raw):
    if isinstance(raw, (list, tuple)):
        parts = [str(x) for x in raw]
    else:
        parts = str(raw or "").replace(" ", "").split(",")
    out = []
    for p in parts:
        p = IMG_RATING_ALIASES.get(p.lower(), p.lower())
        if p in IMG_RATINGS and p not in out:
            out.append(p)
    if not out:
        out = ["general"]
    return ",".join(r for r in IMG_RATINGS if r in out)


def _valid_fetch_tag(tag):
    return (isinstance(tag, str) and 0 < len(tag) <= 120
            and not re.search(r"[/\\?#&%=@\x00-\x1f\x7f]", tag)
            and "://" not in tag and tag.strip() == tag)


def _valid_fetch_image_url(url):
    try:
        u = urllib.parse.urlparse(url or "")
        return (u.scheme == "https"
                and u.hostname in ("cdn.donmai.us", "danbooru.donmai.us"))
    except Exception:
        return False


def _retry_after_seconds(headers, default=IMG_FETCH_RATE_COOLDOWN):
    try:
        raw = (headers or {}).get("Retry-After")
        if raw is None:
            raw = (headers or {}).get("retry-after")
    except Exception:
        raw = None
    if raw is not None:
        try:
            v = float(str(raw).strip())
            return max(1.0, min(3600.0, v))
        except (TypeError, ValueError):
            pass
        try:
            from email.utils import parsedate_to_datetime
            dt = parsedate_to_datetime(str(raw))
            if dt is not None:
                now = datetime.datetime.now(dt.tzinfo)
                return max(1.0, min(3600.0, (dt - now).total_seconds()))
        except Exception:
            pass
    return float(default)


def _cache_key(tag, ratings):
    return "%s|%s" % (tag, ratings)


def _cache_load():
    global _img_cache
    if _img_cache is not None:
        return _img_cache
    d = {"schema": 1, "entries": {}, "misses": {}}
    try:
        if os.path.isfile(IMG_CACHE_FILE):
            with open(IMG_CACHE_FILE, "r", encoding="utf-8") as f:
                got = json.load(f)
            if isinstance(got, dict):
                ent = got.get("entries")
                mis = got.get("misses")
                d["entries"] = ent if isinstance(ent, dict) else {}
                d["misses"] = mis if isinstance(mis, dict) else {}
    except Exception as e:
        _log("img cache load failed: %r" % e)
    _img_cache = d
    return d


def _cache_save():
    d = _cache_load()
    try:
        os.makedirs(IMG_CACHE_DIR, exist_ok=True)
        tmp = IMG_CACHE_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False)
        os.replace(tmp, IMG_CACHE_FILE)
    except OSError as e:
        _log("img cache save failed: %r" % e)


def _cache_abs(rel):
    if not rel:
        return None
    try:
        full = os.path.abspath(os.path.join(BASE, *str(rel).split("/")))
        base = os.path.abspath(IMG_CACHE_DIR)
        return full if full.startswith(base + os.sep) else None
    except Exception:
        return None


def _cache_get(tag, ratings):
    d = _cache_load()
    e = d["entries"].get(_cache_key(tag, ratings))
    if not isinstance(e, dict):
        return None
    for k in ("large", "small"):
        p = _cache_abs(e.get(k))
        if p and os.path.isfile(p):
            return e
    return None


def _neg_get(tag, ratings):
    d = _cache_load()
    m = d["misses"].get(_cache_key(tag, ratings))
    if isinstance(m, dict) and float(m.get("until") or 0) > time.time():
        return m
    return None


def _neg_put(tag, ratings, reason):
    d = _cache_load()
    key = _cache_key(tag, ratings)
    d["misses"][key] = {"reason": reason, "until":
                        time.time() + IMG_NEG_TTL.get(reason, 6 * 3600)}
    _cache_save()


def _cache_put(tag, ratings, entry):
    d = _cache_load()
    key = _cache_key(tag, ratings)
    entry["used_at"] = time.time()
    d["entries"][key] = entry
    d["misses"].pop(key, None)
    _cache_save()


def _cache_stats():
    d = _cache_load()
    n = len(d["entries"])
    total = sum(int(e.get("bytes") or 0) for e in d["entries"].values()
                if isinstance(e, dict))
    return {"entries": n, "bytes": total, "misses": len(d["misses"]),
            "dir": "img_cache"}


def _cache_clear(tag=None):
    d = _cache_load()
    keys = [k for k in d["entries"] if not tag or k.startswith(tag + "|")]
    for k in keys:
        e = d["entries"].pop(k)
        for fld in ("large", "small"):
            rel = (e or {}).get(fld)
            if not rel:
                continue
            name = str(rel).replace("\\", "/").split("/")[-1]
            if not _IMG_CACHE_NAME_RE.match(name):
                continue
            p = _cache_abs(rel)
            if p and os.path.isfile(p):
                try:
                    os.remove(p)
                except OSError:
                    pass
    for k in [k for k in d["misses"] if not tag or k.startswith(tag + "|")]:
        d["misses"].pop(k, None)
    _cache_save()
    return _cache_stats()


def _fetch_tags(p):
    return set((p.get("tag_string_general") or "").split())


def _fetch_char_count(p):
    try:
        return int(p.get("tag_count_character") or 0)
    except (TypeError, ValueError):
        return 0


def _fetch_score(p, cat):
    w, h = p.get("image_width") or 0, p.get("image_height") or 0
    if not w or not h:
        return -99
    a = w / h
    s = (0.6 * math.log1p(p.get("score") or 0)
         + 0.4 * math.log1p(p.get("fav_count") or 0)
         + 0.30 * min(min(w, h) / 720.0, 1.0)
         - 1.20 * min(abs(math.log(a)), 1.0)
         + (0.05 if p.get("file_ext") == "png" else 0)
         - (0.15 if p.get("has_children") else 0))
    if cat == 4:
        t = _fetch_tags(p)
        if "solo" in t:
            s += 0.8
        if "1girl" in t or "1boy" in t:
            s += 0.4
        cc = _fetch_char_count(p)
        if cc == 1:
            s += 0.5
        elif cc > 1:
            s -= 0.4 * min(cc - 1, 4)
        if IMG_FETCH_MULTI & t:
            s -= 1.5
    return round(s, 3)


def _fetch_variant(p):
    for typ in ("720x720", "360x360", "180x180"):
        for v in (((p.get("media_asset") or {}).get("variants") or [])):
            if v.get("type") == typ and v.get("url"):
                return typ, v["url"]
    return None, None


def _fetch_usable(p):
    w, h = p.get("image_width") or 0, p.get("image_height") or 0
    if p.get("is_banned") or p.get("is_deleted") or p.get("is_flagged") \
            or p.get("is_pending"):
        return False
    if p.get("file_ext") not in ("jpg", "jpeg", "png", "webp"):
        return False
    if min(w, h) < 400 or not (0.35 <= w / h <= 3.0):
        return False
    if not _fetch_variant(p)[1]:
        return False
    if (p.get("file_size") or 0) > 20 * 1024 * 1024:
        return False
    return True


def _rating_rank(p):
    return {"g": 0, "s": 1, "q": 2, "e": 3}.get(p.get("rating"), 9)


def _rank_key(p):
    # rating priority first (general -> sensitive -> questionable -> explicit),
    # then the content score. Disabled ratings never reach this list.
    return (_rating_rank(p), -p["_fetch_score"])


def _cached_md5s():
    d = _cache_load()
    out = set()
    for e in d["entries"].values():
        if isinstance(e, dict) and e.get("md5"):
            out.add(str(e.get("md5")).lower())
    return out


def _rank_fetch_posts(posts, cat, used_md5=None):
    usable = [p for p in posts if _fetch_usable(p)]
    for p in usable:
        p["_fetch_score"] = _fetch_score(p, cat)
    skip = {str(m).lower() for m in (used_md5 or ()) if m}
    if skip:
        fresh = [p for p in usable
                 if str(p.get("md5") or "").lower() not in skip]
        # Hard-skip images already used by another tag; if every usable
        # candidate is already used, allow a duplicate instead of failing.
        if fresh:
            usable = fresh
    cands = sorted(usable, key=_rank_key)
    if cat != 4:
        return (cands[0] if cands else None), cands
    cands = [p for p in cands if not (IMG_FETCH_MULTI & _fetch_tags(p))]
    tiers = [
        [p for p in cands if _fetch_char_count(p) == 1
         and "solo" in _fetch_tags(p)
         and ("1girl" in _fetch_tags(p) or "1boy" in _fetch_tags(p))],
        [p for p in cands if _fetch_char_count(p) == 1
         and ("1girl" in _fetch_tags(p) or "1boy" in _fetch_tags(p))],
        [p for p in cands if _fetch_char_count(p) == 1],
        [p for p in cands if "solo" in _fetch_tags(p)
         and ("1girl" in _fetch_tags(p) or "1boy" in _fetch_tags(p))],
        [p for p in cands if "solo" in _fetch_tags(p)],
    ]
    for tier in tiers:
        if tier:
            tier.sort(key=_rank_key)
            return tier[0], cands
    return None, cands


async def _fetch_danbooru(tag, ratings, cat, proxy):
    global _fetch_blocked_until, _fetch_rate_until
    now = time.time()
    if now < _fetch_blocked_until:
        raise _FetchMiss("blocked", "global 403 cooldown")
    if now < _fetch_rate_until:
        raise _FetchMiss("rate_limited", "global 429 cooldown")
    q = tag + " rating:" + ratings + " order:score"
    only = IMG_FETCH_ONLY if cat == 4 else IMG_FETCH_ONLY_LEAN
    # video-heavy tags (internal_cumshot etc.) can have 43/50 mp4 in the
    # top-20/50; fetch a wider window only when the first pass is unusable
    limits = ["50", "100"] if cat == 4 else ["20", "50"]
    timeout = aiohttp.ClientTimeout(total=25, sock_connect=8, sock_read=15)
    buf = None
    posts = []
    chosen, cands = None, []
    async with aiohttp.ClientSession() as sess:
        for limit in limits:
            api = ("https://danbooru.donmai.us/posts.json?"
                   + urllib.parse.urlencode({"tags": q, "limit": limit,
                                             "only": only}))
            async with sess.get(api, proxy=proxy, timeout=timeout,
                                headers={"User-Agent": IMG_FETCH_UA}) as r:
                if r.status == 403:
                    _fetch_blocked_until = time.time() + IMG_FETCH_BLOCK_COOLDOWN
                    raise _FetchMiss("forbidden", "HTTP 403 from Danbooru")
                if r.status == 429:
                    delay = _retry_after_seconds(getattr(r, "headers", None))
                    _fetch_rate_until = time.time() + delay
                    raise _FetchMiss("rate_limited",
                                     "HTTP 429 rate limited (retry-after %ss)"
                                     % int(delay))
                if r.status != 200:
                    raise _FetchMiss("network",
                                     "HTTP %s from Danbooru" % r.status)
                posts = await r.json()
            if not isinstance(posts, list):
                posts = []
            chosen, cands = _rank_fetch_posts(posts, cat, _cached_md5s())
            if chosen or not posts:
                break
        if not chosen:
            raise _FetchMiss("noresults" if not posts else "filtered",
                             "%d posts, %d usable (widened to %s)"
                             % (len(posts), len(cands), limits[-1]))

        p = chosen
        typ, url = _fetch_variant(p)
        if not _valid_fetch_image_url(url):
            host = urllib.parse.urlparse(url or "").hostname
            raise _FetchMiss("filtered", "untrusted image host: %s" % host)
        md5 = str(p.get("md5") or hashlib.md5(url.encode()).hexdigest()).lower()
        if not re.fullmatch(r"[0-9a-f]{32}", md5):
            raise _FetchMiss("filtered", "bad md5 in post")
        sub = os.path.join(IMG_CACHE_DIR, md5[:2], md5[2:4])
        os.makedirs(sub, exist_ok=True)
        ext = "webp" if ".webp" in url else ("png" if p.get("file_ext") == "png"
                                             else "jpg")
        large_path = os.path.join(sub, md5 + "." + ext)
        small_path = os.path.join(sub, md5 + "_s.jpg")
        if not os.path.isfile(large_path):
            async with sess.get(url, proxy=proxy, timeout=timeout,
                                headers={"User-Agent": IMG_FETCH_UA},
                                allow_redirects=False) as r:
                if r.status == 403:
                    _fetch_blocked_until = time.time() + IMG_FETCH_BLOCK_COOLDOWN
                    raise _FetchMiss("forbidden", "image HTTP 403")
                if r.status == 429:
                    delay = _retry_after_seconds(getattr(r, "headers", None))
                    _fetch_rate_until = time.time() + delay
                    raise _FetchMiss("rate_limited",
                                     "image HTTP 429 rate limited")
                if r.status != 200:
                    raise _FetchMiss("network", "image HTTP %s" % r.status)
                clen = int(r.headers.get("Content-Length") or 0)
                if clen > IMG_FETCH_MAX_IMAGE_BYTES:
                    raise _FetchMiss("filtered", "image over 800KB")
                buf = bytearray()
                async for chunk in r.content.iter_chunked(1 << 16):
                    buf.extend(chunk)
                    if len(buf) > IMG_FETCH_MAX_IMAGE_BYTES:
                        raise _FetchMiss("filtered", "image over 800KB")
    if buf is not None:
        if len(buf) > IMG_FETCH_MAX_IMAGE_BYTES:
            raise _FetchMiss("filtered", "image over 800KB")
        tmp = large_path + ".part"
        with open(tmp, "wb") as f:
            f.write(buf)
        os.replace(tmp, large_path)
    try:
        from PIL import Image
        im = Image.open(large_path).convert("RGB")
        im.thumbnail((180, 180), Image.LANCZOS)
        im.save(small_path, "JPEG", quality=82)
    except Exception:
        small_path = ""
    rel_large = os.path.relpath(large_path, BASE).replace("\\", "/")
    rel_small = (os.path.relpath(small_path, BASE).replace("\\", "/")
                 if small_path else "")
    entry = {
        "tag": tag, "ratings": ratings, "cat": cat,
        "post_id": p.get("id"), "md5": md5, "rating": p.get("rating"),
        "score": p.get("score"), "fav": p.get("fav_count"),
        "wh": [p.get("image_width"), p.get("image_height")],
        "large": rel_large, "small": rel_small,
        "bytes": os.path.getsize(large_path)
                 + (os.path.getsize(small_path) if small_path else 0),
        "fetched_at": time.time(),
    }
    _cache_put(tag, ratings, entry)
    return entry


async def _fetch_worker(key, tag, ratings, cat):
    global _fetch_sem
    if _fetch_sem is None:
        _fetch_sem = asyncio.Semaphore(2)
    job = _fetch_jobs.setdefault(key, {})
    proxy = _resolve_fetch_proxy()
    try:
        async with _fetch_sem:
            job.update(state="running", tag=tag, ratings=ratings)
            entry = await _fetch_danbooru(tag, ratings, cat, proxy)
        job.update(state="done", entry=entry, finished=time.time())
        _log("img fetch done: %s [%s] post=%s" %
             (tag, ratings, entry.get("post_id")))
    except _FetchMiss as e:
        if e.reason in IMG_NEG_TTL:
            _neg_put(tag, ratings, e.reason)
        job.update(state="miss", reason=e.reason, detail=e.detail,
                   finished=time.time())
        _log("img fetch miss: %s [%s] %s %s" %
             (tag, ratings, e.reason, e.detail))
    except Exception as e:
        _neg_put(tag, ratings, "network")
        job.update(state="miss", reason="network", detail=str(e),
                   finished=time.time())
        _log("img fetch error: %s [%s] %r" % (tag, ratings, e))


def _fetch_url(tag, ratings):
    return ("/dbtags/image?tag=%s&size=large&v=%s&r=%s"
            % (urllib.parse.quote(tag), IMG_FETCH_V,
               urllib.parse.quote(ratings)))


@PromptServer.instance.routes.post("/dbtags/fetch")
async def start_img_fetch(request):
    try:
        data = await request.json()
    except Exception:
        data = None
    tag = data.get("tag") if isinstance(data, dict) else None
    if not _valid_fetch_tag(tag):
        return web.json_response({"ok": False, "error": "bad tag"},
                                 status=400, headers=_NO_STORE)
    ratings = _norm_ratings(data.get("ratings") if isinstance(data, dict)
                            else "")
    cat = data.get("cat") if isinstance(data, dict) else None
    try:
        cat = int(cat)
    except (TypeError, ValueError):
        cat = 0
    cat = cat if cat in (0, 4, 5, 6) else 0
    key = _cache_key(tag, ratings)
    cached = _cache_get(tag, ratings)
    if cached:
        return web.json_response({"state": "hit", "tag": tag,
                                  "ratings": ratings,
                                  "url": _fetch_url(tag, ratings)},
                                 headers=_NO_STORE)
    neg = _neg_get(tag, ratings)
    if neg:
        return web.json_response({"state": "miss", "tag": tag,
                                  "ratings": ratings,
                                  "reason": neg.get("reason")},
                                 headers=_NO_STORE)
    job = _fetch_jobs.get(key)
    if job and job.get("state") in ("queued", "running"):
        return web.json_response({"state": "queued", "tag": tag,
                                  "ratings": ratings}, headers=_NO_STORE)
    if sum(1 for j in _fetch_jobs.values()
           if j.get("state") in ("queued", "running")) >= 64:
        return web.json_response({"state": "busy"}, status=503,
                                 headers=_NO_STORE)
    _fetch_jobs[key] = {"state": "queued", "tag": tag, "ratings": ratings,
                        "started": time.time()}
    asyncio.create_task(_fetch_worker(key, tag, ratings, cat))
    return web.json_response({"state": "queued", "tag": tag,
                              "ratings": ratings}, headers=_NO_STORE)


@PromptServer.instance.routes.get("/dbtags/fetch")
async def get_img_fetch(request):
    tag = request.query.get("tag", "")
    if not _valid_fetch_tag(tag):
        return web.json_response({"state": "error", "error": "bad tag"},
                                 status=400, headers=_NO_STORE)
    ratings = _norm_ratings(request.query.get("ratings", ""))
    cached = _cache_get(tag, ratings)
    if cached:
        return web.json_response({"state": "hit", "tag": tag,
                                  "ratings": ratings,
                                  "url": _fetch_url(tag, ratings),
                                  "entry": cached}, headers=_NO_STORE)
    neg = _neg_get(tag, ratings)
    if neg:
        return web.json_response({"state": "miss", "tag": tag,
                                  "ratings": ratings,
                                  "reason": neg.get("reason")},
                                 headers=_NO_STORE)
    job = _fetch_jobs.get(_cache_key(tag, ratings))
    if job:
        out = {"state": job.get("state"), "tag": tag, "ratings": ratings,
               "reason": job.get("reason"), "detail": job.get("detail")}
        if job.get("state") == "done":
            out["url"] = _fetch_url(tag, ratings)
            out["entry"] = job.get("entry")
        return web.json_response(out, headers=_NO_STORE)
    return web.json_response({"state": "idle", "tag": tag,
                              "ratings": ratings}, headers=_NO_STORE)


@PromptServer.instance.routes.post("/dbtags/imgcache/clear")
async def clear_img_cache(request):
    try:
        data = await request.json()
    except Exception:
        data = None
    tag = data.get("tag") if isinstance(data, dict) else None
    if tag and not _valid_fetch_tag(tag):
        return web.json_response({"ok": False, "error": "bad tag"},
                                 status=400, headers=_NO_STORE)
    return web.json_response({"ok": True, "stats": _cache_clear(tag)},
                             headers=_NO_STORE)


@PromptServer.instance.routes.post("/dbtags/fetch/test")
async def test_img_fetch(request):
    proxy = _resolve_fetch_proxy()
    url = ("https://danbooru.donmai.us/counts/posts.json?"
           + urllib.parse.urlencode({"tags": "hatsune_miku rating:general"}))
    t0 = time.time()
    try:
        timeout = aiohttp.ClientTimeout(total=15, sock_connect=8, sock_read=10)
        async with aiohttp.ClientSession() as sess:
            async with sess.get(url, proxy=proxy, timeout=timeout,
                                headers={"User-Agent": IMG_FETCH_UA}) as r:
                status = r.status
        ms = int((time.time() - t0) * 1000)
        return web.json_response({"ok": status == 200, "status": status,
                                  "ms": ms, "proxy": proxy},
                                 headers=_NO_STORE)
    except Exception as e:
        ms = int((time.time() - t0) * 1000)
        return web.json_response({"ok": False, "error": str(e), "ms": ms,
                                  "proxy": proxy}, status=502,
                                 headers=_NO_STORE)


# ================= v0.6.0 LoRA manager (MVP) =================
# Read-only scan of models/loras (safetensors headers only), trigger words from
# ss_tag_frequency, epoch grouping, native <name>.preview.png previews, and an
# optional small-batch preview generator driven through ComfyUI's own queue.

LORA_PREVIEW_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif")
LORA_DEFAULT_PROMPT = ("{trigger}, masterpiece, best quality, solo, upper body, "
                       "looking at viewer, simple background")
LORA_DEFAULT_NEG = ("lowres, worst quality, bad anatomy, bad hands, extra digits, "
                    "watermark, signature")
LORA_DEFAULT_PARAMS = {
    "prompt": LORA_DEFAULT_PROMPT,
    "negative": LORA_DEFAULT_NEG,
    "width": 832,
    "height": 1216,
    "steps": 28,
    "cfg": 5.0,
    "sampler": "euler_ancestral",
    "scheduler": "normal",
    "seed": 12345,
    "strength": 0.8,
    "top_n": 8,
    "ckpt": "",
}
LORA_FALLBACK_SAMPLERS = [
    "euler", "euler_ancestral", "heun", "dpm_2", "dpm_2_ancestral",
    "dpmpp_2m", "dpmpp_2m_sde", "dpmpp_sde", "dpmpp_3m_sde", "ddim",
    "uni_pc", "lms",
]
LORA_FALLBACK_SCHEDULERS = [
    "normal", "karras", "exponential", "sgm_uniform", "simple",
    "ddim_uniform", "beta",
]

GENERIC_TRIGGER_TAGS = {
    "1girl", "1boy", "solo", "blush", "loli", "breasts", "highres",
    "absurdres", "uncensored", "long hair", "short hair", "looking at viewer",
    "open mouth", "closed mouth", "smile", "nude", "completely nude", "navel",
    "nipples", "pussy", "penis", "hetero", "sex", "chibi inset",
    "simple background", "white background", "from side", "from behind",
    "dutch angle", "full body", "cowboy shot", "upper body", "indoors",
    "outdoors", "standing", "sitting", "lying on back", "solo focus",
    "spread legs", "looking back", "no humans", "film grain",
}


def _lora_norm(s):
    return re.sub(r"\s+", "", str(s or "").replace("/", "").replace("\\", "")
                  .replace("_", " ")).lower()


GENERIC_TRIGGER_NORM = {_lora_norm(x) for x in GENERIC_TRIGGER_TAGS}


def _lora_cache_dir():
    return os.path.join(BASE, "lora_cache")


def _lora_preview_dir():
    return os.path.join(_lora_cache_dir(), "preview")


def _lora_index_file():
    return os.path.join(_lora_cache_dir(), "loras.json")


def _is_within_path(path, base):
    try:
        p = os.path.abspath(path)
        b = os.path.abspath(base)
        return p == b or p.startswith(b + os.sep)
    except Exception:
        return False


_TEMP_IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif")
_TEMP_IMAGE_MIME = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp",
    ".avif": "image/avif",
}


def _comfy_temp_dir():
    env = os.environ.get("DBTAGS_TEMP_DIR", "").strip()
    if env:
        return env
    try:
        import folder_paths
        d = folder_paths.get_temp_directory()
        if d:
            return d
    except Exception:
        pass
    return os.path.normpath(os.path.join(_PLUGIN_DIR, os.pardir, os.pardir, "temp"))


def _latest_temp_image(root=None):
    """Newest image file in ComfyUI's temp dir (the just-generated preview /
    temp output), or None when the folder is missing or has no image."""
    base = root or _comfy_temp_dir()
    items = []
    try:
        with os.scandir(base) as it:
            for e in it:
                try:
                    if not e.is_file():
                        continue
                    ext = os.path.splitext(e.name)[1].lower()
                    if ext not in _TEMP_IMAGE_EXTS:
                        continue
                    st = e.stat()
                    mtime_ns = getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9))
                    items.append((mtime_ns, e.name, st.st_mtime, st.st_size))
                except OSError:
                    continue
    except OSError:
        return None
    if not items:
        return None
    items.sort(key=lambda x: (x[0], x[1]), reverse=True)
    mtime_ns, name, mtime, size = items[0]
    return {"name": name, "path": os.path.join(base, name),
            "mtime": mtime, "mtime_ns": mtime_ns, "size": size}


def _safe_lora_rel(rel):
    rel = str(rel or "").replace("\\", "/").strip()
    if not rel or rel.startswith("/") or ":" in rel or "\x00" in rel:
        return None
    parts = [x for x in rel.split("/") if x]
    if not parts or any(x in (".", "..") for x in parts):
        return None
    return "/".join(parts)


def _lora_roots():
    try:
        import folder_paths
        roots = folder_paths.get_folder_paths("loras") or []
        return [os.path.abspath(r) for r in roots if os.path.isdir(r)]
    except Exception:
        return []


def _lora_checkpoints():
    try:
        import folder_paths
        return list(folder_paths.get_filename_list("checkpoints") or [])
    except Exception:
        return []


def _lora_supported_exts():
    try:
        import folder_paths
        exts = getattr(folder_paths, "supported_pt_extensions", None)
        if exts:
            return {str(e).lower() for e in exts}
    except Exception:
        pass
    return {".safetensors", ".ckpt", ".pt", ".pt2", ".bin", ".pth", ".pkl", ".sft"}


def _lora_locate(rel):
    rel = _safe_lora_rel(rel)
    if not rel:
        return None, None
    for root in _lora_roots():
        abs_path = os.path.abspath(os.path.join(root, rel.replace("/", os.sep)))
        if _is_within_path(abs_path, root) and os.path.isfile(abs_path):
            return abs_path, root
    return None, None


def _read_safetensors_meta(path):
    raw = None
    try:
        from comfy.utils import safetensors_header
        raw = safetensors_header(path, max_size=8 * 1024 * 1024)
    except Exception:
        try:
            with open(path, "rb") as f:
                h = f.read(8)
                if len(h) != 8:
                    return {}
                n = struct.unpack("<Q", h)[0]
                if n > 8 * 1024 * 1024:
                    return {}
                raw = f.read(n)
        except OSError:
            return {}
    if not raw:
        return {}
    try:
        obj = json.loads(raw)
    except Exception:
        return {}
    meta = obj.get("__metadata__") if isinstance(obj, dict) else None
    return meta if isinstance(meta, dict) else {}


def _json_maybe(v):
    if isinstance(v, str):
        try:
            return json.loads(v)
        except Exception:
            return None
    return v


def _to_int(v):
    try:
        if v is None or v == "":
            return None
        return int(float(v))
    except (TypeError, ValueError):
        return None


def _lora_tagfreq(meta):
    tf = _json_maybe(meta.get("ss_tag_frequency"))
    if not isinstance(tf, dict):
        return {}, None, 1
    dirs = _json_maybe(meta.get("ss_dataset_dirs"))
    if not isinstance(dirs, dict):
        dirs = {}

    def img_count(d):
        info = dirs.get(d) if isinstance(dirs.get(d), dict) else {}
        c = _to_int(info.get("img_count"))
        if not c:
            sub = tf.get(d)
            if isinstance(sub, dict):
                vals = []
                for v in sub.values():
                    iv = _to_int(v)
                    if iv:
                        vals.append(iv)
                c = max(vals) if vals else 0
        return c or 1

    names = [d for d in tf.keys() if isinstance(tf.get(d), dict)]
    nonreg = [d for d in names if not re.search(r"(^|_)reg", str(d), re.I)]
    pool = nonreg or names
    if not pool:
        return {}, None, 1

    def dir_key(d):
        info = dirs.get(d) if isinstance(dirs.get(d), dict) else {}
        return (img_count(d), _to_int(info.get("n_repeats")) or 0)

    main_dir = max(pool, key=dir_key)
    sub = tf.get(main_dir) or {}
    clean = {}
    for k, v in sub.items():
        c = _to_int(v)
        if c and c > 0:
            clean[str(k)] = c
    return clean, main_dir, img_count(main_dir)


def _trigger_score(tok, dir_name, stem, folder):
    s = 0.0
    n = _lora_norm(tok)
    nd = _lora_norm(dir_name)
    ns = _lora_norm(stem)
    nf = _lora_norm(folder)
    if n and n == nd:
        s += 10
    if n and n == ns:
        s += 10
    if n and ns and (n in ns or ns in n):
        s += 5
    # v0.6.1: digit-prefixed triggers matching the LoRA name
    # (e.g. 1xfjld for xfjld-000017.safetensors; danbooru-style 1<name> tags)
    if n and ns:
        core = re.sub(r"^[0-9]+", "", n)
        if core != n and len(core) >= 2:
            base = re.sub(r"[-_]?[0-9]+$", "", ns)
            if core in ns or ns in core:
                s += 5
            if core == base:
                s += 5
    if n.startswith("i") and ns and n[1:] in ns:
        s += 5
    if n and nf and (n in nf or nf in n):
        s += 4
    if "(" in str(tok):
        s += 4
    if len(str(tok).split()) > 1:
        s += 1.5
    if n.isdigit() or len(n) < 2:
        s -= 6
    return s


def _pick_trigger(meta, stem, folder):
    tags, main_dir, img_count = _lora_tagfreq(meta)
    if not tags:
        return "", [], "none", 0.0, []
    top_tags = sorted(tags.items(), key=lambda kv: (-kv[1], kv[0]))[:32]
    top_out = [[k, c, round(min(1.0, c / float(img_count or 1)), 3)]
               for k, c in top_tags]
    full = [k for k, c in tags.items() if c >= img_count]
    penalty = 0.0
    if not full:
        full = [k for k, _ in sorted(tags.items(),
                                     key=lambda kv: (-kv[1], kv[0]))[:20]]
        penalty = -3.0
    pool = [t for t in full if _lora_norm(t) not in GENERIC_TRIGGER_NORM]
    if not pool:
        pool = full
        penalty -= 3.0
    dir_name = re.sub(r"^\d+_", "", str(main_dir or ""))
    scored = []
    for t in pool:
        sc = _trigger_score(t, dir_name, stem, folder) + penalty
        scored.append((sc, tags.get(t, 0), t))
    scored.sort(key=lambda x: (-x[0], -x[1], x[2]))
    if not scored:
        return "", [], "none", 0.0, top_out
    primary = scored[0][2]
    triggers = []
    for _sc, _c, t in scored:
        if t not in triggers:
            triggers.append(t)
        if len(triggers) >= 6:
            break
    return primary, triggers, "tagfreq", round(scored[0][0], 2), top_out


def _norm_model_name(s):
    base = os.path.splitext(os.path.basename(str(s or "")))[0]
    return re.sub(r"[^a-z0-9]", "", base.lower())


LORA_CKPT_ALIASES = {
    "noobaixlnaixlvpred10version": "anoobaixlvpredv10",
    "noobaixlnaixlepsilonpred11version": "noobaixlv11",
}


def _resolve_lora_ckpt(sd_model, ckpts):
    if not ckpts:
        return None, None
    norm_map = {}
    for c in ckpts:
        norm_map.setdefault(_norm_model_name(c), c)
    target = _norm_model_name(sd_model)
    if target:
        if target in norm_map:
            return norm_map[target], "ss_sd_model_name"
        alias = LORA_CKPT_ALIASES.get(target)
        if alias and alias in norm_map:
            return norm_map[alias], "alias"
        matches = sorted((len(n), n) for n in norm_map
                         if target and n and (target in n or n in target))
        if matches:
            return norm_map[matches[0][1]], "ss_sd_model_name"
    return None, None


def _lora_base_name(stem):
    s = re.sub(r"[-_ ]?(?:epoch|ep|step)[-_ ]?\d+$", "", stem, flags=re.I)
    s = re.sub(r"-\d{3,6}$", "", s)
    s = re.sub(r"-\d+$", "", s).strip()
    return s or stem


def _lora_suffix_num(stem):
    m = re.search(r"-(\d+)$", stem)
    return int(m.group(1)) if m else -1


def _lora_find_native_preview(abs_file):
    base = os.path.splitext(abs_file)[0]
    for ext in LORA_PREVIEW_EXTS:
        p = base + ".preview" + ext
        if os.path.isfile(p):
            return p
    for ext in LORA_PREVIEW_EXTS:
        p = base + ext
        if os.path.isfile(p):
            return p
    return None


def _lora_cache_preview_path(rel):
    h = hashlib.sha1(str(rel).encode("utf-8")).hexdigest()
    return os.path.join(_lora_preview_dir(), h + ".png")


def _lora_find_preview(abs_file, rel):
    p = _lora_find_native_preview(abs_file)
    if p:
        return p, "native"
    p = _lora_cache_preview_path(rel)
    if os.path.isfile(p):
        return p, "cache"
    return None, None


def _parse_lora_file(abs_path, root, rel_dir, filename):
    stem = os.path.splitext(filename)[0]
    meta = {}
    if filename.lower().endswith(".safetensors"):
        meta = _read_safetensors_meta(abs_path)
    epoch = _to_int(meta.get("ss_epoch"))
    steps = _to_int(meta.get("ss_steps"))
    max_steps = _to_int(meta.get("ss_max_train_steps"))
    base = str(meta.get("ss_base_model_version") or "")
    arch = str(meta.get("modelspec.architecture") or "")
    sd_model = str(meta.get("ss_sd_model_name") or "")
    parent = rel_dir.split("/")[-1] if rel_dir else os.path.basename(root)
    trigger, triggers, tsrc, tscore, top_tags = _pick_trigger(meta, stem, parent)
    ckpt, ckpt_src = _resolve_lora_ckpt(sd_model, _lora_checkpoints())
    return {
        "epoch": epoch, "steps": steps, "max_steps": max_steps,
        "base": base, "arch": arch, "sd_model_name": sd_model,
        "ckpt": ckpt, "ckpt_src": ckpt_src,
        "trigger": trigger, "triggers": triggers,
        "trigger_src": tsrc, "trigger_score": tscore,
        "top_tags": top_tags,
    }


_lora_state = {"files": {}, "items": [], "roots": [], "scan_ms": 0,
               "built_at": None}


def _lora_write_index(items, roots, scan_ms):
    try:
        os.makedirs(_lora_cache_dir(), exist_ok=True)
        path = _lora_index_file()
        tmp = path + ".tmp"
        payload = {"schema": 1, "built_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                   "roots": roots, "scan_ms": scan_ms, "count": len(items),
                   "items": items}
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        os.replace(tmp, path)
    except Exception as e:
        _log("lora index write failed: %r" % (e,))


def _scan_loras(force=False):
    t0 = time.time()
    roots = _lora_roots()
    exts = _lora_supported_exts()
    found = {}
    for root in roots:
        if not os.path.isdir(root):
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames.sort()
            for fn in filenames:
                if os.path.splitext(fn)[1].lower() not in exts:
                    continue
                abs_path = os.path.join(dirpath, fn)
                try:
                    st = os.stat(abs_path)
                except OSError:
                    continue
                rel_os = os.path.relpath(abs_path, root)
                rel = rel_os.replace(os.sep, "/")
                if not rel or rel.startswith("../") or rel == "..":
                    continue
                key = os.path.abspath(abs_path)
                found[key] = {"root": root, "abs": key, "rel": rel,
                              "rel_os": rel_os, "mtime": st.st_mtime,
                              "size": st.st_size}
    old = {} if force else _lora_state.get("files", {})
    files_cache = {}
    for key, info in found.items():
        prev = old.get(key)
        if (prev and prev.get("mtime") == info["mtime"]
                and prev.get("size") == info["size"]
                and prev.get("rel") == info["rel"]):
            files_cache[key] = prev
            continue
        rec = dict(info)
        rel_dir = os.path.dirname(info["rel"]).replace("\\", "/")
        rec.update(_parse_lora_file(info["abs"], info["root"], rel_dir,
                                    os.path.basename(info["rel"])))
        files_cache[key] = rec

    groups = {}
    for key, rec in files_cache.items():
        stem = os.path.splitext(os.path.basename(rec["rel"]))[0]
        base = _lora_base_name(stem)
        rel_dir = os.path.dirname(rec["rel"]).replace("\\", "/")
        gkey = (rec["root"], rel_dir.casefold(), base.casefold())
        groups.setdefault(gkey, []).append(rec)

    items = []
    for recs in groups.values():
        def rep_key(r):
            ep = r.get("epoch")
            ep = ep if isinstance(ep, int) else -1
            stem = os.path.splitext(os.path.basename(r["rel"]))[0]
            return (ep, _lora_suffix_num(stem), r.get("mtime") or 0,
                    r.get("size") or 0)
        recs_sorted = sorted(recs, key=rep_key, reverse=True)
        rep = recs_sorted[0]
        rel_dir = os.path.dirname(rep["rel"]).replace("\\", "/")
        base = _lora_base_name(os.path.splitext(os.path.basename(rep["rel"]))[0])
        prev_path, prev_src = _lora_find_preview(rep["abs"], rep["rel"])
        epochs = [r.get("epoch") for r in recs if isinstance(r.get("epoch"), int)]
        versions = []
        for r in recs_sorted:
            stem = os.path.splitext(os.path.basename(r["rel"]))[0]
            versions.append({
                "file": r["rel"], "file_os": r["rel_os"],
                "epoch": r.get("epoch"), "steps": r.get("steps"),
                "max_steps": r.get("max_steps"), "size": r.get("size"),
                "mtime": r.get("mtime"), "suffix": _lora_suffix_num(stem),
            })
        items.append({
            "id": (rel_dir + "|" if rel_dir else "") + base,
            "dir": rel_dir, "name": base,
            "file": rep["rel"], "file_os": rep["rel_os"],
            "files": [r["rel"] for r in recs_sorted],
            "versions": versions,
            "size": rep.get("size"), "mtime": rep.get("mtime"),
            "epoch": rep.get("epoch"),
            "max_epoch": max(epochs) if epochs else None,
            "steps": rep.get("steps"), "max_steps": rep.get("max_steps"),
            "base": rep.get("base") or "", "arch": rep.get("arch") or "",
            "sd_model_name": rep.get("sd_model_name") or "",
            "ckpt": rep.get("ckpt"), "ckpt_src": rep.get("ckpt_src"),
            "trigger": rep.get("trigger") or "",
            "triggers": rep.get("triggers") or [],
            "trigger_src": rep.get("trigger_src") or "none",
            "trigger_score": rep.get("trigger_score") or 0,
            "top_tags": rep.get("top_tags") or [],
            "preview": bool(prev_path), "preview_src": prev_src,
            "preview_v": int(os.path.getmtime(prev_path)) if prev_path
            else int(rep.get("mtime") or 0),
        })
    items.sort(key=lambda it: (it["dir"].casefold(), it["name"].casefold()))
    scan_ms = round((time.time() - t0) * 1000, 1)
    _lora_state.update(files=files_cache, items=items, roots=roots,
                       scan_ms=scan_ms,
                       built_at=time.strftime("%Y-%m-%d %H:%M:%S"))
    _lora_write_index(items, roots, scan_ms)
    return _lora_payload()


def _lora_payload():
    roots = _lora_state.get("roots") or []
    items = _lora_state.get("items") or []
    return {
        "ok": True,
        "root": roots[0] if len(roots) == 1 else "",
        "roots": roots,
        "count": len(items),
        "files": len(_lora_state.get("files") or {}),
        "scan_ms": _lora_state.get("scan_ms") or 0,
        "built_at": _lora_state.get("built_at"),
        "items": items,
    }


@PromptServer.instance.routes.get("/dbtags/loras")
async def get_loras(request):
    return web.json_response(_scan_loras(), headers=_NO_STORE)


@PromptServer.instance.routes.post("/dbtags/loras/rescan")
async def rescan_loras(request):
    return web.json_response(_scan_loras(force=True), headers=_NO_STORE)


@PromptServer.instance.routes.get("/dbtags/lora/preview")
async def get_lora_preview(request):
    rel = _safe_lora_rel(request.query.get("name", ""))
    if not rel:
        return web.Response(status=400, text="bad name", headers=_NO_STORE)
    abs_path, root = _lora_locate(rel)
    if not abs_path:
        return web.Response(status=404, text="no such lora", headers=_NO_STORE)
    path, _src = _lora_find_preview(abs_path, rel)
    if not path or not os.path.isfile(path):
        return web.Response(status=404, text="no preview", headers=_NO_STORE)
    if not (_is_within_path(path, root) or _is_within_path(path, _lora_preview_dir())):
        return web.Response(status=403, text="blocked", headers=_NO_STORE)
    resp = web.FileResponse(path)
    ext = os.path.splitext(path)[1].lower()
    mime = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
            ".webp": "image/webp", ".gif": "image/gif",
            ".avif": "image/avif"}.get(ext) or mimetypes.guess_type(path)[0]
    if mime:
        resp.headers["Content-Type"] = mime
    resp.headers["Cache-Control"] = _CACHE_IMAGE["Cache-Control"]
    return resp


def _lora_options():
    samplers = list(LORA_FALLBACK_SAMPLERS)
    schedulers = list(LORA_FALLBACK_SCHEDULERS)
    try:
        from comfy.samplers import KSampler
        if getattr(KSampler, "SAMPLERS", None):
            samplers = list(KSampler.SAMPLERS)
        if getattr(KSampler, "SCHEDULERS", None):
            schedulers = list(KSampler.SCHEDULERS)
    except Exception:
        pass
    if LORA_DEFAULT_PARAMS["sampler"] not in samplers:
        samplers.insert(0, LORA_DEFAULT_PARAMS["sampler"])
    if LORA_DEFAULT_PARAMS["scheduler"] not in schedulers:
        schedulers.insert(0, LORA_DEFAULT_PARAMS["scheduler"])
    return {
        "ok": True,
        "samplers": samplers,
        "schedulers": schedulers,
        "checkpoints": _lora_checkpoints(),
        "defaults": dict(LORA_DEFAULT_PARAMS),
    }


@PromptServer.instance.routes.get("/dbtags/lora/options")
async def get_lora_options(request):
    return web.json_response(_lora_options(), headers=_NO_STORE)


def _lora_norm_params(raw):
    raw = raw if isinstance(raw, dict) else {}

    def num(key, default, lo, hi, typ=float):
        try:
            v = typ(raw.get(key, default))
        except (TypeError, ValueError):
            v = typ(default)
        if not isinstance(v, (int, float)) or v != v:
            v = typ(default)
        return max(lo, min(hi, v))

    w = int(round(num("width", 832, 64, 2048, int) / 8.0)) * 8
    h = int(round(num("height", 1216, 64, 2048, int) / 8.0)) * 8
    w = max(64, min(2048, w))
    h = max(64, min(2048, h))
    prompt = raw.get("prompt")
    if prompt is None:
        prompt = LORA_DEFAULT_PROMPT
    negative = raw.get("negative")
    if negative is None:
        negative = LORA_DEFAULT_NEG
    return {
        "prompt": str(prompt),
        "negative": str(negative),
        "width": w, "height": h,
        "steps": num("steps", 28, 1, 100, int),
        "cfg": round(num("cfg", 5.0, 0.1, 30.0, float), 2),
        "sampler": str(raw.get("sampler") or LORA_DEFAULT_PARAMS["sampler"]),
        "scheduler": str(raw.get("scheduler") or LORA_DEFAULT_PARAMS["scheduler"]),
        "seed": num("seed", 12345, 0, 2147483647, int),
        "strength": round(num("strength", 0.8, 0.0, 2.0, float), 2),
        "top_n": num("top_n", 8, 1, 32, int),
        "ckpt": str(raw.get("ckpt") or ""),
    }


def _lora_expand_prompt(template, item, top_n=8):
    tmpl = str(template if template is not None else LORA_DEFAULT_PROMPT)
    trig = str(item.get("trigger") or "")
    top = []
    try:
        n = max(0, int(top_n))
    except (TypeError, ValueError):
        n = 8
    for row in (item.get("top_tags") or []):
        if len(top) >= n:
            break
        tag = row[0] if isinstance(row, (list, tuple)) and row else str(row)
        if not tag:
            continue
        if _lora_norm(tag) == _lora_norm(trig) or tag in top:
            continue
        top.append(tag)
    s = tmpl.replace("{trigger}", trig).replace("{top_tags}", ", ".join(top))
    s = re.sub(r"\s*,\s*(?:,\s*)+", ", ", s)
    s = re.sub(r"^\s*,\s*", "", s)
    s = re.sub(r",\s*$", "", s).strip()
    return s


def _lora_safe_prefix(item):
    raw = str(item.get("name") or "lora")
    s = re.sub(r"[^A-Za-z0-9_-]+", "_", raw).strip("_")[:40]
    return s or "lora"


def _lora_build_workflow(item, params, ckpt_name, lora_name, w, h):
    pos = _lora_expand_prompt(params.get("prompt", LORA_DEFAULT_PROMPT),
                              item, params.get("top_n", 8))
    if not pos:
        pos = item.get("trigger") or item.get("name") or "1girl"
    neg = str(params.get("negative", LORA_DEFAULT_NEG) or "")
    strength = params.get("strength", 0.8)
    prefix = "dbtags_lora_preview/" + _lora_safe_prefix(item)
    return {
        "1": {"class_type": "CheckpointLoaderSimple",
              "inputs": {"ckpt_name": ckpt_name}},
        "2": {"class_type": "LoraLoader",
              "inputs": {"model": ["1", 0], "clip": ["1", 1],
                         "lora_name": lora_name,
                         "strength_model": strength,
                         "strength_clip": strength}},
        "3": {"class_type": "CLIPTextEncode",
              "inputs": {"clip": ["2", 1], "text": pos}},
        "4": {"class_type": "CLIPTextEncode",
              "inputs": {"clip": ["2", 1], "text": neg}},
        "5": {"class_type": "EmptyLatentImage",
              "inputs": {"width": w, "height": h, "batch_size": 1}},
        "6": {"class_type": "KSampler",
              "inputs": {"model": ["2", 0], "positive": ["3", 0],
                         "negative": ["4", 0], "latent_image": ["5", 0],
                         "seed": params.get("seed", 12345),
                         "steps": params.get("steps", 28),
                         "cfg": params.get("cfg", 5.0),
                         "sampler_name": params.get("sampler", "euler_ancestral"),
                         "scheduler": params.get("scheduler", "normal"),
                         "denoise": 1.0}},
        "7": {"class_type": "VAEDecode",
              "inputs": {"samples": ["6", 0], "vae": ["1", 2]}},
        "8": {"class_type": "SaveImage",
              "inputs": {"images": ["7", 0], "filename_prefix": prefix}},
    }


def _lora_workflow_lora_name(item):
    try:
        import folder_paths
        for n in folder_paths.get_filename_list("loras") or []:
            if str(n).replace("\\", "/") == item.get("file"):
                return n
    except Exception:
        pass
    return item.get("file_os") or str(item.get("file") or "").replace("/", os.sep)


def _lora_store_preview(item, src):
    abs_path, root = _lora_locate(item.get("file"))
    dst = None
    where = None
    if abs_path:
        stem = os.path.splitext(abs_path)[0]
        native = stem + ".preview.png"
        try:
            if os.access(os.path.dirname(abs_path), os.W_OK):
                shutil.copy2(src, native)
                dst, where = native, "native"
        except OSError:
            dst = None
    if not dst:
        try:
            os.makedirs(_lora_preview_dir(), exist_ok=True)
            dst = _lora_cache_preview_path(item.get("file"))
            shutil.copy2(src, dst)
            where = "cache"
        except OSError as e:
            raise RuntimeError("preview save failed: %s" % e)
    try:
        os.remove(src)
    except OSError:
        pass
    try:
        os.rmdir(os.path.dirname(src))
    except OSError:
        pass
    return dst, where


def _lora_request_unload():
    """Ask ComfyUI's prompt worker (same path as /free) to unload models and
    clear execution cache after our preview job ends or pauses for the user."""
    try:
        q = getattr(PromptServer.instance, "prompt_queue", None)
        if not q:
            return False
        q.set_flag("unload_models", True)
        q.set_flag("free_memory", True)
        return True
    except Exception as e:
        _log("lora unload request failed: %r" % (e,))
        return False


async def _lora_unload_and_wait(timeout=4.0):
    """Set ComfyUI's native unload/free flags, then nudge the prompt worker
    until it consumes them. set_flag can fire in the tiny window between the
    worker's get_flags() and q.get(), losing the notify; re-setting until the
    flags dict clears closes that race."""
    q = getattr(PromptServer.instance, "prompt_queue", None)
    if not q:
        return False
    try:
        q.set_flag("unload_models", True)
        q.set_flag("free_memory", True)
    except Exception as e:
        _log("lora unload request failed: %r" % (e,))
        return False
    t0 = time.time()
    while time.time() - t0 < timeout:
        await asyncio.sleep(0.15)
        try:
            flags = q.get_flags(reset=False)
        except Exception:
            return True
        if not flags:
            try:
                from comfy import model_management as _mm
                deadline = time.time() + timeout
                while time.time() < deadline and getattr(_mm, "current_loaded_models", None):
                    await asyncio.sleep(0.15)
                await asyncio.sleep(0.2)
            except Exception:
                pass
            return True
        try:
            q.set_flag("unload_models", True)
            q.set_flag("free_memory", True)
        except Exception:
            return True
    return True


def _lora_is_oom_text(text):
    s = str(text or "").lower()
    return any(k in s for k in ("out of memory", "outofmemory", "cuda oom",
                                "not enough memory", "allocation on device"))


_lora_gen = {
    "state": "idle", "done": 0, "total": 0, "current": None,
    "current_name": None, "index": 0, "elapsed": 0, "started": None,
    "finished": None, "last_error": None, "skipped": 0, "cancel": False,
    "unloaded": False, "waiting_for_queue": False, "results": [],
    "params": None,
}
_lora_gen_task = None


def _lora_gen_snapshot():
    out = dict(_lora_gen)
    if out.get("started") and out.get("state") in ("queued", "running"):
        out["elapsed"] = round(time.time() - out["started"], 1)
    out["results"] = list(out.get("results") or [])[-50:]
    return out


async def _lora_wait_queue_idle():
    import execution  # noqa: F401 (ensures ComfyUI modules are loaded)
    PS = PromptServer.instance
    q = PS.prompt_queue
    wait_start = None
    unloaded_wait = False
    while q.get_tasks_remaining() != 0:
        if _lora_gen.get("cancel"):
            _lora_gen["waiting_for_queue"] = False
            return False
        _lora_gen["waiting_for_queue"] = True
        if wait_start is None:
            wait_start = time.time()
        if not unloaded_wait and time.time() - wait_start >= 60:
            asyncio.create_task(_lora_unload_and_wait(3.0))
            unloaded_wait = True
        await asyncio.sleep(1.0)
    _lora_gen["waiting_for_queue"] = False
    return True


async def _lora_submit_and_wait(item, params, ckpt_name, lora_name, w, h):
    import execution
    from server import PromptServer as PSClass
    PS = PSClass.instance
    wf = _lora_build_workflow(item, params, ckpt_name, lora_name, w, h)
    pid = str(uuid.uuid4())
    try:
        PS.node_replace_manager.apply_replacements(wf)
    except Exception:
        pass
    ok, err, outputs, _node_errors = await execution.validate_prompt(pid, wf, None)
    if not ok:
        msg = err if isinstance(err, str) else json.dumps(err, ensure_ascii=False)
        return {"ok": False, "error": msg[:800], "oom": False}
    number = PS.number
    PS.number += 1
    extra_data = {"client_id": "dbtags-lora-preview",
                  "create_time": int(time.time() * 1000)}
    PS.prompt_queue.put((number, pid, wf, extra_data, outputs, {}))
    deadline = time.time() + 900
    while True:
        await asyncio.sleep(0.6)
        if time.time() > deadline:
            return {"ok": False, "error": "timeout waiting for preview", "oom": False}
        hist = PS.prompt_queue.get_history(prompt_id=pid)
        if not hist:
            continue
        entry = hist.get(pid) or {}
        status = entry.get("status") or {}
        if status.get("status_str") == "error":
            text = json.dumps(status.get("messages") or [], ensure_ascii=False)
            return {"ok": False, "error": text[:800], "oom": _lora_is_oom_text(text)}
        imgs = ((entry.get("outputs") or {}).get("8") or {}).get("images") or []
        if not imgs:
            return {"ok": False, "error": "no output image", "oom": False}
        img = imgs[0]
        try:
            import folder_paths
            out_dir = folder_paths.get_output_directory()
        except Exception:
            out_dir = ""
        src = os.path.join(out_dir, img.get("subfolder", ""),
                           img.get("filename", ""))
        if not os.path.isfile(src):
            return {"ok": False, "error": "output file missing: %s" % src,
                    "oom": False}
        return {"ok": True, "src": src}


async def _lora_gen_worker(targets, params, force):
    global _lora_gen_task
    submitted = 0
    consecutive_fail = 0
    abort_error = None
    try:
        import folder_paths  # noqa: F401
        ckpts = set(_lora_checkpoints())
        _lora_gen.update(state="running", done=0, total=len(targets),
                         current=None, current_name=None, index=0,
                         elapsed=0, started=time.time(), finished=None,
                         last_error=None, unloaded=False, waiting_for_queue=False,
                         results=[], params=params)
        w, h = params["width"], params["height"]
        sizes = [(w, h)]
        if w >= h:
            if w * h > 1024 * 768:
                sizes.append((1024, 768))
            if w * h > 896 * 640:
                sizes.append((896, 640))
        else:
            if w * h > 768 * 1024:
                sizes.append((768, 1024))
            if w * h > 640 * 896:
                sizes.append((640, 896))
        uniq_sizes = []
        for sz in sizes:
            if sz not in uniq_sizes:
                uniq_sizes.append(sz)
        sizes = uniq_sizes

        for idx, item in enumerate(targets):
            if _lora_gen.get("cancel"):
                break
            if not force and item.get("preview"):
                _lora_gen["skipped"] += 1
                _lora_gen["results"].append({"file": item["file"], "ok": True,
                                             "skipped": True, "reason": "has_preview"})
                continue
            ckpt_name = params.get("ckpt") or item.get("ckpt") or ""
            if ckpt_name and ckpt_name not in ckpts:
                ckpt_name = ""
            if not ckpt_name:
                _lora_gen["skipped"] += 1
                _lora_gen["results"].append({"file": item["file"], "ok": False,
                                             "skipped": True, "error": "no_ckpt"})
                continue
            lora_name = _lora_workflow_lora_name(item)
            if not lora_name:
                consecutive_fail += 1
                _lora_gen["last_error"] = "%s: lora file not found" % item.get("name")
                _lora_gen["results"].append({"file": item["file"], "ok": False,
                                             "error": "lora file not found"})
                if consecutive_fail >= 3:
                    abort_error = _lora_gen["last_error"]
                    break
                continue
            if not await _lora_wait_queue_idle():
                break
            if _lora_gen.get("cancel"):
                break
            _lora_gen.update(current=item["file"], current_name=item["name"],
                             index=idx + 1)
            success = None
            err = None
            used_size = sizes[0]
            for ai, (sw, sh) in enumerate(sizes):
                res = await _lora_submit_and_wait(item, params, ckpt_name,
                                                  lora_name, sw, sh)
                if res.get("ok"):
                    success = res
                    used_size = (sw, sh)
                    break
                err = res.get("error") or "generation failed"
                if res.get("oom") and ai + 1 < len(sizes):
                    _log("lora preview OOM, retry lower size: %s" % (item["file"],))
                    continue
                break
            submitted += 1
            if success:
                try:
                    dst, where = _lora_store_preview(item, success["src"])
                    consecutive_fail = 0
                    _lora_gen["done"] += 1
                    _lora_gen["results"].append({
                        "file": item["file"], "ok": True, "preview": where,
                        "path": dst, "width": used_size[0],
                        "height": used_size[1]})
                except Exception as e:
                    consecutive_fail += 1
                    _lora_gen["last_error"] = "%s: %s" % (item.get("name"), e)
                    _lora_gen["results"].append({
                        "file": item["file"], "ok": False, "error": str(e)[:300]})
                    if consecutive_fail >= 3:
                        abort_error = _lora_gen["last_error"]
                        break
            else:
                consecutive_fail += 1
                _lora_gen["last_error"] = "%s: %s" % (item.get("name"),
                                                      str(err)[:400])
                _lora_gen["results"].append({
                    "file": item["file"], "ok": False,
                    "error": str(err)[:300]})
                if consecutive_fail >= 3:
                    abort_error = _lora_gen["last_error"]
                    break
            _lora_gen["current"] = None
        final_state = "done"
        if _lora_gen.get("cancel"):
            final_state = "cancelled"
        elif abort_error:
            final_state = "error"
            _lora_gen["last_error"] = abort_error
        unloaded = await _lora_unload_and_wait() if submitted else True
        _lora_gen.update(state=final_state, unloaded=unloaded,
                         finished=time.time(), current=None, current_name=None,
                         waiting_for_queue=False)
        _lora_gen["elapsed"] = round(_lora_gen["finished"] - _lora_gen["started"], 1)
    except Exception as e:
        unloaded = await _lora_unload_and_wait() if submitted else True
        _lora_gen.update(state="error", last_error=str(e)[:500],
                         finished=time.time(), current=None, current_name=None,
                         waiting_for_queue=False, unloaded=unloaded)
        if _lora_gen.get("started"):
            _lora_gen["elapsed"] = round(_lora_gen["finished"] - _lora_gen["started"], 1)
    finally:
        _lora_gen_task = None


@PromptServer.instance.routes.post("/dbtags/lora/gen")
async def start_lora_gen(request):
    global _lora_gen_task
    try:
        data = await request.json()
    except Exception:
        data = None
    if not isinstance(data, dict):
        data = {}
    if _lora_gen.get("state") in ("queued", "running"):
        return web.json_response({"ok": False, "error": "busy",
                                  "job": _lora_gen_snapshot()},
                                 status=409, headers=_NO_STORE)
    payload = _scan_loras()
    items = payload.get("items") or []
    wanted = data.get("items")
    if isinstance(wanted, list) and wanted:
        wset = {str(x) for x in wanted}
        items = [it for it in items
                 if it.get("file") in wset or it.get("id") in wset]
    force = bool(data.get("force"))
    params = _lora_norm_params(data.get("params"))
    opts = _lora_options()
    if params["sampler"] not in opts["samplers"]:
        params["sampler"] = LORA_DEFAULT_PARAMS["sampler"]
    if params["scheduler"] not in opts["schedulers"]:
        params["scheduler"] = LORA_DEFAULT_PARAMS["scheduler"]
    ckpts = set(opts["checkpoints"])
    targets = []
    skipped = 0
    for it in items:
        if not force and it.get("preview"):
            skipped += 1
            continue
        ckpt = params.get("ckpt") or it.get("ckpt") or ""
        if not ckpt or ckpt not in ckpts:
            skipped += 1
            continue
        targets.append(it)
    try:
        limit = int(data.get("limit", 5))
    except (TypeError, ValueError):
        limit = 5
    limit = max(0, min(1000, limit))
    if limit > 0:
        targets = targets[:limit]
    if not targets:
        return web.json_response({"ok": False, "error": "no_targets",
                                  "skipped": skipped},
                                 status=400, headers=_NO_STORE)
    _lora_gen.update(state="queued", done=0, total=len(targets),
                     current=None, current_name=None, index=0, elapsed=0,
                     started=time.time(), finished=None, last_error=None,
                     skipped=skipped, cancel=False, unloaded=False,
                     waiting_for_queue=False, results=[], params=params)
    _lora_gen_task = asyncio.create_task(_lora_gen_worker(targets, params, force))
    return web.json_response({"ok": True, "job": _lora_gen_snapshot()},
                             headers=_NO_STORE)


@PromptServer.instance.routes.post("/dbtags/lora/gen/cancel")
async def cancel_lora_gen(request):
    if _lora_gen.get("state") not in ("queued", "running"):
        return web.json_response({"ok": False, "error": "no active job"},
                                 status=409, headers=_NO_STORE)
    _lora_gen["cancel"] = True
    return web.json_response({"ok": True, "state": "cancelling"},
                             headers=_NO_STORE)


@PromptServer.instance.routes.get("/dbtags/lora/gen")
async def get_lora_gen(request):
    return web.json_response(_lora_gen_snapshot(), headers=_NO_STORE)


def get_ext_dir(subpath=None):
    """Convenience for other modules (mirrors pysssss.get_ext_dir)."""
    dir = os.path.dirname(os.path.abspath(__file__))
    if subpath is not None:
        dir = os.path.join(dir, subpath)
    return os.path.abspath(dir)


# v0.4.8: the frontend js/css have no per-file cache key (ComfyUI serves
# WEB_DIRECTORY statically), so a deployed update could sit behind browser
# heuristics for days. Append one middleware: any request for this plugin's
# /extensions/ComfyUI-Easy-DanWiki/* gets Cache-Control: no-store, while
# everything else (ComfyUI core, other extensions) is untouched.
@web.middleware
async def _ext_no_store_mw(request, handler):
    resp = await handler(request)
    if request.path.startswith("/extensions/ComfyUI-Easy-DanWiki/"):
        resp.headers["Cache-Control"] = "no-store"
    return resp

try:
    PromptServer.instance.app.middlewares.append(_ext_no_store_mw)
except Exception as _e:  # server shape drifts: never break startup over caching
    print("[dbtags] no-store middleware skipped:", _e)


if __name__ == "__main__":
    import sys
    _log("direct run: manifest=%d entries" % len(_load_manifest()))
    print(json.dumps(_load_index_meta(), ensure_ascii=False, indent=2))
    sys.exit(0)
