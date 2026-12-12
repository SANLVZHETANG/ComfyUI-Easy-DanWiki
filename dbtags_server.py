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
import hashlib
import json
import math
import mimetypes
import os
import re
import shutil
import subprocess
import time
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
        else:
            other = small if size == "large" else large
            if other and os.path.isfile(os.path.join(BASE, other)):
                path = other
                downgraded = True

    # 2) exact cache file (manifest may have a path but the file is absent -
    # this is exactly the 1,302/1,280 case on this machine)
    if not path and cache:
        wanted = cache.get("large") if size == "large" else cache.get("small")
        if wanted and os.path.isfile(_cache_abs(wanted) or ""):
            path = wanted
            served_cache = True
        else:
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
            and not re.search(r"[/\\?#&%=@]", tag)
            and "://" not in tag and tag.strip() == tag)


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
                d["entries"] = got.get("entries") or {}
                d["misses"] = got.get("misses") or {}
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
    full = os.path.abspath(os.path.join(BASE, *str(rel).split("/")))
    base = os.path.abspath(BASE)
    return full if full.startswith(base + os.sep) else None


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
            p = _cache_abs((e or {}).get(fld))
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


def _rank_fetch_posts(posts, cat):
    cands = [p for p in posts if _fetch_usable(p)]
    for p in cands:
        p["_fetch_score"] = _fetch_score(p, cat)
    cands.sort(key=_rank_key)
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
                    raise _FetchMiss("forbidden", "HTTP 403 from Danbooru")
                if r.status == 429:
                    raise _FetchMiss("network", "HTTP 429 rate limited")
                if r.status != 200:
                    raise _FetchMiss("network",
                                     "HTTP %s from Danbooru" % r.status)
                posts = await r.json()
            if not isinstance(posts, list):
                posts = []
            chosen, cands = _rank_fetch_posts(posts, cat)
            if chosen or not posts:
                break
        if not chosen:
            raise _FetchMiss("noresults" if not posts else "filtered",
                             "%d posts, %d usable (widened to %s)"
                             % (len(posts), len(cands), limits[-1]))

        p = chosen
        typ, url = _fetch_variant(p)
        u = urllib.parse.urlparse(url)
        if u.scheme != "https" or u.hostname not in ("cdn.donmai.us",
                                                     "danbooru.donmai.us"):
            raise _FetchMiss("filtered", "untrusted image host: %s" % u.hostname)
        md5 = p.get("md5") or hashlib.md5(url.encode()).hexdigest()
        sub = os.path.join(IMG_CACHE_DIR, md5[:2], md5[2:4])
        os.makedirs(sub, exist_ok=True)
        ext = "webp" if ".webp" in url else ("png" if p.get("file_ext") == "png"
                                             else "jpg")
        large_path = os.path.join(sub, md5 + "." + ext)
        small_path = os.path.join(sub, md5 + "_s.jpg")
        if not os.path.isfile(large_path):
            async with sess.get(url, proxy=proxy, timeout=timeout,
                                headers={"User-Agent": IMG_FETCH_UA}) as r:
                if r.status != 200:
                    raise _FetchMiss("network", "image HTTP %s" % r.status)
                clen = int(r.headers.get("Content-Length") or 0)
                if clen > 800 * 1024:
                    raise _FetchMiss("filtered", "image over 800KB")
                buf = bytearray()
                async for chunk in r.content.iter_chunked(1 << 16):
                    buf.extend(chunk)
                    if len(buf) > 800 * 1024:
                        raise _FetchMiss("filtered", "image over 800KB")
    if buf is not None:
        if len(buf) > 800 * 1024:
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
