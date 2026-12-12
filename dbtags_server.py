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
    manifest = _load_manifest()
    entry = manifest.get(tag)
    path = None
    downgraded = False
    if isinstance(entry, dict):
        small = entry.get("small")
        large = entry.get("large")
        # small wins by default (thumbnails are lighter); large passed via
        # size=large when needed.
        size = request.query.get("size", "small")
        path = large if size == "large" else small
        if not path:
            path = small or large
            downgraded = path != (large if size == "large" else small)
        # graceful downgrade/upgrade: when the requested pack is absent but
        # the other exists, serve the other (no image pack should ever look
        # like a broken slot; both packs are optional downloads). A downgraded
        # answer must NEVER be long-cached: the requested pack can appear
        # later, and the URL (&v=DATA_V) does not change - a 24h-cached
        # downgraded image would keep hiding the real large/small image for
        # a full day (v0.5.0 user hit: large mode kept showing smalls).
        if path and not os.path.isfile(os.path.join(BASE, path)):
            other = small if size == "large" else large
            if other and os.path.isfile(os.path.join(BASE, other)):
                path = other
                downgraded = True
    if not path:
        _log("image 404: tag=%s" % tag)
        return web.Response(status=404, text="no image for tag",
                            headers=_NO_STORE)
    full = os.path.abspath(os.path.join(BASE, path))
    if not full.startswith(os.path.abspath(BASE) + os.sep):
        _log("path escape blocked: tag=%s path=%s" % (tag, path))
        return web.Response(status=403, text="blocked")
    if not os.path.isfile(full):
        _log("image 404: tag=%s file missing=%s" % (tag, path))
        return web.Response(status=404, text="file missing",
                            headers=_NO_STORE)
    _log("image 200: tag=%s size=%s %s%s" % (tag, size, path,
                                             " [downgraded]" if downgraded else ""))
    resp = web.FileResponse(full)
    # URL already carries &v=<code version>; FileResponse adds Last-Modified
    # + ETag, so changed files revalidate automatically once the window lapses.
    # Downgraded (pack-missing) answers are no-store - see the comment above.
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
