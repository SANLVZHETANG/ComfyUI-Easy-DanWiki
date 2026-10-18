# -*- coding: utf-8 -*-
"""
Backend routes for the danbooru autocomplete extension.

READ-ONLY on the dataset. Serves:
  GET /dbtags/status   -> json status (index info, manifest info, uptime)
  GET /dbtags/image    -> example image for a tag (whitelisted via manifest)
  GET /dbtags/fonts    -> font file names in the plugin fonts/ dir
  GET /dbtags/font     -> one font file (?name=, extension whitelisted)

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

import json
import os
import time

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
