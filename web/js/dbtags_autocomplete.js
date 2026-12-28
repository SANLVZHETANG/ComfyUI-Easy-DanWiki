import { app } from "../../../scripts/app.js";
import { ComfyWidgets } from "../../../scripts/widgets.js";
import { $el } from "../../../scripts/ui.js";

/*
  Danbooru bilingual autocomplete (P3: core completion).
  ...same doc...
*/

// stylesheet: load dbtags_autocomplete.css (same dir as this file)
/* versioning follows semver: MAJOR = incompatible changes,
MINOR = new features, PATCH = fixes (current scheme set at v0.1.1) */
const VERSION = "v0.6.1";  // display only (status line); tag git with this label
/* Split cache keys: DATA_V rides the category index JSONs + image URLs,
ASSET_V rides the two stylesheet links. Bump DATA_V only when the data/image
store actually changes (rebuild -> users re-fetch ~25MB by design); bump
ASSET_V for any CSS/theming change (only ~66KB). Pure-js fixes need neither
(ComfyUI serves this file itself with ETag/Last-Modified). */
const DATA_V = "v0.4.7e";
const ASSET_V = "a85";
/* v0.5: image-POOL cache generation, decoupled from DATA_V (index).
   Every /dbtags/image URL carries &v=<IMG_V>; bump when the packs
   change (re-cuts, install-fixes, cache pollution) - pack refreshes
   must never re-download the 25MB index. */
const IMG_V = "v0.5.0";
/* v0.6.0: LoRA index generation (never reuse old values) */
const LORA_V = "v1";
const LORAS_URL = "/dbtags/loras";
const LORA_PREVIEW_URL = "/dbtags/lora/preview";
{
	const url = new URL("./dbtags_autocomplete.css", import.meta.url);
	url.search = "?v=" + ASSET_V;
	$el("link", { parent: document.head, rel: "stylesheet", type: "text/css", href: url });
	const themeUrl = new URL("./dbtags_themes.css", import.meta.url);
	themeUrl.search = "?v=" + ASSET_V;
	$el("link", { parent: document.head, rel: "stylesheet", type: "text/css", href: themeUrl });
}

const ID = "dbtags.autocomplete";
const SKIP_WIDGETS = new Set(["ttN xyPlot.x_values", "ttN xyPlot.y_values"]);
// cache-busting: rebuilds of the category index files REQUIRE bumping DATA_V
// (their URLs ride on it), see README 构建/部署命令
const BASE_CAT_KEY = "0_general";           // always-loaded primary library
const INDEX_URL = new URL("./data/0_general.json", import.meta.url).href + "?v=" + DATA_V;
const CATALOG_URL = new URL("./data/catalog.json", import.meta.url).href + "?v=" + DATA_V;
const catUrl = (file) => new URL("./data/" + file, import.meta.url).href + "?v=" + DATA_V;
const GROUPS_URL = new URL("./data/tag_groups.json", import.meta.url).href + "?v=" + DATA_V;
const PYSSSSS_AUTO = "/extensions/comfyui-custom-scripts/js/common/autocomplete.js";
const SEPARATOR = ", ";
const BODY_IDLE_MS = 300; // typing pause before the (expensive) wiki-body scan runs
const DEBUG = new URLSearchParams(location.search).has("dbtags_debug") ||
		localStorage.getItem(ID + ".debug") === "true";

let index = null;
/* ---- multi-category library: one file per category (0_general.json,
   5_meta.json, ...), discovered from catalog.json and concatenated into the
   single working `index` at load time. Every downstream consumer (search,
   jump, HUD, image) keeps operating on one `index.tags` unchanged. ---- */
const _catData = {};              // key -> tags[]
const _catMeta = {};              // key -> {version,built_at,source_total}
let _categories = [];            // catalog.json categories (dynamic discovery)
/* v0.5 image-pack manager: per-category packs live as release assets. small
   packs are direct zip links; large packs ship as 600MB 7z volumes (web
   upload channel has no gh CLI), so their button opens the release page.
   Bump the tag part when re-cutting packs. */
const IMGPACK_RELEASE = "https://github.com/SANLVZHETANG/ComfyUI-Easy-DanWiki/releases/tag/v0.5.1";
const IMGPACK_DIRECT = "https://github.com/SANLVZHETANG/ComfyUI-Easy-DanWiki/releases/download/v0.5.1/";
const _catReadyCbs = [];
function enabledCatKeys() {
	const raw = Config.get("enabledCats", "0_general,5_meta,4_character,6_copyright");
	const keys = new Set([BASE_CAT_KEY]);       // primary library can never be off
	if (raw === "") {
		for (const c of _categories) if (c.default) keys.add(c.key);
	} else {
		for (const k of raw.split(",").map((s) => s.trim()).filter(Boolean)) keys.add(k);
		keys.add(BASE_CAT_KEY);
	}
	return Array.from(keys);
}
function composeIndex() {
	const tags = [];
	for (const k of enabledCatKeys()) {
		const arr = _catData[k];
		if (arr) for (let i = 0; i < arr.length; i++) tags.push(arr[i]);
	}
	const bm = _catMeta[BASE_CAT_KEY] || {};
	index = {
		version: bm.version || 3,
		count: tags.length,
		tags,
		built_at: bm.built_at,
		source_total: bm.source_total,
	};
	TAG_MAP = null; _mc = null; bodyDocs = null;   // rebuild derived views lazily
	_gEpoch++;                                     // invalidate group hit-count cache
}
async function ensureCatLoaded(key) {
	if (_catData[key] || key === BASE_CAT_KEY) return;
	try {
		const r = await fetch(catUrl(key + ".json"));
		if (r.status !== 200) { dlog("C", `category '${key}' file missing`); return; }
		const j = await r.json();
		_catData[key] = j.tags;
		_catMeta[key] = { version: j.version, built_at: j.built_at, count: j.count };
		for (const cb of _catReadyCbs.splice(0)) { try { cb(); } catch { void 0; } }
	} catch (e) {
		console.error("[dbtags] category load failed:", key, e);
	}
}
function toggleCat(key, on) {
	const cur = new Set(enabledCatKeys());
	if (on) cur.add(key); else cur.delete(key);
	cur.add(BASE_CAT_KEY);
	Config.set("enabledCats", Array.from(cur).join(","));
}
const _indexReadyCbs = [];
function onIndexReady(cb) {
	if (index) cb();
	else _indexReadyCbs.push(cb);
}

/* ---- local font files served from the plugin fonts/ dir ----
   listing is cheap; loading is lazy (a bundled CJK font is ~17MB, and the
   default config uses none of them) */
const _fontNames = [];
const _loadedFams = new Set();
const _fontsReadyCbs = [];
function onFontsReady(cb) {
	if (_fontsListed) cb();
	else _fontsReadyCbs.push(cb);
}
let _fontsListed = false;
async function listFonts() {
	if (_fontsListed) return;
	_fontsListed = true;
	try {
		const resp = await fetch("/dbtags/fonts");
		if (resp.ok) {
			for (const n of await resp.json()) _fontNames.push(n);
		}
	} catch {
		void 0;
	}
	dlog("C", `font list: ${_fontNames.join(", ") || "none"}`);
	for (const cb of _fontsReadyCbs.splice(0)) {
		try {
			cb();
		} catch {
			void 0;
		}
	}
}
async function ensureFont(fam) {
	if (!fam || _loadedFams.has(fam)) return _loadedFams.has(fam);
	await listFonts();
	const name = _fontNames.find((n) => n.replace(/\.[a-z0-9]+$/i, "") === fam);
	if (!name) return false;
	try {
		const ff = new FontFace(fam, `url("/dbtags/font?name=${encodeURIComponent(name)}")`);
		await ff.load();
		document.fonts.add(ff);
		_loadedFams.add(fam);
		dlog("C", `font loaded: ${fam}`);
	} catch (e) {
		dlog("C", `font load failed: ${fam}`, e);
	}
	return _loadedFams.has(fam);
}
async function loadFonts() {
	await listFonts();
	// preload ONLY the selected family; others load when picked in the styler
	const sel = Config.get("fontFamily", "").replace(/"/g, "");
	if (sel) await ensureFont(sel);
}
let TAG_MAP = null;

function getTagMap() {
	if (!TAG_MAP) {
		TAG_MAP = new Map(index.tags.map((t) => [t.name, t]));
	}
	return TAG_MAP;
}

function normName(s) {
	// normalize a [[target]] from wiki text to the canonical tag name
	return s.toLowerCase().replace(/\s+/g, "_");
}

/* ---- tag groups (P19): the 91 live Danbooru tag_group pages ----
   data/tag_groups.json carries ONLY structure (sections + member order +
   per-bullet note). Member zh names, post counts and example-image flags
   resolve at runtime from the composed tag index, so category toggles and
   index rebuilds keep the group browser in sync for free. */
let _groups = null;
let _groupsLoading = null;
const _groupMap = new Map();     // shortname -> group
const _memberGroups = new Map(); // normName -> [[shortname, sectionTitle], ...]
const _groupsReadyCbs = [];
const _gHit = new Map();         // shortname -> { e: epoch, n: indexed count }
let _gEpoch = 0;

function groupsOn() {
	return Config.get("groups", "true") !== "false";
}
function groupsLoaded() {
	return !!_groups;
}
function onGroupsReady(cb) {
	if (_groups) cb();
	else _groupsReadyCbs.push(cb);
}
function getGroup(short) {
	return _groupMap.get(short) || null;
}
function groupTotal(g) {
	let t = 0;
	for (const s of g.s) t += s[3].length;
	return t;
}
function groupHit(g) {
	const c = _gHit.get(g.n);
	if (c && c.e === _gEpoch) return c.n;
	const map = getTagMap();
	let n = 0;
	for (const s of g.s) for (const m of s[3]) if (map.has(normName(m[0]))) n++;
	_gHit.set(g.n, { e: _gEpoch, n });
	return n;
}
function memberGroupsOf(name) {
	return _memberGroups.get(normName(name)) || null;
}
/* zh label for a member tile: zhtag -> first zh alias -> "" */
function zhLabelOf(name) {
	const t = index ? getTagMap().get(normName(name)) : null;
	if (!t) return "";
	return t.zhtag || listField(t.aliases_zh)[0] || listField(t.zh)[0] || "";
}
async function loadGroups() {
	if (_groupsLoading) return _groupsLoading;
	_groupsLoading = (async () => {
		try {
			const r = await fetch(GROUPS_URL);
			if (r.status !== 200) throw new Error(r.status + " " + r.statusText);
			const data = await r.json();
			_groups = Array.isArray(data.groups) ? data.groups : [];
			_groupMap.clear();
			_memberGroups.clear();
			for (const g of _groups) {
				_groupMap.set(g.n, g);
				for (const s of g.s) for (const m of s[3]) {
					const k = normName(m[0]);
					let arr = _memberGroups.get(k);
					if (!arr) { arr = []; _memberGroups.set(k, arr); }
					arr.push([g.n, s[0]]);
				}
			}
			dlog("C", `tag groups loaded: ${_groups.length} groups`);
		} catch (e) {
			console.error("[dbtags] 标签组数据加载失败（组功能不可用，其余不受影响）:", e);
			_groups = [];
		}
		if (_hud && _hud.refreshGroups) _hud.refreshGroups();  // restore grp: tab now that data landed
		for (const cb of _groupsReadyCbs.splice(0)) { try { cb(); } catch { void 0; } }
	})();
	return _groupsLoading;
}

/* ---- config / theme (P6) ---- */
const Config = {
	get(k, dflt) {
		const v = localStorage.getItem(ID + "." + k);
		return v === null ? dflt : v;
	},
	set(k, v) {
		localStorage.setItem(ID + "." + k, String(v));
	},
	getNum(k, dflt) {
		const v = parseInt(Config.get(k, ""), 10);
		return Number.isFinite(v) && v >= 0 ? v : dflt;
	},
};
/* Config.getNum is integer-only by design (legacy); LoRA strength/CFG need decimals */
function cfgFloat(k, dflt) {
	const v = parseFloat(Config.get(k, ""));
	return Number.isFinite(v) ? v : dflt;
}

/* v0.6.0: LoRA strength wheel steps (settable in 设置和外观 -> LoRA 资产库) */
function loraWheelStepsCfg() {
	const step = cfgFloat("loraWheelStep", 0.03);
	const fast = cfgFloat("loraWheelFastStep", 0.5);
	return {
		step: Math.max(0.001, Math.min(1, step)),
		fast: Math.max(0.001, Math.min(2, fast)),
	};
}

/* v0.6.1: LoRA weight roll range (0-2, two decimals, auto-sorted low <= high) */
function loraRollRangeCfg() {
	const norm = (v, dflt) => {
		const n = cfgFloat(v, dflt);
		return Math.round(Math.max(0, Math.min(2, n)) * 100) / 100;
	};
	let lo = norm("loraRollMin", 0.3);
	let hi = norm("loraRollMax", 1.2);
	if (lo > hi) { const t = lo; lo = hi; hi = t; }
	return { min: lo, max: hi };
}
function loraRandomStrength(min, max) {
	const lo = Math.min(min, max);
	const hi = Math.max(min, max);
	return Math.round(Math.max(lo, Math.min(hi, lo + Math.random() * (hi - lo))) * 100) / 100;
}
/* v0.6.1: slot locks for the weight roll (normalized LoRA file keys; locked slots keep their weight) */
function loraRollLockList() {
	try {
		const arr = JSON.parse(Config.get("loraRollLocks", "[]") || "[]");
		const out = [];
		if (Array.isArray(arr)) {
			for (const raw of arr) {
				const k = normLoraPath(raw);
				if (k && !out.includes(k)) out.push(k);
			}
		}
		return out;
	} catch (e) {
		return [];
	}
}
function loraRollLockSave(list) {
	const out = [];
	for (const raw of (list || [])) {
		const k = normLoraPath(raw);
		if (k && !out.includes(k)) out.push(k);
	}
	try { Config.set("loraRollLocks", JSON.stringify(out)); } catch (e) { void 0; }
}
/* v0.6.1: LoRA combination presets (named slot sets + optional preview image) */
function loraPresetList() {
	let arr = [];
	try {
		const raw = JSON.parse(Config.get("loraPresets", "[]") || "[]");
		if (Array.isArray(raw)) arr = raw;
	} catch (e) { arr = []; }
	const out = [];
	const seen = new Set();
	for (const p of arr) {
		if (!p || typeof p !== "object") continue;
		const name = String(p.name || "").trim().slice(0, 60);
		if (!name || !Array.isArray(p.items)) continue;
		const items = [];
		for (const it of p.items.slice(0, 16)) {
			if (!it || typeof it !== "object") continue;
			const file = String(it.file || "").trim();
			if (!file) continue;
			const s = Number(it.strength);
			items.push({
				file,
				strength: Math.round(Math.max(0, Math.min(2, Number.isFinite(s) ? s : 0.8)) * 100) / 100,
			});
		}
		if (!items.length) continue;
		let preview = null;
		const pv = p.preview;
		if (pv && typeof pv === "object") {
			if (pv.kind === "lora" && pv.file) preview = { kind: "lora", file: String(pv.file) };
			else if (pv.kind === "data" && typeof pv.data === "string" && pv.data.startsWith("data:image/")) {
				preview = { kind: "data", data: pv.data };
				// optional hi-res companion for hover previews (kept small so old presets stay untouched)
				if (typeof pv.big === "string" && pv.big.startsWith("data:image/") && pv.big.length <= 2400000) {
					preview.big = pv.big;
				}
				if (typeof pv.tempName === "string" && pv.tempName
					&& pv.tempName === pv.tempName.split(/[\\/]/).pop()
					&& !/[\x00-\x1f]/.test(pv.tempName)) {
					preview.tempName = pv.tempName;
					if (pv.tempMtime != null) preview.tempMtime = String(pv.tempMtime).replace(/[^0-9]/g, "").slice(0, 24);
				}
			}
		}
		let id = String(p.id || "");
		if (!id || seen.has(id)) id = "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
		seen.add(id);
		const now = Date.now();
		out.push({
			id, name, items, preview,
			createdAt: Number(p.createdAt) || now,
			updatedAt: Number(p.updatedAt) || Number(p.createdAt) || now,
		});
	}
	return out;
}
function loraPresetSave(list) {
	try {
		Config.set("loraPresets", JSON.stringify(list || []));
		return true;
	} catch (e) {
		return false;
	}
}

/* HUD keeps its own translucency; unset ("" ) => follow the global 不透明度 */
function hudOpacityVal() {
	const raw = Config.get("hudOpacity", "");
	const glob = Math.min(100, Math.max(25, Config.getNum("opacity", 100)));
	if (raw === "") return glob;
	return Math.min(100, Math.max(25, parseInt(raw, 10) || glob));
}

// HUD-only font size; "" = follow the global font size (mirrors hudOpacityVal)
function hudFontVal() {
	const raw = Config.get("hudFont", 14);
	const glob = Math.min(28, Math.max(9, Config.getNum("font", 14)));
	if (raw === "") return glob;
	return Math.min(28, Math.max(9, parseInt(raw, 10) || glob));
}

/* ---- custom theme (color picker vars, stored as hex JSON in customVars) ---- */
const CUSTOM_DEFAULT = {
	bg: "#f8e7ee",
	bg2: "#fdf0f5",
	border: "#e38fba",
	text: "#53263e",
	sub: "#8b4e6d",
	summary: "#8b4e6d",
	highlight: "#ec62a1",
	count: "#c34e81",
	fuzzy: "#d77160",
};
const CUSTOM_INLINE_VARS = [
	"--dbtags-ac-bg", "--dbtags-ac-bg-rgb", "--dbtags-ac-bg2", "--dbtags-ac-bg2-rgb",
	"--dbtags-ac-border", "--dbtags-ac-text", "--dbtags-ac-sub", "--dbtags-ac-zh",
	"--dbtags-ac-summary",
	"--dbtags-ac-highlight", "--dbtags-ac-selected", "--dbtags-ac-count",
	"--dbtags-ac-fuzzy", "--dbtags-ac-fuzzy-bg",
];

function isLightHex(hex) {
	const rgb = hexRgb(hex);
	if (!rgb) return false;
	const [r, g, b] = rgb.split(",").map((x) => parseInt(x, 10));
	return 0.299 * r + 0.587 * g + 0.114 * b > 150;
}

function hexRgb(hex) {
	const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
	if (!m) return null;
	const n = parseInt(m[1], 16);
	return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

function getCustomColors() {
	if (getCustomColors.cache) return getCustomColors.cache;
	let c = null;
	try {
		c = JSON.parse(Config.get("customVars", ""));
	} catch {
		c = null;
	}
	if (!c || typeof c !== "object") c = { ...CUSTOM_DEFAULT };
	getCustomColors.cache = { ...CUSTOM_DEFAULT, ...c };
	return getCustomColors.cache;
}

function saveCustomColors(c) {
	getCustomColors.cache = { ...CUSTOM_DEFAULT, ...c };
	Config.set("customVars", JSON.stringify(getCustomColors.cache));
	applyConfig();
	refreshAllInstances();
}

/* user-imported/saved theme presets: [{ id, name, colors:{...} }] */
function getUserThemes() {
	let list = [];
	try {
		list = JSON.parse(Config.get("userThemes", ""));
	} catch {
		list = [];
	}
	return Array.isArray(list) ? list : [];
}

function saveUserThemes(list) {
	Config.set("userThemes", JSON.stringify(list));
}

const REMOVED_THEMES = { "amber-mono": "amber-close", "amber-pick": "amber-close", "pink2": "pink", "terminal-green": "dark", "soft-candy": "pink", "glass": "light", "cyberpunk": "modern-dark", "material-you": "modern" };

function findUserTheme(id) {
	return getUserThemes().find((p) => p && p.id === id) || null;
}

// bumped on every applyConfig(); lets the HUD detect a theme/color swap and
// re-capture its native background instead of trusting a stale inline override
let _themeEpoch = 0;
/* Factory-default seed. The call sites all read Config.get(key, literal), so a
fresh install / a "恢复默认" (which clears localStorage) would otherwise fall back
to those scattered literals. Writing SETTING_DEFS into any never-set key once makes
SETTING_DEFS the single authoritative shipped-default table (and keeps it
forward-compatible: a newly added key gets its default on first run after upgrade). */
function seedDefaults() {
	for (const k of Object.keys(SETTING_DEFS)) {
		if (localStorage.getItem(ID + "." + k) === null) {
			localStorage.setItem(ID + "." + k, String(SETTING_DEFS[k]));
		}
	}
}
function applyConfig() {
	seedDefaults();
	_langZh = Config.get("lang", "zh") === "zh";	_insNoUnder = Config.get("insNoUnder", "true") !== "false";
	_showNoUnder = Config.get("showNoUnder", "false") === "true";
	_escParens = Config.get("escParens", "true") !== "false";
	_hudOn = Config.get("hudMode", "false") === "true";
	const root = document.documentElement;
	const storedTheme = Config.get("theme", "dark");
	const theme = REMOVED_THEMES[storedTheme] || storedTheme;
	const isUserTheme = typeof theme === "string" && theme.startsWith("up");
	root.classList.toggle("dbtags-theme-dark", theme === "dark");
	root.classList.toggle("dbtags-theme-light", theme === "light");
	root.classList.toggle("dbtags-theme-pink", theme === "pink");
	root.classList.toggle("dbtags-theme-mint", theme === "mint");
	root.classList.toggle("dbtags-theme-amber-close", theme === "amber-close");
	root.classList.toggle("dbtags-theme-retro-apple", theme === "retro-apple");
	root.classList.toggle("dbtags-theme-winxp", theme === "winxp");
	root.classList.toggle("dbtags-theme-winxp-olive", theme === "winxp-olive");
	root.classList.toggle("dbtags-theme-winxp-silver", theme === "winxp-silver");
	root.classList.toggle("dbtags-theme-winxp-classic", theme === "winxp-classic");
	root.classList.toggle("dbtags-theme-modern", theme === "modern");
	root.classList.toggle("dbtags-theme-modern-dark", theme === "modern-dark");
	root.classList.toggle("dbtags-theme-eye-care", theme === "eye-care");
	root.classList.toggle("dbtags-theme-eye-care-dark", theme === "eye-care-dark");
	root.classList.toggle("dbtags-theme-nord", theme === "nord");
	root.classList.toggle("dbtags-theme-solarized", theme === "solarized");
	root.classList.toggle("dbtags-theme-custom", theme === "custom" || isUserTheme);
	root.classList.toggle("dbtags-width-fixed", Config.get("widthMode", "fit") === "fixed");
	// inline custom vars beat any theme class block; wipe first so built-ins stay clean
	for (const v of CUSTOM_INLINE_VARS) root.style.removeProperty(v);
	const applyColors = (c) => {
		const set = (v, val) => val && root.style.setProperty(v, val);
		set("--dbtags-ac-bg", c.bg);
		set("--dbtags-ac-bg-rgb", hexRgb(c.bg));
		set("--dbtags-ac-bg2", c.bg2);
		set("--dbtags-ac-bg2-rgb", hexRgb(c.bg2));
		set("--dbtags-ac-border", c.border);
		set("--dbtags-ac-text", c.text);
		set("--dbtags-ac-sub", c.sub);
		set("--dbtags-ac-zh", c.sub);
		set("--dbtags-ac-summary", c.summary);
		set("--dbtags-ac-highlight", c.highlight);
		set("--dbtags-ac-selected", hexRgb(c.highlight) ? `rgba(${hexRgb(c.highlight)}, 0.18)` : null);
		set("--dbtags-ac-count", c.count);
		set("--dbtags-ac-fuzzy", c.fuzzy);
		set("--dbtags-ac-fuzzy-bg", hexRgb(c.fuzzy) ? `rgba(${hexRgb(c.fuzzy)}, 0.14)` : null);
	};
	if (theme === "custom") {
		applyColors(getCustomColors());
	} else if (isUserTheme) {
		const preset = findUserTheme(theme);
		if (preset && preset.colors) applyColors({ ...CUSTOM_DEFAULT, ...preset.colors });
	}
	const w = Config.getNum("width", 422);
	const f = Config.getNum("font", 14);
	const op = Math.min(100, Math.max(25, Config.getNum("opacity", 100)));
	root.style.setProperty("--dbtags-ac-width", w + "px");
	root.style.setProperty("--dbtags-ac-font", f + "px");
	root.style.setProperty("--dbtags-ac-alpha", String(op / 100));
	// backdrop-filter costs real compositing even under a fully opaque panel:
	// auto-disable at 100% opacity, plus a manual kill-switch at any opacity
	root.classList.toggle("dbtags-noblur", op >= 100 || Config.get("blur", "true") === "false");
	++_themeEpoch;
	root.style.setProperty("--dbtags-ac-row-height", Config.getNum("rowH", 30) + "px");
	root.classList.toggle("dbtags-ac-onlight", isLightHex(
		getComputedStyle(root).getPropertyValue("--dbtags-ac-bg"),
	));
	syncPerfFromConfig();
	hudSync();
	try { syncLoraDock(); } catch (e) { console.error("[dbtags] lora dock sync failed:", e); }
	const fam = Config.get("fontFamily", "").replace(/"/g, "");
	root.style.setProperty("--dbtags-ac-family", fam ? `"${fam}", sans-serif` : "sans-serif");
}

function dlog(phase, ...args) {
	if (!DEBUG && localStorage.getItem(ID + ".debug") !== "true") return;
	console.log(`[dbtags][${phase}]`, ...args);
}

/* ---- global error capture (P7): tag our errors with context ---- */
function errBar(msg) {
	const bar = $el("div.dbtags-errbar", { textContent: "[dbtags] " + msg });
	document.body.appendChild(bar);
	setTimeout(() => bar.remove(), 6000);
}

window.addEventListener("error", (e) => {
	if (!String(e.message).includes("dbtags")) return;
	console.error(`[dbtags][E] uncaught:`, e.message);
	if (DEBUG) errBar(e.message);
});
window.addEventListener("unhandledrejection", (e) => {
	const msg = String(e.reason?.message ?? e.reason);
	if (!msg.includes("dbtags")) return;
	console.error(`[dbtags][E] unhandledrejection:`, e.reason);
	if (DEBUG) errBar(msg);
});

function hasCJK(s) {
	return /[\u4e00-\u9fff]/.test(s);
}

function listField(value) {
	return Array.isArray(value) ? value : [];
}

// cached by applyConfig(): every lang write funnels through #set()/import,
// which always re-apply config, so the cache can never go stale. hot-path
// readers (wikiText/buildItemRow) called this 100+ times per rendered list.
let _langZh = true;
function langIsZh() {
	return _langZh;
}

/* text shaping prefs (cached with lang below: every #set/import/reset runs
applyConfig, so these can never go stale) */
let _insNoUnder = false;
let _showNoUnder = false;
let _escParens = true;
let _hudOn = false;

/* name as shown in lists/panels; underscore->space keeps 1:1 char
positions, so highlight offsets computed on either form stay valid */
function dispName(name) {
	return _showNoUnder ? name.replace(/_/g, " ") : name;
}
/* the exact text written into the input box */
function insertable(name) {
	let s = _escParens ? name.replace(/[()]/g, (c) => "\\" + c) : name;
	if (_insNoUnder) s = s.replace(/_/g, " ");
	return s;
}

function aliasTableOn() {
	return Config.get("aliasTable", "true") !== "false";
}

function wikiText(tag) {
	if (langIsZh() && typeof tag.wiki_zh === "string" && tag.wiki_zh) return tag.wiki_zh;
	return tag.summary || "";
}

/* zh display name of a link target (English tag), "" when unknown */
function zhNameOf(target) {
	if (!index) return "";
	const t = getTagMap().get(normName(target));
	return (t && typeof t.zhtag === "string") ? t.zhtag : "";
}

/* label for a wiki link chip: zh mode -> {main: 中文, en: english},
   en mode (or no zh available) -> {main: label, en: ""} */
function linkLabel(target, disp) {
	const plain = (disp && disp.trim()) || target;
	if (!langIsZh()) return { main: plain, en: "" };
	const cn = (disp && hasCJK(disp)) ? disp.trim() : zhNameOf(target);
	if (!cn) return { main: plain, en: "" };
	return { main: cn, en: target };
}

/* character-category flag for wiki chips (v0.4.6): merged TAG_MAP lookup, so
   a cat=4 target linked from any page goes orange; unknown targets don't */
function isCharTag(target) {
	const t = index ? getTagMap().get(normName(target)) : null;
	return !!(t && t.cat === 4);
}

/* ---- pinyin (build-time py field, positionally parallel to zhSources) ---- */
function pyMode() {
	return Config.get("pyMode", "zh-first");
}

/* the Chinese strings behind tag.py, in the exact order build_index.py used */
function zhSources(tag) {
	return [tag.zhtag, ...listField(tag.aliases_zh), ...listField(tag.zh)]
		.filter(Boolean);
}

function isSubsequence(term, str) {
	// every char of `term` appears in `str` in order (loose chinese match)
	let i = 0;
	for (const c of str) {
		if (term[i] === c) i++;
		if (i === term.length) return true;
	}
	return false;
}

function fmtCount(n) {
	if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M";
	if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + "K";
	return String(n);
}

const TYPE_RANK = { name: 0, alias: 1, zhtag: 2, aliases_zh: 3, zh: 4, fuzzy: 5 };

/* pinyin sits between name and alias (拼音结果靠前) or below everything
   (英文结果靠前); everything else keeps the static table */
function typeRank(mt) {
	if (mt === "py") return pyMode() === "zh-first" ? 0.5 : 6;
	return mt in TYPE_RANK ? TYPE_RANK[mt] : 7;
}

/* ---- candidate list limits (P10) ---- */
function applyLimit(results, term) {
	if (Config.get("mode", "limit") === "all") {
		// show everything (safety cap 500), report the true total
		return { list: results.slice(0, 500), total: results.length };
	}
	// limit mode: heat filter (minPost, 0 = off) AND count cap, both always active.
	// backfill (v0.4.7c): skeleton tags (pc<500, e.g. nelson_mandela pc=3) live only
	// via EXACT match -> must pass the heat gate or they stay unfound.
	// fix5: exact zh names too (zhtag/aliases_zh/zh), both 输入「黄苹果」and EN name
	const exact = (term || "").trim().toLowerCase().replace(/\s+/g, "_");
	const minPc = Config.getNum("minPost", 50);
	const isExactHit = (r) => {
		if (!exact) return false;
		if (r.tag.name === exact) return true;
		const zhPool = [r.tag.zhtag].concat(
			Array.isArray(r.tag.aliases_zh) ? r.tag.aliases_zh : [],
			Array.isArray(r.tag.zh) ? r.tag.zh : []);
		return zhPool.includes(exact);
	};
	const filtered = minPc > 0
		? results.filter((r) => r.tag.post_count >= minPc || isExactHit(r))
		: results;
	const cap = Config.getNum("maxCount", 114);
	return { list: filtered.slice(0, cap), total: filtered.length, dropped: results.length - filtered.length, minPc };
}

/* ---- wiki-body content search（正文子串匹配） ---- */
let bodyDocs = null; // lowercased "summary + wiki_zh" per tag (lang-independent)

function buildBodyDocs() {
	bodyDocs = index.tags.map((t) =>
		((t.summary || "") + "\n" + (t.wiki_zh || "")).replace(/\s+/g, " ").toLowerCase());
}

function bodySearch(term) {
	const q = term.trim().replace(/\s+/g, " ").toLowerCase();
	if (!q) return [];
	if (!bodyDocs) buildBodyDocs();
	if (q.length < (hasCJK(q) ? 2 : 3)) return [];
	const hits = [];
	for (let i = 0; i < bodyDocs.length; i++) {
		if (bodyDocs[i].includes(q)) {
			hits.push({ tag: index.tags[i], score: 1, snippet: null, matchType: "fuzzy" });
		}
	}
	hits.sort((a, b) => b.tag.post_count - a.tag.post_count);
	if (hits.length > 20) hits.length = 20;
	for (const h of hits) h.snippet = makeSnippet(wikiText(h.tag), [q]);
	return hits;
}

function makeSnippet(summary, toks) {
	const lower = summary.toLowerCase();
	for (const tok of toks) {
		const i = lower.indexOf(tok);
		if (i < 0) continue;
		const start = Math.max(0, i - 25);
		const end = Math.min(summary.length, i + tok.length + 25);
		return {
			text: ((start > 0 ? "…" : "") + summary.slice(start, end) + (end < summary.length ? "…" : "")).replace(/\[\[|\]\]/g, ""),
			hiStart: i - start + (start > 0 ? 1 : 0),
			hiEnd: i - start + tok.length + (start > 0 ? 1 : 0),
		};
	}
	return null;
}

/* ---- v0.5.1 miss rescue chain --------------------------------
   Four fallback passes, tried only when the field search AND the
   exact-phrase body scan both came up empty. Everything here derives
   matching forms from data already in the index at runtime - no new
   data files, nothing written back to the index, results are labelled
   as low-confidence zones in the list. Ordered by confidence:
   compat/link (folded forms, wiki-link labels) > typo (one edit away)
   > gram (body 2-gram proximity). The exact-phrase body hits (fuzzy)
   are phase 2 and keep their own zone. -------------------------------- */
const RESCUE_IDLE_MS = 150;  // extra typing pause before the heavier passes

/* zone label per rescue matchType - also the is-rescue test everywhere */
const RESCUE_TYPES = { compat: "相关叫法", link: "相关叫法", typo: "相似写法", fuzzy: "正文提及", gram: "正文片段相似" };
const RESCUE_ORDER = { compat: 0, link: 0, typo: 1, fuzzy: 2, gram: 3 };

/* comparison form: fold full/half width, separators and CJK punctuation.
   Compare-time only - never displayed, never stored back to the index. */
function normCmp(s) {
	return s.normalize("NFKC").toLowerCase().replace(
		/[\s_\-.、,，。;；:：!！?？·・~～'’"“”()（）\[\]【】\-–—―]+/g, "");
}

/* normalized field cache (built lazily on first rescue pass) - normCmp of
   the same fields searchTags scans, so folded variants can still hit */
let _mcn = null;
function buildNormCache() {
	if (!_mc) buildMatchCache();
	_mcn = index.tags.map((t, i) => {
		const c = _mc[i];
		return {
			ln: normCmp(c.ln),
			al: c.alLow.map((a) => (a === null ? null : normCmp(a))),
			zh: zhSources(t).map(normCmp),
			zhRaw: zhSources(t),
		};
	});
}

/* pass A: compatibility match - same fields as phase 1, folded forms */
function compatScan(qRaw) {
	const q = normCmp(qRaw.trim());
	if (q.length < 2) return [];
	if (!_mcn) buildNormCache();
	const out = [];
	for (let i = 0; i < index.tags.length; i++) {
		const c = _mcn[i];
		let mtText = null;
		if (c.ln.includes(q)) {
			mtText = index.tags[i].name;
		} else {
			for (let j = 0; j < c.al.length; j++) {
				if (c.al[j] !== null && c.al[j].includes(q)) { mtText = _mc[i].alRaw[j]; break; }
			}
		}
		if (!mtText) {
			for (let j = 0; j < c.zh.length; j++) {
				if (c.zh[j].includes(q)) { mtText = c.zhRaw[j]; break; }
			}
		}
		if (mtText) out.push({ tag: index.tags[i], matchType: "compat", matchText: mtText, score: 1 });
	}
	out.sort((a, b) => b.tag.post_count - a.tag.post_count);
	if (out.length > 20) out.length = 20;
	return out;
}

/* pass B: wiki-link label aliases - CJK display labels of [[target|label]]
   links in stored zh wiki bodies map straight to the linked tag. Built
   lazily once; targets must exist in the index so plain prose never leaks. */
let _linkAlias = null;
function buildLinkAlias() {
	_linkAlias = new Map();
	const re = /\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g;
	for (const t of index.tags) {
		const body = t.wiki_zh || "";
		if (!body) continue;
		for (const m of body.matchAll(re)) {
			const label = (m[2] !== undefined ? m[2] : m[1]).trim();
			if (!label || label.length < 2 || !hasCJK(label)) continue;
			const tn = getTagMap().get(normName(m[1]));
			if (!tn) continue;
			const key = normCmp(label);
			if (!key) continue;
			let set = _linkAlias.get(key);
			if (!set) { set = new Set(); _linkAlias.set(key, set); }
			set.add(tn.name);
		}
	}
}

function linkScan(qRaw) {
	const q = normCmp(qRaw.trim());
	if (q.length < 2) return [];
	if (!_linkAlias) buildLinkAlias();
	const names = _linkAlias.get(q);
	if (!names) return [];
	const out = [];
	for (const n of names) {
		const t = getTagMap().get(n);
		if (t) out.push({ tag: t, matchType: "link", matchText: qRaw.trim(), score: 1 });
	}
	out.sort((a, b) => b.tag.post_count - a.tag.post_count);
	return out;
}

/* pass C helper: exactly one typo away - one substitution, one adjacent
   transposition, or one char of length difference (insert/delete). Equal
   strings are NOT a typo. */
function editDist1(a, b) {
	const la = a.length, lb = b.length;
	if (Math.abs(la - lb) > 1) return false;
	if (la === lb) {
		let diff = -1;
		for (let i = 0; i < la; i++) {
			if (a[i] !== b[i]) {
				if (diff >= 0) {
					return diff === i - 1 && a[diff] === b[i] && a[i] === b[diff];
				}
				diff = i;
			}
		}
		return diff >= 0;
	}
	const s = la < lb ? a : b, l = la < lb ? b : a;
	let skipped = false;
	let i = 0, j = 0;
	while (i < s.length) {
		if (s[i] === l[j]) { i++; j++; continue; }
		if (skipped) return false;
		skipped = true;
		j++;
	}
	return true;
}

/* pass C: one-typo match over every field. Gated on length >= 3 so short
   queries can't spray half the catalogue. */
function typoScan(qRaw) {
	const q = normCmp(qRaw.trim());
	if (q.length < 3) return [];
	if (!_mcn) buildNormCache();
	const out = [];
	for (let i = 0; i < index.tags.length; i++) {
		const c = _mcn[i];
		let mtText = null;
		if (editDist1(q, c.ln)) {
			mtText = index.tags[i].name;
		} else {
			for (let j = 0; j < c.al.length; j++) {
				if (c.al[j] !== null && editDist1(q, c.al[j])) { mtText = _mc[i].alRaw[j]; break; }
			}
		}
		if (!mtText) {
			for (let j = 0; j < c.zh.length; j++) {
				if (c.zh[j] && editDist1(q, c.zh[j])) { mtText = c.zhRaw[j]; break; }
			}
		}
		if (mtText) out.push({ tag: index.tags[i], matchType: "typo", matchText: mtText, score: 1 });
	}
	out.sort((a, b) => b.tag.post_count - a.tag.post_count);
	if (out.length > 20) out.length = 20;
	return out;
}

/* pass D: body 2-gram proximity. The exact-phrase scan needs the query
   contiguous in the body; CJK writes particles between content words
   (蓝色的大眼睛 vs 蓝色眼睛), so score docs by how many adjacent 2-grams
   of the query appear and whether they land close together. Grams that
   contain a particle char count half - they cross word boundaries. */
const GRAM_PARTICLES = "的了是和与在呢吧吗啊嘛哦呀也都就还又再才只有没不把被从到对让";
function gramScan(qRaw) {
	const q = qRaw.trim().replace(/\s+/g, "");
	if (!hasCJK(q) || q.length < 3) return [];
	if (!bodyDocs) buildBodyDocs();
	const grams = [];
	for (let i = 0; i + 1 < q.length; i++) grams.push(q.slice(i, i + 2));
	const need = Math.max(2, Math.ceil(grams.length * 0.5));
	const out = [];
	for (let i = 0; i < bodyDocs.length; i++) {
		const doc = bodyDocs[i];
		let w = 0, first = -1, last = -1;
		for (const g of grams) {
			const at = doc.indexOf(g);
			if (at < 0) continue;
			w += (GRAM_PARTICLES.includes(g[0]) || GRAM_PARTICLES.includes(g[1])) ? 0.5 : 1;
			if (first < 0) first = at;
			last = at;
		}
		if (w < need) continue;
		const compact = last - first <= q.length + 4 ? 1 : 0.7;
		out.push({ tag: index.tags[i], matchType: "gram", score: w * compact });
	}
	out.sort((a, b) => b.score - a.score || b.tag.post_count - a.tag.post_count);
	if (out.length > 12) out.length = 12;
	for (const h of out) h.snippet = makeSnippet(wikiText(h.tag), grams);
	return out;
}

/* dedupe by tag keeping the first (higher-confidence) occurrence */
function dedupeRescue(out) {
	const seen = new Set();
	const res = [];
	for (const r of out) {
		if (seen.has(r.tag.name)) continue;
		seen.add(r.tag.name);
		res.push(r);
	}
	return res;
}

/* the chain: compat + link first; typo only if that found nothing; gram
   only if typo found nothing either (confidence decreases down the chain) */
function rescueScan(term) {
	const a = dedupeRescue(compatScan(term).concat(linkScan(term)));
	if (a.length) return a;
	const t = typoScan(term);
	if (t.length) return t;
	return gramScan(term);
}

/* ---- perf sampling (fully switchable; zero extra work while off) ---- */
const PERF_MAX = 300;
let PERF_ON = false;
let _lastSeg = null;
const _perfListeners = [];
function pr1(x) { return Math.round(x * 10) / 10; }
function perfNow() { return PERF_ON ? performance.now() : 0; }
function syncPerfFromConfig() {
	const on = Config.get("perf", "off") === "on";
	if (on === PERF_ON) return;
	PERF_ON = on;
	if (!on) { Perf.samples = []; _lastSeg = null; }
	for (const cb of _perfListeners.slice()) {
		try {
			cb();
		} catch {
			void 0;
		}
	}
}
const Perf = {
	samples: [],
	indexMs: 0,
	benchTerms: [
		"1girl",
		"cat girl",
		"long hair",
		"blue_eyes_undies_",
		"seka",
		"hatsune miku project diva 2",
	],
	on(cb) { _perfListeners.push(cb); },
	emit() {
		for (const cb of _perfListeners.slice()) {
			try {
				cb();
			} catch {
				void 0;
			}
		}
	},
	push(sample) {
		if (!PERF_ON) return;
		Perf.samples.push(sample);
		if (Perf.samples.length > PERF_MAX) Perf.samples.shift();
		Perf.emit();
	},
	stats(n = 50) {
		const arr = Perf.samples.slice(-n).map((x) => x.ms).sort((x, y) => x - y);
		if (!arr.length) return null;
		const q = (pp) => arr[Math.min(arr.length - 1, Math.floor(pp * arr.length))];
		return {
			n: arr.length,
			avg: arr.reduce((x, y) => x + y, 0) / arr.length,
			p50: q(0.5),
			p95: q(0.95),
			max: arr[arr.length - 1],
		};
	},
	segAvg(n = 50) {
		const ss = Perf.samples.slice(-n);
		if (!ss.length) return null;
		const out = {};
		for (const k of ["scan", "sort", "fuzzyBody"]) {
			const vals = ss.map((x) => x.seg?.[k]).filter((x) => typeof x === "number");
			out[k] = vals.length ? vals.reduce((x, y) => x + y, 0) / vals.length : 0;
		}
		return out;
	},
	async benchmark(onProgress) {
		const out = [];
		for (const term of Perf.benchTerms) {
			const msArr = [];
			let hits = 0;
			for (let i = 0; i < 20; i++) {
				const t = performance.now();
				hits = runQuery(term, term.replace(/\s+/g, "_")).total;
				msArr.push(performance.now() - t);
				if (i % 5 === 4) await new Promise((res) => setTimeout(res, 0));
			}
			msArr.sort((x, y) => x - y);
			const q = (pp) => msArr[Math.min(msArr.length - 1, Math.floor(pp * msArr.length))];
			out.push({ term, hits, p50: q(0.5), p95: q(0.95), max: msArr[msArr.length - 1] });
			if (onProgress) onProgress(out.slice());
		}
		return out;
	},
};

/* precomputed per-tag match strings (built once after index load) */
let _mc = null;
function buildMatchCache() {
	_mc = index.tags.map((t) => {
		const alRaw = listField(t.aliases);
		const alLow = [];
		for (let i = 0; i < alRaw.length; i++) {
			alLow.push(typeof alRaw[i] === "string" ? alRaw[i].toLowerCase() : null);
		}
		return {
			ln: (typeof t.name === "string" ? t.name : "").toLowerCase(),
			alRaw,
			alLow,
			pys: listField(t.py),
			zh0: typeof t.zhtag === "string" ? t.zhtag : "",
			alzh: listField(t.aliases_zh),
			zhl: listField(t.zh),
			cat: t.cat | 0,
		};
	});
}

function searchTags(term) {
	const _pt = perfNow();
	const t = term.trim().toLowerCase();
	if (!t) return [];
	if (!_mc) buildMatchCache();
	if (!PERF_ON) _lastSeg = null;
	const cjk = hasCJK(t);
	// config reads hoisted out of the 30k loop (was per-tag localStorage hits)
	const pyOn = !cjk && pyMode() !== "off";
	const q = t.replace(/\s+/g, "");
	const pyMin = pyOn ? Config.getNum("pyMinLen", 4) : 0;
	const aliasOn = aliasTableOn();
	const out = [];
	const tags = index.tags;
	for (let i = 0; i < tags.length; i++) {
		const c = _mc[i];
		let matchType = null;
		let matchText = null;
		if (c.ln.includes(t)) {
			matchType = "name";
			matchText = tags[i].name;
		}
		if (!matchType && !cjk) {
			for (let j = 0; j < c.alLow.length; j++) {
				const al = c.alLow[j];
				if (al !== null && al.includes(t)) {
					matchType = "alias";
					matchText = c.alRaw[j];
					break;
				}
			}
		}
		if (!matchType && pyOn && q.length >= pyMin) {
			const pys = c.pys;
			for (let j = 0; j < pys.length; j++) {
				if (typeof pys[j] === "string" && pys[j].includes(q)) {
					matchType = "py";
					matchText = zhSources(tags[i])[j] || pys[j];
					break;
				}
			}
		}
		if (!matchType && cjk) {
			// loose chinese match: translated names first; the new-lib alias
			// table (aliases_zh from translations.jsonl) can be toggled off.
			// Japanese source aliases are NOT scanned for cjk queries.
			if (c.zh0 && isSubsequence(t, c.zh0)) {
				matchType = "zhtag";
				matchText = c.zh0;
			} else if (aliasOn) {
				const groups = [c.alzh, c.zhl];
				const kinds = ["aliases_zh", "zh"];
				for (let g = 0; g < 2 && !matchType; g++) {
					const values = groups[g];
					for (let j = 0; j < values.length; j++) {
						const z = values[j];
						if (typeof z !== "string") continue;
						if (isSubsequence(t, z)) {
							matchType = kinds[g];
							matchText = z;
							break;
						}
					}
				}
			}
		}
		if (matchType) out.push({ tag: tags[i], matchType, matchText, ln: c.ln });
	}
	const _ts = perfNow();
	for (const e of out) e.mtl = (e.matchText || "").toLowerCase();
	out.sort((a, b) => {
		// exact match first (term equals name or the matched alias/zh)
		const ea = a.ln === t || a.mtl === t ? 0 : 1;
		const eb = b.ln === t || b.mtl === t ? 0 : 1;
		if (ea !== eb) return ea - eb;
		const pa = a.ln.startsWith(t) ? 0 : 1;
		const pb = b.ln.startsWith(t) ? 0 : 1;
		if (pa !== pb) return pa - pb;
		const ra = typeRank(a.matchType);
		const rb = typeRank(b.matchType);
		if (ra !== rb) return ra - rb;
		return b.tag.post_count - a.tag.post_count;
	});
	if (PERF_ON) _lastSeg = { scan: _ts - _pt, sort: perfNow() - _ts };
	return out;
}

/* ---- logic gate (v0.4.9): sc:/search:/搜: opens boolean mode ------------
   Uses WORDS, not symbols (user ruled out the symbol version): and=且 / or=或
   / not=排除词，相邻即且。Prefix anchoring with a word-tail star（词尾星），
   suffix anchoring with a word-head star（词首星）。Word-start only, full-width
   colon accepted, and a term that walks toward an existing listed tag (tag
   mode) auto-routes OUT of the gate, so real tags are never hijacked. */
const GATE_RE = /^(?:sc|search|搜)[:：]([\s\S]*)$/i;
let _sTags = null;
function sTagPrefixHit(s) {
	if (!_sTags) {
		_sTags = [];
		for (const t of index.tags) {
			const n = t.name.toLowerCase();
			// sc:/search:/搜: are gates; an existing s:/sc:-prefixed tag still wins
			if (n.startsWith("s:") || n.startsWith("sc:")) _sTags.push(n);
		}
	}
	const q = s.toLowerCase();
	for (const n of _sTags) if (n.startsWith(q)) return true;
	return false;
}
function gateProbe(term) {
	if (Config.get("logicGate", "true") === "false") return null;
	const m = GATE_RE.exec(term.trim());
	if (!m) return null;
	const body = m[1].trim();
	if (!body) return null; // bare s: keeps tag mode (and s:xxx tags never hijack)
	if (sTagPrefixHit(term.trim())) return null; // walking toward a real s:-tag
	return { body };
}
function parseGate(body) {
	/* returns { groups:[[anchor]], error } — and/or/not are WORDS (user ruled
	   out the symbol grammar): adjacent anchors are AND'ed; word `or` starts a
	   new OR-group; word `not` flips the single anchor that follows; a word-
	   tail star prefixes the name, a word-head star suffixes it ============ */
	const OP_WORDS = { and: "and", or: "or", not: "not" };
	const groups = [[]];
	let flipNext = false;
	for (const t0 of body.split(/\s+/)) {
		if (!t0) continue;
		const lower = t0.toLowerCase();
		const op = OP_WORDS[lower];
		if (op) {
			if (op === "or") { groups.push([]); flipNext = false; continue; }
			if (op === "and") { flipNext = false; continue; }
			if (op === "not") { flipNext = !flipNext; continue; }
		}
		let raw = t0, prefix = false, suffix = false;
		if (raw.endsWith("*")) { if (raw.length < 2) return { error: "星号不能单独使用" }; prefix = true; raw = raw.slice(0, -1); }
		if (raw.startsWith("*")) { if (raw.length < 2) return { error: "星号不能单独使用" }; suffix = true; raw = raw.slice(1); }
		if (!raw) return { error: "锚为空" };
		groups[groups.length - 1].push({ not: flipNext, raw, prefix, suffix });
		flipNext = false;
	}
	if (!groups.length || groups.every((g) => !g.length))
		return { error: "逻辑检索：`sc:` 后面要有词" };
	if (groups.every((g) => g.every((a) => a.not)))
		return { error: "逻辑检索：需至少一个正向词（not 不能单独使用）" };
	return { groups, error: null };
}
function gateAnchorField(c, a) {
	/* does an anchor hit the name/alias fields of one cached tag? CJK walks
	   the zh fields as a subsequence, latin walks name/alias; plain latin also
	   hits aliases — anchored latin is name-only (tighter on purpose) ===== */
	const t = a.raw.toLowerCase();
	const cjk = hasCJK(t);
	if (!cjk) {
		if (a.prefix && a.suffix) return c.ln.startsWith(t) && c.ln.endsWith(t);
		if (a.prefix) return c.ln.startsWith(t);
		if (a.suffix) return c.ln.endsWith(t);
		return c.ln.includes(t);
	}
	return isSubsequence(t, c.zh0) || isSubsequence(t, c.zhl?.[0] || "");
}
function gateAnchorAlias(c, a) {
	if (hasCJK(a.raw)) return false; // zh-anchor sets carry alias zhs too
	const t = a.raw.toLowerCase();
	for (const al of c.alLow) if (al && al.includes(t)) return true;
	return false;
}
function booleanQuery(body) {
	/* synchronous full evaluation: field anchors from the match cache, body
	   anchors from bodySearch once per anchor, OR-union AND-intersection.
	   Returns { error } or { list:[{tag, matchType:"logic"}] } ============== */
	const q = parseGate(body);
	if (q.error) return { error: q.error };
	if (!index || !index.tags.length) return { list: [] };
	if (!_mc) buildMatchCache();
	const tags = index.tags;
	const out = [];
	let worst = null;
	for (let i = 0; i < tags.length; i++) {
		const c = _mc[i];
		let groupHit = false;
		for (const anchors of q.groups) {
			let g = true;
			for (const a of anchors) {
				const fieldHit = gateAnchorField(c, a) || gateAnchorAlias(c, a);
				if (a.not) { if (fieldHit) { g = false; break; } continue; }
				if (!fieldHit) {
					let bs = a._bs;
					if (bs === undefined) {
						const bsSet = new Set(bodySearch(a.raw).map((h) => h.tag.name.toLowerCase()));
						a._bs = bsSet;
					}
					if (!a._bs.has(c.ln)) { g = false; break; }
				}
			}
			if (g) { groupHit = true; break; }
		}
		if (groupHit) out.push({ tag: tags[i], matchType: "logic" });
	}
	if (PERF_ON) Perf.push({ term: "GATE " + body, ms: pr1(performance.now()), hits: out.length, fuzzy: false, seg: { scan: 0, sort: 0, fuzzyBody: 0 } });
	out.sort((x, y) => y.tag.post_count - x.tag.post_count);
	const cap = Math.max(3, Config.getNum("maxCount", 114));
	if (out.length > cap) worst = out.length;
	return { list: out.slice(0, cap), total: out.length, dropped: 0 };
}

/* ---- caret helper (reused mirror div to avoid per-keystroke DOM churn) ---- */
let _caretMirror = null;
let _caretSpan = null;

function getCaretCoordinates(el, position) {
	const computed = getComputedStyle(el);
	if (!_caretMirror) {
		_caretMirror = document.createElement("div");
		_caretMirror.id = "dbtags-caret-mirror";
		_caretMirror.style.position = "absolute";
		_caretMirror.style.visibility = "hidden";
		_caretMirror.style.whiteSpace = "pre-wrap";
		_caretMirror.style.wordWrap = "break-word";
		_caretMirror.style.overflow = "hidden";
		// structure: [text node: before-caret text][span: after-caret text]
		_caretMirror.appendChild(document.createTextNode(""));
		_caretSpan = document.createElement("span");
		_caretMirror.appendChild(_caretSpan);
		document.body.appendChild(_caretMirror);
	}
	const st = _caretMirror.style;
	const isInput = el.nodeName === "INPUT";
	st.width = computed.width;
	st.boxSizing = computed.boxSizing;
	st.fontFamily = computed.fontFamily;
	st.fontSize = computed.fontSize;
	st.fontWeight = computed.fontWeight;
	st.fontStyle = computed.fontStyle;
	st.fontVariant = computed.fontVariant;
	st.letterSpacing = computed.letterSpacing;
	st.wordSpacing = computed.wordSpacing;
	st.textAlign = computed.textAlign;
	st.textIndent = computed.textIndent;
	st.textTransform = computed.textTransform;
	st.tabSize = computed.tabSize;
	st.borderTopWidth = computed.borderTopWidth;
	st.borderRightWidth = computed.borderRightWidth;
	st.borderBottomWidth = computed.borderBottomWidth;
	st.borderLeftWidth = computed.borderLeftWidth;
	st.borderStyle = computed.borderStyle;
	st.paddingTop = computed.paddingTop;
	st.paddingRight = computed.paddingRight;
	st.paddingBottom = computed.paddingBottom;
	st.paddingLeft = computed.paddingLeft;
	if (isInput) {
		const h = parseInt(computed.height);
		const outer = parseInt(computed.paddingTop) + parseInt(computed.paddingBottom) +
			parseInt(computed.borderTopWidth) + parseInt(computed.borderBottomWidth);
		const target = outer + parseInt(computed.lineHeight);
		st.lineHeight = h > target ? h - outer + "px" : h === target ? computed.lineHeight : "0";
	} else {
		st.lineHeight = computed.lineHeight;
	}
	let text = el.value.substring(0, position);
	if (isInput) text = text.replace(/\s/g, "\u00a0");
	_caretMirror.firstChild.textContent = text;
	_caretSpan.textContent = el.value.substring(position) || ".";
	return {
		top: _caretSpan.offsetTop + parseInt(computed.borderTopWidth || 0),
		left: _caretSpan.offsetLeft + parseInt(computed.borderLeftWidth || 0),
		height: parseInt(computed.lineHeight) || 20,
	};
}

class CaretHelper {
	constructor(el, getScale) {
		this.el = el;
		this.getScale = getScale;
	}
	#offset() {
		const rect = this.el.getBoundingClientRect();
		return { top: rect.top + window.pageYOffset, left: rect.left + window.pageXOffset };
	}
	getCursorOffset() {
		const scale = this.getScale();
		const off = this.#offset();
		const pos = getCaretCoordinates(this.el, this.el.selectionEnd);
		return {
			top: off.top - this.el.scrollTop * scale + (pos.top + pos.height) * scale,
			left: off.left - this.el.scrollLeft + pos.left,
		};
	}
	getBeforeCursor() {
		return this.el.selectionStart !== this.el.selectionEnd
			? null
			: this.el.value.substring(0, this.el.selectionEnd);
	}
	getAfterCursor() {
		return this.el.value.substring(this.el.selectionEnd);
	}
	insertAtCursor(value, offset, endOffset = 0) {
		const startPos = this.el.selectionStart;
		const endPos = this.el.selectionEnd + endOffset;
		this.el.selectionStart = startPos + offset;
		this.el.selectionEnd = endPos;
		let pasted = true;
		try {
			if (!document.execCommand("insertText", false, value)) pasted = false;
		} catch (e) {
			pasted = false;
		}
		if (!pasted) {
			this.el.setRangeText(value, this.el.selectionStart, this.el.selectionEnd, "end");
		}
		this.el.selectionStart = this.el.selectionEnd = startPos + value.length + offset;
		this.el.focus();
	}
}

/* ---- v0.6.0 LoRA helpers ---- */
let _loras = null;
let _loraLoadError = null;
let _loraLoading = null;
let _loraOpts = null;
const LORA_FALLBACK_OPTIONS = {
	samplers: ["euler_ancestral", "euler", "dpmpp_2m", "dpmpp_2m_sde", "ddim", "uni_pc"],
	schedulers: ["normal", "karras", "exponential", "sgm_uniform", "simple", "ddim_uniform"],
	checkpoints: [],
};

function loraOn() {
	return Config.get("loraGate", "true") !== "false";
}

function loraPreviewUrl(lora) {
	if (!lora || !lora.preview || !lora.file) return "";
	return `${LORA_PREVIEW_URL}?name=${encodeURIComponent(lora.file)}&v=${lora.preview_v || lora.mtime || 0}`;
}

/* base-model helpers for the LoRA browser: group/filter by the matched
   checkpoint (ckpt); unmatched LoRAs fall back to their architecture/base
   name (e.g. lumina2（无匹配底模）) or 无匹配底模 when empty. */
function loraBaseKey(lora) {
	return String((lora && lora.ckpt) || "").trim();
}

function loraBaseLabelByKey(key) {
	if (!key) return "无匹配底模";
	if (key === "__unmatched__") return "无匹配底模";
	if (key.startsWith("__unmatched__:")) {
		const b = key.slice("__unmatched__:".length);
		return b ? `${b}（无匹配底模）` : "无匹配底模";
	}
	return key.replace(/\.(safetensors|ckpt|pt|bin)$/i, "");
}

function loraBaseFilterKey(lora) {
	const key = loraBaseKey(lora);
	if (key) return key;
	const b = String((lora && lora.base) || "").trim();
	return b ? `__unmatched__:${b}` : "__unmatched__";
}

function loraBaseLabel(lora) {
	const key = loraBaseKey(lora);
	if (key) return loraBaseLabelByKey(key);
	const b = String((lora && lora.base) || "").trim();
	if (b) return `${b}（无匹配底模）`;
	const sm = String((lora && lora.sd_model_name) || "").trim();
	if (sm) return `${sm.replace(/\.(safetensors|ckpt|pt|bin)$/i, "")}（无匹配底模）`;
	return "无匹配底模";
}

function loraTopTags(lora, n, excludeTrigger = true) {
	const out = [];
	const trig = normName(lora && lora.trigger ? lora.trigger : "");
	for (const row of (lora && lora.top_tags) || []) {
		const tag = Array.isArray(row) ? row[0] : String(row);
		if (!tag) continue;
		if (excludeTrigger && trig && normName(tag) === trig) continue;
		if (!out.includes(tag)) out.push(tag);
		if (out.length >= n) break;
	}
	return out;
}

function loraSizePresets() {
	return [
		["832x1216", "832×1216 竖图（默认）"],
		["768x1024", "768×1024 快速"],
		["640x896", "640×896 省显存"],
		["1024x1024", "1024×1024 方形"],
		["1216x832", "1216×832 横图"],
	];
}

async function reloadLoras(rescan = false) {
	if (_loraLoading) return _loraLoading;
	_loraLoading = (async () => {
		try {
			const r = rescan
				? await fetch("/dbtags/loras/rescan", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{}",
				})
				: await fetch(LORAS_URL, { cache: "no-store" });
			if (!r.ok) throw new Error("HTTP " + r.status);
			const j = await r.json();
			_loras = Array.isArray(j.items) ? j.items : [];
			_loraLoadError = null;
			return _loras;
		} catch (e) {
			_loraLoadError = String(e);
			_loras = null;
			throw e;
		} finally {
			_loraLoading = null;
		}
	})();
	return _loraLoading;
}

async function ensureLoras(force = false) {
	if (!force && _loras) return _loras;
	return reloadLoras(force);
}

async function ensureLoraOptions() {
	if (_loraOpts) return _loraOpts;
	try {
		const r = await fetch("/dbtags/lora/options", { cache: "no-store" });
		if (r.ok) {
			const j = await r.json();
			if (j && Array.isArray(j.samplers)) {
				_loraOpts = j;
				return _loraOpts;
			}
		}
	} catch (e) { /* fall through to fallback */ }
	return LORA_FALLBACK_OPTIONS;
}

function insertTextOrCopy(text) {
	if (!text) return "none";
	const bound = insertTriggerIntoBound(text);
	if (bound) return bound;
	const ac = (_lastPromptAC && _lastPromptAC.el && _lastPromptAC.el.isConnected)
		? _lastPromptAC
		: (_activeAC && _activeAC.el && _activeAC.el.isConnected ? _activeAC : null);
	if (ac) {
		const held = suppressPromptAC(ac.widget, ac.el, 250);
		try {
			ac.insertWikiTag(text);
			releasePromptAC(held);
			try { ac.dismiss?.(); } catch (e) { void 0; }
			return "inserted";
		} catch (e) {
			releasePromptAC(held);
			/* fall through to copy */
		}
	}
	copyText(text);
	return "copied";
}

/* ---- v0.6.0 LoRA node quick apply (never touches native loading logic) ---- */
const LORA_TOAST_STYLE = "position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:10030;"
	+ "padding:5px 14px;border-radius:999px;font-size:12px;line-height:1.6;pointer-events:none;"
	+ "background:rgba(var(--dbtags-ac-bg-rgb),0.96);color:var(--dbtags-ac-text);"
	+ "border:1px solid var(--dbtags-ac-border);box-shadow:0 6px 20px rgba(0,0,0,0.35);"
	+ "opacity:0;transition:opacity 0.15s ease;font-family:var(--dbtags-ac-family);";
let _loraToastEl = null;
let _loraToastTimer = 0;
function showLoraToast(text) {
	if (!text || !document.body) return;
	if (!_loraToastEl) {
		_loraToastEl = $el("div.dbtags-ac-lora-toast");
		_loraToastEl.style.cssText = LORA_TOAST_STYLE;
		document.body.append(_loraToastEl);
	}
	_loraToastEl.textContent = text;
	_loraToastEl.style.opacity = "1";
	clearTimeout(_loraToastTimer);
	_loraToastTimer = setTimeout(() => {
		if (_loraToastEl) _loraToastEl.style.opacity = "0";
	}, 2200);
}

function normLoraPath(s) {
	return String(s || "").replace(/\\/g, "/").replace(/^\.?\//, "").toLowerCase();
}

const LORA_NONE_SENTINEL = "（不使用）";

/* v0.6.0 multi-slot: native LoraLoader has slot 1 only; EasyDanWikiLoraLoader
   adds optional lora_name_2..N + strength_2..N widgets. Read-only inspection. */
function loraNodeAllSlots(node) {
	try {
		if (!node || !Array.isArray(node.widgets)) return [];
		const by = new Map();
		for (const w of node.widgets) if (w && w.name) by.set(w.name, w);
		const w1 = by.get("lora_name");
		if (!w1 || !w1.options || !Array.isArray(w1.options.values)) return [];
		const multi = !!by.get("slot_count");
		const slots = [{
			index: 1,
			multi,
			nameWidget: w1,
			strengthWidgets: [by.get("strength_model"), by.get("strength_clip")].filter(Boolean),
			strengthWidget: by.get("strength_model") || by.get("strength_clip") || null,
		}];
		for (let i = 2; i <= 16; i++) {
			const nw = by.get("lora_name_" + i);
			if (!nw) break;
			const sw = by.get("strength_" + i) || null;
			slots.push({
				index: i,
				multi,
				nameWidget: nw,
				strengthWidgets: sw ? [sw] : [],
				strengthWidget: sw,
			});
		}
		return slots;
	} catch (e) {
		return [];
	}
}

function loraNodeSlotCountWidget(node) {
	try {
		return (node?.widgets || []).find((w) => w && w.name === "slot_count") || null;
	} catch (e) {
		return null;
	}
}

function loraNodeSlotCount(node, allSlots) {
	const all = allSlots || loraNodeAllSlots(node);
	const w = loraNodeSlotCountWidget(node);
	if (!w) return all.length;
	let n = parseInt(w.value, 10);
	if (!Number.isFinite(n)) n = all.length;
	return Math.max(1, Math.min(all.length, n));
}

function loraNodeSlots(node) {
	const all = loraNodeAllSlots(node);
	return all.slice(0, loraNodeSlotCount(node, all));
}

function applyLoraNodeSlotVisibility(node) {
	const all = loraNodeAllSlots(node);
	if (!all.length) return;
	const count = loraNodeSlotCount(node, all);
	const max = all.length;
	try {
		for (let i = 2; i <= max; i++) {
			const slot = all[i - 1];
			const widgets = [slot.nameWidget, ...(slot.strengthWidgets || [])];
			const hide = i > count;
			for (const w of widgets) {
				if (!w) continue;
				if (hide) {
					if (!w._dbtagsHideState) {
						w._dbtagsHideState = {
							hadOwn: Object.prototype.hasOwnProperty.call(w, "computeSize"),
							orig: w.computeSize,
						};
					}
					w.hidden = true;
					w.computeSize = () => [0, -4];
				} else if (w._dbtagsHideState) {
					w.hidden = false;
					if (w._dbtagsHideState.hadOwn) w.computeSize = w._dbtagsHideState.orig;
					else delete w.computeSize;
					delete w._dbtagsHideState;
				} else {
					w.hidden = false;
				}
			}
		}
		if (node && typeof node.computeSize === "function" && node.size) {
			const sz = node.computeSize();
			if (sz && Number.isFinite(sz[1]) && Math.abs((node.size[1] || 0) - sz[1]) > 1) {
				node.setSize?.([node.size[0], sz[1]]);
			}
		}
	} catch (e) { /* cosmetic only */ }
	markLoraNodeDirty(node);
}

function setupLoraSlotWidgets(node) {
	if (!node || !Array.isArray(node.widgets)) return;
	if (node.comfyClass !== "EasyDanWikiLoraLoader" && node.type !== "EasyDanWikiLoraLoader") return;
	const sc = node.widgets.find((w) => w && w.name === "slot_count");
	if (!sc) return;
	try { sc.label = "槽位（自动）"; } catch (e) { void 0; }
	if (!sc._dbtagsWrapped) {
		sc._dbtagsWrapped = true;
		const orig = sc.callback;
		sc.callback = function(...args) {
			const r = orig?.apply(this, args);
			try { applyLoraNodeSlotVisibility(node); } catch (e) { void 0; }
			return r;
		};
	}
	applyLoraNodeSlotVisibility(node);
}

function loraNodeSetSlotCount(node, count) {
	const all = loraNodeAllSlots(node);
	if (!all.length) return 0;
	const c = Math.max(1, Math.min(all.length, Math.round(Number(count) || all.length)));
	const w = loraNodeSlotCountWidget(node);
	if (w) writeLoraWidget(w, c, node);
	applyLoraNodeSlotVisibility(node);
	markLoraNodeDirty(node);
	return c;
}

function touchLoraEntry(node, key) {
	try {
		if (!node || !key) return;
		if (!node._dbtagsTouch) node._dbtagsTouch = {};
		node._dbtagsTouch[key] = Date.now();
	} catch (e) { /* ignore */ }
}

/* Active LoRA entries of a node in visible-slot order. Used for auto-compacting
   writes: slots are always contiguous, spare slot (loaded+1) stays sentinel. */
function loraActiveEntries(node) {
	const slots = loraNodeSlots(node);
	const entries = [];
	for (const sl of slots) {
		if (!loraSlotActive(sl)) continue;
		const nameValue = String(sl.nameWidget.value || "");
		entries.push({
			nameValue,
			key: normLoraPath(nameValue),
			strength: loraSlotStrength(sl),
			slotIndex: sl.index,
		});
	}
	return entries;
}

function writeLoraSlots(node, entries) {
	const all = loraNodeAllSlots(node);
	if (!all.length) return 0;
	const max = all.length;
	const n = Math.min(entries.length, max);
	for (let i = 0; i < max; i++) {
		const sl = all[i];
		const en = i < n ? entries[i] : null;
		const wantName = en ? en.nameValue : LORA_NONE_SENTINEL;
		if (sl.nameWidget && sl.nameWidget.value !== wantName) {
			writeLoraWidget(sl.nameWidget, wantName, node);
		}
		if (en) {
			for (const w of loraSlotModelStrengthWidgets(sl)) {
				const val = clampLoraStrengthForWidget(w, en.strength, en.strength);
				if (Number(w.value) !== val) writeLoraWidget(w, val, node);
			}
		}
	}
	const scw = loraNodeSlotCountWidget(node);
	if (scw) {
		const target = Math.min(max, Math.max(1, n + (n < max ? 1 : 0)));
		if (parseInt(scw.value, 10) !== target) writeLoraWidget(scw, target, node);
	}
	applyLoraNodeSlotVisibility(node);
	markLoraNodeDirty(node);
	return n;
}

function normalizeLoraNodeSlots(node) {
	if (!node || !loraNodeSlotCountWidget(node)) return;
	const all = loraNodeAllSlots(node);
	if (!all.length) return;
	const entries = loraActiveEntries(node);
	const slots = loraNodeSlots(node);
	const max = all.length;
	const wantCount = Math.min(max, Math.max(1, entries.length + (entries.length < max ? 1 : 0)));
	let need = parseInt(loraNodeSlotCountWidget(node).value, 10) !== wantCount;
	if (!need) {
		for (let i = 0; i < entries.length; i++) {
			const sl = slots[i];
			if (!sl || !loraSlotActive(sl)
				|| normLoraPath(loraSlotValue(sl)) !== entries[i].key
				|| Math.abs(loraSlotStrength(sl) - entries[i].strength) > 1e-9) {
				need = true;
				break;
			}
		}
	}
	if (!need) {
		for (let i = wantCount; i < max; i++) {
			if (loraSlotValue(all[i])) { need = true; break; }
		}
	}
	if (need) writeLoraSlots(node, entries);
}

function loraNodeWidgets(node) {
	const slots = loraNodeSlots(node);
	return slots.length ? slots[0] : null;
}

function loraSlotValue(slot) {
	try {
		const v = slot?.nameWidget?.value;
		if (v == null || v === "" || String(v) === LORA_NONE_SENTINEL) return "";
		return String(v);
	} catch (e) {
		return "";
	}
}

function loraSlotActive(slot) {
	if (!slot || !loraSlotValue(slot)) return false;
	// Multi-slot node: empty slots use the dedicated sentinel, so any real
	// LoRA name occupies the slot even when its model strength is 0.0
	// (otherwise a 0-strength slot looked empty and the next LoRA overwrote it).
	if (slot.multi) return true;
	const sws = slot.strengthWidgets || [];
	if (!sws.length) return true;
	let any = false;
	for (const w of sws) {
		const v = parseFloat(w?.value);
		if (!Number.isFinite(v)) return true;
		if (Math.abs(v) > 1e-9) any = true;
	}
	return any;
}

function loraSlotLoaded(slot) {
	return loraSlotActive(slot);
}

function loraSlotItemFiles(item) {
	const set = new Set();
	if (!item) return set;
	if (item.file) set.add(normLoraPath(item.file));
	for (const v of item.versions || []) if (v && v.file) set.add(normLoraPath(v.file));
	return set;
}

function loraSlotMatchesItem(slot, item) {
	const v = normLoraPath(loraSlotValue(slot));
	if (!v) return false;
	return loraSlotItemFiles(item).has(v);
}

function findLoraSlotForItem(nodeOrSlots, item) {
	if (!item) return null;
	const slots = Array.isArray(nodeOrSlots) ? nodeOrSlots : loraNodeSlots(nodeOrSlots);
	return slots.find((sl) => loraSlotMatchesItem(sl, item)) || null;
}

function loraSlotModelStrengthWidgets(slot) {
	const sws = slot?.strengthWidgets || [];
	const modelOnly = sws.filter((w) => w && (w.name === "strength_model" || /^strength_\d+$/.test(w.name || "")));
	return modelOnly.length ? modelOnly : (sws.length ? [sws[0]] : []);
}

function loraSlotStrength(slot) {
	const w = loraSlotModelStrengthWidgets(slot)[0] || slot?.strengthWidget;
	const v = parseFloat(w?.value);
	return Number.isFinite(v) ? v : cfgFloat("loraStrength", 0.8);
}

function loraNodeLoadedCount(node) {
	const slots = loraNodeSlots(node);
	return slots.filter((sl) => loraSlotLoaded(sl)).length;
}

function loraNodeLabel(node) {
	if (!node) return "";
	const t = node.title || node.type || node.comfyClass || "LoraLoader";
	return `${t} #${node.id != null ? node.id : "?"}`;
}

function markLoraNodeDirty(node) {
	try { app?.graph?.setDirtyCanvas?.(true, true); } catch (e) { void 0; }
	try { node?.setDirtyCanvas?.(true, true); } catch (e) { void 0; }
}

function writeLoraWidget(w, value, node) {
	if (!w) return;
	w.value = value;
	try {
		w.callback?.(value, app?.canvas, node);
	} catch (e) { /* callback is best-effort; value is still set */ }
}

function clampLoraStrengthForWidget(w, value, fallback) {
	let s = Number(value);
	if (!Number.isFinite(s)) s = Number.isFinite(fallback) ? fallback : cfgFloat("loraStrength", 0.8);
	s = Math.max(0, Math.min(2, s));
	const lo = Number.isFinite(w?.options?.min) ? w.options.min : -100;
	const hi = Number.isFinite(w?.options?.max) ? w.options.max : 100;
	return Math.max(lo, Math.min(hi, s));
}

function findLoraOptionValue(widget, rel) {
	try {
		const target = normLoraPath(rel);
		const vals = widget?.options?.values || [];
		for (const v of vals) {
			if (normLoraPath(v) === target) return v;
		}
	} catch (e) { /* ignore */ }
	return null;
}

function loraSelectedNodes() {
	try {
		const c = app?.canvas;
		if (!c) return [];
		if (c.selected_nodes && typeof c.selected_nodes === "object") {
			return Object.values(c.selected_nodes).filter(Boolean);
		}
		if (c.selectedItems) {
			const out = [];
			for (const x of c.selectedItems) if (x && Array.isArray(x.widgets)) out.push(x);
			return out;
		}
	} catch (e) { /* ignore */ }
	return [];
}

/* v0.6.1: pinned LoRA target. Persisted as {id,type,title} in Config so it
   survives page reload; re-resolved against the graph once nodes are loaded.
   Cleared when the node is removed from the graph or the descriptor no longer
   matches any node after loading. */
let _loraTargetLock = null;
let _loraTargetLockDesc = null;
let _loraTargetLockLoaded = false;
let _loraTargetLockMissingSince = 0;
let _loraLinkPathA = null;
let _loraLinkPathB = null;

function loraLockDescRead() {
	if (!_loraTargetLockLoaded) {
		_loraTargetLockLoaded = true;
		try {
			const raw = Config.get("loraTargetLock", "");
			const d = raw ? JSON.parse(raw) : null;
			if (d && typeof d === "object" && d.id != null) {
				_loraTargetLockDesc = {
					id: d.id, type: String(d.type || ""), title: String(d.title || ""),
				};
			} else _loraTargetLockDesc = null;
		} catch (e) { _loraTargetLockDesc = null; }
	}
	return _loraTargetLockDesc;
}

function loraLockPersist(node) {
	if (!node) return;
	const desc = {
		id: node.id,
		type: String(node.type || node.comfyClass || ""),
		title: String(node.title || ""),
	};
	_loraTargetLockDesc = desc;
	_loraTargetLockLoaded = true;
	_loraTargetLockMissingSince = 0;
	try { Config.set("loraTargetLock", JSON.stringify(desc)); } catch (e) { void 0; }
}

function loraLockForget() {
	_loraTargetLock = null;
	_loraTargetLockDesc = null;
	_loraTargetLockLoaded = true;
	_loraTargetLockMissingSince = 0;
	try { Config.set("loraTargetLock", ""); } catch (e) { void 0; }
}

function loraLockDescMatches(node, desc) {
	if (!node || !desc) return false;
	try {
		if (String(node.id) !== String(desc.id)) return false;
		if (!loraNodeSlots(node).length) return false;
		const ntype = String(node.type || node.comfyClass || "");
		if (desc.type && ntype && ntype !== desc.type) return false;
		const ntitle = String(node.title || "");
		if (desc.title && ntitle && ntitle !== desc.title) return false;
		return true;
	} catch (e) { return false; }
}

function loraLockedNode() {
	try {
		const g = app?.graph;
		const nodes = (g && (g._nodes || g.nodes)) || [];
		if (_loraTargetLock) {
			if (nodes.includes(_loraTargetLock) && loraNodeSlots(_loraTargetLock).length > 0) return _loraTargetLock;
			loraDetachTargetIndicator(_loraTargetLock);
			loraLockForget();
			try { showLoraToast("锁定的 LoRA 节点已不在画布上，已解除锁定"); } catch (e) { void 0; }
			return null;
		}
		const desc = loraLockDescRead();
		if (!desc) return null;
		const hit = nodes.find((n) => loraLockDescMatches(n, desc));
		if (hit) {
			_loraTargetLock = hit;
			_loraTargetLockMissingSince = 0;
			return hit;
		}
		if (nodes.length) {
			if (!_loraTargetLockMissingSince) _loraTargetLockMissingSince = Date.now();
			else if (Date.now() - _loraTargetLockMissingSince > 12000) {
				loraLockForget();
				try { showLoraToast("上次锁定的 LoRA 节点已不在当前工作流，已解除锁定"); } catch (e) { void 0; }
			}
		}
	} catch (e) { /* ignore */ }
	return null;
}

/* v0.6.1: chain-link bind marker drawn inside the locked node's title bar */
function loraLockIconColor() {
	try {
		const root = (_loraDock && _loraDock.panel) || document.documentElement;
		const c = getComputedStyle(root).getPropertyValue("--dbtags-ac-highlight").trim();
		if (c) return c;
	} catch (e) { void 0; }
	return "#4da3ff";
}

function loraDrawTargetIndicator(ctx, node) {
	if (!ctx || !node || typeof Path2D === "undefined") return;
	if (!_loraLinkPathA) {
		_loraLinkPathA = new Path2D("M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71");
		_loraLinkPathB = new Path2D("M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71");
	}
	const th = (typeof LiteGraph !== "undefined" && LiteGraph.NODE_TITLE_HEIGHT) || 30;
	const w = (typeof node.width === "number" ? node.width
		: (node.size && Number.isFinite(node.size[0]) ? node.size[0] : 0)) || 0;
	if (!w) return;
	const size = 14;
	const x = Math.max(5, w - 8 - size);
	const y = -th + (th - size) / 2;
	ctx.save();
	const cw = size + 8;
	const ch = size + 4;
	const cx = x - 4;
	const cy = y - 2;
	ctx.beginPath();
	if (typeof ctx.roundRect === "function") ctx.roundRect(cx, cy, cw, ch, 5);
	else ctx.rect(cx, cy, cw, ch);
	ctx.fillStyle = "rgba(0, 0, 0, 0.30)";
	ctx.fill();
	ctx.lineWidth = 1;
	ctx.strokeStyle = "rgba(255, 255, 255, 0.18)";
	ctx.stroke();
	ctx.strokeStyle = loraLockIconColor();
	ctx.lineWidth = 2.1;
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	ctx.translate(x, y);
	ctx.scale(size / 24, size / 24);
	ctx.stroke(_loraLinkPathA);
	ctx.stroke(_loraLinkPathB);
	ctx.restore();
}

function loraDetachTargetIndicator(node) {
	if (!node) return;
	node._dbtagsTargetLocked = false;
	if (node._dbtagsLockWrap && node.onDrawForeground === node._dbtagsLockWrap) {
		if (node._dbtagsLockOrigDraw) node.onDrawForeground = node._dbtagsLockOrigDraw;
		else delete node.onDrawForeground;
	}
	delete node._dbtagsLockWrap;
	delete node._dbtagsLockOrigDraw;
	try { markLoraNodeDirty(node); } catch (e) { void 0; }
}

function loraAttachTargetIndicator(node) {
	if (!node) return;
	if (node._dbtagsLockWrap && node.onDrawForeground !== node._dbtagsLockWrap) {
		delete node._dbtagsLockWrap;
		delete node._dbtagsLockOrigDraw;
	}
	if (!node._dbtagsLockWrap) {
		const orig = node.onDrawForeground;
		const origFn = typeof orig === "function" ? orig : null;
		const wrap = function(ctx) {
			let ret;
			if (origFn) ret = origFn.apply(this, arguments);
			if (node._dbtagsTargetLocked) {
				try { loraDrawTargetIndicator(ctx, node); } catch (e) { void 0; }
			}
			return ret;
		};
		node._dbtagsLockOrigDraw = origFn;
		node._dbtagsLockWrap = wrap;
		node.onDrawForeground = wrap;
	}
	node._dbtagsTargetLocked = true;
	try { markLoraNodeDirty(node); } catch (e) { void 0; }
}

function resolveLoraTargetNode() {
	const selected = loraSelectedNodes().filter((n) => loraNodeSlots(n).length > 0);
	const locked = loraLockedNode();
	if (locked) {
		return {
			node: locked,
			candidates: selected.length ? selected : [locked],
			selected: selected.includes(locked),
			locked: true,
		};
	}
	if (selected.length) {
		const node = selected.find((n) => n.type === "EasyDanWikiLoraLoader") || selected[0];
		return { node, candidates: selected, selected: true };
	}
	let all = [];
	try {
		const g = app?.graph;
		const nodes = (g && (g._nodes || g.nodes)) || [];
		all = nodes.filter((n) => loraNodeSlots(n).length > 0);
	} catch (e) { /* ignore */ }
	if (all.length === 1) return { node: all[0], candidates: all, unique: true };
	if (!all.length) return { node: null, candidates: [], reason: "none" };
	return { node: null, candidates: all, reason: "multiple" };
}

function loraTargetLabel() {
	const t = resolveLoraTargetNode();
	if (t.node) {
		const slots = loraNodeSlots(t.node);
		const loaded = slots.filter((sl) => loraSlotLoaded(sl)).length;
		const countInfo = loaded ? ` · ${loaded} 个 LoRA` : "";
		const modeInfo = loraNodeSlotCountWidget(t.node) ? "" : " · 原生单槽";
		return `${loraNodeLabel(t.node)}${t.unique ? "（唯一）" : ""}${countInfo}${modeInfo}`;
	}
	if (t.reason === "multiple") return `未选中（画布 ${t.candidates.length} 个 LoRA 节点）`;
	return "未找到 LoRA 节点";
}

function loraTargetWarning(node) {
	if (!node) return "";
	const all = loraNodeAllSlots(node);
	if (!loraNodeSlotCountWidget(node)) {
		return "当前目标是原生单槽 LoraLoader：只能启用 1 个 LoRA；要叠加多个请添加并选中 EasyDanWiki LoRA 加载器（仅模型）";
	}
	if (all.length < 2) {
		return "该 LoRA 节点缺少多槽控件（旧版/异常），无法新增槽位：请删除节点后重新添加 EasyDanWiki LoRA 加载器（仅模型）";
	}
	return "";
}

/* Safe widget write: only values present in widget.options.values are written;
   links / mode / native node classes / other widgets are never touched. Model
   strength only is written (strength_clip is left alone). Multi-slot nodes use
   an auto-compacting list: loaded LoRAs are contiguous, one spare slot follows,
   slot_count is maintained automatically. When all 16 slots are full, the
   least-recently-touched slot is replaced automatically (no blocking prompt). */
function applyLoraToNode(node, lora, version, strength, opts = {}) {
	const slots = loraNodeSlots(node);
	if (!slots.length) return { ok: false, reason: "unsupported", error: "该节点不是可写入的 LoRA 节点" };
	const all = loraNodeAllSlots(node);
	const max = all.length;
	const file = (version && version.file) || (lora && lora.file);
	if (!file) return { ok: false, reason: "missing_option", error: "缺少 LoRA 文件名" };
	if (!findLoraOptionValue(slots[0].nameWidget, file)) {
		return { ok: false, reason: "missing_option", error: "节点下拉中没有这个 LoRA 文件" };
	}
	const opt = findLoraOptionValue(slots[0].nameWidget, file);
	let s = Number(strength);
	if (!Number.isFinite(s)) s = cfgFloat("loraStrength", 0.8);
	s = Math.max(0, Math.min(2, s));
	const isMulti = !!loraNodeSlotCountWidget(node);
	if (isMulti && max < 2) {
		return {
			ok: false, reason: "stale_node",
			error: "该 LoRA 节点缺少多槽控件（旧版/异常），无法新增槽位：请删除节点后重新添加「EasyDanWiki LoRA 加载器（仅模型）」",
		};
	}
	const entries = loraActiveEntries(node);
	const files = loraSlotItemFiles(lora);
	let idx = entries.findIndex((en) => files.has(en.key));
	let lruReplaced = false;
	let replaced = false;
	let singleReplaced = false;
	let replacedFrom = "";
	if (idx >= 0) {
		entries[idx] = { ...entries[idx], nameValue: opt, key: normLoraPath(opt), strength: s };
	} else if (isMulti) {
		const entry = { nameValue: opt, key: normLoraPath(opt), strength: s };
		if (entries.length >= max) {
			const touch = node._dbtagsTouch || {};
			let victim = 0, best = Infinity;
			for (let i = 0; i < entries.length; i++) {
				const tm = Number.isFinite(touch[entries[i].key]) ? touch[entries[i].key] : 0;
				if (tm < best) { best = tm; victim = i; }
			}
			entries[victim] = entry;
			idx = victim;
			lruReplaced = true;
			replaced = true;
		} else {
			entries.push(entry);
			idx = entries.length - 1;
		}
	} else {
		const prev = entries[0] && entries[0].nameValue ? String(entries[0].nameValue) : "";
		const prevKey = prev ? normLoraPath(prev) : "";
		entries.length = 0;
		entries.push({ nameValue: opt, key: normLoraPath(opt), strength: s });
		idx = 0;
		replaced = true;
		if (prevKey && prevKey !== normLoraPath(opt)) {
			singleReplaced = true;
			replacedFrom = prev.replace(/\\/g, "/").split("/").pop();
		}
	}
	try {
		writeLoraSlots(node, entries);
		touchLoraEntry(node, entries[idx].key);
	} catch (e) {
		return { ok: false, reason: "error", error: String(e) };
	}
	return {
		ok: true, node, label: loraNodeLabel(node),
		slotIndex: idx + 1, slotCount: entries.length,
		replaced, lruReplaced, singleSlot: !isMulti,
		singleReplaced, replacedFrom, loraValue: opt, strength: s,
	};
}

function applyLoraToTarget(lora, version, opts = {}) {
	let node = opts.node || null;
	if (!node) {
		const t = resolveLoraTargetNode();
		if (!t.node) {
			return {
				ok: false,
				reason: t.reason || "none",
				candidates: t.candidates,
				error: t.reason === "multiple"
					? `画布有 ${t.candidates.length} 个 LoRA 节点，请先选中目标节点`
					: "未找到 LoraLoader 节点",
			};
		}
		node = t.node;
	}
	return applyLoraToNode(node, lora, version, opts.strength, opts);
}

function quickApplyLora(lora, version, opts = {}) {
	if (!lora) return { ok: false, message: "" };
	const ver = version || { file: lora.file, epoch: lora.epoch };
	const res = applyLoraToTarget(lora, ver, opts);
	if (!res.ok && res.reason === "full") {
		showLoraToast(res.error || "槽位已满");
		return { ...res, trig: "none", message: res.error || "槽位已满" };
	}
	if (!res.ok && res.reason === "stale_node") {
		showLoraToast(res.error || "LoRA 节点异常，请删除后重新添加");
		return { ...res, trig: "none", message: res.error || "" };
	}
	const trigRes = opts.insertTrigger === false ? "none" : insertTextOrCopy(lora.trigger || lora.name || "");
	const posLabel = Config.get("loraPromptPos", "end") === "start" ? "最前" : "最后";
	const trigMsg = trigRes === "inserted" ? " · 已插入触发词"
		: trigRes === "copied" ? " · 已复制触发词"
		: trigRes === "bound" ? ` · 已写入绑定框${posLabel}`
		: trigRes === "exists" ? " · 触发词已在绑定框" : "";
	let msg;
	if (res.ok) {
		const slotMsg = res.slotCount > 1 ? ` · 槽${res.slotIndex}` : "";
		const lruMsg = res.lruReplaced ? " · 已替换最久未用槽" : "";
		const singleMsg = res.singleReplaced ? `（原生单槽，已替换 ${res.replacedFrom}）` : "";
		msg = `已套用 ${lora.name} → ${res.label}${slotMsg}${lruMsg}${singleMsg}${trigMsg}`;
	} else if (res.reason === "multiple") {
		msg = `${res.error}${trigMsg}`;
	} else if (res.reason === "none") {
		msg = `未找到 LoRA 节点${trigMsg}`;
	} else {
		msg = `${res.error || "套用失败"}${trigMsg}`;
	}
	showLoraToast(msg);
	return { ...res, trig: trigRes, message: msg };
}

/* ---- v0.6.0 prompt box binding + trigger position ---- */
function loraBindParse() {
	try {
		const raw = Config.get("loraPromptBind", "");
		if (!raw) return null;
		const o = JSON.parse(raw);
		return (o && typeof o === "object" && o.nodeId != null) ? o : null;
	} catch (e) {
		return null;
	}
}

function findNodeWidgetForTextarea(el) {
	if (!el) return null;
	try {
		const nodes = app?.graph?._nodes || app?.graph?.nodes || [];
		for (const n of nodes) {
			for (const w of n.widgets || []) {
				if (!w) continue;
				if (w._dbtagsAC?.el === el || w.element === el || w.inputEl === el
					|| w.element?.contains?.(el) || w.inputEl?.contains?.(el)) {
					return { node: n, widget: w };
				}
			}
		}
	} catch (e) { /* ignore */ }
	return null;
}

function currentPromptBindInfo() {
	const ac = (_lastPromptAC && _lastPromptAC.el && _lastPromptAC.el.isConnected)
		? _lastPromptAC
		: (_activeAC && _activeAC.el && _activeAC.el.isConnected ? _activeAC : null);
	if (!ac) return null;
	const el = ac.el;
	let w = ac.widget || el._dbtagsWidget || null;
	let node = w?._node || w?.node || null;
	if (!w || !node) {
		const found = findNodeWidgetForTextarea(el);
		if (found) { node = found.node; w = found.widget; }
	}
	if (!node || !w) return null;
	const widgets = node.widgets || [];
	const idx = widgets.indexOf(w);
	const label = node.title || node.type || "提示词";
	return {
		nodeId: node.id,
		widgetName: w.name || "",
		widgetIndex: idx >= 0 ? idx : 0,
		label,
	};
}

function resolveBoundPrompt() {
	const bind = loraBindParse();
	if (!bind) return null;
	let node = null;
	try { node = app?.graph?.getNodeById?.(bind.nodeId) || null; } catch (e) { void 0; }
	if (!node) {
		try {
			node = (app?.graph?._nodes || app?.graph?.nodes || []).find((n) => n.id === bind.nodeId) || null;
		} catch (e) { void 0; }
	}
	if (!node) return null;
	const widgets = node.widgets || [];
	let w = bind.widgetName ? widgets.find((x) => x && x.name === bind.widgetName) : null;
	if (!w && Number.isInteger(bind.widgetIndex)) w = widgets[bind.widgetIndex] || null;
	if (!w) return null;
	let el = null;
	try {
		el = w._dbtagsAC?.el || null;
		if (!el) {
			const cand = w.inputEl || w.element || null;
			if (cand) el = cand.tagName === "TEXTAREA" ? cand : cand.querySelector?.("textarea") || null;
		}
	} catch (e) { void 0; }
	return {
		node, widget: w, el,
		label: bind.label || node.title || node.type || "提示词",
	};
}

function suppressPromptAC(widget, el, ms = 250) {
	const ac = (el && el._dbtagsAC) || (widget && widget._dbtagsAC) || null;
	if (!ac) return null;
	ac._dbtagsSuppress = (ac._dbtagsSuppress || 0) + 1;
	ac._dbtagsSuppressUntil = performance.now() + ms;
	return ac;
}

function releasePromptAC(ac) {
	if (!ac) return;
	ac._dbtagsSuppress = Math.max(0, (ac._dbtagsSuppress || 1) - 1);
}

function writePromptWidget(b, text) {
	const held = suppressPromptAC(b.widget, b.el, 250);
	try {
		b.widget.value = text;
		b.widget.callback?.(text, app?.canvas, b.node);
	} catch (e) { void 0; }
	try {
		if (b.el && b.el.isConnected) {
			if ("value" in b.el) b.el.value = text;
			else b.el.textContent = text;
			b.el.dispatchEvent(new Event("input", { bubbles: true }));
			b.el.dispatchEvent(new Event("change", { bubbles: true }));
		}
	} catch (e) { void 0; }
	try { app?.graph?.setDirtyCanvas?.(true, true); } catch (e) { void 0; }
	releasePromptAC(held);
	try { held?.dismiss?.(); } catch (e) { void 0; }
}

function insertTriggerIntoBound(text) {
	const b = resolveBoundPrompt();
	if (!b) return null;
	const trig = String(text || "").trim();
	if (!trig) return null;
	let cur = "";
	try {
		if (b.widget && b.widget.value != null) cur = String(b.widget.value);
		else if (b.el && "value" in b.el) cur = String(b.el.value);
	} catch (e) { cur = ""; }
	const tokens = cur.split(/[,\n，、;；]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
	if (tokens.includes(trig.toLowerCase())) return "exists";
	const pos = Config.get("loraPromptPos", "end") === "start" ? "start" : "end";
	const trimmed = cur.trim();
	let next;
	if (!trimmed) {
		next = trig;
	} else if (pos === "start") {
		next = `${trig}, ${trimmed.replace(/^[,，、;；\s]+/, "")}`;
	} else {
		next = /[,，、;；]$/.test(trimmed) ? `${trimmed} ${trig}` : `${trimmed}, ${trig}`;
	}
	writePromptWidget(b, next);
	return "bound";
}

function removePromptTrigger(text, trigger) {
	const target = String(trigger || "").trim().toLowerCase();
	if (!target) return { text: String(text || ""), removed: false };
	const parts = String(text || "").split(/([,，\n])/);
	let removed = false;
	for (let i = parts.length - 1; i >= 0; i -= 2) {
		if (parts[i].trim().toLowerCase() !== target) continue;
		removed = true;
		if (i + 1 < parts.length) {
			parts.splice(i, 2);
		} else if (i - 1 >= 0) {
			parts.splice(i - 1, 2);
		} else {
			parts.splice(i, 1);
		}
	}
	if (!removed) return { text: String(text || ""), removed: false };
	let out = parts.join("");
	out = out.replace(/([,，]\s*){2,}/g, ", ");
	out = out.replace(/^\s*[,，]\s*/, "").replace(/\s*[,，]\s*$/, "").trim();
	return { text: out, removed: true };
}

function writePromptACValue(ac, next) {
	const el = ac?.el;
	if (!el || !el.isConnected) return false;
	const w = ac.widget || el._dbtagsWidget || null;
	const held = suppressPromptAC(w, el, 250);
	try {
		if (w) {
			w.value = next;
			w.callback?.(next, app?.canvas, w._node || w.node);
		}
	} catch (e) { void 0; }
	try {
		el.value = next;
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
	} catch (e) { void 0; }
	try { app?.graph?.setDirtyCanvas?.(true, true); } catch (e) { void 0; }
	releasePromptAC(held);
	try { ac.dismiss?.(); } catch (e) { void 0; }
	return true;
}

function removeTriggerFromPrompt(trigger) {
	const trig = String(trigger || "").trim();
	if (!trig) return { removed: false, target: null };
	const b = resolveBoundPrompt();
	if (b) {
		let cur = "";
		try {
			cur = b.widget && b.widget.value != null
				? String(b.widget.value)
				: (b.el && "value" in b.el ? String(b.el.value) : "");
		} catch (e) { cur = ""; }
		const res = removePromptTrigger(cur, trig);
		if (res.removed) writePromptWidget(b, res.text);
		return { removed: res.removed, target: "bound" };
	}
	const ac = (_lastPromptAC && _lastPromptAC.el && _lastPromptAC.el.isConnected)
		? _lastPromptAC
		: (_activeAC && _activeAC.el && _activeAC.el.isConnected ? _activeAC : null);
	if (!ac) return { removed: false, target: null };
	const el = ac.el;
	const w = ac.widget || el._dbtagsWidget || null;
	let cur = "";
	try {
		cur = w && w.value != null ? String(w.value) : String(el.value || "");
	} catch (e) { cur = String(el.value || ""); }
	const res = removePromptTrigger(cur, trig);
	if (res.removed) writePromptACValue(ac, res.text);
	return { removed: res.removed, target: "prompt" };
}

/* ---- v0.6.0 LoRA favorites (starred first) ---- */
function loraFavKey(it) {
	return "id:" + ((it && (it.id || it.file)) || "");
}

function loraFavRawList() {
	try {
		const a = JSON.parse(Config.get("loraFavorites", "[]") || "[]");
		return Array.isArray(a) ? a : [];
	} catch (e) {
		return [];
	}
}

function loraFavNormEntry(x) {
	if (typeof x === "string" && x) return { key: x, file: "", epoch: null };
	if (x && typeof x === "object" && typeof x.key === "string" && x.key) {
		let ep = null;
		if (x.epoch != null && x.epoch !== "") {
			const n = Number(x.epoch);
			if (Number.isFinite(n)) ep = n;
		}
		return { key: x.key, file: typeof x.file === "string" ? x.file : "", epoch: ep };
	}
	return null;
}

function loraFavEntries() {
	const out = [];
	for (const x of loraFavRawList()) {
		const e = loraFavNormEntry(x);
		if (e) out.push(e);
	}
	return out;
}

function loraFavEntry(it) {
	if (!it) return null;
	const key = loraFavKey(it);
	return loraFavEntries().find((e) => e.key === key) || null;
}

function loraFavSaveEntries(entries) {
	const raw = [];
	for (const e of entries) {
		if (!e || !e.key) continue;
		if (e.file) raw.push({ key: e.key, file: e.file, epoch: e.epoch != null ? e.epoch : null });
		else raw.push(e.key);
	}
	Config.set("loraFavorites", JSON.stringify(raw));
}

function loraFavIs(it) {
	return !!loraFavEntry(it);
}

/* v0.6.0: a favorite remembers the chosen epoch/version file. Legacy string
   entries (id only) fall back to the epoch pick / group representative. */
function loraFavVersion(it) {
	const e = loraFavEntry(it);
	if (!e) return null;
	if (e.file) {
		const v = loraVersionByFile(it, e.file);
		if (v) return v;
	}
	if (e.epoch != null) {
		const v = (it.versions || []).find((x) => x && Number(x.epoch) === e.epoch);
		if (v) return v;
	}
	return null;
}

function loraFavRemember(it, ver) {
	if (!it || !ver) return;
	const entries = loraFavEntries();
	const key = loraFavKey(it);
	const i = entries.findIndex((e) => e.key === key);
	if (i < 0) return;
	const vf = ver.file || it.file;
	const ve = ver.epoch != null ? Number(ver.epoch) : null;
	entries[i] = { key, file: vf, epoch: Number.isFinite(ve) ? ve : null };
	loraFavSaveEntries(entries);
}

function toggleLoraFavorite(it, ver = null) {
	if (!it) return false;
	const entries = loraFavEntries();
	const key = loraFavKey(it);
	const i = entries.findIndex((e) => e.key === key);
	if (i >= 0) {
		entries.splice(i, 1);
		loraFavSaveEntries(entries);
		return false;
	}
	const v = ver || loraEpochPickVersion(it) || { file: it.file, epoch: it.epoch };
	entries.push({
		key,
		file: v.file || it.file,
		epoch: v.epoch != null && Number.isFinite(Number(v.epoch)) ? Number(v.epoch) : null,
	});
	loraFavSaveEntries(entries);
	return true;
}

function loraFavFirstSort(a, b) {
	const fa = loraFavIs(a) ? 0 : 1;
	const fb = loraFavIs(b) ? 0 : 1;
	if (fa !== fb) return fa - fb;
	const pa = a.preview ? 0 : 1;
	const pb = b.preview ? 0 : 1;
	if (pa !== pb) return pa - pb;
	return String(a.name || "").localeCompare(String(b.name || ""));
}

/* ---- v0.6.0 per-LoRA strength memory (survives closing / re-adding) ---- */
function loraStrengthMap() {
	try {
		const o = JSON.parse(Config.get("loraStrengthMemory", "{}") || "{}");
		return o && typeof o === "object" && !Array.isArray(o) ? o : {};
	} catch (e) {
		return {};
	}
}

function loraStrengthRecall(it) {
	if (!it) return null;
	const v = loraStrengthMap()[loraFavKey(it)];
	const n = typeof v === "number" ? v : parseFloat(v);
	return Number.isFinite(n) ? Math.max(0, Math.min(2, n)) : null;
}

function loraStrengthRemember(it, strength) {
	if (!it) return;
	const n = Number(strength);
	if (!Number.isFinite(n)) return;
	const m = loraStrengthMap();
	m[loraFavKey(it)] = Math.round(Math.max(0, Math.min(2, n)) * 100) / 100;
	try { Config.set("loraStrengthMemory", JSON.stringify(m)); } catch (e) { void 0; }
}

/* ---- v0.6.0 LoRA epoch pick: remember chosen epoch per logical LoRA ---- */
function loraEpochPickMap() {
	try {
		const o = JSON.parse(Config.get("loraEpochPick", "{}") || "{}");
		return o && typeof o === "object" && !Array.isArray(o) ? o : {};
	} catch (e) {
		return {};
	}
}

function loraVersionByFile(it, file) {
	const nf = normLoraPath(file);
	if (!nf || !it) return null;
	for (const v of (it.versions || [])) {
		if (v && v.file && normLoraPath(v.file) === nf) return v;
	}
	if (it.file && normLoraPath(it.file) === nf) return { file: it.file, epoch: it.epoch };
	return null;
}

function loraVersionLabel(v, it = null) {
	if (v && v.epoch != null && Number.isFinite(Number(v.epoch))) return `e${v.epoch}`;
	const f = (v && v.file) || (it && it.file) || "";
	return String(f).replace(/\\/g, "/").replace(/^.*\//, "").replace(/\.safetensors$/i, "");
}

function loraEpochPickVersion(it) {
	if (!it) return null;
	const m = loraEpochPickMap();
	const f = m[loraFavKey(it)];
	if (!f) return null;
	return loraVersionByFile(it, f);
}

function setLoraEpochPick(it, ver) {
	if (!it || !ver || !ver.file) return;
	const m = loraEpochPickMap();
	const key = loraFavKey(it);
	if (normLoraPath(ver.file) === normLoraPath(it.file)) delete m[key];
	else m[key] = ver.file;
	Config.set("loraEpochPick", JSON.stringify(m));
	loraFavRemember(it, ver);
}

function showLoraPreviewCard(lora) {
	const url = loraPreviewUrl(lora);
	if (!url) return;
	document.querySelectorAll(".dbtags-ac-imgcard--lora").forEach((x) => x.remove());
	const card = $el("div.dbtags-ac-imgcard.dbtags-ac-imgcard--lora", {}, [
		$el("div.dbtags-ac-imgcard-head", {}, [
			$el("div.dbtags-ac-imgcard-title", { textContent: `${lora.name}  LoRA` }),
			$el("span.dbtags-ac-imgcard-x", { textContent: "×", onclick: () => card.remove() }),
		]),
		$el("img.dbtags-ac-imgcard-img", { src: url }),
		$el("div.dbtags-ac-imgcard-base", { textContent: `底模：${loraBaseLabel(lora)}` }),
	]);
	card.style.left = Math.max(8, (window.innerWidth - 380) / 2) + "px";
	card.style.top = Math.max(8, (window.innerHeight - 400) / 2) + "px";
	const onKey = (e) => {
		if (e.key === "Escape") {
			card.remove();
			document.removeEventListener("keydown", onKey, true);
		}
	};
	document.addEventListener("keydown", onKey, true);
	card.addEventListener("click", (e) => { if (e.target === card) card.remove(); });
	document.body.append(card);
}

/* ---- autocomplete overlay (list + info panel) ---- */
const AC_INSTANCES = new Set(); // live completions, for settings-driven refresh
let _activeAC = null; // the instance whose popup showed last (wiki-add target)
let _lastPromptAC = null; // v0.6.0: last focused real prompt textarea's AC (quick LoRA trigger insert)

/* drop instances whose input left the document (node removed / workflow swap) */
function reapDetachedInstances() {
	for (const ac of [...AC_INSTANCES]) {
		try {
			if (!ac.el.isConnected) ac.destroy();
		} catch {
			void 0;
		}
	}
}

/* refresh every live instance; detached ones get reaped instead */
function refreshAllInstances() {
	for (const ac of [...AC_INSTANCES]) {
		try {
			if (!ac.el.isConnected) {
				ac.destroy();
				continue;
			}
			ac.refreshPrefs();
		} catch (e) {
			console.error("[dbtags] refreshPrefs failed:", e);
		}
	}
}

/* shared query pipeline (real popup + styler lab use this exact path) */
function runQuery(term, word) {
	// v0.4.9 logic gate: the 搜索试验台 rides this entry (同一管线); boolean
	// results and parser errors come back through the same shape
	const _gate = gateProbe(term);
	if (_gate) return booleanQuery(_gate.body);
	const t0 = performance.now();
	const _pt0 = PERF_ON ? t0 : 0;
	let results = searchTags(word);
	const _tSearch = PERF_ON ? performance.now() : 0;
	let isFuzzy = false;
	const fuzzyMode = Config.get("fuzzy", "always");
	if (fuzzyMode !== "off") {
		const shouldFuzzy = fuzzyMode === "always" ||
			(!results.length && fuzzyMode === "fallback");
		if (shouldFuzzy) {
			const hits = bodySearch(term);
			if (results.length > 0 && fuzzyMode === "always") {
				const seen = new Set(results.map((r) => r.tag.name));
				for (const h of hits) {
					if (results.length >= 30) break;
					if (seen.has(h.tag.name)) continue;
					seen.add(h.tag.name);
					results.push(h);
					isFuzzy = true;
				}
			} else if (hits.length) {
				results = hits;
				isFuzzy = true;
			}
		}
	}
	if (PERF_ON) {
		const tEnd = performance.now();
		Perf.push({
			term,
			ms: pr1(tEnd - _pt0),
			hits: results.length,
			fuzzy: isFuzzy,
			seg: {
				scan: pr1(_lastSeg?.scan ?? 0),
				sort: pr1(_lastSeg?.sort ?? 0),
				fuzzyBody: pr1(tEnd - _tSearch),
			},
		});
	}
	dlog("D", `search "${term}" -> ${results.length}${isFuzzy ? " (body)" : ""} hits, ${Math.round((performance.now() - t0) * 10) / 10}ms`);
	if (!results.length) return { list: [], total: 0 };
	const lim = applyLimit(results, term);
	return { ...lim, isFuzzy };
}

/* one candidate row (no event wiring: caller adds onclick/hover) */
function buildItemRow(item, word) {
	const { tag, matchType, matchText, snippet } = item;
	const parts = [];
	if (matchType === "name") {
		const disp = dispName(tag.name);
		// lowercase the needle too: an uppercase query (e.g. "S") matched the
		// name search but indexOf on the lowercased display returned -1, and the
		// old substr(-1, len) split then moved the tag's last char to the front
		const needle = (_showNoUnder ? word.replace(/_/g, " ") : word).toLowerCase();
		const pos = needle ? disp.toLowerCase().indexOf(needle) : -1;
		if (pos >= 0) {
			parts.push(
				$el(
					"span.dbtags-ac-name",
					{},
					[
						$el("span", { textContent: disp.substr(0, pos) }),
						$el("span.dbtags-ac-highlight", { textContent: disp.substr(pos, needle.length) }),
						$el("span", { textContent: disp.substr(pos + needle.length) }),
					]
				)
			);
		} else {
			parts.push($el("span.dbtags-ac-name", { textContent: disp }));
		}
	} else {
		parts.push($el("span.dbtags-ac-name", { textContent: dispName(tag.name) }));
	}
	parts.push($el("span.dbtags-ac-count", { textContent: fmtCount(tag.post_count), title: String(tag.post_count) }));
	if ((matchType === "fuzzy" || matchType === "gram") && snippet) {
		const s = $el("span.dbtags-ac-snippet", { title: wikiText(tag).replace(/\[\[|\]\]/g, "") });
		if (snippet.hiStart != null && snippet.hiStart >= 0) {
			s.append(
				snippet.text.slice(0, snippet.hiStart),
				$el("span.dbtags-ac-snippet-hit", {
					textContent: snippet.text.slice(snippet.hiStart, snippet.hiEnd),
				}),
				snippet.text.slice(snippet.hiEnd)
			);
		} else {
			s.textContent = snippet.text;
		}
		parts.push(s);
	} else if (langIsZh()) {
		const ZH_HIT = { zhtag: "译名", aliases_zh: "新库别名", zh: "源站别名", py: "拼音命中", compat: "兼容写法", link: "wiki 链接", typo: "相似写法" };
		const primary = tag.zhtag || listField(tag.aliases_zh)[0] || listField(tag.zh)[0] || "";
		parts.push($el("span.dbtags-ac-zh", { textContent: primary }));
		if (ZH_HIT[matchType] && matchText && matchText !== primary) {
			parts.push($el("span.dbtags-ac-zh-src", { textContent: ` ${matchText}`, title: `命中来源：${ZH_HIT[matchType]}` }));
		}
	}
	const row = $el("div.dbtags-ac-item" + (RESCUE_TYPES[matchType] ? ".dbtags-ac-item--fuzzy" : ""), {}, parts);
	if (tag.cat === 4) row.classList.add("dbtags-ac-item--char");   // orange name (v0.4.6)
	return row;
}

/* one tag-group candidate row (no event wiring: caller adds onclick/hover) */
function buildGroupRow(g) {
	const row = $el("div.dbtags-ac-item.dbtags-ac-item--group", { title: `tag_group:${g.n}` });
	row.append(
		$el("span.dbtags-ac-g-ico", { textContent: "▣" }),
		$el("span.dbtags-ac-name", { textContent: g.zh || ("tag_group:" + g.n) }),
		$el("span.dbtags-ac-zh", { textContent: g.zh ? " " + g.n.replace(/_/g, " ") : "" }),
		$el("span.dbtags-ac-count", { textContent: String(groupTotal(g)), title: "组内成员数" }),
	);
	return row;
}

/* v0.6.0: LoRA candidate rows (one row per logical LoRA; versions expand) */
function buildLoraRow(it, opts = {}) {
	const row = $el("div.dbtags-ac-item.dbtags-ac-lora");
	const thumbUrl = Config.get("loraPreview", "true") !== "false" ? loraPreviewUrl(it) : "";
	const ph = () => $el("span.dbtags-ac-lora-thumb.dbtags-ac-lora-thumb--ph", {
		textContent: (it.name || "?").slice(0, 1).toUpperCase(),
	});
	if (thumbUrl) {
		const img = $el("img.dbtags-ac-lora-thumb", { src: thumbUrl, loading: "lazy", alt: "" });
		img.onerror = () => img.replaceWith(ph());
		row.append(img);
	} else {
		row.append(ph());
	}
	const meta = [];
	if (it.trigger) meta.push(it.trigger);
	if (it.epoch != null) meta.push(`e${it.epoch}`);
	row.append($el("span.dbtags-ac-name", { textContent: it.name }));
	row.append($el("span.dbtags-ac-zh", { textContent: meta.join(" · ") }));
	const tags = loraTopTags(it, 2);
	if (tags.length) {
		row.append($el("span.dbtags-ac-lora-tags", { textContent: tags.join(" ") }));
	}
	const nver = (it.versions || []).length;
	if (nver > 1) {
		const chip = $el("button.dbtags-ac-lora-ver", {
			type: "button",
			textContent: `×${nver}`,
			title: "展开/收起各 epoch 版本",
		});
		if (opts.expanded) chip.classList.add("dbtags-ac-lora-ver--open");
		row.append(chip);
	}
	return row;
}

function buildLoraVersionRow(it, v) {
	const row = $el("div.dbtags-ac-item.dbtags-ac-lora.dbtags-ac-lora-sub");
	row.append($el("span.dbtags-ac-lora-subdot", { textContent: "↳" }));
	const label = v.epoch != null ? `e${v.epoch}` : (v.file || "").replace(/^.*\//, "").replace(/\.[^.]+$/, "");
	row.append($el("span.dbtags-ac-name", { textContent: label }));
	row.append($el("span.dbtags-ac-zh", { textContent: (v.file || "").replace(/^.*\//, "") }));
	if (v.steps != null) row.append($el("span.dbtags-ac-count", { textContent: `${v.steps} 步` }));
	return row;
}

/* fix3: 组目录页卡片（自适应多列栅格; button 形态, all:unset 防宿主注入竖字) */
function buildGroupCard(g) {
	const card = $el("button.dbtags-ac-gcard", { title: `tag_group:${g.n}`, type: "button" });
	card.append(
		$el("span.dbtags-ac-gcard-h", {}, [
			$el("span.dbtags-ac-gcard-ico", { textContent: "▣" }),
			$el("span.dbtags-ac-gcard-zh", { textContent: g.zh || ("tag_group:" + g.n) }),
			$el("span.dbtags-ac-gcard-cnt", { textContent: String(groupTotal(g)), title: "组内成员数" }),
		]),
		$el("span.dbtags-ac-gcard-en", { textContent: g.n.replace(/_/g, " ") }),
	);
	return card;
}

class DBTagsAutoComplete {
	constructor(el, widget) {
		this.el = el;
		this.widget = widget ?? null;
		this.helper = new CaretHelper(el, () => app.canvas.ds.scale);
		AC_INSTANCES.add(this);
		this.showSummary = Config.get("showSummary", "true") !== "false";
		this.showImage = Config.get("showImage", "true") !== "false";
		this.showLinks = Config.get("showLinks", "true") !== "false";
		this.showWiki = Config.get("showWiki", "true") !== "false";
		this.panelImg = Config.get("panelImg", "false") !== "false";
		this.list = $el("div.dbtags-ac-list");
		this.panelStack = $el("div.dbtags-ac-panelstack");
		this.mainPanel = this.#createPanel(false);
		this.navPanels = [];
		this.panelStack.append(this.mainPanel.el);
		this.wrap = $el("div.dbtags-ac-wrap", {}, [this.list, this.panelStack]);
		this.#syncPanelMode();
		if (!this.showWiki || _hudOn) this.panelStack.style.display = "none";
		this.selected = null;
		this.current = [];
		this._addedTags = new Set();
		this._toastEl = null;
		this._toastTimer = null;
		this._hKeydown = this.#onKeyDown.bind(this);
		this._hKeyup = this.#onKeyUp.bind(this);
		this._hClick = this.#hide.bind(this);
		this._hBlur = () =>
			setTimeout(() => {
				// keep open when the click landed inside our own UI (toggles, image, HUD)
				if (this._lastDownTarget && (this.wrap.contains(this._lastDownTarget) || this._lastDownTarget.closest?.(".dbtags-ac-hud, .dbtags-ac-hud-ball"))) return;
				this.#hide();
			}, 150);
		this._hDocDown = this.#onDocDown.bind(this);
		// popup must follow ANY content change, not just physical keypresses:
		// 'input' covers IME composition commits (Chinese/Japanese via key="Process"
		// never reach #onKeyUp), paste, cut, drag-drop and autocorrect; the explicit
		// compositionend guarantees the final committed text re-runs the search.
		this._dbtagsSuppress = 0;
		this._dbtagsSuppressUntil = 0;
		this._hInput = () => {
			if (this._dbtagsSuppress || performance.now() < this._dbtagsSuppressUntil) return;
			this.#scheduleUpdate();
		};
		this._hComposition = () => {
			if (this._dbtagsSuppress || performance.now() < this._dbtagsSuppressUntil) return;
			this.#scheduleUpdate();
		};
		this.el.addEventListener("keydown", this._hKeydown);
		this.el.addEventListener("keyup", this._hKeyup);
		this.el.addEventListener("input", this._hInput);
		this.el.addEventListener("compositionend", this._hComposition);
		this.el.addEventListener("click", this._hClick);
		this.el.addEventListener("blur", this._hBlur);
		document.addEventListener("mousedown", this._hDocDown);
	}

	/* programmatic prompt edits (LoRA trigger add/remove) must not leave or
		   reopen the tag completion popup */
	dismiss() {
		this.#hide();
	}

	destroy() {
		AC_INSTANCES.delete(this);
		if (_activeAC === this) _activeAC = null;
		clearTimeout(this._bodyTimer);
		clearTimeout(this._rescueTimer);
		this._bodyTimer = this._rescueTimer = null;
		hideLinkPreview();
		_linkPrevEl?.remove();
		_linkPrevEl = null;
		this.el.removeEventListener("keydown", this._hKeydown);
		this.el.removeEventListener("keyup", this._hKeyup);
		this.el.removeEventListener("input", this._hInput);
		this.el.removeEventListener("compositionend", this._hComposition);
		this.el.removeEventListener("click", this._hClick);
		this.el.removeEventListener("blur", this._hBlur);
		document.removeEventListener("mousedown", this._hDocDown);
		this.#closeImageCard();
		this.wrap?.remove();
	}

	#createPanel(isNav) {
		const p = { el: $el("div.dbtags-ac-panel"), tag: null, _imgTimer: null };
		p.head = $el("div.dbtags-ac-panel-head");
		p.title = $el("div.dbtags-ac-panel-title");
		p.insert = $el("span.dbtags-ac-plus", {
			textContent: "+",
			title: "插入当前 tag 到输入框",
			onclick: (e) => {
				e.stopPropagation();
				if (p.tag) this.insertWikiTag(p.tag.name, p.insert);
			},
		});
		p.head.append(p.title, p.insert);
		if (isNav) {
			// nav panels have a close button (closes this panel and everything right of it)
			p.close = $el("button.dbtags-ac-close", {
				textContent: "×",
				title: "关闭此栏",
				onclick: (e) => {
					e.stopPropagation();
					this.#closeNavAt(p);
				},
			});
			p.head.append(p.close);
		}
		p.summary = $el("div.dbtags-ac-panel-summary");
		p.links = $el("div.dbtags-ac-panel-links");
		p.img = $el("img.dbtags-ac-panel-img");
		p.imgph = $el("div.dbtags-ac-imgph");
		p.imgph.style.display = "none";
		p.gm = $el("div.dbtags-ac-panel-gm");
		p.el.append(p.head, p.gm, p.summary, p.links, p.img, p.imgph);
		return p;
	}

	#renderPanel(p, tag, hl) {
		if (!tag || _hudOn) return; // HUD mode: the floating window owns the wiki content
		p.tag = tag;
		p.title.textContent = `${dispName(tag.name)}  ${fmtCount(tag.post_count)}`;
		p.insert.textContent = this._addedTags.has(tag.name) ? "✓" : "+";
		this.#renderMemberOf(p.gm, tag.name);
		if (this.showSummary) {
			this.#renderSummary(p, wikiText(tag) || "(无 wiki 正文)", hl || this._highlightTerms);
			p.summary.style.display = "";
		} else {
			p.summary.style.display = "none";
		}
		if (this.showLinks) {
			this.#renderLinks(p, tag);
		} else {
			p.links.replaceChildren();
			p.links.style.display = "none";
		}
		clearTimeout(p._imgTimer);
		if (this.showWiki) {
			p._imgTimer = setTimeout(() => this.#loadImage(p, tag), 120);
		} else {
			p.img.onload = p.img.onerror = null;
			p.img.onmouseenter = null;
			p.img.onmouseleave = null;
			p.img.src = "";
			p.img.style.display = "none";
			if (p.imgph) p.imgph.style.display = "none";
		}
	}

	/* pull all panel prefs from storage and apply live (settings onChange path) */
	refreshPrefs() {
		const lang = Config.get("lang", "zh");
		const langChanged = this._lastLang !== lang;
		this._lastLang = lang;
		this.showSummary = Config.get("showSummary", "true") !== "false";
		this.showImage = Config.get("showImage", "true") !== "false";
		this.showLinks = Config.get("showLinks", "true") !== "false";
		this.showWiki = Config.get("showWiki", "true") !== "false";
		this.panelImg = Config.get("panelImg", "false") !== "false";
		this.panelStack.style.display = this.showWiki && !_hudOn ? "" : "none";
		this.#syncPanelMode();
		if (this.selected) this.#renderPanel(this.mainPanel, this.selected.tag);
		if (this.showWiki && this.#visible()) this.#place();
		// language switch swaps the wiki text under the same query term: rebuild
		// the open list + panel or stale zh snippets/zh column remain (wrong
		// highlight positions) and the panel cannot find the old-language term
		if (langChanged && this.#visible() && this.#token()) this.#update();
	}

	/* image-priority (old fixed quotas) vs text-priority (flex) panel layout */
	#syncPanelMode() {
		this.wrap.classList.toggle("dbtags-ac-imgprior", this.panelImg);
	}

	#renderLinks(p, tag) {
		p.links.replaceChildren();
		const links = tag.links || [];
		if (!links.length) {
			p.links.style.display = "none";
			return;
		}
		p.links.style.display = "";
		for (const l of links) {
			const lab = linkLabel(l.n, l.t);
			const cap = $el("span.dbtags-ac-link" + (this._addedTags.has(l.n) ? ".dbtags-ac-link--added" : ""), { title: l.n });
			if (isCharTag(l.n)) cap.classList.add("dbtags-ac-link--char");
			const plus = $el("span.dbtags-ac-plus", {
				textContent: this._addedTags.has(l.n) ? "✓" : "+",
				title: "添加（光标处未完成的搜索词会被顶替）",
				onclick: (e) => {
					e.stopPropagation();
					this.insertWikiTag(l.n, plus);
				},
			});
			cap.append(plus, lab.main);
			if (lab.en) cap.append($el("span.dbtags-ac-link-en", { textContent: ` (${lab.en})` }));
			cap.addEventListener("click", (e) => {
				e.stopPropagation();
				if (e.ctrlKey || e.metaKey) this.insertWikiTag(l.n, plus);
				else this.#navTo(l.n);
			});
			cap.addEventListener("mouseenter", (e) => this.#showPreview(l.n, e));
			cap.addEventListener("mouseleave", () => this.#hidePreview());
			p.links.append(cap);
		}
	}

	/* quick-add (panel + buttons, HUD +, Ctrl/Cmd-click on any wiki link):
	a half-typed SEARCH FRAGMENT at the caret (e.g. 枪) is junk once a real
	tag is picked, so the add REPLACES it; but when the caret word is itself
	an existing tag (e.g. gun) the user meant it -> insert before it.
	plusEl = the chip to tick when given. */
	insertWikiTag(name, plusEl) {
		const caret = this.el.selectionStart;
		const before = this.el.value.substring(0, caret);
		const m = before.match(/([^,;"|{}()\n。！？，、；：]+)$/);
		let tokenStart = m ? caret - m[0].length : caret;
		if (m) {
			// skip leading whitespace of the token so we insert right before the word
			const lead = m[0].match(/^\s+/);
			if (lead) tokenStart += lead[0].length;
		}
		const tokenRaw = this.el.value.slice(tokenStart, caret);
		const realTag = !!tokenRaw && !!index && getTagMap().has(normName(tokenRaw));
		const selEnd = tokenRaw && !realTag ? caret : tokenStart;
		const prevChar = before[tokenStart - 1];
		const sep = prevChar === " " || prevChar === "\t" ? ", " : ",";
		const ins = insertable(name) + sep;
		// clicking a HUD/panel + button blurs the textarea; execCommand then
		// ignored the programmatic selection and appended at the old caret
		// (chaoduan + microskirt). Focus first so the range replacement sticks.
		this.el.focus();
		this.el.selectionStart = tokenStart;
		this.el.selectionEnd = selEnd;
		let pasted = true;
		try {
			if (!document.execCommand("insertText", false, ins)) pasted = false;
		} catch (e) {
			pasted = false;
		}
		if (!pasted) {
			this.el.setRangeText(ins, tokenStart, selEnd, "end");
		}
		this.el.selectionStart = this.el.selectionEnd = tokenStart + ins.length;
		this.el.focus();
		this.#sync();
		dlog("D", "insert ahead", name, "->", this.el.value);
		if (!plusEl) return;
		// mark as added (visited style) + short "已添加" hint, keep the panel open
		this._addedTags.add(name);
		plusEl.textContent = "✓";
		const cap = plusEl.closest(".dbtags-ac-link");
		if (cap) cap.classList.add("dbtags-ac-link--added");
		const tip = $el("span.dbtags-ac-added-tip", { textContent: "已添加" });
		plusEl.after(tip);
		setTimeout(() => tip.remove(), 1500);
	}

	#renderMemberOf(box, name) {
		if (box) renderMemberChips(box, name, (short) => this.#openGroup(short));
	}

	#renderSummary(p, text, hl) {
		renderWikiBody(p.summary, text, hl || [], {
			onLink: (t, e) => {
				if (e && (e.ctrlKey || e.metaKey)) this.insertWikiTag(t);
				else this.#navTo(t);
			},
			onGroup: (short) => this.#openGroup(short),
			onHover: (t, e) => (t ? this.#showPreview(t, e) : this.#hidePreview()),
		});
	}

	#armFetch(p, tag) {
		if (!p.imgph) return;
		if (Config.get("fetchImg", "true") !== "true") {
			p.imgph.style.display = "none";
			return;
		}
		const trigger = Config.get("fetchTrigger", "click");
		p.imgph.style.display = "";
		if (trigger === "click") {
			p.imgph.textContent = "正在检查缓存…";
			p.imgph.style.cursor = "default";
			p.imgph.onclick = null;
			void this.#checkCachedPanel(p, tag);
		} else {
			p.imgph.textContent = "正在联网获取预览图…";
			p.imgph.style.cursor = "default";
			p.imgph.onclick = null;
			void this.#fetchPreview(p, tag);
		}
	}

	async #checkCachedPanel(p, tag) {
		const ratings = Config.get("fetchRatings", "general,sensitive,questionable,explicit") || "general,sensitive,questionable,explicit";
		const q = `tag=${encodeURIComponent(tag.name)}&ratings=${encodeURIComponent(ratings)}`;
		try {
			const r = await fetch("/dbtags/fetch?" + q, { cache: "no-store" });
			const st = await r.json().catch(() => ({}));
			if (p.tag !== tag || !p.el.isConnected) return;
			if (st.state === "hit" && st.url) {
				return this.#showFetchedPanel(p, tag, st.url);
			}
			if (st.state === "miss") {
				p.imgph.textContent = st.reason === "filtered"
					? "候选图都不合适，可换个 rating 再试" : "没有找到可用预览图";
				p.imgph.style.cursor = "default";
				return;
			}
			if (st.state === "queued" || st.state === "running") {
				return void this.#fetchPreview(p, tag);
			}
		} catch (e) { /* fall through to click */ }
		if (p.tag !== tag || !p.el.isConnected) return;
		p.imgph.textContent = "点击获取预览图";
		p.imgph.style.cursor = "pointer";
		p.imgph.onclick = () => void this.#fetchPreview(p, tag);
	}

	#showFetchedPanel(p, tag, url) {
		if (p.tag !== tag) return;
		p._fetching = false;
		p.imgph.style.display = "none";
		p.imgph.onclick = null;
		p.img.onload = () => { p.img.style.display = ""; };
		p.img.onerror = () => {
			p.img.style.display = "none";
			p.imgph.textContent = "图片加载失败";
			p.imgph.style.display = "";
		};
		p.img.onmouseenter = () => this.#imgHoverIn(tag, p.img);
		p.img.onmouseleave = () => this.#imgHoverOut();
		p.img.onclick = () => this.#openImageCard(tag, p.img);
		p.img.dataset.largeUrl = url;
		p.img.src = url;
	}

	#loadImage(p, tag) {
		if (p.tag !== tag) return; // panel moved on meanwhile
		const hideImg = () => {
			p.img.onload = p.img.onerror = null;
			p.img.onmouseenter = null;
			p.img.onmouseleave = null;
			p.img.onclick = null;
			p.img.src = "";
			p.img.style.display = "none";
		};
		if (!this.showImage) {
			hideImg();
			if (p.imgph) p.imgph.style.display = "none";
			return;
		}
		if (!tag.images || !tag.images.length) {
			hideImg();
			this.#armFetch(p, tag);
			return;
		}
		if (p.imgph) p.imgph.style.display = "none";
		const mode = Config.get("imgMode", "large");
		const base = `/dbtags/image?tag=${encodeURIComponent(tag.name)}&v=${IMG_V}&size=`;
		p.img.dataset.largeUrl = base + "large";
		const setSrc = (size) => {
			p.img.onload = () => {
				p.img.style.display = "";
				if (p.imgph) p.imgph.style.display = "none";
			};
			p.img.onerror = () => {
				p.img.style.display = "none";
				this.#armFetch(p, tag); // manifest said image exists but file is gone
			};
			p.img.src = base + size;
		};
		p.img.onmouseenter = () => this.#imgHoverIn(tag, p.img);
		p.img.onmouseleave = () => this.#imgHoverOut();
		p.img.onclick = () => this.#openImageCard(tag, p.img);
		setSrc(mode === "small" ? "small" : "large");
	}

	async #fetchPreview(p, tag) {
		if (p.tag !== tag || !this.showImage || !p.el.isConnected) return;
		if (p._fetching) return;
		p._fetching = true;
		p.imgph.style.display = "";
		p.imgph.textContent = "正在联网获取预览图…";
		const ratings = Config.get("fetchRatings", "general,sensitive,questionable,explicit") || "general,sensitive,questionable,explicit";
		const show = (url) => this.#showFetchedPanel(p, tag, url);
		const miss = (reason) => {
			p._fetching = false;
			p.imgph.textContent = reason === "noresults" ? "没有找到可用预览图"
				: reason === "filtered" ? "候选图都不合适，可换个 rating 再试"
				: "联网获取失败";
		};
		try {
			const r = await fetch("/dbtags/fetch", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ tag: tag.name, ratings, cat: tag.cat }),
			});
			const j = await r.json().catch(() => ({}));
			if (j.state === "hit" && j.url) return show(j.url);
			if (j.state === "miss") return miss(j.reason);
			if (!r.ok && j.state !== "queued") return miss("network");
		} catch (e) {
			return miss("network");
		}
		const q = `tag=${encodeURIComponent(tag.name)}&ratings=${encodeURIComponent(ratings)}`;
		for (let i = 0; i < 40; i++) {
			await new Promise((res) => setTimeout(res, 600));
			if (p.tag !== tag || !p.el.isConnected) {
				p._fetching = false;
				return;
			}
			try {
				const sr = await fetch("/dbtags/fetch?" + q, { cache: "no-store" });
				const st = await sr.json().catch(() => ({}));
				if (st.state === "hit" && st.url) return show(st.url);
				if (st.state === "miss") return miss(st.reason);
			} catch (e) { /* transient */ }
		}
		miss("timeout");
	}

	#token() {
		const before = this.helper.getBeforeCursor();
		if (!before?.length) return null;
		// Break only on tag separators + brackets/quotes and on FULL-WIDTH CJK
		// sentence punctuation. ASCII ':' '.' '!' '?' are deliberately NOT
		// separators: 200+ real emoticon/IP tags embed them (:d :3 >:(  ...  ._
		// s.e.e.s e.g.o) and must stay typeable. A weight fragment like
		// "tag:1.05" therefore remains a single token -> it simply matches nothing
		// (no box), which is the correct outcome, without sacrificing those tags.
		const m = before.match(/([^,;"|{}()\n。！？，、；：]+)$/);
		if (!m) return null;
		const raw = m[0].replace(/^\s+/, "");
		if (!raw) return null;
		// word: spaces -> underscores, used for tag-name matching
		// raw: original text kept for phrase/wiki matching
		return { raw, word: raw.replace(/\s/g, "_") };
	}

	/* ---- tag-group trigger (P19): 组: / zu: / group: / tg: (ASCII or full-width colon, case-insensitive) ----
	   While the prefix fragment is live before the caret, the candidate list
	   lists the 91 groups; Enter/click consumes the fragment and opens the
	   floating group browser (independent of this popup's #hide lifecycle so
	   picking a whole set of words survives inserts). */
	#groupQuery() {
		const before = this.helper.getBeforeCursor();
		if (!before?.length) return null;
		const m = before.match(/((?:组|zu|tag[\s_]*group|group|tg)[:：][^,;"|{}()\n。！？，、；:：]*)$/i);
		if (!m) return null;
		const i = before.length - m[0].length;
		if (i > 0 && !/[,;"|{}()\n。！？，、；\s]/.test(before[i - 1])) return null;
		/* fix21/fix29: also strip the tag group: / tag_group: spelled-out variants
		   and the zu:/tg: short aliases, so "Tag group:Sex acts", "zu:裙" or "tg:裙"
		   all land in the group trigger like 组: and group: */
		return { frag: m[0], rest: m[0].replace(/^(?:组|zu|tag[\s_]*group|group|tg)[:：]/i, "").trim(), i, end: before.length };
	}

	#consumeGroupTrigger() {
		const gq = this._gq;
		this._gq = null;
		if (!gq) return false;
		const caret = this.el.selectionStart;
		if (caret < gq.end) return false; // caret moved back since the query
		this.el.focus();
		this.el.setRangeText("", caret - gq.frag.length, caret, "end");
		this.#sync();
		return true;
	}

	#renderGroups(rest) {
		const kw = rest.toLowerCase();
		const list = _groups
			.filter((g) => !kw
				|| g.zh.includes(kw)
				|| g.n.includes(kw)
				|| g.n.replace(/_/g, " ").includes(kw))
			.sort((a, b) => groupHit(b) - groupHit(a) || groupTotal(b) - groupTotal(a));
		// fix3: 首行固定「全部组…」——直接回车即开目录页
		const allRow = $el("div.dbtags-ac-item.dbtags-ac-item--group", { title: "打开组浏览器（全部组目录）" });
		allRow.append(
			$el("span.dbtags-ac-g-ico", { textContent: "▣" }),
			$el("span.dbtags-ac-name", { textContent: "全部组…" }),
			$el("span.dbtags-ac-zh", { textContent: " 打开组浏览器目录" }),
			$el("span.dbtags-ac-count", { textContent: _groups && _groups.length ? `${_groups.length} 组` : "…" }),
		);
		const allItem = { all: true, el: allRow };
		allRow.addEventListener("click", (e) => {
			e.stopPropagation();
			this.#openAllGroups();
		});
		allRow.addEventListener("mouseenter", () => this.#setSelected(allItem));
		this.current = [allItem, ...list.map((g) => {
			const row = buildGroupRow(g);
			const item = { group: g, el: row };
			row.addEventListener("click", (e) => {
				e.stopPropagation();
				this.#openGroup(g.n);
			});
			row.addEventListener("mouseenter", () => this.#setSelected(item));
			return item;
		})];
		const rows = this.current.map((it) => it.el);
		if (!list.length) {
			/* fix23: self-diagnosing empty hit - shows the loaded group count inline so a
			   stale-cached js (trigger dead -> this row never appears) or a dead groups
			   fetch (count 0) is visible without opening the console */
			rows.push($el("div.dbtags-ac-empty", {
				title: "诊断：出现本行=组触发已生效；「已加载 0 组」=组数据没到位；「已加载91组」=触发与数据都正常",
				textContent: `未匹配到组「${rest}」（已加载 ${_groups ? _groups.length : 0} 组）；短写 group:${rest} 同试 · 「全部组…」打开目录页`,
			}));
		} else {
			rows.push($el("div.dbtags-ac-empty", { textContent: `共 ${list.length} 组 · 「全部组…」= 目录页；回车/点击打开组，组内点成员加词` }));
		}
		this.list.replaceChildren(...rows);
		if (!this.wrap.isConnected) document.body.append(this.wrap);
		this.wrap.style.display = "";
		_activeAC = this;
		this.#place();
		this.#setSelected(this.current[0]);
	}

	/* ---- v0.6.0 LoRA completion (lora:/lo:/<lora:) ---- */
	#loraQuery() {
		const before = this.helper.getBeforeCursor();
		if (!before?.length) return null;
		const m = before.match(/((?:<)?lora|lo)[:：]([^,;"|{}()\n。！？，、；:：]*)$/i);
		if (!m) return null;
		const i = before.length - m[0].length;
		if (i > 0 && !/[,;"|{}()\n。！？，、；：\s]/.test(before[i - 1])) return null;
		return {
			frag: m[0],
			rest: (m[2] || "").trim(),
			syntax: m[0].startsWith("<"),
			start: i,
			end: before.length,
		};
	}

	#toggleLoraExpand(lora) {
		if (!lora) return;
		this._loraExpanded = this._loraExpanded || new Set();
		if (this._loraExpanded.has(lora.file)) this._loraExpanded.delete(lora.file);
		else this._loraExpanded.add(lora.file);
		if (this._lq) this.#renderLoras(this._lq.rest, this._lq.syntax);
	}

	#renderLoras(rest, syntax) {
		const seq = (this._loraSeq = (this._loraSeq || 0) + 1);
		const kw = (rest || "").toLowerCase();
		const render = () => {
			if (seq !== this._loraSeq) return;
			const all = _loras || [];
			const filtered = all.filter((it) => {
				if (!kw) return true;
				const hay = [
					it.name, it.dir, it.file, it.trigger,
					...(it.triggers || []),
					...((it.top_tags || []).map((x) => Array.isArray(x) ? x[0] : String(x))),
				].join(" ").toLowerCase();
				return hay.includes(kw);
			}).sort((a, b) => loraFavFirstSort(a, b));
			const rows = [];
			const items = [];
			for (const it of filtered) {
				const expanded = this._loraExpanded?.has(it.file);
				const row = buildLoraRow(it, { expanded, syntax });
				const item = { lora: it, version: null, el: row };
				row.addEventListener("click", (e) => {
					if (e.target.closest(".dbtags-ac-lora-ver")) return;
					this.#setSelected(item);
					this.#insertLora(item);
				});
				row.addEventListener("mouseenter", () => this.#setSelected(item));
				const chip = row.querySelector(".dbtags-ac-lora-ver");
				if (chip) chip.addEventListener("click", (e) => {
					e.stopPropagation();
					this.#toggleLoraExpand(it);
				});
				rows.push(row);
				items.push(item);
				if (expanded && (it.versions || []).length > 1) {
					for (const v of it.versions) {
						const sub = buildLoraVersionRow(it, v);
						const subItem = { lora: it, version: v, el: sub };
						sub.addEventListener("click", (e) => {
							e.stopPropagation();
							this.#setSelected(subItem);
							this.#insertLora(subItem);
						});
						sub.addEventListener("mouseenter", () => this.#setSelected(subItem));
						rows.push(sub);
						items.push(subItem);
					}
				}
			}
			if (!items.length) {
				const msg = _loraLoadError
					? "LoRA 服务不可用（请更新后端并重启 ComfyUI）"
					: (_loras ? "没有匹配的 LoRA" : "正在扫描 LoRA…");
				rows.push($el("div.dbtags-ac-empty", { textContent: msg }));
			} else {
				rows.push($el("div.dbtags-ac-empty", {
					textContent: `共 ${filtered.length} 个 LoRA · Enter 插入 · Shift+Enter 展开版本/插路径 · ×N 展开`,
				}));
			}
			this.list.replaceChildren(...rows);
			if (!this.wrap.isConnected) document.body.append(this.wrap);
			this.wrap.style.display = "";
			_activeAC = this;
			this.#place();
			this.current = items;
			if (items.length) this.#setSelected(items[0]);
			else this.selected = null;
		};
		if (_loras) {
			render();
			return;
		}
		this.#showEmpty("正在扫描 LoRA…");
		ensureLoras().then(render).catch(render);
	}

	#insertLora(item, modeOverride = "") {
		const lora = item && item.lora;
		if (!lora) return;
		const ver = item.version
			|| (lora.versions || []).find((v) => v.file === lora.file)
			|| { file: lora.file, epoch: lora.epoch };
		const lq = this._lq || this.#loraQuery();
		const strength = cfgFloat("loraStrength", 0.8);
		let mode = modeOverride || (lq?.syntax ? "a1111" : Config.get("loraInsert", "trigger"));
		const trigger = lora.trigger || lora.name;
		const topN = Math.max(1, Math.min(32, Math.round(Config.getNum("loraTopN", 8))));
		const topTags = loraTopTags(lora, topN);
		const syntax = `<lora:${String(ver.file || lora.file).replace(/\.[^./]+$/, "")}:${strength}>`;
		let text;
		if (mode === "path") text = ver.file || lora.file;
		else if (mode === "a1111") text = syntax;
		else if (mode === "a1111+trigger") text = `${syntax}, ${trigger}`;
		else if (mode === "trigger_all") text = [trigger, ...topTags].join(", ");
		else text = trigger;
		const caret = this.el.selectionStart;
		const before = this.el.value.slice(0, caret);
		let start = caret;
		const m = before.match(/((?:<)?lora|lo)[:：]([^,;"|{}()\n。！？，、；:：]*)$/i);
		if (m) {
			const i = before.length - m[0].length;
			if (i === 0 || /[,;"|{}()\n。！？，、；：\s]/.test(before[i - 1])) start = i;
		}
		const after = this.el.value.slice(caret);
		const sep = mode === "path" || after.trim().startsWith(",") ? "" : ", ";
		const ins = text + sep;
		// same blur fix as insertWikiTag: buttons clicked with the mouse blur
		// the textarea before this runs
		this.el.focus();
		this.el.selectionStart = start;
		this.el.selectionEnd = caret;
		let pasted = true;
		try {
			if (!document.execCommand("insertText", false, ins)) pasted = false;
		} catch (e) {
			pasted = false;
		}
		if (!pasted) this.el.setRangeText(ins, start, caret, "end");
		this.el.selectionStart = this.el.selectionEnd = start + ins.length;
		this.el.focus();
		this.#sync();
		this.#hide();
		setTimeout(() => this.#update(), 120);
	}

	#renderLoraPanel(p, lora, version) {
		if (_hudOn) return;
		p.tag = null;
		p.title.textContent = `${lora.name}  LoRA`;
		if (p.insert) p.insert.style.display = "none";
		if (p.gm) { p.gm.replaceChildren(); p.gm.style.display = "none"; }
		p.summary.style.display = "";
		p.summary.replaceChildren();
		const ver = version || { file: lora.file, epoch: lora.epoch };
		p.summary.append($el("div.dbtags-ac-lora-line", {
			textContent: `底模：${lora.ckpt || "无匹配底模"}`,
		}));
		p.summary.append($el("div.dbtags-ac-lora-line", {
			textContent: `文件：${ver.file || lora.file}`,
		}));
		const chips = [];
		if (lora.trigger) {
			chips.push($el("span.dbtags-ac-link.dbtags-ac-lora-chip", {
				textContent: lora.trigger,
				title: "点击插入触发词",
				onclick: (e) => { e.stopPropagation(); this.insertWikiTag(lora.trigger); },
			}));
		}
		for (const row of (lora.top_tags || []).slice(0, Math.max(1, Math.round(Config.getNum("loraTopN", 8))))) {
			const tag = Array.isArray(row) ? row[0] : String(row);
			const cnt = Array.isArray(row) ? row[1] : null;
			if (!tag) continue;
			if (lora.trigger && normName(tag) === normName(lora.trigger)) continue;
			chips.push($el("span.dbtags-ac-link.dbtags-ac-lora-chip", {
				textContent: cnt != null ? `${tag} ${cnt}` : tag,
				title: "点击插入 tag",
				onclick: (e) => { e.stopPropagation(); this.insertWikiTag(tag); },
			}));
		}
		if (chips.length) p.summary.append($el("div.dbtags-ac-lora-chips", {}, chips));
		if ((lora.versions || []).length > 1) {
			p.summary.append($el("div.dbtags-ac-lora-line", {
				textContent: "版本：" + (lora.versions || []).map((v) => v.epoch != null ? `e${v.epoch}` : (v.file || "").replace(/^.*\//, "")).join(" · "),
			}));
		}
		{
			const bApply = $el("button.dbtags-ac-ip-chip.dl.dbtags-ac-lora-apply", {
				type: "button", textContent: "套用到 LoraLoader",
				title: "写入当前选中（或唯一的）LoraLoader 节点并插入触发词",
			});
			bApply.onclick = (e) => { e.stopPropagation(); quickApplyLora(lora, ver); };
			p.summary.append($el("div.dbtags-ac-lora-actions", {}, [bApply]));
		}
		p.links.replaceChildren();
		p.links.style.display = "none";
		clearTimeout(p._imgTimer);
		const url = loraPreviewUrl(lora);
		const pseudo = { name: lora.name, post_count: null };
		if (url && this.showImage) {
			p.imgph.style.display = "none";
			p.img.dataset.largeUrl = url;
			p.img.onload = () => { p.img.style.display = ""; };
			p.img.onerror = () => {
				p.img.style.display = "none";
				p.imgph.textContent = "预览图加载失败";
				p.imgph.style.display = "";
			};
			p.img.onmouseenter = () => this.#imgHoverIn(pseudo, p.img);
			p.img.onmouseleave = () => this.#imgHoverOut();
			p.img.onclick = () => this.#openImageCard(pseudo, p.img);
			p.img.src = url;
		} else {
			p.img.onload = p.img.onerror = null;
			p.img.onmouseenter = p.img.onmouseleave = p.img.onclick = null;
			p.img.src = "";
			p.img.style.display = "none";
			p.imgph.textContent = "暂无预览图";
			p.imgph.style.display = "";
			p.imgph.onclick = null;
			p.imgph.style.cursor = "default";
		}
	}

	#openGroup(short) {
		const g = getGroup(short);
		if (!g) {
			this.#showToast(short, "该标签组不在本地组目录里");
			return;
		}
		const consumed = this.#consumeGroupTrigger();
		openTagGroupBrowser(g, consumed ? this.el : null);
	}

	#openAllGroups() {
		const consumed = this.#consumeGroupTrigger();
		openTagGroupBrowser(null, consumed ? this.el : null);
	}

	#visible() {
		return this.wrap.isConnected && this.wrap.style.display !== "none";
	}

	#onKeyDown(e) {
		if (e.isComposing) return; // IME candidate stage owns the keys
		if (!this.#visible()) {
			// HUD 留空窗: the candidate popup is hidden but a list is still loaded,
			// so [ ] must keep moving the browsing position (the popup-visible gate
			// below would otherwise swallow them). Intercept ONLY the brackets —
			// arrows/caret keys stay native to the input in this state.
			if (_hudOn && this.current && this.current.length
				&& (e.key === "[" || e.key === "]")
				&& Config.get("bracketNav", "true") !== "false") {
				e.preventDefault();
				this.#move(e.key === "[" ? -1 : 1);
			}
			return;
		}
		switch (e.key) {
			case "ArrowUp":
				e.preventDefault();
				this.#move(-1);
				break;
			case "ArrowDown":
				e.preventDefault();
				this.#move(1);
				break;
			case "Home":
				e.preventDefault();
				if (this.current.length) this.#setSelected(this.current[0], true);
				break;
			case "End":
				e.preventDefault();
				if (this.current.length) this.#setSelected(this.current[this.current.length - 1], true);
				break;
			case "PageUp":
				e.preventDefault();
				this.#move(-8);
				break;
			case "PageDown":
				e.preventDefault();
				this.#move(8);
				break;
			case "[":
			case "]":
				// bracket nav: [ = up, ] = down (setting-off restores plain typing)
				if (Config.get("bracketNav", "true") === "false") break;
				e.preventDefault();
				this.#move(e.key === "[" ? -1 : 1);
				break;
			case "Tab":
				e.preventDefault();
				if (this.selected && this.current.length) this.#insert();
				else this.#hide(); // empty hint / nothing selected -> just dismiss
				break;
			case "Enter":
				// Only commit when a candidate is actually selected. In the
				// "无匹配 / 正文需输入完整短语" empty state selected===null, so the
				// old code preventDefault()ed the newline then #insert() no-op'd ->
				// the box stayed stuck and Enter did nothing. Here we instead dismiss
				// the popup and let Enter fall through to insert a real newline.
				if (e.ctrlKey && this.selected && this.selected.lora) {
					e.preventDefault();
					const it = this.selected;
					quickApplyLora(it.lora, it.version);
					this.#hide();
					setTimeout(() => this.#update(), 120);
					break;
				}
				if (e.shiftKey && this.selected && this.selected.lora) {
					e.preventDefault();
					const lora = this.selected.lora;
					if (!this.selected.version && (lora.versions || []).length > 1) {
						this.#toggleLoraExpand(lora);
					} else {
						this.#insertLora(this.selected, "path");
					}
					break;
				}
				if (!e.ctrlKey) {
					if (this.selected && this.current.length) {
						e.preventDefault();
						this.#insert();
					} else {
						this.#hide();
					}
				}
				break;
		}
	}

	#onDocDown(e) {
		this._lastDownTarget = e.target;
		if (this._imgCard && !this._imgCard.contains(e.target)) this.#closeImageCard();
		// clicks on the persistent HUD (and its body bubble) must not close the popup
		if (e.target.closest && e.target.closest(".dbtags-ac-hud")) return;
		if (this.#visible() && !this.wrap.contains(e.target)) {
			this.#hide();
		}
	}

	#onKeyUp(e) {
		if (this.#visible() && e.key === "Escape") {
			e.preventDefault();
			if (this.navPanels.length) {
				// close the rightmost wiki panel first, hide on the next Escape
				this.#closeRightmost();
				return;
			}
			this.#hide();
			return;
		}
		if (e.key.length > 1 && e.key !== "Delete" && e.key !== "Backspace") {
			return;
		}
		// bracket nav eats the keydown; keyup must not re-run #update (it resets to first item)
		if ((e.key === "[" || e.key === "]") && Config.get("bracketNav", "true") !== "false") {
			return;
		}
		this.#scheduleUpdate();
	}

	#scheduleUpdate(delay = 80) {
		clearTimeout(this._updateTimer);
		this._updateTimer = setTimeout(() => this.#update(), delay);
	}

	#move(dir) {
		if (!this.current.length) return;
		let idx = this.selected ? this.current.indexOf(this.selected) : -1;
		idx = (idx + dir + this.current.length) % this.current.length;
		this.#setSelected(this.current[idx], true);
	}

	#setSelected(item, scrollTo = false) {
		if (this.selected) this.selected.el.classList.remove("dbtags-ac-item--selected");
		this.selected = item;
		this.selected.el.classList.add("dbtags-ac-item--selected");
		if (scrollTo) {
			// manual list scroll: scrollIntoView({inline}) horizontally scrolls the
			// whole document when the popup overflows the viewport (eats the left edge)
			const el = this.selected.el;
			const top = el.offsetTop;
			const bottom = top + el.offsetHeight;
			if (top < this.list.scrollTop) {
				this.list.scrollTop = top;
			} else if (bottom > this.list.scrollTop + this.list.clientHeight) {
				this.list.scrollTop = bottom - this.list.clientHeight;
			}
		}
		// main panel always follows the selected candidate; nav panels are independent
		if (item.lora) {
			this.#renderLoraPanel(this.mainPanel, item.lora, item.version);
			hudFollowLora(item.lora, item.version);
		} else {
			this.#renderPanel(this.mainPanel, item.tag);
			hudFollow(item.tag, this._highlightTerms);
		}
	}

	/* ---- wiki navigation (P14): A = expand panels to the right, B = replace ---- */
	#navTo(name) {
		hideLinkPreview(); // v0.4.8: link is about to vanish in a re-render, drop its preview
		if (_hudOn) {
			_hud?.navigate(name); // HUD replaces the panel: navigation goes to the floating window
			return;
		}
		if (!this.showWiki) return;
		const tag = getTagMap().get(normName(name));
		if (!tag) {
			// not in the local database -> notify
			this.#showToast(name, "该 tag 未收录本地数据库");
			return;
		}
		const mode = Config.get("navMode", "A");
		let panel;
		if (mode === "B") {
			// B mode: clicking a link replaces the current nav panel (keep one)
			while (this.navPanels.length > 1) this.#closeRightmost();
			if (this.navPanels.length) {
				panel = this.navPanels[0];
			} else {
				panel = this.#createPanel(true);
				this.navPanels.push(panel);
				this.panelStack.append(panel.el);
			}
		} else {
			// A mode: open a new panel to the right (depth cap 3)
			if (this.navPanels.length >= 3) {
				panel = this.navPanels[this.navPanels.length - 1];
			} else {
				panel = this.#createPanel(true);
				this.navPanels.push(panel);
				this.panelStack.append(panel.el);
			}
		}
		this.#renderPanel(panel, tag, [name]);
		this.panelStack.scrollLeft = this.panelStack.scrollWidth;
		this.#place();
	}

	#closeNavAt(panel) {
		const idx = this.navPanels.indexOf(panel);
		if (idx < 0) return;
		const removed = this.navPanels.splice(idx);
		for (const p of removed) {
			p.el.remove();
		}
		this.#place();
	}

	#closeRightmost() {
		if (!this.navPanels.length) return;
		const p = this.navPanels.pop();
		p.el.remove();
		this.#place();
	}

	#showPreview(name, event) { showLinkPreview(name, event); } // v0.4.8: module-level card so the HUD wiki links can use it too

	#hidePreview() { hideLinkPreview(); }

	#imgHoverIn(tag, img) {
		clearTimeout(this._imgCloseTimer);
		this._imgCloseTimer = null;
		if (this._imgHoverTimer) return;
		this._imgHoverTimer = setTimeout(() => {
			this._imgHoverTimer = null;
			this.#openImageCard(tag, img);
		}, 180);
	}

	#imgHoverOut() {
		clearTimeout(this._imgHoverTimer);
		this._imgHoverTimer = null;
		if (this._imgCard && !this._imgCloseTimer) {
			this._imgCloseTimer = setTimeout(() => {
				this._imgCloseTimer = null;
				this.#closeImageCard();
			}, 260);
		}
	}

	#openImageCard(tag, anchor) {
		this.#closeImageCard();
		const url = (anchor && anchor.dataset && anchor.dataset.largeUrl)
			|| `/dbtags/image?tag=${encodeURIComponent(tag.name)}&v=${IMG_V}&size=large&r=${encodeURIComponent(Config.get("fetchRatings", "general,sensitive,questionable,explicit"))}`;
		const img = $el("img.dbtags-ac-imgcard-img", { src: url });
		img.onerror = () => this.#closeImageCard();
		const card = $el("div.dbtags-ac-imgcard", {}, [
			$el("div.dbtags-ac-imgcard-head", [
				$el("div.dbtags-ac-imgcard-title", {
				textContent: tag.post_count != null ? `${tag.name}  ${fmtCount(tag.post_count)}` : tag.name,
			}),
				$el("span.dbtags-ac-imgcard-x", { textContent: "×", onclick: () => this.#closeImageCard() }),
			]),
			img,
		]);
		card.onmouseenter = () => {
			clearTimeout(this._imgCloseTimer);
			this._imgCloseTimer = null;
		};
		card.onmouseleave = () => this.#imgHoverOut();
		document.body.append(card);
		this._imgCard = card;
		this.#placeImageCard(card, anchor);
		img.onload = () => {
			if (this._imgCard === card) this.#placeImageCard(card, anchor);
		};
		this._cardKey = (e) => {
			if (e.key === "Escape") this.#closeImageCard();
		};
		document.addEventListener("keydown", this._cardKey, true);
	}

	#placeImageCard(card, anchor) {
		const r = anchor.getBoundingClientRect();
		const cw = card.offsetWidth;
		const ch = card.offsetHeight;
		let left = r.right + 8;
		if (left + cw > innerWidth - 8) left = r.left - 8 - cw;
		if (left < 8) left = 8;
		card.style.left = left + "px";
		card.style.top = Math.min(Math.max(r.top, 8), Math.max(8, innerHeight - ch - 8)) + "px";
	}

	#closeImageCard() {
		clearTimeout(this._imgHoverTimer);
		clearTimeout(this._imgCloseTimer);
		this._imgHoverTimer = null;
		this._imgCloseTimer = null;
		this._imgCard?.remove();
		this._imgCard = null;
		if (this._cardKey) {
			document.removeEventListener("keydown", this._cardKey, true);
			this._cardKey = null;
		}
	}

	#showToast(title, text) {
		// independent element so mouseleave of the link can't close it
		hideLinkPreview();
		if (!this._toastEl) {
			this._toastEl = $el("div.dbtags-ac-preview");
			document.body.append(this._toastEl);
		}
		this._toastEl.replaceChildren(
			$el("div.dbtags-ac-preview-title", { textContent: title }),
			$el("div.dbtags-ac-preview-text", { textContent: text })
		);
		const r = this.wrap.getBoundingClientRect();
		this._toastEl.style.left = (r.right + 10) + "px";
		this._toastEl.style.top = (r.top + 10) + "px";
		this._toastEl.style.display = "block"; // fix: same class display:none trap as the preview card
		clearTimeout(this._toastTimer);
		this._toastTimer = setTimeout(() => {
			if (this._toastEl) this._toastEl.style.display = "none";
		}, 1800);
	}

	/* programmatic inserts only update the DOM; the frontend may sync
	   widget.value (what gets serialized on queue) solely on blur/change,
	   leaving the old text to re-appear on run. mirror it immediately. */
	#sync() {
		const v = this.el.value;
		const w = this.widget;
		if (w && w.value !== v) {
			w.value = v;
			w.callback?.(v, app.canvas, w.node);
		}
		this.el.dispatchEvent(new Event("input", { bubbles: true }));
		this.el.dispatchEvent(new Event("change", { bubbles: true }));
	}

	#insert() {
		if (!this.selected) return;
		if (this.selected.all) { this.#openAllGroups(); return; }
		if (this.selected.group) { this.#openGroup(this.selected.group.n); return; }
		if (this.selected.lora) { this.#insertLora(this.selected); return; }
		const tag = this.selected.tag;
		const token = this.#token();
		const caret = this.el.selectionStart;
		const val = this.el.value;
		/* Editing inside an existing word (delete "medium" from "medium breasts",
		   type "huge" before "breasts") must replace the whole current token on
		   BOTH sides of the caret. Consuming only the prefix before the caret
		   used to leave "breast" behind and insert a stray separator before it. */
		let suffixLen = 0;
		if (token) {
			const m = val.slice(caret).match(/^[^,;"|{}()\n。！？，、；：]+/);
			if (m) suffixLen = m[0].length;
		}
		const afterRest = val.slice(caret + suffixLen);
		const sep = !afterRest.trim().startsWith(SEPARATOR.trim()) ? SEPARATOR : "";
		const t0 = performance.now();
		this.helper.insertAtCursor(insertable(tag.name) + sep, -(token?.raw.length ?? 0), suffixLen);
		this.#sync();
		dlog("D", "insert", tag.name, "token was", token?.raw, "suffix", suffixLen, "耗时", Math.round(performance.now() - t0) + "ms");
		hudTyped(tag);
		this.#hide();
		setTimeout(() => this.#update(), 120);
	}

	async #update() {
		// amortized zombie reaping (every 8th popup update, one instance does it
		// for the whole registry)
		this._reapTick = (this._reapTick || 0) + 1;
		if (this._reapTick % 8 === 0) reapDetachedInstances();
		// tag-group trigger FIRST (组： full-width colon is a token delimiter in
		// #token(), so the prefix must be recognized on the raw before-cursor
		// text before the token guard can hide the popup)
		const gq = groupsOn() ? this.#groupQuery() : null;
		this._gq = gq;
		if (gq) {
			this._querySeq = (this._querySeq || 0) + 1;
			clearTimeout(this._bodyTimer);
			clearTimeout(this._rescueTimer);
			this._bodyTimer = this._rescueTimer = null;
			this._bodyPending = false;
			if (groupsLoaded()) this.#renderGroups(gq.rest);
			else {
				this.#showEmpty("标签组数据加载中…");
				onGroupsReady(() => this.#scheduleUpdate(0));
			}
			return;
		}
		this._gq = null;
		const lq = loraOn() ? this.#loraQuery() : null;
		this._lq = lq;
		if (lq) {
			this._querySeq = (this._querySeq || 0) + 1;
			clearTimeout(this._bodyTimer);
			clearTimeout(this._rescueTimer);
			this._bodyTimer = this._rescueTimer = null;
			this._bodyPending = false;
			this._rescuePending = false;
			this.#renderLoras(lq.rest, lq.syntax);
			return;
		}
		const token = this.#token();
		if (!token) {
			this.#hide();
			return;
		}
		if (!index) {
			// still loading: queue one retry for when it lands (typing also re-fires)
			if (!this._idxWaitQueued) {
				this._idxWaitQueued = true;
				onIndexReady(() => {
					this._idxWaitQueued = false;
					this.#scheduleUpdate(0);
				});
			}
			return;
		}
		// legacy '[' brackets are ignored (phrase-exact mode removed); search is plain substring now
		const term = token.raw.replace(/\[|\]/g, "").trim();
		const word = term.replace(/\s+/g, "_");
		// v0.4.9 logic gate: boolean mode skips phase1/2 (booleanQuery does its
		// own body scan synchronously); renderResults keeps applyLimit/limits
		this._gateActive = false;
		const _gate = gateProbe(term);
		if (_gate) {
			this._gateActive = true;
			const r = booleanQuery(_gate.body);
			if (r.error) {
				this.#showEmpty(r.error);
				return;
			}
			this._querySeq = (this._querySeq || 0) + 1;
			const seq = this._querySeq;
			clearTimeout(this._bodyTimer);
			clearTimeout(this._rescueTimer);
			this._bodyTimer = this._rescueTimer = null;
			this._bodyPending = false;
			this._rescuePending = false;
			if (r.list && r.list.length) this._highlightTerms = [];
			this.#renderResults(r.list, term, word, seq);
			return;
		}
		// terms used to highlight matches in the wiki panel
		this._highlightTerms = term ? [term] : [];
		this._querySeq = (this._querySeq || 0) + 1;
		const seq = this._querySeq;
		clearTimeout(this._bodyTimer);
		clearTimeout(this._rescueTimer);
		this._bodyTimer = this._rescueTimer = null;
		this._rescuePending = false;
		// phase 1: field scan only — the far more expensive body scan waits
		// for a typing pause (see #bodyPass)
		const t0 = performance.now();
		const results = searchTags(word);
		if (PERF_ON) {
			Perf.push({
				term,
				ms: pr1(performance.now() - t0),
				hits: results.length,
				fuzzy: false,
				seg: { scan: pr1(_lastSeg?.scan ?? 0), sort: pr1(_lastSeg?.sort ?? 0), fuzzyBody: 0 },
			});
		}
		this._baseResults = results;
		const fuzzyMode = Config.get("fuzzy", "always");
		const wantBody = !!term && fuzzyMode !== "off"
			&& (fuzzyMode === "always" || !results.length);
		this._bodyPending = wantBody;
		dlog("D", `search "${term}" -> ${results.length} field hits, ${Math.round((performance.now() - t0) * 10) / 10}ms`);
		this.#renderResults(results, term, word, seq);
		if (wantBody) {
			this._bodyTimer = setTimeout(() => this.#bodyPass(seq, term, word), BODY_IDLE_MS);
		}
	}

	/* phase 2: wiki-body scan + the old merge rules (dedup, 30 cap, fallback) */
	#bodyPass(seq, term, word) {
		this._bodyTimer = null;
		this._bodyPending = false;
		if (seq !== this._querySeq || !index) return; // typing resumed -> discard
		const t0 = performance.now();
		const hits = bodySearch(term);
		let merged = this._baseResults;
		if (merged.length > 0) {
			const seen = new Set(merged.map((r) => r.tag.name));
			merged = merged.slice();
			for (const h of hits) {
				if (merged.length >= 30) break;
				if (seen.has(h.tag.name)) continue;
				seen.add(h.tag.name);
				merged.push(h);
			}
		} else if (hits.length) {
			merged = hits;
		}
		if (PERF_ON) {
			const ms = pr1(performance.now() - t0);
			Perf.push({ term, ms, hits: merged.length, fuzzy: true, seg: { scan: 0, sort: 0, fuzzyBody: ms } });
		}
		dlog("D", `body "${term}" -> ${merged.length} merged, ${Math.round((performance.now() - t0) * 10) / 10}ms`);
		if (!merged.length && !this._gateActive) {
			// v0.5.1: exact-phrase body scan found nothing either - fall
			// through to the rescue chain instead of ending in a zero-hit
			// terminal state right away
			this._rescuePending = true;
			this._rescueTimer = setTimeout(() => this.#rescuePass(seq, term, word), RESCUE_IDLE_MS);
			this.#renderResults([], term, word, seq);   // refresh the waiting hint
			return;
		}
		this.#renderResults(merged, term, word, seq);
	}

	/* phase 3 (v0.5.1): the rescue chain - folded forms, wiki-link labels,
	   one-typo fields, body 2-gram proximity. Runs only after both the
	   field scan and the exact body scan came up empty. */
	#rescuePass(seq, term, word) {
		this._rescueTimer = null;
		this._rescuePending = false;
		if (seq !== this._querySeq || !index) return; // typing resumed -> discard
		const t0 = performance.now();
		const hits = rescueScan(term);
		if (PERF_ON) {
			Perf.push({ term, ms: pr1(performance.now() - t0), hits: hits.length, fuzzy: true, seg: { scan: 0, sort: 0, fuzzyBody: pr1(performance.now() - t0) } });
		}
		dlog("D", `rescue "${term}" -> ${hits.length} fallback hits, ${Math.round((performance.now() - t0) * 10) / 10}ms`);
		// empty -> re-render the zero-hit terminal states (quietLen hide,
		// mid-phrase hint); non-empty -> the rescue zones join the list
		this.#renderResults(this._baseResults.concat(hits), term, word, seq);
	}

	/* shared list renderer for both phases (seq-stale updates are dropped) */
	#renderResults(results, term, word, seq) {
		if (seq !== this._querySeq) return; // stale result, drop it
		// v0.5.1: rescue-zone items (folded/typo/body-fallback hits) bypass
		// the heat gate and cap - they are already capped and sorted inside
		// their own passes; mixing them into applyLimit would filter them out
		const main = [], rescue = [];
		for (const r of results) (RESCUE_TYPES[r.matchType] ? rescue : main).push(r);
		const { list, total, dropped, minPc } = applyLimit(main, term);
		if (!list.length && !rescue.length) {
			if (total > 0) {
				// hits existed but every one fell below the heat gate
				this.#showEmpty(this._bodyPending
					? "低于最低热度 — 正在检索 wiki 正文…"
					: "低于最低热度，换关键词或调低阈值（设置中心可调）");
				return;
			}
			this.#zeroHitState(term);
			return;
		}
		if (!list.length) {
			this.current = rescue;
		} else {
			this.current = list.concat(rescue);
		}
		const items = list.map((item) => {
			const row = buildItemRow(item, word);
			row.addEventListener("click", () => this.#insert());
			row.addEventListener("mouseenter", () => this.#setSelected(item));
			item.el = row;
			return row;
		});
		let rows = items;
		if (total > list.length) {
			rows.push($el("div.dbtags-ac-empty", {
				textContent: `共 ${total} 条，仅显示前 ${list.length} 条`,
			}));
		}
		if (dropped > 0) {
			rows.push($el("div.dbtags-ac-empty", {
				textContent: `另有 ${dropped} 条低于 ${minPc} 热度未显示（设置可调）`,
			}));
		}
		if (rescue.length) {
			// v0.5.1: fallback hits append after the main list in confidence
			// order - NO zone headers (user: 臃肿 in a fast-moving candidate
			// list; rows self-describe via the snippet highlight or the
			// hit-source badge at line end)
			rescue.sort((a, b) => (RESCUE_ORDER[a.matchType] - RESCUE_ORDER[b.matchType])
				|| (b.tag.post_count - a.tag.post_count));
			for (const item of rescue) {
				const row = buildItemRow(item, word);
				row.addEventListener("click", () => this.#insert());
				row.addEventListener("mouseenter", () => this.#setSelected(item));
				item.el = row;
				rows.push(row);
			}
		}
		this.list.replaceChildren(...rows);
		if (!this.wrap.isConnected) {
			document.body.append(this.wrap);
		}
		this.wrap.style.display = "";
		_activeAC = this;
		this.#place();
		// keep the user's current selection across the phase-2 rebuild
		const keep = this.selected && this.current.find((it) => it.tag.name === this.selected.tag.name);
		this.#setSelected(keep || this.current[0]);
	}

	/* v0.5.1: the zero-hit terminal states, extracted so both the main
	 * render and the rescue pass can land in them (quietLen mute, body
	 * hints, logic-gate line, mid-phrase hint, plain hide) */
	#zeroHitState(term) {
		// logic gate: an explicit query always gets a status line —
		// quietLen and the body-phrase hint must not swallow it
		if (this._gateActive) {
			this.#showEmpty("逻辑检索无匹配");
			return;
		}
		// v0.4.8 quiet: prose typing - a long cursor term with zero hits
		// closes the panel entirely instead of nagging 无匹配 or the
		// body-phrase hint every keystroke (user: 写小作文一直弹无匹配)
		const ql = parseInt(Config.get("quietLen", "6"), 10) || 0;
		if (ql > 0 && term.length >= ql) {
			this.#hide();
			return;
		}
		if (this._bodyPending) {
			// keep the box open with a hint; phase 2 replaces or hides it
			this.#showEmpty("无匹配 — 正在检索 wiki 正文…");
			return;
		}
		if (this._rescuePending) {
			// phase 3 (rescue chain) is on its way - keep waiting
			this.#showEmpty("无匹配 — 正在尝试相关叫法…");
			return;
		}
		// mid-phrase typing (has a space): keep the panel open with a hint
		if (term.includes(" ") && Config.get("fuzzy", "always") !== "off") {
			this.#showEmpty(`无匹配 — 正文需输入完整短语（${term}）`);
			return;
		}
		this.#hide();
	}

	#showEmpty(msg) {
		this.current = [];
		this.selected = null;
		this.list.replaceChildren(
			$el("div.dbtags-ac-empty", { textContent: msg })
		);
		if (!this.wrap.isConnected) {
			document.body.append(this.wrap);
		}
		this.wrap.style.display = "";
		_activeAC = this;
		this.#place();
	}

	#place() {
		// floating at the caret, offset to the RIGHT of the text with a gap,
		// vertical: below the caret line, flip above only when needed (sticky)
		const pos = this.helper.getCursorOffset();
		const viewW = window.innerWidth;
		const viewH = window.innerHeight;
		// panel stack may only take what the viewport has left after the list
		// (list width is dynamic in fit mode, so the CSS 360px guess is replaced live)
		if (this.showWiki) {
			const stackMax = Math.max(290, viewW - this.list.offsetWidth - 24);
			this.panelStack.style.maxWidth = stackMax + "px";
		}
		// wrap.offsetWidth is shrink-to-fit capped (never exceeds viewport-left),
		// so measure the real children widths instead
		const estW = this.list.offsetWidth
			+ (this.showWiki && this.panelStack.style.display !== "none" ? this.panelStack.offsetWidth : 0)
			|| 340 + 290;
		const estH = this.wrap.offsetHeight || 120;
		let left = pos.left + 24;
		if (left + estW > viewW - 8) {
			left = Math.max(8, viewW - estW - 8);
		}
		this.wrap.style.left = left + "px";
		const spaceBelow = viewH - 8 - pos.top;
		const spaceAbove = pos.top - 8;
		let flip = this._flipUp;
		if (flip === undefined) flip = spaceBelow < estH;
		if (flip && spaceAbove < estH) flip = false;
		if (flip) {
			this._flipUp = true;
			this.wrap.style.top = Math.max(8, pos.top - estH) + "px";
			this.wrap.style.maxHeight = Math.max(80, spaceAbove) + "px";
		} else {
			this._flipUp = false;
			this.wrap.style.top = pos.top + "px";
			this.wrap.style.maxHeight = Math.max(80, spaceBelow) + "px";
		}
	}

	#hide() {
		clearTimeout(this._bodyTimer);
		clearTimeout(this._rescueTimer);
		this._bodyTimer = this._rescueTimer = null;
		this._bodyPending = false;
		this._lq = null;
		this._loraSeq = (this._loraSeq || 0) + 1;
		this.#closeImageCard();
		hudClear();
		// In HUD (留空窗) mode the window persists after the popup closes, so keep
		// the last candidate list alive: [ ] then keeps moving the browsing
		// position through it (hudFollow re-previews each) instead of dying the
		// moment #hide wiped it. Cleared normally on the next query or in card mode.
		if (!_hudOn) {
			this.selected = null;
			this.current = [];
		}
		this._flipUp = undefined;
		for (const p of this.navPanels) {
			p.el.remove();
		}
		this.navPanels = [];
		this.#hidePreview();
		clearTimeout(this._toastTimer);
		if (this._toastEl) this._toastEl.style.display = "none";
		if (this.wrap.isConnected) {
			this.wrap.style.display = "none";
		}
	}
}

/* ---- disable the pysssss autocompleter so only ours shows ---- */
async function disablePysssss() {
	try {
		const mod = await import(PYSSSSS_AUTO);
		if (mod.TextAreaAutoComplete) {
			mod.TextAreaAutoComplete.enabled = false;
			dlog("C", "pysssss autocomplete disabled");
			return;
		}
	} catch (e) {
		dlog("C", "pysssss import failed:", e.message);
	}
	installGuard();
}

function installGuard() {
	document.addEventListener(
		"keydown",
		(e) => {
			const dd = document.querySelector(".pysssss-autocomplete");
			if (dd && dd.parentElement && ["Tab", "ArrowUp", "ArrowDown", "Enter", "Escape"].includes(e.key)) {
				e.stopImmediatePropagation();
				e.preventDefault();
			}
		},
		true
	);
	// sweep whatever is already there, then remove future dropdowns as they
	// are inserted: only newly-added nodes are inspected, so the callback is
	// O(added) per mutation batch instead of a full-DOM query every 300ms
	document.querySelectorAll(".pysssss-autocomplete").forEach((dd) => dd.remove());
	new MutationObserver((muts) => {
		for (const m of muts) {
			for (const n of m.addedNodes) {
				if (n.nodeType !== 1) continue;
				if (n.classList?.contains("pysssss-autocomplete")) n.remove();
				else n.querySelector?.(".pysssss-autocomplete")?.remove();
			}
		}
	}).observe(document.body, { childList: true, subtree: true });
}

async function loadIndex() {
	const t0 = performance.now();
	// cache:"default" + ?v=DATA_V -> repeat loads hit the HTTP cache instead
	// of re-transferring ~25MB; a DATA_V bump is the invalidation switch
	const resp = await fetch(INDEX_URL);
	if (resp.status !== 200) {
		console.error(`[dbtags] index fetch failed: ${resp.status} ${resp.statusText}`);
		return false;
	}
	const base = await resp.json();
	_catData[BASE_CAT_KEY] = base.tags;
	_catMeta[BASE_CAT_KEY] = { version: base.version, built_at: base.built_at,
		source_total: base.source_total };
	index = base;                       // provisional until extras compose in
	Perf.indexMs = Math.round(performance.now() - t0);
	dlog("C", `primary library loaded: ${base.count} tags, ${Perf.indexMs}ms`);
	// dynamic discovery (best-effort: a missing catalog just means general-only)
	try {
		const cr = await fetch(CATALOG_URL);
		if (cr.status === 200) {
			const cat = await cr.json();
			_categories = Array.isArray(cat.categories) ? cat.categories : [];
		}
	} catch { void 0; }
	// load every enabled extra category, then compose the working index
	const extras = enabledCatKeys().filter((k) => k !== BASE_CAT_KEY);
	await Promise.all(extras.map((k) => ensureCatLoaded(k)));
	composeIndex();
	dlog("C", `index composed: ${index.count} tags across [${enabledCatKeys().join(", ")}]`);
	for (const cb of _indexReadyCbs.splice(0)) {
		try {
			cb();
		} catch {
			void 0;
		}
	}
	return true;
}

/* full key list + defaults (P18: export/import contract) */
const SETTING_DEFS = {
	theme: "retro-apple",
	opacity: 100,
	hudOpacity: "",
	hudFont: 14,
	hiddenThemes: "",
	lang: "zh",
	aliasTable: "true",
	pyMode: "zh-first",
	pyMinLen: 4,
	fuzzy: "always",
	quietLen: "6",        // v0.4.8: 0-hit terms at/above this length close the panel entirely (prose typing silence)
	logicGate: "true",    // v0.4.9: sc:/search:/搜: opens boolean mode (and/or/not WORDS + * anchors) - default flipped to ON 2026-10-19 when the user's own export became the factory defaults (was DEFAULT OFF per the v0.4.9 wrap-up)
	focusOnlyPrompt: "false", // v0.4.9: strict fallback mode - only factory-managed prompt widgets get the completion
	showWiki: "true",
	showSummary: "true",
	showImage: "true",
	showLinks: "true",
	panelImg: "true",
	fetchImg: "true",        // v0.5.3: detail-page missing image -> fetch one Danbooru preview (default on)
	fetchTrigger: "click",   // auto = immediately on detail page, click = wait for the placeholder click (default click)
	fetchRatings: "general,sensitive,questionable,explicit", // CSV; default all levels, user can turn each off
	blur: "false",
	bracketNav: "true",
	hudMode: "true",
	hudEditOnly: "false", // v0.5.4: show the HUD (+ ball) only while editing a prompt textarea
	hudOnType: "keep",
	hudClose: "ball",
	hudDblCloseAll: "true",
	groups: "true",      // 组:/zu:/group:/tg: 触发标签组浏览器（91 组，data/tag_groups.json）
	hudImg: "true",
	hudWiki: "true",
	hudImgPrior: "false",
	insNoUnder: "true",
	showNoUnder: "false",
	escParens: "true",
	debug: "false",
	mode: "limit",
	minPost: 50,
	maxCount: 114,
	enabledCats: "0_general,5_meta,4_character,6_copyright",   // CSV of category keys to load; "" = follow catalog.json defaults (通用 + meta). Default = all four since v0.5.1 (user's export); first-run download is heavier (~64MB) by design
	imgMode: "large",
	hudImgMode: "large",
	loraGate: "true",
	loraInsert: "trigger",
	loraStrength: 0.8,
	loraWheelStep: 0.03,
	loraWheelFastStep: 0.5,
	loraRollMin: 0.3,
	loraRollMax: 1.2,
	loraRollLocks: "[]",
	loraPresets: "[]",
	loraStrengthMemory: "{}",
	loraPreview: "true",
	loraTopN: 8,
	loraGenPrompt: "{trigger}, masterpiece, best quality, solo, upper body, looking at viewer, simple background",
	loraGenNeg: "lowres, worst quality, bad anatomy, bad hands, extra digits, watermark, signature",
	loraGenSize: "832x1216",
	loraGenSteps: 28,
	loraGenCfg: 5,
	loraGenSampler: "euler_ancestral",
	loraGenScheduler: "normal",
	loraGenSeed: 12345,
	loraGenCkpt: "",
	loraGenLimit: 5,
	loraPromptBind: "",
	loraPromptPos: "end",
	loraFavorites: "[]",
	loraDock: "true",
	loraDockAuto: "true",
	loraDockTileSize: 104,
	wikiHoverImg: "true",    // v0.4.8: hover preview card shows the tag's sample image
	wikiHoverImgSize: "large", // small/large
	wikiHoverText: "false",  // v0.4.8: hover preview card keeps the text excerpt (default off since v0.5.1 - image-only card)
	wikiHover: "true",       // v0.4.8: master switch - off = no card at all, native title only
	navMode: "A",
	widthMode: "fixed",
	fontFamily: "MapleMonoNormal-NF-CN-Medium",
	rowH: 30,
	perf: "off",
	width: 422,
	font: 14,
	customVars: '{"bg":"#f8e7ee","bg2":"#fdf0f5","border":"#e38fba","text":"#53263e","sub":"#8b4e6d","summary":"#8b4e6d","highlight":"#ec62a1","count":"#c34e81","fuzzy":"#d77160"}',
};

const THEME_DESC = {
	scope: "ComfyUI-Easy-DanWiki 补全浮窗（custom 主题）",
	colors: {
		bg: "候选列表背景色（避免纯黑纯白，会叠毛玻璃透明度）",
		bg2: "wiki 面板背景色（建议与 bg 差一档明度做层次）",
		border: "边框色（介于背景与文字之间，保证轮廓清晰）",
		text: "主文字：标签名/面板标题（与 bg 对比度需 ≥ 4.5:1）",
		sub: "次要文字：列表中的中文小字",
		summary: "wiki 正文文字（建议中等亮度，长文可读优先）",
		highlight: "链接/强调色（wiki 内链、命中高亮，深底配亮色）",
		count: "帖数文字（药丸底为半透明白，需在该底色上仍清晰）",
		fuzzy: "正文匹配命中色（与 highlight 区分度要大）",
	},
	derived: "selected=highlight加18%透明, fuzzy-bg=fuzzy加14%透明, zh=sub, bg/bg2自动转rgb三元组",
	file_format: "{ schema, exported, settings:{全部键值}, theme_desc:{本说明} }；只改 settings.customVars 里的颜色即可换肤",
};
let _stylerMsg = null;

/* one highlighted run of wiki text, or null (module-level: shared by the
panel renderer and the HUD body bubble) */
function highlightSeg(text, terms) {
	if (!text || !terms.length) return null;
	const lower = text.toLowerCase();
	const term = terms.find((t) => lower.includes(t.toLowerCase()));
	if (!term) return null;
	const i = lower.indexOf(term.toLowerCase());
	return {
		before: text.slice(0, i),
		hit: $el("span.dbtags-ac-snippet-hit", { textContent: text.slice(i, i + term.length) }),
		after: text.slice(i + term.length),
	};
}

/* fix24: bare "Tag group:xxx" mentions inside wiki text become clickable group
   chips (only when the short name actually maps to a group in the catalogue -
   unknown text stays plain, no dead links) */
const GROUP_REF = /\btag[\s_-]*group\s*[:：]\s*([A-Za-z0-9_\-]+(?:[ ]+[A-Za-z0-9_\-]+)*)/gi;

/* v0.4.8: module-level link preview card (one shared instance) - list rows,
   panel summary links AND hud wiki links all show it; hud previously had no
   onHover wiring at all, which is why hovering hud links never popped a card */
let _linkPrevEl = null, _linkPrevTimer = null;
function showLinkPreview(name, event) {
	hideLinkPreview();
	// v0.4.8 feat3: the master switch - off means NO card at all (the browser's
	// native title tooltip remains, which is what the user wants when fully off)
	if (Config.get("wikiHover", "true") === "false") return;
	// currentTarget is nulled by the browser once dispatch ends: capture the
	// anchor synchronously or the delayed read throws and the preview never
	// shows (and bail if the row was re-rendered away before the timer)
	const anchor = event.currentTarget || event.target;
	_linkPrevTimer = setTimeout(() => {
		_linkPrevTimer = null;
		if (!anchor || !anchor.isConnected) return;
		const tag = getTagMap().get(normName(name));
		if (!tag) return;
		if (!_linkPrevEl) {
			_linkPrevEl = $el("div.dbtags-ac-preview");
			document.body.append(_linkPrevEl);
		}
		_linkPrevEl.replaceChildren(
			$el("div.dbtags-ac-preview-title", { textContent: `${dispName(tag.name)}  ${fmtCount(tag.post_count)}` }),
		);
		// feat: hovering a wiki link shows the tag's sample image in the
		// preview card; settings wikiHoverImg on/off + wikiHoverImgSize small/large
		const sizing = Config.get("wikiHoverImgSize", "large") === "large" ? "large" : "small";
		// v0.5: card width follows the CSS panel var (style parity with the card
		// panel per user); the hover-image size setting only changes the crop
		if (Config.get("wikiHoverImg", "true") !== "false" && tag.images && tag.images.length) {
			const im = $el("img", { alt: "" });
			im.onerror = () => im.remove(); // miss/no-pack -> plain text card, never a broken slot
			// cap the image height: a tall original would blow the card past the
			// bottom after onload, which the clamp below measured too early
			im.style.cssText = "width:100%;height:auto;border-radius:4px;margin-bottom:4px;display:block"
				+ `;max-height:${sizing === "large" ? 280 : 200}px;object-fit:cover`;
			im.onload = () => clampPrev(anchor); // fix: anchor must be passed - the bare call threw and the re-clamp never ran
			im.src = `/dbtags/image?tag=${encodeURIComponent(tag.name)}&v=${IMG_V}&size=${sizing}`;
			_linkPrevEl.append(im);
		}
		if (Config.get("wikiHoverText", "false") !== "false") {
			_linkPrevEl.append(
				$el("div.dbtags-ac-preview-text", {
					textContent: wikiText(tag)
						? wikiText(tag).replace(/\[\[|\]\]/g, "").slice(0, 100) + (wikiText(tag).length > 100 ? "…" : "")
						: "(无 wiki 正文)",
				})
			);
		}
		_linkPrevEl.style.display = "block"; // also fixes: class carries display:none - "" never un-hid it
		clampPrev(anchor);
	}, 250);
}

/* position the card beside the anchor: flip to the link's left side when the
   right would overflow, clamp to the window bounds; re-run from img.onload
   since the image grows the card AFTER the first measure */
function clampPrev(anchor) {
	if (!anchor || !anchor.isConnected || _linkPrevEl.style.display === "none") return;
	const r = anchor.getBoundingClientRect();
	const w = _linkPrevEl.offsetWidth;
	let x = r.right + 10;
	if (x + w > innerWidth - 8) x = Math.max(8, r.left - w - 10);
	_linkPrevEl.style.left = x + "px";
	const h = _linkPrevEl.offsetHeight;
	_linkPrevEl.style.top = Math.min(Math.max(r.top, 8), Math.max(8, innerHeight - h - 8)) + "px";
}
function hideLinkPreview() {
	clearTimeout(_linkPrevTimer);
	_linkPrevTimer = null;
	if (_linkPrevEl) {
		_linkPrevEl.style.display = "none";
		_linkPrevEl.style.width = ""; // reset the large/small sizing back to the 240px class default
	}
}

/* render wiki text into container: plain runs + clickable [[links]].
handlers: { onLink(target, event), onGroup(short, event), onHover(target|null, event) } — optional;
onLink receives the click event so callers can honour Ctrl/Cmd = quick-add */
function renderWikiBody(container, text, terms, h) {
	container.replaceChildren();
	if (!text) return;
	terms = (terms || []).filter(Boolean);
	const pieces = [];
	let last = 0;
	for (const m of text.matchAll(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g)) {
		if (m.index > last) pieces.push({ type: "text", text: text.slice(last, m.index) });
		pieces.push({ type: "link", target: m[1].trim(), label: (m[2] || m[1]).trim() });
		last = m.index + m[0].length;
	}
	if (last < text.length) pieces.push({ type: "text", text: text.slice(last) });
	/* fix24: second pass - split text pieces on bare "Tag group:xxx" group refs
	   (only if the short name maps to a real group in the catalogue) */
	const expanded = [];
	for (const piece of pieces) {
		if (piece.type !== "text") { expanded.push(piece); continue; }
		let tLast = 0;
		for (const m of piece.text.matchAll(GROUP_REF)) {
			const short = m[1].trim().toLowerCase().replace(/\s+/g, "_");
			if (!_groupMap || !_groupMap.get(short)) continue;
			if (m.index > tLast) expanded.push({ type: "text", text: piece.text.slice(tLast, m.index) });
			expanded.push({ type: "group", short, label: m[1].trim() });
			tLast = m.index + m[0].length;
		}
		if (tLast < piece.text.length) expanded.push({ type: "text", text: piece.text.slice(tLast) });
	}
	for (const piece of expanded) {
		if (piece.type === "link") {
			/* fix24b: [[Tag group:xxx]] links route straight to the group catalogue -
			   index has no tag_group:* entries, so without this the chip clicks dead */
			let gShort = null;
			if (/^tag[\s_-]*group[:：]/i.test(piece.target)) {
				const cand = piece.target.replace(/^tag[\s_-]*group[:：]/i, "").trim().toLowerCase().replace(/\s+/g, "_");
				if (_groupMap && _groupMap.get(cand)) gShort = cand;
			}
			if (gShort) {
				const g = _groupMap.get(gShort);
				const cap = $el("span.dbtags-ac-link.dbtags-ac-gm-chip", { title: `打开标签组 ${gShort}` });
				cap.append($el("span.dbtags-ac-g-ico", { textContent: "▣" }), document.createTextNode(g.zh || gShort));
				cap.addEventListener("click", (e) => {
					e.stopPropagation();
					h.onGroup?.(gShort, e);
				});
				container.append(cap);
				continue;
			}
			const lab = linkLabel(piece.target, piece.label);
			const cap = $el("span.dbtags-ac-link", { title: piece.target });
			if (isCharTag(piece.target)) cap.classList.add("dbtags-ac-link--char");
			cap.append(lab.main);
			if (lab.en) cap.append($el("span.dbtags-ac-link-en", { textContent: ` (${lab.en})` }));
			cap.addEventListener("click", (e) => {
				e.stopPropagation();
				h.onLink?.(piece.target, e);
			});
			if (h.onHover) {
				cap.addEventListener("mouseenter", (e) => h.onHover(piece.target, e));
				cap.addEventListener("mouseleave", () => h.onHover(null));
			}
			container.append(cap);
		} else if (piece.type === "group") {
			/* fix24: clickable group chip straight into the group browser */
			const g = _groupMap.get(piece.short);
			const cap = $el("span.dbtags-ac-link.dbtags-ac-gm-chip", { title: `打开标签组 ${piece.short}` });
			cap.append($el("span.dbtags-ac-g-ico", { textContent: "▣" }), document.createTextNode(g.zh || piece.short));
			cap.addEventListener("click", (e) => {
				e.stopPropagation();
				h.onGroup?.(piece.short, e);
			});
			container.append(cap);
		} else {
			const seg = highlightSeg(piece.text, terms || []);
			if (seg) container.append(seg.before, seg.hit, seg.after);
			else container.append(piece.text);
		}
	}
}

/* ================= detail HUD window =================
A persistent card window decoupled from the completion popup (hudMode
switch, default off). It follows whatever candidate is hovered/selected
in any list, can be dragged by its header and resized from the corner
(both persisted), and reveals a second bubble with the full wiki body
when the pointer rests on it; links inside that bubble navigate the HUD
itself (with a small back stack). */
let _hud = null;

function hudFollow(tag, terms) {
	// a user-closed HUD (× / title-bar dblclick / right-click Wiki tab) stays
	// closed while typing or hovering; only clicking the Wiki tab brings it back
	if (_hud && !_hud.dismissed) _hud.show(tag, terms);
}

function hudFollowLora(lora, version) {
	if (_hud && !_hud.dismissed) _hud.showLora(lora, version);
}

/* the completion popup closed WITHOUT typing: drop the preview, keep the
tabs. A parked ball means the session is still open, so leave it alone. */
function hudClear() {
	if (_hud && !_hud.collapsed()) _hud.sessionClosed();
}

/* quick-add from the HUD (global): route to the widget that last had a popup */
function hudInsertTag(name) {
	if (_activeAC && _activeAC.el.isConnected) {
		_activeAC.insertWikiTag(name);
		return;
	}
	console.warn("[dbtags] 暂无活动的补全输入框，无法加入标签:", name);
}

/* a tag was just inserted into the widget: 输入候选词后 decides the detail fate.
	"清空" blanks the window (drop tabs + live preview); "保留" holds the current
	word on screen (pinned so the coming #hide/sessionClosed can't drop it) and
	leaves the other pinned tabs untouched. */
function hudTyped(tag) {
	if (!_hud) return;
	if (Config.get("hudOnType", "clear") === "clear") _hud.sessionReset();
	else if (tag && tag.name) _hud.keepVisible(tag.name);
}

/* getTagMap() needs the index; HUD tabs can be restored before it loads */
function lookupTag(name) {
	return index ? getTagMap().get(normName(name)) : null;
}

/* clipboard copy: async API with a hidden-textarea execCommand fallback */
function legacyCopy(text) {
	const ta = $el("textarea");
	ta.value = text;
	ta.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0";
	document.body.append(ta);
	ta.select();
	try { document.execCommand("copy"); } catch { void 0; }
	ta.remove();
}
function copyText(text) {
	if (navigator.clipboard && navigator.clipboard.writeText) {
		navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
	} else {
		legacyCopy(text);
	}
}

/* v0.5.4: "只在编辑提示词时候显示悬浮窗". The gate is a class (not inline
   display) so the window's own open/collapsed/blank state is untouched and
   returns exactly as it was when focus comes back to a prompt textarea. */
const HUD_KEEP_SEL = ".dbtags-ac-hud, .dbtags-ac-hud-ball, .dbtags-ac-imgcard, .dbtags-ac-wrap, .dbtags-ac-gb";
let _hudPtrIn = false;
let _hudGateTimer = 0;
/* v0.6.0: pointer travel bridge between the autocomplete popup and the HUD.
   While the cursor crosses the canvas gap between them, keep the HUD alive
   even if the focus gate is not active (edit-only mode) instead of hiding
   after the old 180ms leave grace. */
let _hudTravel = null;
let _hudTravelTimer = 0;
let _hudTravelStopTimer = 0;

function hudInKeepScope(t) {
	return !!(t && t.closest && t.closest(HUD_KEEP_SEL));
}

function hudKeepRect(t) {
	const el = t && t.closest ? t.closest(HUD_KEEP_SEL) : null;
	if (!el) return null;
	const r = el.getBoundingClientRect();
	if (r.width <= 1 || r.height <= 1) return null;
	return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

function hudVisibleKeepRects() {
	const out = [];
	for (const sel of [".dbtags-ac-wrap", ".dbtags-ac-hud", ".dbtags-ac-gb", ".dbtags-ac-imgcard", ".dbtags-ac-hud-ball"]) {
		document.querySelectorAll(sel).forEach((el) => {
			if (!el || el.classList.contains("dbtags-ac-hud--gated")) return;
			const cs = getComputedStyle(el);
			if (cs.display === "none" || cs.visibility === "hidden") return;
			const r = el.getBoundingClientRect();
			if (r.width <= 1 || r.height <= 1) return;
			out.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
		});
	}
	return out;
}

function hudEndTravel(hideDelay = -1) {
	_hudTravel = null;
	clearTimeout(_hudTravelTimer);
	clearTimeout(_hudTravelStopTimer);
	_hudTravelTimer = 0;
	_hudTravelStopTimer = 0;
	if (hideDelay >= 0) scheduleHudGate(hideDelay);
}

function hudStartTravel(fromRect) {
	const rects = hudVisibleKeepRects();
	const targets = rects.filter((r) => {
		if (!fromRect) return true;
		const cx = (fromRect.left + fromRect.right) / 2;
		const cy = (fromRect.top + fromRect.bottom) / 2;
		return !(cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom);
	});
	clearTimeout(_hudTravelTimer);
	clearTimeout(_hudTravelStopTimer);
	_hudTravelTimer = 0;
	_hudTravelStopTimer = 0;
	if (!targets.length) {
		_hudTravel = null;
		return false;
	}
	_hudTravel = { from: fromRect || null, targets };
	_hudTravelStopTimer = setTimeout(() => {
		if (_hudTravel) hudEndTravel(0);
	}, 800);
	_hudTravelTimer = setTimeout(() => {
		if (_hudTravel) hudEndTravel(0);
	}, 5000);
	return true;
}

function hudPointInTravel(x, y) {
	if (!_hudTravel) return false;
	const pad = 42;
	const from = _hudTravel.from;
	for (const r of _hudTravel.targets) {
		const l = (from ? Math.min(from.left, r.left) : r.left) - pad;
		const rr = (from ? Math.max(from.right, r.right) : r.right) + pad;
		const t = (from ? Math.min(from.top, r.top) : r.top) - pad;
		const b = (from ? Math.max(from.bottom, r.bottom) : r.bottom) + pad;
		if (x >= l && x <= rr && y >= t && y <= b) return true;
	}
	return false;
}

function hudPromptEditing() {
	const ae = document.activeElement;
	if (!ae || ae.tagName !== "TEXTAREA") return false;
	if (ae.closest && (ae.closest(HUD_KEEP_SEL) || ae.closest(".dbtags-ac-styler"))) return false;
	if (ae._dbtagsACOptOut) return false;
	return !!(ae._dbtagsAC || ae._dbtagsWidget);
}

function hudGateAllowed() {
	if (Config.get("hudEditOnly", "false") !== "true") return true;
	if (_styler && _styler._hudPreview) return true;   // live preview in settings stays visible
	if (hudPromptEditing()) return true;
	if (_hudPtrIn) return true;                        // interacting with HUD / popup
	if (_hudTravel) return true;                       // crossing popup <-> HUD gap
	return hudInKeepScope(document.activeElement);
}

function scheduleHudGate(delay = 80) {
	clearTimeout(_hudGateTimer);
	_hudGateTimer = setTimeout(() => {
		_hudGateTimer = 0;
		if (_hud) _hud.syncGate();
	}, delay);
}

function hudSync() {
	const on = _hudOn;
	if (on && !_hud) {
		try {
			_hud = new Hud();
		} catch (e) {
			console.error("[dbtags] 详情悬浮窗初始化失败（悬浮窗与 Wiki 标签都不会出现，请把此报错反馈）:", e);
		}
	} else if (!on && _hud) {
		_hud.destroy();
		_hud = null;
	}
	// panelImg can flip while the HUD stays open: re-sync its layout every pass
	if (_hud) _hud.syncLayout();
	// hudClose can be flipped while a collapsed ball is on screen
	if (_hud && Config.get("hudClose", "ball") !== "ball") _hud.hideBall();
	if (_hud) _hud.syncGate();
}

/* shared edge-tab icons (LoRA + collapsed Wiki tab): crisp inline SVGs instead
   of mismatched font glyphs / emoji */
const EDGE_ICON_LORA = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2 20.8 12 12 20.8 3.2 12 12 3.2Z"/><path d="M12 8.3 15.7 12 12 15.7 8.3 12 12 8.3Z" fill="currentColor" stroke="none"/></svg>';
const EDGE_ICON_WIKI = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 6.6C10.3 5.3 8.1 4.6 4.9 4.6v13.2c3.2 0 5.4.7 7.1 2 1.7-1.3 3.9-2 7.1-2V4.6c-3.2 0-5.4.7-7.1 2Z"/><path d="M12 6.6v13.2"/></svg>';

class Hud {
	constructor() {
		this.dismissed = false; // user closed the HUD: auto-follow stays off until expand()
		this.preview = null; // live-follow slot: whatever the popup currently highlights
		this.loraPreview = null; // v0.6.0: live LoRA detail (candidate hover)
		this.loraVersion = null;
		this.terms = []; //   ... and its highlight terms (preview-only)
		this.pins = []; //    tab list: real tag names
		this.active = null; // "__preview__" or a pinned tag name
		this._imgSeq = 0;
		this._imgKey = ""; // tag + image-settings key already rendered (avoids reload flash)
		this._fetchedCache = new Map(); // "tag|ratings" -> cached fetched-image URL
		this.title = $el("span.dbtags-ac-hud-title");
		this.title.style.cursor = "pointer";
		this.title.title = "点击复制该 tag 到剪贴板";
		this.title.onclick = (e) => { e.stopPropagation(); this.#copyTag(); };
		this.count = $el("span.dbtags-ac-hud-count");
		const close = $el("span.dbtags-ac-hud-x.dbtags-ac-hud-btn", {
			textContent: "×",
			title: "关闭（收进 Wiki 标签；点它恢复；右键关闭）",
		});
		close.onclick = (e) => {
			// stopPropagation: keep the raw click off any document-level handlers
			// (e.g. litegraph / ComfyUI UI listeners) while collapsing
			e.stopPropagation();
			this.#close();
		};
		const add = $el("span.dbtags-ac-hud-add.dbtags-ac-hud-btn", {
			textContent: "＋",
			title: "把当前标签加入输入框（正文里 Ctrl/Cmd+点任意链接同样可加词）",
		});
		add.onclick = (e) => {
			e.stopPropagation();
			const t = this.#current();
			if (t) hudInsertTag(t.name);
		};
		this.head = $el("div.dbtags-ac-hud-head", {}, [this.title, this.count, add, close]);
		// dblclick on the blank title bar = same as × (buttons + the clickable
		// title text excluded: double-clicking the tag name copies, it should
		// never close the window)
		this.head.addEventListener("dblclick", (e) => {
			if (!e.target.closest(".dbtags-ac-hud-btn, .dbtags-ac-hud-title")) this.#close();
		});
		this.tabs = $el("div.dbtags-ac-hud-tabs");
		// "双击标签页关闭所有标签页": chips are rebuilt on every activate, so a
		// native dblclick never lands on the same node -> detect manually on the
		// container by (last-clicked tab name + timing). Uses chip.title as the
		// key; the preview chip has a fixed title so it counts as a tab too.
		this._tabClickName = null;
		this._tabClickT = 0;
		this.tabs.addEventListener("click", (e) => {
			if (Config.get("hudDblCloseAll", "false") === "false") return;
			if (e.target.closest(".dbtags-ac-hud-tab-x")) return;
			const chip = e.target.closest(".dbtags-ac-hud-tab");
			if (!chip) return;
			const name = chip.title;
			const now = performance.now();
			if (name && this._tabClickName === name && now - this._tabClickT < 400) {
				this._tabClickName = null;
				this._tabClickT = 0;
				this.sessionReset();
				return;
			}
			this._tabClickName = name;
			this._tabClickT = now;
		});
		this.img = $el("img.dbtags-ac-hud-img");
		this.img.style.display = "none";
		this.imgph = $el("div.dbtags-ac-imgph.dbtags-ac-imgph--hud");
		this.imgph.style.display = "none";
		this._imgShown = false;
		this.zh = $el("div.dbtags-ac-hud-zh");
		this.body = $el("div.dbtags-ac-hud-body");
		this.gm = $el("div.dbtags-ac-panel-gm");
		// fix20: belongs-to back ABOVE the image (user experiment); the quiet small
		// style from fix17/18 stays - only the row position changes
		this.scroll = $el("div.dbtags-ac-hud-scroll", {}, [this.gm, this.img, this.imgph, this.zh, this.body]);
		this.el = $el("div.dbtags-ac-hud.dbtags-ac-hud--empty", {}, [this.head, this.tabs, this.scroll]);
		// collapsed form: a Wiki edge tab (same look as the collapsed LoRA tab),
		// parked where the window used to be
		this.ball = $el("div.dbtags-ac-hud-ball", {
			title: "点击展开详情悬浮窗（右键关闭）",
		});
		this.ball.innerHTML = EDGE_ICON_WIKI + "<span>Wiki</span>";
		this.ball.style.display = "none";
		this.ball.oncontextmenu = (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.#hardClose();
		};
		this.ball.onclick = () => {
			// the 3px drag threshold below keeps a drag from counting as a click
			if (!moved) this.expand();
		};
		/* the ball is draggable; its parked spot doubles as the window's next
		origin. A 3px threshold separates a drag from a click-to-expand. */
		let sx = 0, sy = 0, ox = 0, oy = 0, on = false, moved = false;
		this.ball.addEventListener("pointerdown", (e) => {
			on = true;
			moved = false;
			sx = e.clientX;
			sy = e.clientY;
			ox = parseFloat(this.ball.style.left) || 0;
			oy = parseFloat(this.ball.style.top) || 0;
			this.ball.setPointerCapture(e.pointerId);
		});
		this.ball.addEventListener("pointermove", (e) => {
			if (!on) return;
			const dx = e.clientX - sx;
			const dy = e.clientY - sy;
			if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
			if (!moved) return;
			const bw = this.ball.offsetWidth || 84;
			const bh = this.ball.offsetHeight || 38;
			this.ball.style.left = Math.min(Math.max(4, ox + dx), window.innerWidth - bw - 4) + "px";
			this.ball.style.top = Math.min(Math.max(4, oy + dy), window.innerHeight - bh - 4) + "px";
		});
		const ballStop = () => {
			if (!on) return;
			on = false;
			if (moved) {
				Config.set("hud.x", parseFloat(this.ball.style.left) || 0);
				Config.set("hud.y", parseFloat(this.ball.style.top) || 0);
			}
		};
		this.ball.addEventListener("pointerup", ballStop);
		this.ball.addEventListener("pointercancel", ballStop);
		const num = (k, d) => {
			const v = parseFloat(Config.get(k, ""));
			return Number.isFinite(v) && v > 0 ? v : d;
		};
		this.el.style.width = num("hud.w", 250) + "px";
		this.el.style.height = num("hud.h", 320) + "px";
		this.el.style.left = num("hud.x", Math.max(8, window.innerWidth - 266)) + "px";
		this.el.style.top = num("hud.y", 84) + "px";
		document.body.append(this.el, this.ball);
		// the HUD is user-resizable; keep the image-priority cap in sync with the
		// window's own height whenever it is dragged larger/smaller
		this._ro = new ResizeObserver(() => this.#fitImg());
		this._ro.observe(this.el);
		// the strip has no visible scrollbar by design: wheel / trackpad pans it
		this.tabs.addEventListener(
			"wheel",
			(e) => {
				if (this.tabs.scrollWidth <= this.tabs.clientWidth) return;
				const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
				if (!dx) return;
				e.preventDefault();
				this.tabs.scrollLeft += dx;
			},
			{ passive: false }
		);
		this.#wireDrag();
		this.syncLayout();
		// restore tabs (kept tabs persist across restarts)
		this.pins = (Config.get("hud.tabs", "") || "").split("|").map((x) => x.trim()).filter((x) => x && x !== "undefined").slice(0, 60); // fix32: purge legacy undefined pins
		const act = Config.get("hud.tabActive", "");
		this.active = this.pins.includes(act) ? act : this.pins[0] || null;
		this.#renderTabs();
		this.#renderCurrent();
		onIndexReady(() => {
			this.#renderTabs();
			this.#renderCurrent();
		});
		// v0.5.4: edit-only gate listeners (focus + pointer scope)
		this._gateAllowed = null;
		this._onGateFocus = () => scheduleHudGate(80);
		this._onGateOver = (e) => {
			const inside = hudInKeepScope(e.target);
			if (inside) {
				if (_hudTravel) hudEndTravel();
				if (!_hudPtrIn) {
					_hudPtrIn = true;
					scheduleHudGate(0);
				}
				return;
			}
			if (_hudTravel) {
				if (hudPointInTravel(e.clientX, e.clientY)) return;
				hudEndTravel(180);
				return;
			}
			if (_hudPtrIn) {
				_hudPtrIn = false;
				scheduleHudGate(180);
			}
		};
		this._onGateMove = (e) => {
			const inside = hudInKeepScope(e.target);
			if (inside) {
				if (_hudTravel) hudEndTravel();
				if (!_hudPtrIn) {
					_hudPtrIn = true;
					scheduleHudGate(0);
				}
				return;
			}
			if (_hudTravel) {
				if (hudPointInTravel(e.clientX, e.clientY)) {
					clearTimeout(_hudTravelStopTimer);
					_hudTravelStopTimer = setTimeout(() => {
						if (_hudTravel) hudEndTravel(0);
					}, 800);
					return;
				}
				hudEndTravel(150);
				return;
			}
			if (_hudPtrIn) {
				_hudPtrIn = false;
				scheduleHudGate(180);
			}
		};
		this._onGateOut = (e) => {
			if (!hudInKeepScope(e.target) || hudInKeepScope(e.relatedTarget)) return;
			_hudPtrIn = false;
			const ok = hudStartTravel(hudKeepRect(e.target));
			if (!ok) hudEndTravel();
			scheduleHudGate(180);
		};
		this._onGateDown = (e) => {
			const inside = hudInKeepScope(e.target);
			if (inside) {
				if (_hudTravel) hudEndTravel();
				_hudPtrIn = true;
				scheduleHudGate(0);
			} else {
				hudEndTravel();
				_hudPtrIn = false;
				scheduleHudGate(80);
			}
		};
		document.addEventListener("focusin", this._onGateFocus, true);
		document.addEventListener("focusout", this._onGateFocus, true);
		document.addEventListener("pointerover", this._onGateOver, true);
		document.addEventListener("pointerout", this._onGateOut, true);
		document.addEventListener("pointermove", this._onGateMove, true);
		document.addEventListener("pointerdown", this._onGateDown, true);
		this.syncGate(true);
	}

	/* v0.5.4: hide/show the HUD + ball for "只在编辑提示词时候显示悬浮窗" */
	syncGate(force) {
		const ok = hudGateAllowed();
		if (!force && ok === this._gateAllowed) return;
		this._gateAllowed = ok;
		this.el.classList.toggle("dbtags-ac-hud--gated", !ok);
		this.ball.classList.toggle("dbtags-ac-hud--gated", !ok);
		if (!ok) {
			this.#closeImgCard();
			this._hideImgHint();
			hideLinkPreview();
		}
	}

	/* the × button / title-bar dblclick: hudClose decides — park as a ball
	(default, current view intact) or hide + blank the frame */
	#close() {
		if (this.collapsed()) return; // double-fire guard (× + bubbling dblclick)
		this.dismissed = true; // user closed it: typing must not auto-reopen
		if (Config.get("hudClose", "ball") === "ball") this.collapseToBall();
		else {
			this.#saveGeom();
			this.#closeImgCard();
			this.el.style.display = "none";
			this.el.classList.add("dbtags-ac-hud--empty");
			this.sessionClosed();
		}
	}

	collapseToBall() {
		this.#saveGeom(); // before hiding: offsetWidth/Height read 0 on a hidden box
		this.#closeImgCard();
		this.el.style.display = "none";
		this.el.classList.add("dbtags-ac-hud--empty");
		const bw = this.ball.offsetWidth || 84;
		const bh = this.ball.offsetHeight || 38;
		const x = Math.min(Math.max(4, parseFloat(this.el.style.left) || 4), window.innerWidth - bw - 4);
		const y = Math.min(Math.max(4, parseFloat(this.el.style.top) || 4), window.innerHeight - bh - 4);
		this.ball.style.left = x + "px";
		this.ball.style.top = y + "px";
		this.ball.style.display = "flex";
	}

	#hardClose() {
		this.dismissed = true;
		this.ball.style.display = "none";
		this.sessionClosed();
	}

	hideBall() {
		this.ball.style.display = "none";
	}

	collapsed() {
		return this.ball.style.display !== "none";
	}

	expand() {
		this.dismissed = false; // explicit reopen: follow candidates again
		this.ball.style.display = "none";
		this.el.style.display = "";
		// the window opens where its ball was parked (clamped back on screen)
		const bx = parseFloat(this.ball.style.left) || parseFloat(this.el.style.left) || 4;
		const by = parseFloat(this.ball.style.top) || parseFloat(this.el.style.top) || 4;
		this.el.style.left = Math.max(4, Math.min(bx, window.innerWidth - this.el.offsetWidth - 6)) + "px";
		this.el.style.top = Math.max(4, Math.min(by, window.innerHeight - 60)) + "px";
		this.#renderTabs();
		this.#renderCurrent();
		this.#saveGeom();
	}

	/* mirrors the panel's two modes: text-priority caps the image so the
	wiki body is visible without scrolling; image-priority shows it full-width */
	syncLayout() {
		const prior = Config.get("hudImgPrior", "false") === "true";
		this.el.classList.toggle("dbtags-ac-hud-imgprior", prior);
		// Drive HUD image sizing from JS so it (a) survives a stale cached
		// stylesheet and (b) is measured against the HUD's OWN height, not 96vh:
		// the window is user-resizable, so a viewport-based cap can overflow a
		// short HUD and push the name/body out of view (the "no effect" bug).
		// In image-priority the image becomes a flex item that grows to fill the
		// space left after the Chinese name + a small body footer (which scrolls
		// on its own), so both stay visible at any HUD size.
		if (this.img && this.scroll && this.zh && this.body) {
			const thumb = Config.get("hudImgMode", Config.get("imgMode", "large")) === "small";
			const st = (el, props) => {
				for (const [k, v] of Object.entries(props)) {
					if (v === null) el.style.removeProperty(k);
					else el.style.setProperty(k, v);
				}
			};
			if (thumb) {
				st(this.scroll, { overflow: null });
				st(this.img, { width: "auto", "max-width": "96px", "max-height": "96px", flex: null, "min-height": null });
				st(this.zh, { flex: null });
				st(this.body, { flex: null, "max-height": null, overflow: null });
			} else if (prior && this._imgShown) {
				// image-priority WITH an image: image spans the window width and is
				// capped to the window's own visible height (minus a reserve for the
				// name + a couple body lines). The WHOLE window scrolls together —
				// no pinned image, no separate tiny scroller.
				st(this.scroll, { overflow: null });
				st(this.img, { width: "100%", "max-width": null, flex: null, "min-height": null });
				st(this.zh, { flex: null });
				st(this.body, { flex: null, "max-height": null, overflow: null });
				this.#fitImg();
			} else {
				st(this.scroll, { overflow: null });
				st(this.img, { width: null, "max-width": null, "max-height": "min(240px, 36vh)", flex: null, "min-height": null });
				st(this.zh, { flex: null });
				st(this.body, { flex: null, "max-height": null, overflow: null });
			}
		}
		// scope a HUD-only font size over the inherited global one: every HUD
		// surface reads var(--dbtags-ac-font), so this one override rescales the
		// whole window (title/tabs/zh/body) without touching the candidate list
		this.el.style.setProperty("--dbtags-ac-font", hudFontVal() + "px");
		const a = hudOpacityVal() / 100;
		// always publish the alpha var too, so any stylesheet path that reads it
		// (including a stale cached CSS that predates the inline override) agrees
		this.el.style.setProperty("--dbtags-ac-hud-alpha", String(a));
		// The active theme hard-codes the HUD background (usually with !important),
		// so a plain alpha var never reaches it — that's the "hidden" transparency.
		// Capture the theme's own solid color once per theme, then recompose it at
		// the chosen opacity inline (!important beats the theme rule so the slider
		// finally drives the HUD). Re-capture whenever the theme/colors change.
		if (this._bgEpoch !== _themeEpoch) {
			this._bgEpoch = _themeEpoch;
			this._baseBg = null;
			this.el.style.removeProperty("background");
		}
		if (!this._baseBg) {
			const m = getComputedStyle(this.el).backgroundColor.match(/rgba?\(([^)]+)\)/);
			if (m) {
				const p = m[1].split(",").map(parseFloat);
				// fully transparent (glass) → nothing to tint; leave theme alone
				if (!(p.length >= 4 && p[3] === 0)) this._baseBg = p.slice(0, 3).join(",");
				else this._baseBg = "none";
			}
		}
		if (this._baseBg && this._baseBg !== "none") {
			this.el.style.setProperty("background", `rgba(${this._baseBg},${a})`, "important");
		} else {
			this.el.style.removeProperty("background");
			this.el.style.setProperty("--dbtags-ac-hud-alpha", String(a));
		}
		// frost only helps when the window is actually translucent
		this.el.classList.toggle("dbtags-hud-noblur", a >= 1 || Config.get("blur", "true") === "false");
	}

	/* cap the image-priority image to the window's own visible area so a big
	image still leaves the Chinese name + a couple body lines on first paint,
	while the whole window scrolls together (image is NOT pinned). Recomputed on
	resize by a ResizeObserver. */
	#fitImg() {
		if (!this._imgShown) return;
		if (Config.get("hudImgPrior", "false") !== "true") return;
		if (Config.get("hudImgMode", Config.get("imgMode", "large")) === "small") return;
		const f = hudFontVal();
		const reserve = (this.zh ? this.zh.offsetHeight : 0) + Math.round(f * 1.5 * 2) + 26;
		const cap = Math.max(160, this.scroll.clientHeight - reserve);
		const px = cap + "px";
		if (this.img.style.maxHeight !== px) this.img.style.setProperty("max-height", px);
	}

	/* live follow from the candidate list: preview steals the view while the
	popup is open (the tab stays behind, one click to get back) */
	show(tag, terms) {
		if (!tag) return;
		// any popup activity re-materialises a collapsed (ball) or closed window
		this.ball.style.display = "none";
		this.el.style.display = "";
		this.loraPreview = null;
		this.loraVersion = null;
		this.preview = tag;
		this.terms = terms || [];
		this.active = "__preview__";
		this.#renderTabs();
		this.#renderCurrent();
	}

	/* v0.6.0: LoRA candidate hover/selection reuses the same HUD frame */
	showLora(lora, version) {
		if (!lora) return;
		this.ball.style.display = "none";
		this.el.style.display = "";
		this.preview = null;
		this.loraPreview = lora;
		this.loraVersion = version || null;
		this.terms = [];
		this.active = "__lora__";
		this.#renderTabs();
		this.#renderCurrent();
	}

	/* the popup closed WITHOUT typing: drop the live preview, keep the
	pinned tabs (the window itself always stays, or stays parked as a ball) */
	sessionClosed() {
		this.preview = null;
		this.loraPreview = null;
		this.loraVersion = null;
		this.terms = [];
		if (this.active !== "__preview__" && this.active !== "__lora__"
			&& !this.pins.includes(this.active)) {
			this.active = this.pins[0] || null;
		}
		if (this.active === "__preview__" || this.active === "__lora__") this.active = this.pins[0] || null;
		this.#syncTabs();
		this.#renderTabs();
		this.#renderCurrent();
	}

	pin() {
		if (this.active === "__lora__") return;
		const t = this.#current();
		if (!t) return;
		/* fix32: a group sheet card has no .name - pinning there used to push
		   undefined into pins and render an empty chip (bare ×). Group context
		   now pins its grp: key instead; non-group tags keep the old path. */
		const key = t.grp ? ("grp:" + t.short) : (t && t.name ? t.name : null);
		if (!key) return;
		if (!this.pins.includes(key)) {
			this.pins.push(key);
			if (this.pins.length > 60) this.pins.shift();
		}
		this.active = key;
		this.#afterChange();
	}

	/* wiki link click, browser semantics: the source (if an unpinned preview)
	and the destination both become tabs, and the destination is activated */
	navigate(name) {
		hideLinkPreview(); // v0.4.8: the old anchor dies in this re-render, drop its preview
		this.loraPreview = null;
		this.loraVersion = null;
		const t = lookupTag(name);
		if (!t) return;
		const cur = this.#current();
		/* fix32: a group-sheet card has no .name; pushing cur.name there injected
		   undefined and rendered an empty chip between the group tab and the tag
		   tab (user: 通病, any group tab is affected). The group context pins its
		   grp: key so the group survives as the source tab, browser semantics. */
		const curKey = cur ? (cur.grp ? ("grp:" + cur.short) : cur.name) : null;
		if (curKey && curKey !== t.name && !this.pins.includes(curKey)) this.pins.push(curKey);
		if (!this.pins.includes(t.name)) this.pins.push(t.name);
		if (this.pins.length > 60) this.pins.splice(0, this.pins.length - 60);
		this.active = t.name;
		this.#afterChange();
	}

	closeTab(name) {
		const i = this.pins.indexOf(name);
		if (i >= 0) this.pins.splice(i, 1);
		if (this.active === name) {
			this.active = this.pins[Math.min(i, this.pins.length - 1)] || (this.preview ? "__preview__" : null);
		}
		this.#afterChange();
	}

	/* tag confirmed (typed into the widget) under "清空详细页": the scratch
	session is over and the window goes blank. ("保留当前详细页" routes through
	keepVisible instead, which never calls this.) */
	sessionReset() {
		this.pins = [];
		this.preview = null;
		this.loraPreview = null;
		this.loraVersion = null;
		this.terms = [];
		this.active = null;
		this.#syncTabs();
		this.#renderTabs();
		this.#renderCurrent();
	}

	/* "保留当前详细页": hold the just-inserted word visible by pinning it (so the
	coming #hide/sessionClosed can't drop the live preview) and activating it;
	any other already-pinned tabs stay put. */
	keepVisible(name) {
	this.loraPreview = null;
	this.loraVersion = null;
	const t = lookupTag(name);
	if (!t) return;
	if (!this.pins.includes(name)) {
		this.pins.push(name);
		if (this.pins.length > 60) this.pins.shift();
	}
	this.active = name;
	this.#afterChange();
}

	#current() {
		if (this.active === "__lora__") return null;
		if (this.active === "__preview__") return this.preview;
		if (this.active && String(this.active).startsWith("grp:")) {
			return { grp: true, short: this.active.slice(4) };
		}
		if (this.active) return lookupTag(this.active);
		return this.preview;
	}

	#afterChange() {
		this.#syncTabs();
		this.#renderTabs();
		this.#renderCurrent();
	}

	#syncTabs() {
		Config.set("hud.tabs", this.pins.join("|"));
		Config.set("hud.tabActive", this.active && this.active !== "__preview__" && this.active !== "__lora__" ? this.active : "");
	}

	#renderTabs() {
		this.tabs.replaceChildren();
		const liveLora = !!(this.loraPreview && this.active === "__lora__");
		const live = (this.preview && this.active === "__preview__") || liveLora;
		// browser model: the italic preview chip is the pin entry, so the strip
		// shows whenever there is anything to pin, even with zero tabs yet
		if (!this.pins.length && !live) {
			this.tabs.style.display = "none";
			return;
		}
		this.tabs.style.display = "";
		for (const name of this.pins) {
			if (!name) continue; // fix32: never render an empty chip from legacy data
			const chip = $el("span.dbtags-ac-hud-tab" + (this.active === name ? ".dbtags-ac-hud-tab--active" : ""), { title: name });
			const isGrp = String(name).startsWith("grp:");
			chip.append($el("span.dbtags-ac-hud-tab-lbl", {
				textContent: isGrp
					? "▣ " + ((getGroup(name.slice(4)) || {}).zh || name.slice(4))
					: dispName(name),
			}));
			const x = $el("span.dbtags-ac-hud-tab-x", { textContent: "×" });
			x.onclick = (e) => {
				e.stopPropagation();
				this.closeTab(name);
			};
			chip.append(x);
			chip.onclick = () => {
				this.active = name;
				this.#renderTabs();
				this.#renderCurrent();
			};
			chip.onauxclick = (e) => {
				if (e.button === 1) this.closeTab(name);
			};
			this.tabs.append(chip);
		}
		if (live) {
			const pv = $el("span.dbtags-ac-hud-tab.dbtags-ac-hud-tab--preview.dbtags-ac-hud-tab--active", {
				title: liveLora ? "LoRA 预览（悬停跟随中）"
					: "临时预览（悬停跟随中）——点击此标签即固定为正式标签",
			});
			pv.append($el("span.dbtags-ac-hud-tab-lbl", {
				textContent: dispName(liveLora ? this.loraPreview.name : this.preview.name),
			}));
			pv.onclick = liveLora ? null : () => this.pin();
			this.tabs.append(pv);
		}
		this.#focusActiveTab();
	}

	/* bring the active tab (the newest preview chip, or whatever you just
	activated) into view by centring it: with many tabs the strip otherwise
	stays parked at the far left and you lose the current one. Uses rect deltas
	because offsetLeft is relative to the fixed HUD, not the scrolling strip. */
	#focusActiveTab() {
		const el = this.tabs.querySelector(".dbtags-ac-hud-tab--active") || this.tabs.lastElementChild;
		if (!el) return;
		const max = this.tabs.scrollWidth - this.tabs.clientWidth;
		if (max <= 0) return;
		const cr = this.tabs.getBoundingClientRect();
		const r = el.getBoundingClientRect();
		const want = this.tabs.scrollLeft + (r.left - cr.left) - (cr.width - r.width) / 2;
		this.tabs.scrollLeft = Math.max(0, Math.min(want, max));
	}

	/* single-click the window title: copy the current tag (raw name) and flash
	confirmatory feedback, then restore the real label after a moment */
	#copyTag() {
		const t = this.#current();
		if (!t || !t.name) return;
		copyText(t.name);
		this.title.textContent = "✓ 已复制 " + dispName(t.name);
		clearTimeout(this._copyT);
		this._copyT = setTimeout(() => {
			if (!this.title.isConnected) return;
			const cur = this.#current();
			this.title.textContent = cur ? dispName(cur.name) : "";
		}, 1000);
	}

	/* ---- tag-group tabs (P19): pins prefixed "grp:"; cap 3, oldest evicted ---- */
	openGroup(short) {
		hideLinkPreview(); // v0.4.8: same re-render hygiene as navigate()
		const key = "grp:" + short;
		if (!this.pins.includes(key)) {
			const grps = this.pins.filter((p) => p.startsWith("grp:"));
			if (grps.length >= 3) {
				const i = this.pins.indexOf(grps[0]);
				this.pins.splice(i, 1);
			}
			this.pins.push(key);
			if (this.pins.length > 60) this.pins.shift();
		}
		this.active = key;
		this.#afterChange();
	}

	/* tag_groups.json landed after the HUD restored its tabs */
	refreshGroups() {
		if (this.active && String(this.active).startsWith("grp:")) {
			this.#renderGrpTab(this.active.slice(4));
		}
	}

	#renderGrpTab(short) {
		const g = getGroup(short);
		this.el.classList.remove("dbtags-ac-hud--empty");
		this.title.textContent = g ? ((g.zh || "tag_group:" + short) + "（" + short.replace(/_/g, " ") + "）") : "标签组";
		this.count.textContent = g ? String(groupTotal(g)) : "数据加载中…";
		this.zh.style.display = "none";
		this.gm.replaceChildren();
		this.gm.style.display = "none"; /* fix25: the group sheet must not carry the previous tag's belongs-to chips */
		this._imgSeq++; // invalidate any in-flight image load
		this._imgKey = "";
		this.#closeImgCard();
		this.img.onload = this.img.onerror = null;
		this.img.onmouseenter = this.img.onmouseleave = this.img.onclick = null;
		this.img.classList.remove("dbtags-ac-hud-img--thumb");
		this.img.src = "";
		this.img.style.display = "none";
		this.imgph.style.display = "none";
		if (!g) {
			this.body.replaceChildren($el("div.dbtags-ac-empty", { textContent: "标签组数据尚未加载（稍候自动就绪）" }));
			return;
		}
		buildGroupBody(this.body, g, {
			onShow: (name) => this.navigate(name),
			onInsert: (name, cell) => {
				hudInsertTag(name);
				cell.classList.add("dbtags-ac-gtile--added");
			},
		});
	}

	#renderCurrent() {
		if (this.active === "__lora__" && this.loraPreview) {
			this.#renderLoraCurrent();
			return;
		}
		const tag = this.#current();
		if (tag && tag.grp) {
			this.#renderGrpTab(tag.short);
			return;
		}
		if (!tag) {
			this.el.classList.add("dbtags-ac-hud--empty");
			this.title.textContent = "";
			this.count.textContent = "";
			this.zh.textContent = "";
			this.zh.style.display = "none";
			this.gm.replaceChildren();
			this.gm.style.display = "none"; /* fix26: the blank-frame branch leaked the previous tag's belongs-to chips */
			this.body.replaceChildren();
			this._imgSeq++; // invalidate any in-flight image load
			this._imgKey = "";
			this.#closeImgCard();
			this.img.onload = this.img.onerror = null;
			this.img.onmouseenter = this.img.onmouseleave = this.img.onclick = null;
			this.img.classList.remove("dbtags-ac-hud-img--thumb");
			this.img.src = "";
			this.img.style.display = "none";
			this.imgph.style.display = "none";
			return;
		}
		this.el.classList.remove("dbtags-ac-hud--empty");
		this.title.textContent = dispName(tag.name);
		this.count.textContent = fmtCount(tag.post_count);
		renderMemberChips(this.gm, tag.name, (short) => this.openGroup(short));
		const primary = tag.zhtag || listField(tag.aliases_zh)[0] || listField(tag.zh)[0] || "";
		this.zh.textContent = primary;
		// a few alias words as small muted text right of the primary name;
		// decorative only, so it must never break the render chain (try/catch)
		try {
			const aliasList = zhSources(tag).filter((x, i, a) => x && x !== primary && a.indexOf(x) === i).slice(0, 3);
			if (aliasList.length) this.zh.append($el("span.dbtags-ac-hud-zh-alias", { textContent: aliasList.join("/") }));
		} catch (e) { /* alias is decoration - the primary name above is the show */ }
		this.zh.style.display = primary ? "" : "none";
		if (Config.get("hudImg", "true") !== "false") {
			this.#loadImage(tag);
		} else {
			this._imgSeq++; // invalidate any in-flight image load
			this._imgKey = "";
			this.#closeImgCard();
			this.img.onload = this.img.onerror = null;
			this.img.onmouseenter = this.img.onmouseleave = this.img.onclick = null;
			this.img.classList.remove("dbtags-ac-hud-img--thumb");
			this.img.src = "";
			this.img.style.display = "none";
			this.imgph.style.display = "none";
		}
		const terms = this.active === "__preview__" ? this.terms : [];
		if (Config.get("hudWiki", "true") !== "false") {
			renderWikiBody(this.body, wikiText(tag) || "(无 wiki 正文)", terms, {
				onLink: (t, e) => {
					if (e && (e.ctrlKey || e.metaKey)) hudInsertTag(t);
					else this.navigate(t);
				},
				onGroup: (short) => this.openGroup(short),
				// v0.4.8: hud wiki links never had onHover wiring - hovering popped nothing
				onHover: (t, e) => (t ? showLinkPreview(t, e) : hideLinkPreview()),
			});
		} else {
			this.body.replaceChildren();
		}
	}

	#renderLoraCurrent() {
		const lora = this.loraPreview;
		if (!lora) return;
		const version = this.loraVersion || { file: lora.file, epoch: lora.epoch };
		this.el.classList.remove("dbtags-ac-hud--empty");
		this.title.textContent = lora.name;
		this.count.textContent = version && version.epoch != null ? `LoRA · e${version.epoch}` : "LoRA";
		this.zh.textContent = lora.trigger ? `触发词：${lora.trigger}` : "触发词：无";
		this.zh.style.display = "";
		this.gm.replaceChildren();
		this.gm.style.display = "none";
		this.#closeImgCard();
		this._hideImgHint();
		this._imgKey = "lora|" + (lora.file || lora.name || "") + "|" + ((version && (version.file || version.epoch)) || "");
		const my = ++this._imgSeq;
		const url = loraPreviewUrl(lora);
		const pseudo = { name: lora.name, post_count: null };
		this.imgph.onclick = null;
		this.imgph.style.cursor = "default";
		if (url && Config.get("hudImg", "true") !== "false") {
			this.imgph.style.display = "none";
			this.img.onload = () => {
				if (my !== this._imgSeq || this.loraPreview !== lora) return;
				this.img.style.display = "";
				this.imgph.style.display = "none";
				this._imgShown = true;
				this._imgCardTag = pseudo;
				this.#fitImg();
				this.syncLayout();
			};
			this.img.onerror = () => {
				if (my !== this._imgSeq) return;
				this.img.style.display = "none";
				this.imgph.textContent = "预览图加载失败";
				this.imgph.style.display = "";
				this._imgShown = false;
				this.syncLayout();
			};
			this.img.onmouseenter = () => this.#imgHoverIn();
			this.img.onmouseleave = () => this.#imgHoverOut();
			this.img.onclick = () => this.#openImgCard();
			this.img.dataset.largeUrl = url;
			this.img.classList.remove("dbtags-ac-hud-img--thumb");
			this.img.style.display = "none";
			this.img.src = url;
			this._imgShown = true;
			this._imgCardTag = pseudo;
		} else {
			this.img.onload = this.img.onerror = null;
			this.img.onmouseenter = this.img.onmouseleave = this.img.onclick = null;
			this.img.src = "";
			this.img.style.display = "none";
			this.imgph.textContent = "暂无预览图";
			this.imgph.style.display = "";
			this._imgShown = false;
		}
		this.syncLayout();
		if (Config.get("hudWiki", "true") !== "false") {
			this.body.replaceChildren();
			this.#renderLoraBody(lora, version);
		} else {
			this.body.replaceChildren();
		}
	}

	#renderLoraBody(lora, version) {
		const box = $el("div.dbtags-ac-lora-detail");
		const addLine = (k, v) => box.append($el("div.dbtags-ac-lora-line", {}, [
			$el("span.dbtags-ac-lora-k", { textContent: k }),
			document.createTextNode(v || ""),
		]));
		addLine("底模", lora.ckpt || "无匹配底模");
		addLine("文件", (version && version.file) || lora.file || "");
		const topN = Math.max(1, Math.min(32, Math.round(Config.getNum("loraTopN", 8))));
		const chips = [];
		if (lora.trigger) {
			chips.push($el("span.dbtags-ac-link.dbtags-ac-lora-chip", {
				textContent: lora.trigger,
				title: "点击插入触发词",
				onclick: (e) => { e.stopPropagation(); hudInsertTag(lora.trigger); },
			}));
		}
		for (const row of (lora.top_tags || []).slice(0, topN)) {
			const tag = Array.isArray(row) ? row[0] : String(row);
			const cnt = Array.isArray(row) ? row[1] : null;
			if (!tag) continue;
			if (lora.trigger && normName(tag) === normName(lora.trigger)) continue;
			chips.push($el("span.dbtags-ac-link.dbtags-ac-lora-chip", {
				textContent: cnt != null ? `${tag} ${cnt}` : tag,
				title: "点击插入 tag",
				onclick: (e) => { e.stopPropagation(); hudInsertTag(tag); },
			}));
		}
		if (chips.length) box.append($el("div.dbtags-ac-lora-chips", {}, chips));
		if ((lora.versions || []).length > 1) {
			addLine("版本", (lora.versions || []).map((v) => v.epoch != null ? `e${v.epoch}` : (v.file || "").replace(/^.*\//, "")).join(" · "));
		}
		{
			const bApply = $el("button.dbtags-ac-ip-chip.dl.dbtags-ac-lora-apply", {
				type: "button", textContent: "套用到 LoraLoader",
				title: "写入当前选中（或唯一的）LoraLoader 节点并插入触发词",
			});
			bApply.onclick = (e) => { e.stopPropagation(); quickApplyLora(lora, version || { file: lora.file, epoch: lora.epoch }); };
			box.append($el("div.dbtags-ac-lora-actions", {}, [bApply]));
		}
		this.body.append(box);
	}

	destroy() {
		this.#closeImgCard();
		this._hideImgHint();
		this._imgHint?.remove();
		this._imgHint = null;
		if (this._ro) this._ro.disconnect();
		if (this._onGateFocus) {
			document.removeEventListener("focusin", this._onGateFocus, true);
			document.removeEventListener("focusout", this._onGateFocus, true);
			document.removeEventListener("pointerover", this._onGateOver, true);
			document.removeEventListener("pointerout", this._onGateOut, true);
			document.removeEventListener("pointermove", this._onGateMove, true);
			document.removeEventListener("pointerdown", this._onGateDown, true);
		}
		clearTimeout(_hudGateTimer);
		_hudGateTimer = 0;
		_hudTravel = null;
		clearTimeout(_hudTravelTimer);
		clearTimeout(_hudTravelStopTimer);
		_hudTravelTimer = 0;
		_hudTravelStopTimer = 0;
		_hudPtrIn = false;
		this.el.remove();
		this.ball.remove();
	}

	#loadImage(tag) {
		// re-rendering the same tag (every keystroke follows the same preview)
		// must not reset the <img> / placeholder, otherwise cached or local
		// images flash back to "正在检查缓存…" each time
		const imgKey = [
			tag.name,
			Config.get("hudImg", "true"),
			Config.get("hudImgMode", Config.get("imgMode", "large")),
			Config.get("hudImgPrior", "false"),
			Config.get("fetchImg", "true"),
			Config.get("fetchTrigger", "click"),
			Config.get("fetchRatings", "general,sensitive,questionable,explicit"),
		].join("|");
		if (this._imgKey === imgKey) {
			this.syncLayout();
			if (this._imgShown) this.#fitImg();
			return;
		}
		this._imgKey = imgKey;
		this.#closeImgCard();
		this._hideImgHint();
		if (!tag.images || !tag.images.length) {
			this.img.onload = this.img.onerror = null;
			this.img.onmouseenter = this.img.onmouseleave = this.img.onclick = null;
			this.img.classList.remove("dbtags-ac-hud-img--thumb");
			this.img.src = "";
			this.img.style.display = "none";
			this._imgShown = false;
			this.syncLayout();
			this.#armHudFetch(tag);
			return;
		}
		this._imgShown = true;
		this.imgph.style.display = "none";
		const base = `/dbtags/image?tag=${encodeURIComponent(tag.name)}&v=${IMG_V}&size=`;
		this.img.dataset.largeUrl = base + "large";
		const small = Config.get("hudImgMode", Config.get("imgMode", "large")) === "small";
		const order = small ? ["small", "large"] : ["large", "small"];
		const my = ++this._imgSeq;
		let i = 0;
		const tryNext = () => {
			if (my !== this._imgSeq) return; // HUD already moved on
			if (i >= order.length) {
				this.img.src = "";
				this.img.style.display = "none";
				this._imgShown = false;
				this.syncLayout();
				this.#armHudFetch(tag);
				return;
			}
			this.img.onload = () => {
				if (my === this._imgSeq) {
					this.img.style.display = "";
					this.imgph.style.display = "none";
					this.#fitImg();
				}
			};
			this.img.onerror = tryNext;
			this.img.src = base + order[i++];
		};
		tryNext();
		this.img.classList.toggle("dbtags-ac-hud-img--thumb", small);
		this._imgCardTag = tag;
		this.img.onmouseenter = () => this.#imgHoverIn();
		this.img.onmouseleave = () => this.#imgHoverOut();
		this.img.onclick = () => this.#openImgCard();
		this.syncLayout();
	}

	#armHudFetch(tag) {
		if (!this.imgph) return;
		if (Config.get("fetchImg", "true") !== "true") {
			this.imgph.style.display = "none";
			this._imgShown = false;
			this.syncLayout();
			return;
		}
		const trigger = Config.get("fetchTrigger", "click");
		const ratings = Config.get("fetchRatings", "general,sensitive,questionable,explicit") || "general,sensitive,questionable,explicit";
		const cachedUrl = this._fetchedCache.get(tag.name + "|" + ratings);
		if (cachedUrl) {
			void this.#showHudFetched(tag, cachedUrl);
			return;
		}
		this.imgph.style.display = "";
		this._imgShown = false;
		this.syncLayout();
		if (trigger === "click") {
			this.imgph.textContent = "正在检查缓存…";
			this.imgph.style.cursor = "default";
			this.imgph.onclick = null;
			void this.#checkHudCached(tag);
		} else {
			this.imgph.textContent = "正在联网获取预览图…";
			this.imgph.style.cursor = "default";
			this.imgph.onclick = null;
			void this.#fetchHudPreview(tag);
		}
	}

	async #checkHudCached(tag) {
		const ratings = Config.get("fetchRatings", "general,sensitive,questionable,explicit") || "general,sensitive,questionable,explicit";
		const q = `tag=${encodeURIComponent(tag.name)}&ratings=${encodeURIComponent(ratings)}`;
		const alive = () => this.el.isConnected && this.#current()
			&& this.#current().name === tag.name;
		try {
			const r = await fetch("/dbtags/fetch?" + q, { cache: "no-store" });
			const st = await r.json().catch(() => ({}));
			if (!alive()) return;
			if (st.state === "hit" && st.url) {
				return this.#showHudFetched(tag, st.url);
			}
			if (st.state === "miss") {
				this.imgph.textContent = st.reason === "filtered"
					? "候选图都不合适，可换个 rating 再试" : "没有找到可用预览图";
				this.imgph.style.cursor = "default";
				return;
			}
			if (st.state === "queued" || st.state === "running") {
				return void this.#fetchHudPreview(tag);
			}
		} catch (e) { /* fall through to click */ }
		if (!alive()) return;
		this.imgph.textContent = "点击获取预览图";
		this.imgph.style.cursor = "pointer";
		this.imgph.onclick = () => void this.#fetchHudPreview(tag);
	}

	#showHudFetched(tag, url) {
		this._hudFetching = false;
		const ratings = Config.get("fetchRatings", "general,sensitive,questionable,explicit") || "general,sensitive,questionable,explicit";
		this._fetchedCache.set(tag.name + "|" + ratings, url);
		const my = ++this._imgSeq;
		const alive = () => this._imgSeq === my && this.el.isConnected
			&& this.#current() && this.#current().name === tag.name;
		this.imgph.style.display = "none";
		this.img.onload = () => {
			if (!alive()) return;
			this.img.style.display = "";
			this.imgph.style.display = "none";
			this._imgShown = true;
			this._imgCardTag = tag;
			this.#fitImg();
			this.syncLayout();
		};
		this.img.onerror = () => {
			this.img.style.display = "none";
			this.imgph.textContent = "图片加载失败";
			this.imgph.style.display = "";
			this._imgShown = false;
			this.syncLayout();
		};
		this.img.onmouseenter = () => this.#imgHoverIn();
		this.img.onmouseleave = () => this.#imgHoverOut();
		this.img.onclick = () => this.#openImgCard();
		this.img.classList.remove("dbtags-ac-hud-img--thumb");
		this.img.dataset.largeUrl = url;
		this.img.src = url;
		this._imgShown = true;
		this._imgCardTag = tag;
		this.syncLayout();
	}

	async #fetchHudPreview(tag) {
		if (this._hudFetching || !this.el.isConnected) return;
		if (!this.#current() || this.#current().name !== tag.name) return;
		this._hudFetching = true;
		this.imgph.textContent = "正在联网获取预览图…";
		this.imgph.style.cursor = "default";
		const my = ++this._imgSeq;
		const alive = () => this._imgSeq === my && this.el.isConnected
			&& this.#current() && this.#current().name === tag.name;
		const ratings = Config.get("fetchRatings", "general,sensitive,questionable,explicit") || "general,sensitive,questionable,explicit";
		const show = (url) => {
			if (!alive()) { this._hudFetching = false; return; }
			this.#showHudFetched(tag, url);
		};
		const miss = (reason) => {
			this._hudFetching = false;
			this.imgph.style.display = "";
			this.imgph.textContent = reason === "noresults" ? "没有找到可用预览图"
				: reason === "filtered" ? "候选图都不合适，可换个 rating 再试"
				: "联网获取失败";
			this._imgShown = false;
			this.syncLayout();
		};
		try {
			const r = await fetch("/dbtags/fetch", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ tag: tag.name, ratings, cat: tag.cat }),
			});
			const j = await r.json().catch(() => ({}));
			if (j.state === "hit" && j.url) return show(j.url);
			if (j.state === "miss") return miss(j.reason);
			if (!r.ok && j.state !== "queued") return miss("network");
		} catch (e) {
			return miss("network");
		}
		const q = `tag=${encodeURIComponent(tag.name)}&ratings=${encodeURIComponent(ratings)}`;
		for (let i = 0; i < 40; i++) {
			await new Promise((res) => setTimeout(res, 600));
			if (!alive()) { this._hudFetching = false; return; }
			try {
				const sr = await fetch("/dbtags/fetch?" + q, { cache: "no-store" });
				const st = await sr.json().catch(() => ({}));
				if (st.state === "hit" && st.url) return show(st.url);
				if (st.state === "miss") return miss(st.reason);
			} catch (e) { /* transient */ }
		}
		miss("timeout");
	}

	#imgHoverIn() {
		clearTimeout(this._imgCloseTimer);
		this._imgCloseTimer = null;
		if (this._imgCard) return;              // 大图卡已弹出,提示让位于卡片
		this._showImgHint();                    // 鼠标一移上去立刻显示“查看大图”
		if (this._imgHoverTimer) return;
		this._imgHoverTimer = setTimeout(() => {
			this._imgHoverTimer = null;
			this.#openImgCard();
		}, 200);                                 // 停留约 0.2 秒自动弹出大图卡
	}

	#imgHoverOut() {
		this._hideImgHint();
		clearTimeout(this._imgHoverTimer);
		this._imgHoverTimer = null;
		if (this._imgCard && !this._imgCloseTimer) {
			this._imgCloseTimer = setTimeout(() => {
				this._imgCloseTimer = null;
				this.#closeImgCard();
			}, 260);
		}
	}

	/* 悬浮窗图片上的“查看大图”浮标（body 定位，随图片矩形放置于图内底部中央） */
	_showImgHint() {
		if (!this.img || this.img.style.display === "none") return;
		if (!this._imgHint) {
			this._imgHint = $el("div.dbtags-ac-hud-imghint", { textContent: "查看大图" });
			document.body.append(this._imgHint);
		}
		const r = this.img.getBoundingClientRect();
		this._imgHint.style.left = (r.left + r.width / 2) + "px";
		this._imgHint.style.top = Math.max(8, r.bottom - 30) + "px";
		this._imgHint.style.display = "";
	}

	_hideImgHint() {
		if (this._imgHint) this._imgHint.style.display = "none";
	}

	#openImgCard() {
		const tag = this._imgCardTag;
		if (!tag) return;
		this._hideImgHint();
		this.#closeImgCard();
		const url = (this.img.dataset && this.img.dataset.largeUrl)
			|| `/dbtags/image?tag=${encodeURIComponent(tag.name)}&v=${IMG_V}&size=large&r=${encodeURIComponent(Config.get("fetchRatings", "general,sensitive,questionable,explicit"))}`;
		const big = $el("img.dbtags-ac-imgcard-img", { src: url });
		big.onerror = () => this.#closeImgCard();
		const card = $el("div.dbtags-ac-imgcard", {}, [
			$el("div.dbtags-ac-imgcard-head", [
				$el("div.dbtags-ac-imgcard-title", {
				textContent: tag.post_count != null ? `${tag.name}  ${fmtCount(tag.post_count)}` : tag.name,
			}),
				$el("span.dbtags-ac-imgcard-x", { textContent: "×", onclick: () => this.#closeImgCard() }),
			]),
			big,
		]);
		card.onmouseenter = () => {
			clearTimeout(this._imgCloseTimer);
			this._imgCloseTimer = null;
		};
		card.onmouseleave = () => this.#imgHoverOut();
		document.body.append(card);
		this._imgCard = card;
		this.#placeImgCard(card);
		big.onload = () => {
			if (this._imgCard === card) this.#placeImgCard(card);
		};
		this._imgCardKey = (e) => {
			if (e.key === "Escape") this.#closeImgCard();
		};
		document.addEventListener("keydown", this._imgCardKey, true);
	}

	#placeImgCard(card) {
		const r = this.img.getBoundingClientRect();
		const cw = card.offsetWidth;
		const ch = card.offsetHeight;
		let left = r.right + 8;
		if (left + cw > innerWidth - 8) left = r.left - 8 - cw;
		if (left < 8) left = 8;
		card.style.left = left + "px";
		card.style.top = Math.min(Math.max(r.top, 8), Math.max(8, innerHeight - ch - 8)) + "px";
	}

	#closeImgCard() {
		clearTimeout(this._imgHoverTimer);
		clearTimeout(this._imgCloseTimer);
		this._imgHoverTimer = null;
		this._imgCloseTimer = null;
		this._imgCard?.remove();
		this._imgCard = null;
		if (this._imgCardKey) {
			document.removeEventListener("keydown", this._imgCardKey, true);
			this._imgCardKey = null;
		}
	}

	#wireDrag() {
		let sx = 0, sy = 0, ox = 0, oy = 0, on = false;
		// head bar and empty tab-strip area are both drag surfaces; controls and
		// the clickable title (which copies the tag on click) are NOT drag
		// handles, else pointer capture would swallow the title's click
		for (const surf of [this.head, this.tabs]) {
			surf.addEventListener("pointerdown", (e) => {
				if (e.target.closest(".dbtags-ac-hud-btn,.dbtags-ac-hud-tab,.dbtags-ac-hud-title")) return;
				on = true;
				sx = e.clientX;
				sy = e.clientY;
				ox = parseFloat(this.el.style.left) || 0;
				oy = parseFloat(this.el.style.top) || 0;
				surf.setPointerCapture(e.pointerId);
			});
			surf.addEventListener("pointermove", (e) => {
				if (!on) return;
				this.el.style.left = Math.max(-this.el.offsetWidth + 90, Math.min(window.innerWidth - 90, ox + e.clientX - sx)) + "px";
				this.el.style.top = Math.max(4, Math.min(window.innerHeight - 40, oy + e.clientY - sy)) + "px";
			});
			const stop = () => {
				if (!on) return;
				on = false;
				this.#saveGeom();
			};
			surf.addEventListener("pointerup", stop);
			surf.addEventListener("pointercancel", stop);
		}
		this.el.addEventListener("pointerup", (e) => {
			if (e.target === this.el) this.#saveGeom(); // the native resize handle lives on el itself
		});
	}

	#saveGeom() {
		Config.set("hud.x", parseFloat(this.el.style.left) || 0);
		Config.set("hud.y", parseFloat(this.el.style.top) || 0);
		Config.set("hud.w", this.el.offsetWidth);
		Config.set("hud.h", this.el.offsetHeight);
	}
}

/* ================= tag-group browser (P19) =================
A floating window decoupled from the completion popup (same philosophy as the
HUD/styler): typing 组:/zu:/group:/tg: or clicking a 属于组 chip opens it; picking
members inserts through the last active completion input and the window stays
open so a whole set of tags can be assembled in one pass. In HUD mode the
browser can also live inside a group tab (Hud.openGroup). */

/* shared group renderer: sections -> tile grid. ctx.onInsert(name, tileEl)
   decides the insertion routing (inline popup input vs HUD ＋ button). */
function buildGroupBody(host, g, ctx) {
	host.replaceChildren();
	const st = { q: "", coll: {} };
	const tools = $el("div.dbtags-ac-gtools");
	const fin = $el("input.dbtags-ac-gfilter", { placeholder: "组内过滤(中/英)，如: 裙 / dress" });
	fin.oninput = () => { st.q = fin.value.trim().toLowerCase(); render(); };
	const cAll = $el("button.dbtags-ac-gtoolbtn", {
		textContent: "收起全部",
		onclick: () => setCollAll(true),
	});
	const eAll = $el("button.dbtags-ac-gtoolbtn", {
		textContent: "展开全部",
		onclick: () => setCollAll(false),
	});
	tools.append(fin, cAll, eAll);
	function setCollAll(collapse) {
		for (let i = 0; i < g.s.length; i++) {
			if (collapse) st.coll[i] = 1;
			else delete st.coll[i];
		}
		render();
	}
	const body = $el("div.dbtags-ac-gscroll");
	function render() {
		body.replaceChildren();
		const map = index ? getTagMap() : new Map();
		let shown = 0;
		g.s.forEach((s, si) => {
			// collapsed state: grid truly hidden; searching temporarily expands
			// 注: wiki 标题层级(h4/h5/h6)是排版残留、非语义层级——不做任何缩进/斜体
			// （sex_acts 的 Ageplay…Roles 全是 h6→曾被误渲染成"同性行为"的子节，用户验收 fix2）
			const open = !st.coll[si] || !!st.q;
			const tiles = [];
			if (open) {
				for (const m of s[3]) {
					const name = m[0];
					const t = map.get(normName(name));
					if (st.q && !(name.includes(st.q)
						|| name.replace(/_/g, " ").includes(st.q)
						|| (t && zhLabelOf(name).toLowerCase().includes(st.q)))) continue;
					shown++;
					tiles.push(tile(name, m[1], t));
				}
				if (!tiles.length) return;
			}
			const sec = $el("div.dbtags-ac-gsec");
			const hd = $el("div.dbtags-ac-gsec-head", { title: "点击折叠/展开" });
			hd.append(
				$el("span.dbtags-ac-gsec-caret", { textContent: open ? "▾" : "▸" }),
				$el("span.dbtags-ac-gsec-title", { textContent: s[1] || s[0] || "（无标题节）" }),
				$el("span.dbtags-ac-gsec-en", { textContent: s[1] && s[0] ? " " + s[0] : "" }),
				$el("span.dbtags-ac-gsec-count", { textContent: open && st.q ? `${tiles.length}/${s[3].length}` : String(s[3].length) }),
			);
			hd.onclick = () => { if (st.coll[si]) delete st.coll[si]; else st.coll[si] = 1; render(); };
			sec.append(hd);
			if (open) {
				const grid = $el("div.dbtags-ac-gtiles");
				grid.append(...tiles);
				sec.append(grid);
			}
			body.append(sec);
		});
		if (!shown) body.append($el("div.dbtags-ac-empty", { textContent: "无匹配成员" }));
	}
	function tile(name, note, t) {
		const cell = $el("div.dbtags-ac-gtile");
		cell.title = (note ? note + "\n" : "") + "上图看详情 · 点文字加词";
		const onView = (e) => {
			e.stopPropagation();
			(ctx.onShow || ctx.onInsert)(name, cell);
		};
		if (t && t.images && t.images.length) {
			const img = $el("img", { alt: "" }); // fix36: no lazy - HUD tabs open from display:none and lazy shots never fire for the first rows
			img.onerror = () => { img.remove(); cell.classList.add("dbtags-ac-gtile--noimg"); };
			img.src = `/dbtags/image?tag=${encodeURIComponent(name)}&v=${IMG_V}&size=small`;
			img.onclick = onView; // fix28: upper half opens the wiki sheet
			cell.append(img);
		} else {
			cell.classList.add("dbtags-ac-gtile--noimg");
			const q = $el("span.dbtags-ac-gtile-q", { textContent: "?" });
			q.onclick = onView; // the no-image placeholder counts as the upper half too
			cell.append(q);
		}
		const zh = zhLabelOf(name).replace(/\s+/g, ""); // fix34: data spaces ("荷兰 角") would wrap weirdly in tiled display
		const insert = (e) => { e.stopPropagation(); ctx.onInsert(name, cell); };
		const zhS = $el("span.dbtags-ac-gtile-zh", { textContent: zh || name.replace(/_/g, " ") });
		const enS = $el("span.dbtags-ac-gtile-en", { textContent: name });
		zhS.onclick = insert; // fix36: text half inserts explicitly, no bubble reliance
		enS.onclick = insert;
		cell.append(zhS, enS);
		if (t && t.post_count != null) {
			const cS = $el("span.dbtags-ac-gtile-cnt", { textContent: fmtCount(t.post_count), title: t.post_count + " images" });
			cS.onclick = insert;
			cell.append(cS);
		}
		cell.onclick = insert;
		return cell;
	}
	host.append(tools, body);
	render();
}

/* member -> groups chips (wiki panel + HUD body); onOpen(short) decides routing */
function renderMemberChips(box, name, onOpen) {
	box.replaceChildren();
	const gs = memberGroupsOf(name);
	if (!gs || !gs.length) {
		box.style.display = "none";
		return;
	}
	box.style.display = "";
	box.append($el("span.dbtags-ac-gm-cap", { textContent: "属于组" }));
	for (const [short, sec] of gs.slice(0, 4)) {
		const g = getGroup(short);
		if (!g) continue;
		const cap = $el("span.dbtags-ac-link.dbtags-ac-gm-chip", {
			title: `打开标签组 ${short}（节：${sec || "—"}）`,
		});
		cap.append(
			$el("span.dbtags-ac-g-ico", { textContent: "▣" }),
			document.createTextNode(g.zh || short),
		);
		cap.addEventListener("click", (e) => {
			e.stopPropagation();
			onOpen(short);
		});
		box.append(cap);
	}
}

class GroupBrowser {
	constructor() {
		this.g = null;
		this.title = $el("span.dbtags-ac-gb-title");
		this.count = $el("span.dbtags-ac-gb-count");
		// fix3: 详情页 ← 全部组目录
		this._back = $el("span.dbtags-ac-gb-back.dbtags-ac-gb-btn", {
			textContent: "‹ 全部组",
			title: "返回全部组目录",
		});
		this._back.style.display = "none";
		this._back.onclick = (e) => { e.stopPropagation(); this.showList(null); };
		const close = $el("span.dbtags-ac-gb-x.dbtags-ac-gb-btn", {
			textContent: "×",
			title: "关闭组浏览器（Esc 同效）",
		});
		close.onclick = (e) => { e.stopPropagation(); this.close(); };
		this.head = $el("div.dbtags-ac-gb-head", {}, [this._back, this.title, this.count, close]);
		this.body = $el("div.dbtags-ac-gb-body");
		this.el = $el("div.dbtags-ac-gbrowser", {}, [this.head, this.body]);
		this.el.style.display = "none";
		document.body.append(this.el);
		// ---- 自由拖拽 + 缩放 + 几何记忆（用户验收反馈 fix2）----
		// head 整条可拖；窗口尺寸走 CSS resize:both（RO 节流落盘）；位置只在用户拖过
		// 一次后才记忆，首开仍锚点定位；几何存 localStorage dbtags.autocomplete.gbGeom。
		this._geom = (() => {
			try { return JSON.parse(localStorage.getItem(ID + ".gbGeom") || "null") || {}; }
			catch { return {}; }
		})();
		this.head.addEventListener("pointerdown", (e) => {
			if (e.button !== 0 || e.target.closest(".dbtags-ac-gb-btn")) return;
			const rect = this.el.getBoundingClientRect();
			const dx = e.clientX - rect.left;
			const dy = e.clientY - rect.top;
			this.el.classList.add("dbtags-ac-gb-drag");
			try { this.head.setPointerCapture(e.pointerId); } catch { }
			const onMove = (ev) => {
				const x = Math.min(Math.max(ev.clientX - dx, 40 - rect.width), window.innerWidth - 40);
				const y = Math.min(Math.max(ev.clientY - dy, 0), window.innerHeight - 24);
				this.el.style.left = Math.round(x) + "px";
				this.el.style.top = Math.round(y) + "px";
				this.el.style.right = "auto";
			};
			const onUp = () => {
				this.el.classList.remove("dbtags-ac-gb-drag");
				this.head.removeEventListener("pointermove", onMove);
				this.head.removeEventListener("pointerup", onUp);
				this.head.removeEventListener("pointercancel", onUp);
				if (this.el.style.display !== "none") this._savePos();
			};
			this.head.addEventListener("pointermove", onMove);
			this.head.addEventListener("pointerup", onUp);
			this.head.addEventListener("pointercancel", onUp);
		});
		this._szTimer = 0;
		this._ro = new ResizeObserver(() => {
			if (this.el.style.display === "none") return;
			clearTimeout(this._szTimer);
			this._szTimer = setTimeout(() => this._saveSize(), 200);
		});
		this._ro.observe(this.el);
		this._key = (e) => {
			if (e.key !== "Escape" || this.el.style.display === "none") return;
			// 目录页: 有过滤词时 Esc 先清词, 再 Esc 才关窗
			if (this._allInput && document.activeElement === this._allInput && this._allInput.value) {
				e.preventDefault();
				e.stopImmediatePropagation();
				this._allInput.value = "";
				this._allKw = "";
				this._renderAllRows();
				return;
			}
			e.preventDefault();
			e.stopImmediatePropagation();
			this.close();
		};
		document.addEventListener("keydown", this._key, true);
		// persistent like the styler: no outside-mousedown auto-close — picking a
		// set of words means clicking back into the input repeatedly, which must
		// not kill the browser. Only × / Esc close it.
	}
	open(g, anchorEl) {
		if (!g) return this.showList(anchorEl); // fix3: openTagGroupBrowser(null) = 目录页
		this.g = g;
		this._back.style.display = "";
		this.title.textContent = (g.zh || "tag_group:" + g.n) + "（" + g.n.replace(/_/g, " ") + "）";
		this.count.textContent = String(groupTotal(g));
		this.count.title = "组内成员数";
		buildGroupBody(this.body, g, {
			onShow: (name) => {
				const t = lookupTag(name);
				if (t && _hud) _hud.show(t, []); // wiki sheet window; no HUD open -> nothing (tiles keep add)
			},
			onInsert: (name, cell) => {
				hudInsertTag(name); // routes into the last active completion input
				cell.classList.add("dbtags-ac-gtile--added");
			},
		});
		this.el.style.display = "";
		this._place(anchorEl);
	}
	close() {
		this.el.style.display = "none";
	}
	/* ---- fix3: 全部组目录页 ---- */
	showList(anchorEl) {
		this.g = null;
		this._back.style.display = "none";
		this.title.textContent = "标签组目录";
		this.count.textContent = _groups && _groups.length ? `共 ${_groups.length} 组` : "数据加载中…";
		const tools = $el("div.dbtags-ac-gtools");
		this._allInput = $el("input.dbtags-ac-gfilter", { placeholder: "过滤组(中/英)…" });
		this._allTot = $el("span.dbtags-ac-gallcount");
		tools.append(this._allInput, this._allTot);
		this._allGrid = $el("div.dbtags-ac-gallgrid");
		this._allKw = "";
		this._allInput.addEventListener("input", () => {
			this._allKw = this._allInput.value.trim().toLowerCase();
			this._renderAllRows();
		});
		this.body.replaceChildren(tools, this._allGrid);
		this._renderAllRows();
		this.el.style.display = "";
		this._place(anchorEl);
		requestAnimationFrame(() => this._allInput.focus());
	}
	_renderAllRows() {
		const grid = this._allGrid;
		if (!grid) return;
		const kw = this._allKw || "";
		const list = (_groups || [])
			.filter((g) => !kw
				|| g.zh.includes(kw)
				|| g.n.includes(kw)
				|| g.n.replace(/_/g, " ").includes(kw))
			.sort((a, b) => groupHit(b) - groupHit(a) || groupTotal(b) - groupTotal(a));
		grid.replaceChildren();
		if (!(_groups || []).length) {
			grid.append($el("div.dbtags-ac-empty", { textContent: "标签组数据尚未加载（稍候自动就绪）" }));
		} else if (!list.length) {
			grid.append($el("div.dbtags-ac-empty", { textContent: "无匹配的组" }));
		} else {
			for (const g of list) {
				const card = buildGroupCard(g);
				card.onclick = () => this.open(g, null); // 目录↔详情转换保持当前窗位
				grid.append(card);
			}
		}
		if (this._allTot) {
			this._allTot.textContent = _groups && _groups.length && list.length
				? `匹配 ${list.length}/${_groups.length} 组` : "";
		}
	}
	/* 定位: 记忆几何 > 锚点(输入框旁) > CSS 默认; 尺寸记忆回填 */
	_place(anchorEl) {
		const gm = this._geom || {};
		if (gm.w >= 320 && gm.h >= 200) {
			this.el.style.width = gm.w + "px";
			this.el.style.height = gm.h + "px";
		}
		if (Number.isFinite(gm.x) && Number.isFinite(gm.y)
			&& gm.x < window.innerWidth - 40 && gm.y < window.innerHeight - 40) {
			this.el.style.left = gm.x + "px";
			this.el.style.top = gm.y + "px";
			this.el.style.right = "auto";
		} else if (anchorEl && anchorEl.isConnected) {
			const r = anchorEl.getBoundingClientRect();
			let left = r.right + 10;
			if (left + this.el.offsetWidth > window.innerWidth - 8) {
				left = Math.max(8, window.innerWidth - this.el.offsetWidth - 8);
			}
			const maxTop = window.innerHeight - this.el.offsetHeight - 8;
			this.el.style.left = left + "px";
			this.el.style.top = Math.max(8, Math.min(r.top - 4, maxTop)) + "px";
		} else {
			this.el.style.left = "";
			this.el.style.top = "";
			this.el.style.right = "";
		}
	}
	_savePos() {
		const r = this.el.getBoundingClientRect();
		if (!r.width || this.el.style.display === "none") return;
		this._geom.x = Math.round(r.left);
		this._geom.y = Math.round(r.top);
		this._geom.w = Math.round(r.width);
		this._geom.h = Math.round(r.height);
		try { localStorage.setItem(ID + ".gbGeom", JSON.stringify(this._geom)); } catch { }
	}
	_saveSize() {
		const r = this.el.getBoundingClientRect();
		if (!r.width || this.el.style.display === "none") return;
		this._geom.w = Math.round(r.width);
		this._geom.h = Math.round(r.height);
		try { localStorage.setItem(ID + ".gbGeom", JSON.stringify(this._geom)); } catch { }
	}
}

let _groupBrowser = null;
function openTagGroupBrowser(g, anchorEl) {
	if (!_groupBrowser) _groupBrowser = new GroupBrowser();
	_groupBrowser.open(g, anchorEl);
}

/* ================= appearance styler (P16) ================= */
let _styler = null;

function openStyler() {
	if (_styler) {
		_styler.el.style.zIndex = "10002";
		return;
	}
	try {
		_styler = new Styler();
		// v0.5.4: _styler was still null during the constructor, so re-evaluate
		// the edit-only gate now that the live HUD preview can bypass it
		if (_hud) _hud.syncGate?.(true);
	} catch (err) {
		console.error("[dbtags] styler failed to open:", err);
		window.alert("设置和外观打开失败：" + (err && err.message ? err.message : err));
	}
}

/* Per-setting help text surfaced by the hover "?" badge on each row label.
Rows that pass an inline hint (boolRow) win over this map; the map is the
shared home for combo/slider help and the long paragraphs that used to be
dumped inline and wrecked the two-column readability. Keyed by config key.
NOTE: several of these are interim wording pending the final copy. */
const HELP = {
	opacity: "100 为关闭透明，节约性能。",
	rowH: "每个候选词条的高度。",
	widthMode: "撑开 —— 宽度设置为候选列表中最长候选词的宽度。\n固定 —— 长度为固定数值。",
	aliasTable: "由 LLM 根据英文 tag 与 wiki 正文生成的可能结果。",
	fuzzy: "始终 —— 始终显示匹配到的 WIKI 正文内容。\n兜底 —— 未匹配到中文名称与别名时匹配 WIKI 正文。\n关闭 —— 始终不匹配 WIKI 正文。",
	quietLen: "写长句/段落时的静音阈值：无命中且光标处字符串达到该字符数，就完全不弹联想（含无匹配提示），命中正常弹。0＝关。",
	logicGate: "sc:/search:/搜:（全角冒号也认）进入逻辑检索：and=且（相邻也默认且），or=或，not=排除其后的词；词尾星=前缀锚（neck*）、词首星=后缀锚（*neck）。\n全部用词不用符号；只在 sc: 开头生效；把字面朝已收录 tag 打会自动走普通检索，不会误开门。",
	focusOnlyPrompt: "严格兜底：联想只保留在原生 prompt 组件上，其余多行文本框全部不启用。适合写注释/小作文的场景，代价是个别自建 prompt 框也要失去联想。",
	showSummary: "是否显示释义。",
	hudWiki: "是否显示释义。",
	hudOpacity: "独立于候选词窗的透明度。",
	hudFont: "独立于候选词窗的字号。",
	bracketNav: "使用 [ 和 ] 控制选择的候选词。",
	carrier: "选中一个标签时在哪里显示它的详情：卡片面板＝在输入框旁的固定面板；详情悬浮窗＝跟随的悬浮窗口；关闭＝不显示详情。下方的具体设置会随这里所选的载体切换。",
	showImage: "在卡片面板里显示标签的示例图。",
	imgMode: "大图＝卡片内直接铺示例图；缩略图＝显示小图，鼠标悬浮到大图上再看大图卡。",
	panelImg: "图片优先：开＝图占满卡片、文字挤到下方；关＝文字优先、图挤在小窗里。",
	showLinks: "在详情底部显示相关标签的跳转胶囊（可点着连续浏览）。",
	navMode: "点跳转链接时：分栏展开＝右侧新开一栏并排看；替换当前栏＝在原栏内替换内容。",
	hudOnType: "确认输入一个候选词后，悬浮窗怎么处理：\n清空详细页 —— 清掉标签与预览，悬浮窗变成空白页。\n保留当前详细页 —— 停留在刚输入的那个词的释义页，其它已固定标签不动。",
	hudClose: "点击 × 关闭悬浮窗时：变为 Wiki 标签＝缩成一个小标签、点它恢复原画面；直接关闭＝彻底关掉不显示标签。两种关闭后继续打字都不会自动弹回来（点 Wiki 标签或刷新页面恢复）。",
	hudDblCloseAll: "双击任意标签页 = 关闭所有标签页、悬浮窗清空成空白页；关 = 双击只是切换标签。",
	hudImgMode: "大图＝悬浮窗内直接铺示例图；缩略图＝显示小图。两种模式下鼠标移到图上会立即显示「查看大图」，停留约 0.2 秒自动弹出原尺寸大图卡（移开或 Esc 关闭，点击图也可打开）。",
	wikiHoverImg: "悬停在 wiki 正文或候选列表的链接上时，预览卡会先显示该 tag 的示例图再给摘要；关闭后只显示文字预览。",
	wikiHoverImgSize: "悬停预览卡的示例图尺寸：小图=轻量缩略（默认、秒出），大图=显示原尺寸示例图。",
	wikiHoverText: "悬停预览卡里正文摘要文字的开关；预览图与摘要都关时，卡只留标题与计数一行。",
	wikiHover: "悬停预览的总开关：关＝悬停链接不再弹预览卡，只保留系统自带的名称小提示。",
	hudImgPrior: "图片优先：开＝图铺满窗口、文字下移；关＝文字优先，图小、正文多。",
	loraGate: "输入 lora:/lo:/LoRA： 打开 LoRA 候选；<lora: 开头进入 <lora:路径:强度> 语法模式。",
	loraInsert: "Enter 插入内容：触发词（原生提示词有效）；触发词+前 N tag；<lora:...> 语法（需 wildcard 解析节点）；两者。Shift+Enter 插入相对路径给 LoraLoader。",
	loraStrength: "预览生成和 <lora:...:强度> 插入使用的默认强度。",
	loraWheelStep: "平铺卡片和强度输入框上滚轮每格调整 LoRA 强度的步进（默认 0.03）。",
	loraWheelFastStep: "按住 Shift 滚轮时的快速步进（默认 0.5）。",
	loraTopN: "读取 ss_tag_frequency 里出现次数最多的前 N 个 tag，用于详情展示、trigger_all 和 {top_tags}。",
	loraGenPrompt: "预览图正向提示词模板；{trigger}=主触发词，{top_tags}=前 N 高频 tag。",
	loraGenNeg: "预览图负向提示词。",
	loraGenSize: "预览图分辨率；OOM 时自动降档。",
	loraGenCkpt: "留空＝按 LoRA 元数据 ss_sd_model_name 自动匹配底模。",
	loraGenLimit: "点一次「生成缺失预览」最多生成几张；0=全部。",
	loraDock: "屏幕边缘的小标签「LoRA」：点开是可收起的悬浮面板，用来快速搜索/预览并套用到当前 LoraLoader 节点；不需要时收成小标签。",
	loraDockAuto: "选中 LoRA 节点（LoraLoader / EasyDanWikiLoraLoader 等）时自动展开悬浮面板，选中其它节点或取消选择时自动收起；手动点开的不会被自动收起。锁定目标节点后，切换画布选择也不会改变目标或自动收起。",
	fontFamily: "整个界面（候选列表、面板、悬浮窗与本设置窗）使用的字体；选「默认」即用系统 sans-serif。",
};

// shared floating "?" tooltip, lazily created and appended to <body> so it is
// never clipped by the styler's own overflow (native title is too slow/ugly
// for the long explanations we are moving off the rows)
let _stylerTipEl = null;

/* appearance window categories (top tab strip) — same order as the
   sidebar-free grouping: 外观 / 补全与搜索 / 悬浮窗与预览 / LoRA / 数据与维护. */
const STYLER_TABS = [
	{ key: "look", name: "外观", icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 1 0 0 18h1.2a1.8 1.8 0 0 0 0-3.6h-.7a1.5 1.5 0 0 1 0-3H15a6 6 0 0 0 0-12Z"/><circle cx="7.5" cy="10" r="1"/><circle cx="10.5" cy="6.8" r="1"/><circle cx="15" cy="7.3" r="1"/></svg>' },
	{ key: "search", name: "补全与搜索", icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.2 4.2"/></svg>' },
	{ key: "hud", name: "悬浮窗与预览", icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="14" rx="2.2"/><path d="M3.5 9.2h17"/><path d="M7 13h5M7 16h3"/></svg>' },
	{ key: "lora", name: "LoRA", icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="4" y="4" width="7" height="7" rx="1.6"/><rect x="13" y="4" width="7" height="7" rx="1.6"/><rect x="4" y="13" width="7" height="7" rx="1.6"/><path d="M16.5 13.5v6M13.5 16.5h6"/></svg>' },
	{ key: "data", name: "数据与维护", icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><ellipse cx="12" cy="5.6" rx="7" ry="2.6"/><path d="M5 5.6v6.2c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V5.6"/><path d="M5 11.8V18c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6v-6.2"/></svg>' },
];

class Styler {
	constructor() {
		this.swatchEls = [];
		this.colorInputs = {};
		this._hudPreview = false; // live "详情悬浮窗" demo anchored beside the window
		this._hudDemoTag = null;   // the tag currently shown in that demo
		this.el = $el("div.dbtags-ac-styler");
		const head = $el("div.dbtags-ac-styler-head", { textContent: "ComfyUI-Easy-DanWiki 设置和外观" });
		this.searchInput = $el("input", { type: "search", placeholder: "搜索设置…" });
		this.searchInput.setAttribute("aria-label", "搜索设置");
		this.searchInput.oninput = () => this.#applySearch(this.searchInput.value.trim().toLowerCase());
		this.searchInput.onkeydown = (e) => {
			if (e.key === "Escape") {
				this.searchInput.value = "";
				this.#applySearch("");
				this.searchInput.blur();
				e.stopPropagation();
			}
		};
		head.append($el("div.dbtags-ac-styler-searchbox", {}, [this.searchInput]), $el("button.dbtags-ac-close", {
			textContent: "×",
			title: "关闭",
			onclick: () => this.close(),
		}));
		this.body = $el("div.dbtags-ac-styler-body");
		this.ctrl = $el("div.dbtags-ac-styler-ctrl");
		this.prev = $el("div.dbtags-ac-styler-prev");
		this.body.append(this.ctrl, this.prev);
		// category tabs + one pane per category; #group() appends to this._pane
		this.tabsBar = $el("div.dbtags-ac-styler-tabs");
		this.tabBtns = {};
		this.tabPanes = {};
		for (const t of STYLER_TABS) {
			const btn = $el("button.dbtags-ac-styler-tab", { type: "button" });
			btn.innerHTML = t.icon + `<span>${t.name}</span>`;
			btn.title = t.name;
			btn.onclick = () => this.#showTab(t.key);
			this.tabsBar.append(btn);
			this.tabBtns[t.key] = btn;
			const pane = $el("div.dbtags-ac-styler-pane");
			pane.dataset.tab = t.key;
			pane.dataset.title = t.name;
			this.tabPanes[t.key] = pane;
			this.ctrl.append(pane);
		}
		this.noResults = $el("div.dbtags-ac-styler-noresults", { textContent: "没有找到匹配的设置项" });
		this.ctrl.append(this.noResults);
		this._pane = this.tabPanes.look;
		this._tab = "look";
		this.el.append(head, this.tabsBar, this.body);
		this.#buildControls();
		this.#showTab("look");
		this.#buildPreview();
		document.body.append(this.el);
		// center using the real rendered width (the old fixed 860 left the
		// 1240px-wide window hanging off the right edge on smaller screens)
		const winW = this.el.offsetWidth || Math.min(1240, window.innerWidth * 0.96);
		this.el.style.left = Math.max(8, (window.innerWidth - winW) / 2) + "px";
		this.el.style.top = Math.min(56, Math.max(8, Math.round(window.innerHeight * 0.06))) + "px";
		this.#wireDrag(head);
		// a floating tooltip must not linger detached from its badge while the
		// control column scrolls out from under it
		this.ctrl.addEventListener("scroll", () => this.#tipHide(), true);
		// if the carrier is already 详情悬浮窗, show the live HUD preview on open
		if (Config.get("hudMode", "false") === "true") {
			this._hudPreview = true;
			this.#updateHudPreview();
		}
	}

	close() {
		this._fpsRun = false;
		this.demoAC?.destroy();
		this.demoAC = null;
		// clear the demo so no stray "preview tag" HUD lingers after closing
		this._hudPreview = false;
		this.#hideHudPreview();
		if (_stylerTipEl) { _stylerTipEl.remove(); _stylerTipEl = null; }
		this.el.remove();
		_styler = null;
	}

	#showTab(key) {
		if (!this.tabPanes || !this.tabPanes[key]) return;
		if (this.searchInput && this.searchInput.value) {
			this.searchInput.value = "";
			this.#applySearch("");
		}
		this._tab = key;
		for (const k of Object.keys(this.tabPanes)) {
			this.tabPanes[k].classList.toggle("on", k === key);
			this.tabBtns[k].classList.toggle("on", k === key);
		}
		this.ctrl.scrollTop = 0;
		this.#tipHide?.();
	}

	/* settings search: filters rows in every category (panes shown together);
	   group title (or the category name) matching keeps the whole group */
	#applySearch(q) {
		const searching = !!q;
		this.el.classList.toggle("dbtags-ac-styler--searching", searching);
		let totalShown = 0;
		for (const key of Object.keys(this.tabPanes)) {
			const pane = this.tabPanes[key];
			let shown = 0;
			for (const g of [...pane.children]) {
				if (!g.classList.contains("dbtags-ac-styler-group")) continue;
				const title = ((g.querySelector(":scope > b")?.textContent || "") + " " + pane.dataset.title).toLowerCase();
				const rows = [...g.querySelectorAll(".dbtags-ac-styler-row")];
				const titleHit = title.includes(q);
				let rowHit = false;
				for (const r of rows) {
					const match = (r.textContent || "").toLowerCase().includes(q);
					r.dataset.searchHit = match ? "1" : "";
					if (match) rowHit = true;
				}
				// a matching group title shows the whole group only when no single
				// row matched (e.g. "匹配规则" → whole group; "不透明度" → just the sliders)
				const showAll = searching && titleHit && !rowHit;
				let anyVisible = false;
				for (const r of rows) {
					const keep = !searching || showAll || r.dataset.searchHit === "1";
					r.classList.toggle("dbtags-ac-styler-search-hide", !keep);
					if (keep) anyVisible = true;
				}
				const show = !searching || titleHit || anyVisible;
				g.classList.toggle("dbtags-ac-styler-search-hide", !show);
				if (show) shown++;
			}
			pane.classList.toggle("dbtags-ac-styler-search-hide", searching && shown === 0);
			totalShown += shown;
		}
		this.noResults?.classList.toggle("on", searching && totalShown === 0);
		if (searching) this.#tipHide?.();
	}

	/* a stable, index-independent demo tag so the styler's live HUD preview has
	something to render (falls back to the first tag once the index is ready) */
	#demoTag() {
		for (const n of ["1girl", "cat_ears", "cat_tail", "sky", "long_hair"]) {
			const t = lookupTag(n);
			if (t) return t;
		}
		return (index && index.tags && index.tags[0]) || null;
	}

	#updateHudPreview() {
		if (!this._hudPreview || !_hud || !_hudOn || !this.el.isConnected) return;
		const tag = this._hudDemoTag || this.#demoTag();
		if (!tag) {
			onIndexReady(() => {
				if (this._hudPreview && this.el.isConnected) { this._hudDemoTag = null; this.#updateHudPreview(); }
			});
			return;
		}
		this._hudDemoTag = tag;
		_hud.hideBall();
		_hud.show(tag, []);
		// anchor the real HUD to the right-hand side of the settings window
		const el = _hud.el;
		el.style.display = "";
		_hud.syncGate?.(true);
		const r = this.el.getBoundingClientRect();
		const w = el.offsetWidth || 250;
		const h = el.offsetHeight || 320;
		// prefer sitting beside the window so the live HUD never covers the
		// preview bench; only fall back to overlapping the right edge when
		// neither side has room (e.g. small screens)
		let left = r.right + 12;
		if (left + w > window.innerWidth - 8) {
			const leftSide = r.left - w - 12;
			left = leftSide >= 8 ? leftSide : r.right - w - 16;
			if (left < 8) left = 8;
		}
		left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
		let top = Math.max(8, r.top + 92);
		top = Math.min(top, Math.max(8, window.innerHeight - h - 8));
		el.style.left = left + "px";
		el.style.top = top + "px";
	}

	#hideHudPreview() {
		this._hudDemoTag = null;
		if (_hud) {
			_hud.sessionClosed();
			_hud.el.style.display = "none";
			// the live preview hid the parked Wiki tab; if the user had closed
			// the HUD before opening settings, put that tab back
			if (_hud.dismissed && Config.get("hudClose", "ball") === "ball") _hud.ball.style.display = "flex";
			_hud.syncGate?.(true);
		}
	}

	/* every control write funnels through here: store -> re-apply -> live everywhere */
	#set(key, value) {
		Config.set(key, String(value));
		// preview panel syncs first and every stage is guarded: one throwing
		// consumer can no longer leave the wiki panel stuck hidden
		try {
			this.#syncPreviewPanel();
			this.#refreshPreviewPanel();
		} catch (e) {
			console.error("[dbtags] preview sync failed:", e);
		}
		try {
			applyConfig();
		} catch (e) {
			console.error("[dbtags] applyConfig failed:", e);
		}
		refreshAllInstances();
		try {
			this.#labRefresh();
		} catch (e) {
			console.error("[dbtags] lab refresh failed:", e);
		}
	}

	/* one label cell for every row builder: text + (optional) hover "?" badge.
	help text = an inline arg (boolRow) else the shared HELP[key]; rows with
	neither get no badge, so the "?" only lights up wherever text exists */
	#lab(label, key, helpText) {
		const s = $el("span.dbtags-ac-styler-label", { textContent: label });
		const txt = helpText || (key && HELP[key]);
		if (txt) {
			const q = $el("span.dbtags-ac-styler-help", { textContent: "?" });
			q.setAttribute("data-tip", txt);
			q.onmouseenter = () => this.#tipShow(q);
			q.onmouseleave = () => this.#tipHide();
			q.onfocus = () => this.#tipShow(q);
			q.onblur = () => this.#tipHide();
			s.append(q);
		}
		return s;
	}

	#tipShow(badge) {
		if (!_stylerTipEl) {
			_stylerTipEl = $el("div.dbtags-ac-tip");
			document.body.append(_stylerTipEl);
		}
		const t = _stylerTipEl;
		t.textContent = badge.getAttribute("data-tip") || "";
		t.classList.add("on");
		t.style.visibility = "hidden";
		const r = badge.getBoundingClientRect();
		const tw = t.offsetWidth;
		const th = t.offsetHeight;
		let x = r.left + r.width / 2 - tw / 2;
		x = Math.max(8, Math.min(x, window.innerWidth - tw - 8));
		let y = r.top - th - 8;
		if (y < 8) y = r.bottom + 8;
		t.style.left = x + "px";
		t.style.top = y + "px";
		t.style.visibility = "";
	}

	#tipHide() {
		if (_stylerTipEl) _stylerTipEl.classList.remove("on");
	}

	#comboRow(label, key, options, dflt) {
		const sel = $el("select");
		for (const [v, t] of options) {
			sel.append($el("option", { value: v, textContent: t }));
		}
		sel.value = Config.get(key, dflt);
		sel.onchange = () => this.#set(key, sel.value);
		return $el("div.dbtags-ac-styler-row", {}, [
			this.#lab(label, key), sel,
		]);
	}

	#boolRow(label, key, dflt = "true", hint) {
		const cb = $el("input", { type: "checkbox" });
		cb.checked = Config.get(key, dflt) !== "false";
		cb.onchange = () => this.#set(key, cb.checked);
		return $el("div.dbtags-ac-styler-row", {}, [this.#lab(label, key, hint), cb]);
	}

	#foldRow(label, rows) {
		// v0.4.8: native <details> - folding is free, no custom open-state to persist
		const d = $el("details.dbtags-ac-styler-fold");
		d.append($el("summary", { textContent: label }), ...rows);
		return d;
	}

	#sliderRow(label, key, min, max, dflt, fmt) {
		const range = $el("input", { type: "range", min: String(min), max: String(max) });
		range.value = String(Config.getNum(key, dflt));
		const val = $el("span.dbtags-ac-styler-val");
		const show = () => val.textContent = (fmt || ((x) => x + ""))(range.value);
		range.oninput = () => { show(); this.#set(key, range.value); };
		show();
		return $el("div.dbtags-ac-styler-row", {}, [
			this.#lab(label, key), range, val,
		]);
	}

	#numRow(label, key, dflt, suffix) {
		const inp = $el("input.dbtags-ac-styler-num", { type: "number" });
		inp.value = String(Config.getNum(key, dflt));
		const row = $el("div.dbtags-ac-styler-row", {}, [
			this.#lab(label, key),
			inp,
			$el("span.dbtags-ac-styler-val", { textContent: suffix || "" }),
		]);
		inp.oninput = () => {
			const v = parseInt(inp.value, 10);
			const min = (key === "minPost" || key === "loraGenLimit" || key === "loraGenSeed") ? 0 : 1;
			if (!Number.isFinite(v) || v < min) return;
			this.#set(key, v);
		};
		return row;
	}

	#textRow(label, key, dflt, hint) {
		const inp = $el("input.dbtags-ac-lora-input", { type: "text" });
		inp.value = Config.get(key, dflt);
		inp.onchange = () => this.#set(key, inp.value);
		return $el("div.dbtags-ac-styler-row", {}, [
			this.#lab(label, key, hint),
			inp,
		]);
	}

	#floatRow(label, key, dflt, min, max, step, hint) {
		const inp = $el("input.dbtags-ac-styler-num.dbtags-ac-lora-num", {
			type: "number", step: String(step),
		});
		inp.value = String(cfgFloat(key, dflt));
		inp.onchange = () => {
			const v = parseFloat(inp.value);
			if (!Number.isFinite(v)) return;
			this.#set(key, Math.max(min, Math.min(max, v)));
		};
		return $el("div.dbtags-ac-styler-row", {}, [
			this.#lab(label, key, hint),
			inp,
		]);
	}

	#numSliderRow(label, key, min, max, dflt, suffix) {
		const range = $el("input.dbtags-ac-styler-slider", { type: "range", min: String(min), max: String(max) });
		const num = $el("input.dbtags-ac-styler-num", { type: "number" });
		range.value = String(Config.getNum(key, dflt));
		num.value = range.value;
		const val = $el("span.dbtags-ac-styler-val", { textContent: suffix || "" });
		range.oninput = () => {
			num.value = range.value;
			this.#set(key, parseInt(range.value, 10));
		};
		num.oninput = () => {
			const v = parseInt(num.value, 10);
			if (!Number.isFinite(v) || v < 1) return;
			range.value = String(Math.min(Math.max(v, min), max));
			this.#set(key, v);
		};
		return $el("div.dbtags-ac-styler-row", {}, [
			this.#lab(label, key), range, num, val,
		]);
	}

	#fontRow() {
		const sel = $el("select");
		const fams = () => _fontNames.map((n) => n.replace(/\.[a-z0-9]+$/i, ""));
		const fill = () => {
			const cur = Config.get("fontFamily", "").replace(/"/g, "");
			sel.replaceChildren(
				$el("option", { value: "", textContent: "默认（sans-serif）" }),
				...fams().map((f) => $el("option", { value: f, textContent: _loadedFams.has(f) ? f : `${f}（未加载）` })),
			);
			sel.value = !cur || fams().includes(cur) ? cur : "";
		};
		fill();
		onFontsReady(() => {
			if (sel.isConnected) fill();
		});
		sel.onchange = async () => {
			const fam = sel.value;
			if (fam && !_loadedFams.has(fam)) {
				const opt = sel.options[sel.selectedIndex];
				const orig = opt.textContent;
				sel.disabled = true;
				opt.textContent = "载入中…";
				try {
					await ensureFont(fam);
				} finally {
					sel.disabled = false;
					opt.textContent = orig;
				}
			}
			fill();
			this.#set("fontFamily", fam);
		};
		return $el("div.dbtags-ac-styler-row", {}, [
			this.#lab("界面字体", "fontFamily"), sel,
		]);
	}

	#refreshPreviewPanel() {
		if (!index) return;
		const tag = this._labTag || getTagMap().get(normName("1girl")) || index.tags[0];
		if (!tag) return;
		this.pTitle.textContent = `${tag.name}  ${fmtCount(tag.post_count)}`;
		const text = wikiText(tag).replace(/\[\[|\]\]/g, "");
		const term = (this.labInput?.value || "").replace(/\[|\]|\s+/g, " ").trim().toLowerCase();
		const lower = text.toLowerCase();
		const hit = term.length >= 2 ? lower.indexOf(term) : -1;
		if (hit >= 0) {
			this.pSummary.replaceChildren(
				document.createTextNode(text.slice(0, hit)),
				$el("span.dbtags-ac-snippet-hit", { textContent: text.slice(hit, hit + term.length) }),
				document.createTextNode(text.slice(hit + term.length)),
			);
		} else {
			this.pSummary.replaceChildren(document.createTextNode(text));
		}
		const pills = [];
		for (const l of (tag.links || []).slice(0, 4)) {
			const t = getTagMap().get(normName(l.n));
			pills.push($el("span.dbtags-ac-link", {
				textContent: t?.zhtag ? `${l.n}（${t.zhtag}）` : l.n,
			}));
		}
		if (pills.length) this.pLinks.replaceChildren(...pills);
	}

	#group(title) {
		const g = $el("div.dbtags-ac-styler-group");
		g.append($el("b", { textContent: title }));
		(this._pane || this.ctrl).append(g);
		return g;
	}

	#refreshSwatches() {
		const stored = Config.get("theme", "dark");
		// light the swatch of the theme actually rendered (removed themes map to
		// their fallback), so a user mid-migration still sees one highlighted
		const theme = REMOVED_THEMES[stored] || stored;
		for (const s of this.swatchEls) {
			s.classList.toggle("dbtags-ac-sw--on", s.dataset.v === theme);
		}
		const custom = this.swatchEls.find((s) => s.dataset.v === "custom");
		if (custom) {
			const cs = getComputedStyle(document.documentElement);
			const g = (n) => cs.getPropertyValue(n).trim();
			const card = custom.querySelector(".dbtags-ac-sw-card");
			card.style.background = g("--dbtags-ac-bg2");
			card.style.borderColor = g("--dbtags-ac-border");
			const rows = custom.querySelectorAll(".dbtags-ac-sw-row");
			rows[0].style.background = g("--dbtags-ac-selected");
			const bars0 = rows[0].querySelectorAll("i");
			bars0[0].style.background = g("--dbtags-ac-text");
			bars0[1].style.background = g("--dbtags-ac-count");
			rows[1].querySelectorAll("i")[0].style.background = g("--dbtags-ac-sub");
			rows[2].querySelectorAll("i")[0].style.background = g("--dbtags-ac-sub");
		}
		this.#syncPickers();
		this.#applyHiddenThemes();
	}

	/* ---- built-in theme visibility (hide clutter, restore later) ---- */
	#hiddenThemes() {
		const raw = Config.get("hiddenThemes", "");
		return new Set(raw ? raw.split(",").map((x) => x.trim()).filter(Boolean) : []);
	}
	#applyHiddenThemes() {
		const hidden = this.#hiddenThemes();
		for (const s of this.builtinSwEls || []) {
			s.classList.toggle("dbtags-ac-sw--hidden", hidden.has(s.dataset.v));
		}
	}
	#setThemeHidden(v, hide) {
		const hidden = this.#hiddenThemes();
		if (hide) hidden.add(v);
		else hidden.delete(v);
		this.#set("hiddenThemes", Array.from(hidden).join(","));
		if (hide && Config.get("theme", "dark") === v) {
			const visible = (this.builtinSwEls || [])
				.map((s) => s.dataset.v)
				.filter((id) => !hidden.has(id));
			this.#set("theme", visible[0] || "custom");
		}
		this.#applyHiddenThemes();
		this.#refreshSwatches();
	}
	#restoreAllThemes() {
		this.#set("hiddenThemes", "");
		this.#applyHiddenThemes();
		this.#refreshSwatches();
	}
	/* one mini-popup swatch button */
	#makeSwatch(v, t, c) {
		const sw = $el("button.dbtags-ac-sw", {
			onclick: () => {
				this.#set("theme", v);
				this.#refreshSwatches();
			},
		});
		sw.dataset.v = v;
		const card = $el("span.dbtags-ac-sw-card");
		card.style.background = c.bg;
		card.style.borderColor = c.border;
		const bar = (w, color) => {
			const b = $el("i.dbtags-ac-sw-bar");
			b.style.width = w;
			b.style.background = color;
			return b;
		};
		const selRow = $el("span.dbtags-ac-sw-row.dbtags-ac-sw-sel");
		selRow.style.background = c.sel;
		selRow.append(bar("44%", c.text), bar("14%", c.count));
		const row2 = $el("span.dbtags-ac-sw-row");
		row2.append(bar("62%", c.sub));
		const row3 = $el("span.dbtags-ac-sw-row");
		row3.append(bar("48%", c.sub));
		card.append(selRow, row2, row3);
		sw.append(card, $el("span.dbtags-ac-sw-name", { textContent: t }));
		return sw;
	}

	/* (re)render saved/imported presets as swatches in the theme row */
	#rebuildUserSwatches() {
		for (const el of this.userSwEls || []) el.remove();
		this.userSwEls = [];
		this.swatchEls = this.swatchEls.filter((s) => !(s.dataset.v || "").startsWith("up"));
		const list = getUserThemes();
		list.forEach((preset, i) => {
			const co = preset.colors || {};
			const c = {
				bg: co.bg2 || co.bg || "#dddddd",
				border: co.border || "#999999",
				sel: co.highlight ? `rgba(${hexRgb(co.highlight)}, 0.18)` : "rgba(127,127,127,0.15)",
				text: co.text || "#555555",
				sub: co.sub || "#888888",
				count: co.count || "#888888",
			};
			const sw = this.#makeSwatch(preset.id, preset.name || ("预设" + (i + 1)), c);
			const del = $el("button.dbtags-ac-sw-del", { textContent: "×" });
			del.title = "删除此预设";
			del.onclick = (e) => {
				e.stopPropagation();
				this.#deleteUserTheme(preset.id);
			};
			sw.append(del);
			this.userSwEls.push(sw);
			this.swatchEls.push(sw);
			this.themeSwRow.append(sw);
		});
		this.#refreshSwatches();
	}

	/* snapshot whatever theme is currently shown as a named preset */
	#saveCurrentTheme() {
		const name = prompt("预设名称：", "");
		if (!name) return;
		const cs = getComputedStyle(document.documentElement);
		const g = (n) => cs.getPropertyValue(n).trim();
		const colors = {
			bg: g("--dbtags-ac-bg"),
			bg2: g("--dbtags-ac-bg2"),
			border: g("--dbtags-ac-border"),
			text: g("--dbtags-ac-text"),
			sub: g("--dbtags-ac-sub"),
			summary: g("--dbtags-ac-summary"),
			highlight: g("--dbtags-ac-highlight"),
			count: g("--dbtags-ac-count"),
			fuzzy: g("--dbtags-ac-fuzzy"),
		};
		const list = getUserThemes();
		list.push({
			id: "up" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
			name,
			colors,
		});
		saveUserThemes(list);
		this.#rebuildUserSwatches();
	}

	/* import preset(s) from a JSON file: [{name,colors}] or {name,colors} */
	#importTheme() {
		const inp = $el("input", { type: "file", accept: ".json,application/json" });
		inp.onchange = () => {
			const f = inp.files && inp.files[0];
			if (!f) return;
			const reader = new FileReader();
			reader.onload = () => {
				try {
					const data = JSON.parse(String(reader.result));
					const list = getUserThemes();
					const push = (it) => {
						const colors = it.colors || it;
						if (!colors || typeof colors !== "object") return;
						list.push({
							id: "up" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
							name: String(it.name || ("预设" + (list.length + 1))),
							colors,
						});
					};
					if (Array.isArray(data)) {
						for (const it of data) push(it);
					} else {
						push(data);
					}
					if (!list.length) throw new Error("empty");
					saveUserThemes(list);
					this.#rebuildUserSwatches();
				} catch {
					alert("导入失败：不是有效的预设 JSON（支持 {name,colors} 或 [{name,colors}]）");
				}
			};
			reader.readAsText(f);
		};
		inp.click();
	}

	#deleteUserTheme(id) {
		const list = getUserThemes().filter((p) => p && p.id !== id);
		saveUserThemes(list);
		if (Config.get("theme", "dark") === id) this.#set("theme", "dark");
		this.#rebuildUserSwatches();
	}

	#buildControls() {
		this._pane = this.tabPanes.look;
		const gTheme = this.#group("主题");
		const swRow = $el("div.dbtags-ac-styler-swatches");
		this.themeSwRow = swRow;
		const SWATCH_COLORS = {
			dark:  { bg:"#33383f", border:"#7a8394", sel:"rgba(77,163,255,0.16)", text:"#e6e6e6", sub:"#b5bac2", count:"#a8c6a8" },
			light: { bg:"#f7f5f1", border:"#bdb6a8", sel:"rgba(30,111,217,0.12)", text:"#3b3b3b", sub:"#6f6f6f", count:"#4d7a4d" },
			pink:  { bg:"#fdf0f5", border:"#e38fba", sel:"rgba(236,98,161,0.18)", text:"#53263e", sub:"#8b4e6d", count:"#c34e81" },
			mint:  { bg:"#e8f8ec", border:"#93bca1", sel:"rgba(33,150,83,0.16)", text:"#1f4730", sub:"#5e8a6d", count:"#2f7d4f" },
			"amber-close": { bg:"#221002", border:"#7a4a08", sel:"rgba(255,159,0,0.18)", text:"#ffb84d", sub:"#e08a1f", count:"#ffcc66" },
			"retro-apple": { bg:"#f2f0e4", border:"#000000", sel:"rgba(15,95,255,0.18)", text:"#000000", sub:"#555555", count:"#006400" },
			"winxp": { bg:"#ece9d8", border:"#7a9cd3", sel:"rgba(49,106,197,0.25)", text:"#000000", sub:"#4a4a4a", count:"#008000" },
			"winxp-olive": { bg:"#f2f0e3", border:"#8aa552", sel:"rgba(77,99,36,0.25)", text:"#000000", sub:"#4a4a4a", count:"#006400" },
			"winxp-silver": { bg:"#f0f0ee", border:"#9caec2", sel:"rgba(58,90,117,0.22)", text:"#000000", sub:"#4a4a4a", count:"#006400" },
			"winxp-classic": { bg:"#c0c0c0", border:"#808080", sel:"rgba(0,0,128,0.3)", text:"#000000", sub:"#404040", count:"#008000" },
			"modern": { bg:"#ffffff", border:"#d1d5db", sel:"rgba(37,99,235,0.16)", text:"#1f2937", sub:"#6b7280", count:"#16a34a" },
			"modern-dark": { bg:"#1e1e2e", border:"#3f3f5a", sel:"rgba(34,211,238,0.18)", text:"#e2e8f0", sub:"#94a3b8", count:"#34d399" },
			"eye-care": { bg:"#f4ecd8", border:"#d6c9a8", sel:"rgba(107,124,74,0.20)", text:"#3d3426", sub:"#6b5e49", count:"#5f6e3e" },
			"eye-care-dark": { bg:"#1f1b17", border:"#3f382f", sel:"rgba(180,132,68,0.24)", text:"#d4c5b0", sub:"#9e8f79", count:"#a3a35a" },
			"nord": { bg:"#2e3440", border:"#4c566a", sel:"rgba(136,192,208,0.18)", text:"#d8dee9", sub:"#88c0d0", count:"#a3be8c" },
			"solarized": { bg:"#002b36", border:"#586e75", sel:"rgba(38,139,210,0.18)", text:"#839496", sub:"#93a1a1", count:"#2aa198" },
		};
		this.builtinSwEls = [];
		for (const [v, t] of [
			["dark", "黑灰"], ["light", "米白"], ["pink", "喵粉"],
			["mint", "薄荷绿"],
			["amber-close", "琥珀"],
			["retro-apple", "复古苹果"],
			["winxp", "Windows XP 蓝天"],
			["winxp-olive", "Windows XP 橄榄绿"],
			["winxp-silver", "Windows XP 银灰"],
			["winxp-classic", "Windows 经典灰"],
			["modern", "现代"],
			["modern-dark", "现代暗色"],
			["eye-care", "护眼纸"],
			["eye-care-dark", "暗色护眼"],
			["nord", "Nord 极地"],
			["solarized", "Solarized 暗色"],
			["custom", "自定义"],
		]) {
			const c = SWATCH_COLORS[v] || { bg: "#dddddd", border: "#999999", sel: "rgba(127,127,127,0.15)", text: "#555555", sub: "#888888", count: "#888888" };
			const sw = this.#makeSwatch(v, t, c);
			this.swatchEls.push(sw);
			swRow.append(sw);
			if (v !== "custom") {
				this.builtinSwEls.push(sw);
				const hide = $el("button.dbtags-ac-sw-del", { textContent: "−" });
				hide.title = "从选择器移除该内置主题（可用下方「恢复全部主题」找回）";
				hide.onclick = (e) => {
					e.stopPropagation();
					this.#setThemeHidden(v, true);
				};
				sw.append(hide);
			}
		}
		this.#applyHiddenThemes();
		this.#rebuildUserSwatches();
		const btnRow = $el("div.dbtags-ac-styler-btnrow");
		btnRow.append(
			$el("button.dbtags-ac-styler-btn", { textContent: "存为预设", onclick: () => this.#saveCurrentTheme() }),
			$el("button.dbtags-ac-styler-btn", { textContent: "导入预设", onclick: () => this.#importTheme() }),
			$el("button.dbtags-ac-styler-btn", { textContent: "恢复全部主题", onclick: () => this.#restoreAllThemes() }),
		);
		gTheme.append(swRow, btnRow);
		this.pickerBox = $el("div.dbtags-ac-styler-pickers");
		gTheme.append(this.pickerBox);
		this.#buildPickers();

		const gSize = this.#group("尺寸与不透明度");
		gSize.append(
			this.#sliderRow("不透明度", "opacity", 25, 100, 100, (x) => x + "%"),
			this.#boolRow("背景模糊", "blur", "true", "毛玻璃 backdrop-filter：仅在半透明时有可见效果；不透明(100%)时本就被自动停用，关掉可强制省 GPU"),
			this.#numRow("字号", "font", 13, "px"),
			this.#fontRow(),
			this.#numSliderRow("行高", "rowH", 20, 60, 26, "px"),
			this.#comboRow("宽度模式", "widthMode", [["fit", "撑开（随内容）"], ["fixed", "固定"]], "fit"),
			this.#numSliderRow("列表宽度", "width", 240, 800, 340, "px"),
		);

		// ---- 补全与搜索 ----
		this._pane = this.tabPanes.search;
		const gLang = this.#group("语言与输入");
		gLang.append(
			this.#comboRow("语言选择", "lang", [["zh", "中文"], ["en", "English"]], "zh"),
			this.#boolRow("别名表", "aliasTable"),
			this.#comboRow("拼音命中", "pyMode", [["zh-first", "拼音结果靠前"], ["en-first", "英文结果靠前"], ["off", "关闭"]], "zh-first"),
			this.#sliderRow("拼音最小长度", "pyMinLen", 1, 12, 4),
		);

		const gMatch = this.#group("匹配规则");
		gMatch.append(
			this.#comboRow("正文匹配", "fuzzy", [["always", "始终"], ["fallback", "兜底"], ["off", "关"]], "always"),
			// v0.4.8: prose-silence threshold (user wording 超出字符数后关闭匹配)
			this.#comboRow("超出字符数后关闭匹配", "quietLen", [["0", "关"], ["6", "6 字符"], ["8", "8 字符"], ["10", "10 字符"], ["12", "12 字符"], ["16", "16 字符"], ["24", "24 字符"]], "10"),
			this.#boolRow("仅 prompt 框启用兜底", "focusOnlyPrompt", "false", "严格模式：只给原生 prompt 组件保留联想，其它多行文本框（自建 prompt、注释、画布小框）一律不启用。代价：少数不走原生构造的第三方 prompt 框会失去联想。"),
			this.#boolRow("转义括号", "escParens", "true", "插入时 star_(sky) → star \\(sky\\)，防止括号被权重语法吞掉"),
			this.#boolRow("逻辑检索", "logicGate", "true", "输入 sc:/search:/搜:（全角冒号也认）进入布尔查询：and=且（相邻也默认且）, or=或, not=排除其后的词; 词尾星=前缀锚定（neck*）、词首星=后缀锚定（*neck）。只在 sc: 开头生效；朝已收录 tag 打的字面会自动走正常检索。"),
			this.#boolRow("LoRA 补全（lora: 前缀）", "loraGate", "true", "输入 lora:/lo:/LoRA： 打开 LoRA 候选；<lora: 开头进入 <lora:路径:强度> 语法模式。"),
		);

		const gMode = this.#group("候选范围");
		gMode.append(
			this.#comboRow("显示范围", "mode", [["limit", "限量（热度过滤 + 数量上限）"], ["all", "全部显示（可能卡顿）"]], "limit"),
			this.#numRow("最低post数(0=关)", "minPost", 500),
			this.#numRow("显示的候选词条数", "maxCount", 50),
			this.#boolRow("调试日志", "debug"),
		);
		this.dataHintEl = $el("div.dbtags-ac-styler-hint", { textContent: this.#dataInfo() });
		gMode.append(this.dataHintEl);
		onIndexReady(() => {
			if (this.dataHintEl?.isConnected) this.dataHintEl.textContent = this.#dataInfo();
		});

		const gCat = this.#group("标签类别");
		this.gCat = gCat;
		this.#renderCatGroup();
		onIndexReady(() => this.#renderCatGroup());
		_catReadyCbs.push(() => { if (this.gCat?.isConnected) this.#renderCatGroup(); });

		const gInsert = this.#group("插入与按键");
		gInsert.append(
			this.#boolRow("插入去下划线", "insNoUnder", "true", "插入时 cat_ears → cat ears"),
			this.#boolRow("列表去下划线", "showNoUnder", "false", "仅显示层：候选列表与面板标题用空格，插入和匹配仍用下划线"),
			this.#boolRow("括号键导航", "bracketNav", "true"),
		);

		// ---- 悬浮窗与预览 ----
		this._pane = this.tabPanes.hud;
		const gBehavior = this.#group("详情载体与行为");
		const modeNow = () =>
			Config.get("hudMode", "false") === "true"
				? "hud"
				: Config.get("showWiki", "true") === "false"
					? "off"
					: "panel";
		/* 详情载体（panel/hud）互斥，各自的子设置只在选中时展开、互不影响；
		示例图尺寸也拆成两份（卡片 imgMode / 悬浮窗 hudImgMode），
		谁用哪个载体就只调那个，不再一个改动同时影响两边。 */
		const carrierSel = $el("select");
		for (const [v, t] of [
			["panel", "卡片面板"],
			["hud", "详情悬浮窗"],
			["off", "关闭"],
		]) carrierSel.append($el("option", { value: v, textContent: t }));
		const carrierRow = $el("div.dbtags-ac-styler-row", {}, [
			this.#lab("详情载体", "carrier"),
			carrierSel,
		]);
		const cardRows = $el("div.dbtags-ac-styler-subgroup");
		const hudBehaviorRows = $el("div.dbtags-ac-styler-subgroup");
		const hudDisplayRows = $el("div.dbtags-ac-styler-subgroup");
		const syncCarrier = () => {
			const m = modeNow();
			carrierSel.value = m;
			cardRows.style.display = m === "panel" ? "" : "none";
			hudBehaviorRows.style.display = m === "hud" ? "" : "none";
			hudDisplayRows.style.display = m === "hud" ? "" : "none";
		};
		carrierSel.onchange = () => {
			const v = carrierSel.value;
			this.#set("showWiki", v === "off" ? "false" : "true");
			this.#set("hudMode", v === "hud" ? "true" : "false");
			syncCarrier();
			// picking 详情悬浮窗 pops the real HUD beside the window so its
			// settings can be tuned live; leaving that mode clears the demo
			this._hudPreview = v === "hud";
			if (this._hudPreview) this.#updateHudPreview();
			else this.#hideHudPreview();
		};
		cardRows.append(
			this.#boolRow("wiki 正文", "showSummary", "true"),
			this.#boolRow("示例图", "showImage"),
			this.#comboRow("示例图尺寸", "imgMode", [["large", "大图"], ["small", "缩略图（悬浮看大图卡）"]], "large"),
			this.#boolRow("图片优先", "panelImg", "false"),
			this.#boolRow("跳转胶囊", "showLinks"),
			this.#comboRow("跳转展开", "navMode", [["A", "分栏展开"], ["B", "替换当前栏"]], "A"),
			this.#boolRow("标签组", "groups", "true", "输入 组: 或 group: 打开 Danbooru 标签组浏览器（91 组）；wiki 面板会显示 tag 的组归属"),
		);
		const hudOpRow = this.#sliderRow("悬浮窗不透明度", "hudOpacity", 25, 100, hudOpacityVal(), (x) => x + "%");
		const hudOpRange = hudOpRow.querySelector("input");
		const hudOpValEl = hudOpRow.querySelector(".dbtags-ac-styler-val");
		const hudFontRow = this.#sliderRow("悬浮窗字号", "hudFont", 9, 28, hudFontVal(), (x) => x + "px");
		const hudFontRange = hudFontRow.querySelector("input");
		const hudFontValEl = hudFontRow.querySelector(".dbtags-ac-styler-val");
		// the "follow global" buttons sit on their OWN row: a range sharing a
		// flex row with an extra sibling collapses to just its thumb under
		// ComfyUI's global input styling, so keep the slider alone in its row.
		const hudFollowRow = (labelText, onclick) => $el("div.dbtags-ac-styler-row.dbtags-ac-styler-row--btn", {}, [
			$el("span.dbtags-ac-styler-label", { textContent: " " }),
			$el("button.dbtags-ac-styler-btn", { textContent: labelText, title: "取消独立设置，跟随候选列表", onclick }),
		]);
		hudBehaviorRows.append(
			this.#boolRow("只在编辑提示词时候显示悬浮窗", "hudEditOnly", "false", "开启后：只有焦点在提示词输入框（正在编辑提示词）时悬浮窗才显示；点到画布、设置等其它地方自动隐藏（Wiki 标签也一起隐藏），回到提示词框时恢复原样；鼠标停在悬浮窗上或操作悬浮窗时保持显示；从候选列表移到悬浮窗（经过中间画布）也会保持显示。"),
			this.#comboRow("输入候选词后", "hudOnType", [["clear", "清空详细页（变空白）"], ["keep", "保留当前详细页"]], "clear"),
			this.#comboRow("点击X时", "hudClose", [["ball", "变为 Wiki 标签"], ["clear", "直接关闭"]], "ball"),
			this.#boolRow("双击标签页关闭所有标签页", "hudDblCloseAll", "false"),
		);
		hudDisplayRows.append(
			this.#boolRow("wiki 正文", "hudWiki", "true"),
			this.#boolRow("示例图", "hudImg", "true", "悬浮窗顶部显示示例图；不勾＝只看中文名和 wiki 正文"),
			this.#comboRow("示例图尺寸", "hudImgMode", [["large", "大图"], ["small", "缩略图（悬浮看大图卡）"]], "large"),
			this.#comboRow("图片优先", "hudImgPrior", [["false", "关（文字优先，图小正文多）"], ["true", "开（图片优先，图铺满）"]], "false"),
		);
		gBehavior.append(carrierRow, hudBehaviorRows);
		// 悬浮窗外观：只对详情悬浮窗生效，放到「外观」页
		const gHudLook = (() => {
			const keep = this._pane;
			this._pane = this.tabPanes.look;
			const g = this.#group("悬浮窗外观");
			this._pane = keep;
			return g;
		})();
		gHudLook.append(
			hudOpRow,
			hudFollowRow("跟随全局不透明度", () => {
				this.#set("hudOpacity", "");
				// update the readout in place: rebuilding the whole panel here is
				// what used to make the view jump back to the top
				const g = Config.getNum("opacity", 100);
				hudOpRange.value = String(g);
				hudOpValEl.textContent = g + "%";
			}),
			hudFontRow,
			hudFollowRow("跟随全局字号", () => {
				this.#set("hudFont", "");
				const g = Math.min(28, Math.max(9, Config.getNum("font", 14)));
				hudFontRange.value = String(g);
				hudFontValEl.textContent = g + "px";
			}),
		);
		const gDisplay = this.#group("显示内容");
		// feat2 rework: the hover-preview group must be visible under BOTH
		// carriers (panel buried it inside cardRows; user: 悬浮窗没有), and
		// option labels stay plain (user: 不要"秒出"字样)
		const hoverFold = this.#foldRow("悬停预览", [
			// feat3: master switch greys the sub-rows when off (native disabled)
			(() => {
				const cb = $el("input", { type: "checkbox" });
				cb.checked = Config.get("wikiHover", "true") !== "false";
				const sub = [
					this.#boolRow("显示预览图", "wikiHoverImg", "true", "悬停 wiki 链接时预览卡显示该 tag 的示例图（0.25 秒防抖）"),
					this.#comboRow("预览图尺寸", "wikiHoverImgSize", [["small", "小图"], ["large", "大图"]], "small"),
					this.#boolRow("显示文字摘要", "wikiHoverText", "true", "预览卡里的正文摘要开关；图与摘要都关时卡只留标题与计数"),
				];
				const grey = () => sub.forEach((r) => r.querySelectorAll("input,select").forEach((c) => { c.disabled = !cb.checked; }));
				cb.onchange = () => { this.#set("wikiHover", cb.checked); grey(); };
				grey();
				return $el("div.dbtags-ac-styler-row", {}, [this.#lab("启用预览卡", "wikiHover", "总开关：关＝悬停链接不弹预览卡（保留系统小提示）"), cb]);
			})(),
			this.#boolRow("显示预览图", "wikiHoverImg", "true", "悬停 wiki 链接时预览卡显示该 tag 的示例图（0.25 秒防抖）"),
			this.#comboRow("预览图尺寸", "wikiHoverImgSize", [["small", "小图"], ["large", "大图"]], "small"),
			this.#boolRow("显示文字摘要", "wikiHoverText", "true", "预览卡里的正文摘要开关；图与摘要都关时卡只留标题与计数"),
		]);
		gDisplay.append(cardRows, hudDisplayRows, hoverFold);
		syncCarrier();
		this.#fetchCard();
		this.#imgpackCard();
		this._pane = this.tabPanes.lora;
		this.#loraCard();
		this._pane = this.tabPanes.data;
		const gDanger = this.#group("重置");
		gDanger.append($el("button.dbtags-ac-styler-reset", {
			textContent: "全部设置恢复默认（含自定义配色）",
			onclick: () => {
				if (!confirm(
					"⚠️ 危险操作：将清空全部 ComfyUI-Easy-DanWiki 设置并恢复出厂默认，" +
					"包括自定义配色、已保存的预设、已隐藏的主题与悬浮窗偏好。索引 / 翻译数据不受影响。\n\n此操作不可撤销，确定继续？"
				)) return;
				if (!confirm("再次确认：真的要恢复全部默认设置吗？已保存的配色预设将一并删除，无法找回。")) return;
				for (const k of Object.keys(localStorage)) {
					if (k.startsWith(ID + ".")) localStorage.removeItem(k);
				}
				getCustomColors.cache = null;
				applyConfig();
		refreshAllInstances();
		// while the HUD demo is on screen, refresh it for content-changing hud*
		// edits (wiki/image/img-mode/img-priority/tabs). hudOpacity/hudFont are
		// pure CSS-var tweaks already applied by hudSync, so re-rendering them
		// here would only reload the demo image and flicker mid-drag.
		if (this._hudPreview && /^hud/.test(key) && key !== "hudOpacity" && key !== "hudFont") this.#updateHudPreview();
				this.close();
				openStyler();
			},
		}));
		const gIO = this.#group("导出 / 导入");
		this.ioStatus = $el("div.dbtags-ac-styler-lab-stats");
		this.ta = $el("textarea.dbtags-ac-styler-ta", {
			placeholder: "粘贴导出的 / AI 生成的配置 JSON，点「应用粘贴配置」",
		});
		this.ta.rows = 5;
		this.fileInp = $el("input");
		this.fileInp.type = "file";
		this.fileInp.accept = ".json,application/json";
		this.fileInp.style.display = "none";
		this.fileInp.onchange = () => {
			const f = this.fileInp.files && this.fileInp.files[0];
			if (f) f.text().then((t) => this.#importText(t));
		};
		gIO.append(
			$el("div.dbtags-ac-styler-row", {}, [
				$el("button.dbtags-ac-styler-reset", { textContent: "导出 JSON 文件", onclick: () => this.#exportFile() }),
				$el("button.dbtags-ac-styler-reset", { textContent: "复制到剪贴板", onclick: () => this.#copyJson() }),
				$el("button.dbtags-ac-styler-reset", { textContent: "从文件导入", onclick: () => this.fileInp.click() }),
			]),
			this.ta,
			$el("div.dbtags-ac-styler-row", {}, [
				$el("button.dbtags-ac-styler-reset", { textContent: "应用粘贴配置", onclick: () => this.#importText(this.ta.value) }),
				this.ioStatus,
			]),
			this.fileInp,
		);
		const gPerf = this.#group("性能");
		const perfCb = $el("input", { type: "checkbox" });
		perfCb.checked = PERF_ON;
		perfCb.onchange = () => this.#set("perf", perfCb.checked ? "on" : "off");
		this.perfStats = $el("div.dbtags-ac-styler-hint");
		this.perfSeg = $el("div.dbtags-ac-styler-hint");
		this.perfBench = $el("div.dbtags-ac-styler-perf");
		this.perfFps = $el("div.dbtags-ac-styler-hint");
		this.perfBox = $el("div", {}, [
			this.perfFps,
			this.perfStats,
			this.perfSeg,
			$el("div.dbtags-ac-styler-row", {}, [
				$el("button.dbtags-ac-styler-reset", { textContent: "跑分基准", onclick: () => this.#runBench() }),
				$el("button.dbtags-ac-styler-reset", { textContent: "清空样本", onclick: () => { Perf.samples = []; _lastSeg = null; Perf.emit(); } }),
			]),
			this.perfBench,
		]);
		gPerf.append(
			$el("div.dbtags-ac-styler-row", {}, [
				$el("span.dbtags-ac-styler-label", { textContent: "记录性能数据" }), perfCb,
			]),
			$el("div.dbtags-ac-styler-hint", {
				textContent: "默认关。开启仅在当前页内存记录最近 300 次查询，关闭即清空；关闭状态下查询路径零额外开销。",
			}),
			this.perfBox,
		);
		this.perfRefresh = () => {
			if (!this.perfBox?.isConnected) return;
			perfCb.checked = PERF_ON;
			this.perfBox.style.display = PERF_ON ? "" : "none";
			if (!PERF_ON) {
				this.perfFps.textContent = "";
				this.perfStats.textContent = "";
				this.perfSeg.textContent = "";
				this.perfBench.replaceChildren();
				return;
			}
			this.#fpsMonitorStart();
			const st = Perf.stats();
			const mem = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
			this.perfStats.textContent =
				`索引加载 ${Perf.indexMs || "—"}ms · JS堆 ${mem === null ? "—" : mem + "MB"} · 样本 ${Perf.samples.length}/${PERF_MAX}` +
				(st ? ` · 近${st.n}次 avg ${pr1(st.avg)} · P50 ${pr1(st.p50)} · P95 ${pr1(st.p95)} · max ${pr1(st.max)}ms` : " · 暂无样本");
			const sa = Perf.segAvg();
			this.perfSeg.textContent = sa && st
				? `阶段均值：扫描 ${pr1(sa.scan)}ms（含别名/拼音） · 排序 ${pr1(sa.sort)}ms · 正文匹配 ${pr1(sa.fuzzyBody)}ms`
				: "";
		};
		Perf.on(this.perfRefresh);
		this.perfRefresh();

		if (_stylerMsg) {
			this.ioStatus.textContent = _stylerMsg;
			_stylerMsg = null;
		}
		this.#refreshSwatches();
	}

	#exportJson() {
		const settings = {};
		for (const k of Object.keys(SETTING_DEFS)) settings[k] = Config.get(k, SETTING_DEFS[k]);
		try {
			settings.customVars = JSON.parse(Config.get("customVars", "")) || "";
		} catch {
			settings.customVars = "";
		}
		// v0.5: saved custom theme presets ride along (userThemes is a real
		// config key but deliberately not in SETTING_DEFS - it's a JSON list
		// managed by 存为预设/删除, not a scalar setting)
		try {
			settings.userThemes = JSON.parse(Config.get("userThemes", "")) || [];
		} catch {
			settings.userThemes = [];
		}
		return JSON.stringify({
			schema: "dbtags-styler/1",
			exported: new Date().toISOString().slice(0, 10),
			settings,
			theme_desc: THEME_DESC,
		}, null, 2);
	}

	#exportFile() {
		const blob = new Blob([this.#exportJson()], { type: "application/json" });
		const a = $el("a", { href: URL.createObjectURL(blob), download: "dbtags-styler.json" });
		a.click();
		setTimeout(() => URL.revokeObjectURL(a.href), 2000);
		this.ioStatus.textContent = "已导出 dbtags-styler.json";
	}

	#copyJson() {
		const j = this.#exportJson();
		const fallback = () => {
			this.ta.value = j;
			this.ta.select();
			document.execCommand("copy");
			this.ioStatus.textContent = "已复制（textarea 后备方式）";
		};
		if (navigator.clipboard && navigator.clipboard.writeText) {
			navigator.clipboard.writeText(j).then(
				() => { this.ioStatus.textContent = "已复制完整配置，直接丢给 AI 即可"; },
				fallback
			);
		} else {
			fallback();
		}
	}

	#importText(text) {
		let obj = null;
		try {
			obj = JSON.parse(text);
		} catch {
			this.ioStatus.textContent = "JSON 解析失败";
			return;
		}
		const src = obj && typeof obj === "object" ? (obj.settings || obj) : null;
		if (!src) {
			this.ioStatus.textContent = "找不到 settings 字段";
			return;
		}
		const unknown = [];
		let n = 0;
		for (const [k, v] of Object.entries(src)) {
			// userThemes (saved theme presets) is config too, just not a scalar
			// in SETTING_DEFS; accept it so an export restores whole
			if (!(k in SETTING_DEFS) && k !== "userThemes") {
				unknown.push(k);
				continue;
			}
			Config.set(k, typeof v === "object" && v !== null ? JSON.stringify(v) : String(v));
			n++;
		}
		if (!n) {
			this.ioStatus.textContent = "没有识别出任何配置键";
			return;
		}
		getCustomColors.cache = null;
		_stylerMsg = `已应用 ${n} 项配置` + (unknown.length ? `，忽略未知键：${unknown.join(", ")}` : "");
		applyConfig();
		refreshAllInstances();
		this.close();
		openStyler();
	}

	#buildPreview() {
		const mk = (cls, kids) => $el("div." + cls, {}, kids);
		this.labInput = $el("input.dbtags-ac-styler-lab-input", {
			placeholder: "像平时一样打字试匹配：girl / 美 / cha / nan…",
		});
		this.labInput.value = "cat girl";
		this.labInput.oninput = () => this.#labRefresh();
		this.labInput.onkeydown = (e) => {
			if (!this._labItems?.length) return;
			const n = this._labItems.length;
			let sel = this._labSel || 0;
			if (e.key === "ArrowDown") sel = Math.min(n - 1, sel + 1);
			else if (e.key === "ArrowUp") sel = Math.max(0, sel - 1);
			else return;
			e.preventDefault();
			this._labSel = sel;
			this.#labSyncSel();
		};
		this.labList = mk("dbtags-ac-list.dbtags-ac-styler-lab-list");
		this.labStats = $el("div.dbtags-ac-styler-lab-stats");
		const labHead = $el("div.dbtags-ac-styler-lab", {}, [
			$el("div.dbtags-ac-styler-lab-title", { textContent: "搜索试验台（与真实补全同一管线）" }),
			this.labInput,
		]);
		const labBody = mk("dbtags-ac-styler-duolist", [this.labList, this.labStats]);
		this.pTitle = $el("div.dbtags-ac-panel-title", { textContent: "1girl  8.3M" });
		this.pSummary = $el("div.dbtags-ac-panel-summary", { textContent: "（数据加载后显示真实词条）" });
		this.pLinks = mk("dbtags-ac-panel-links", []);
		this.pImg = $el("div.dbtags-ac-panel-img.dbtags-ac-fakeimg");
		const panel = mk("dbtags-ac-panel", [
			mk("dbtags-ac-panel-head", [this.pTitle, $el("span.dbtags-ac-plus", { textContent: "+" })]),
			this.pSummary, this.pLinks, this.pImg,
		]);
		this.panelWrap = mk("dbtags-ac-wrap.dbtags-ac-preview-wrap", [mk("dbtags-ac-panelstack", [panel])]);
		this.demoInput = $el("input.dbtags-ac-styler-demo-input", {
			placeholder: "在此打字实测：候选、方向键、[ ] 跳转展开、面板位置…",
			autocomplete: "off",
		});
		this.demoAC = new DBTagsAutoComplete(this.demoInput, { name: "styler-demo", type: "COMBO", options: {} });
		const demo = $el("div.dbtags-ac-styler-lab", {}, [
			$el("div.dbtags-ac-styler-lab-title", { textContent: "实际试用：真实补全实例（即时生效）" }),
			this.demoInput,
		]);
		// the duo: input row sits above it so list and panel share one top edge;
		// every settings group (incl. wiki 面板) lives in the left column now,
		// so the right column is purely the live preview / testbed
		const duo = $el("div.dbtags-ac-styler-duo", {}, [labBody, this.panelWrap]);
		// two testbeds share the top strip (each ~half), the live preview sits
		// below: 搜索试验台 on the left drives the list, 实际试用 on the right is
		// a real completion instance with its own popup
		const testbeds = $el("div.dbtags-ac-styler-testbeds", {}, [labHead, demo]);
		this.prev.append(testbeds, duo);
		this.#syncPreviewPanel();
		this.#refreshPreviewPanel();
		onIndexReady(() => {
			if (this.pTitle?.isConnected) this.#refreshPreviewPanel();
		});
		this.#labRefresh();
	}

	#labRefresh() {
		if (!this.labInput) return;
		const term = this.labInput.value.replace(/\[|\]/g, "").trim();
		if (!term) {
			this.labList.replaceChildren();
			this._labItems = [];
			this._labTag = null;
			this.labStats.textContent = "输入以测试";
			this.#refreshPreviewPanel();
			return;
		}
		if (!index) {
			this.labList.replaceChildren();
			this.labStats.textContent = "数据加载中…（就绪后自动刷新）";
			onIndexReady(() => this.#labRefresh());
			return;
		}
		const word = term.replace(/\s+/g, "_");
		const _lt0 = performance.now();
		const rq = runQuery(term, word);
		if (rq.error) {
			this.labList.replaceChildren($el("div.dbtags-ac-empty", { textContent: rq.error }));
			this.labStats.textContent = "逻辑检索错误";
			this._labItems = [];
			return;
		}
		const { list, total, dropped, minPc } = rq;
		const _ltMs = pr1(performance.now() - _lt0);
		this._labItems = list;
		if ((this._labSel || 0) >= list.length) this._labSel = 0;
		const rows = list.map((item, i) => {
			const row = buildItemRow(item, word);
			if (i === (this._labSel || 0)) row.classList.add("dbtags-ac-item--selected");
			row.onmousedown = () => {
				this._labSel = i;
				this.#labSyncSel();
			};
			return row;
		});
		if (total > list.length) {
			rows.push($el("div.dbtags-ac-empty", { textContent: `共 ${total} 条，仅显示前 ${list.length} 条` }));
		}
		if (dropped > 0) {
			rows.push($el("div.dbtags-ac-empty", { textContent: `另有 ${dropped} 条低于 ${minPc} 热度未显示` }));
		}
		this.labList.replaceChildren(...rows);
		const bodyHits = list.filter((i) => i.matchType === "fuzzy").length;
		this.labStats.textContent =
			`命中 ${total} · 显示 ${list.length}` +
			(dropped > 0 ? ` · 被热度过滤 ${dropped}` : "") +
			(bodyHits ? ` · 其中正文匹配 ${bodyHits}` : "") +
			(PERF_ON ? ` · 耗时 ${_ltMs}ms` : "");
		this.#labSyncSel();
	}

	/* cursor state of the lab list: drives the wiki preview panel beside it */
	#labSyncSel() {
		const sel = this._labSel || 0;
		const rows = this.labList ? this.labList.children : null;
		if (rows) {
			for (let i = 0; i < rows.length; i++) {
				if (rows[i].classList) rows[i].classList.toggle("dbtags-ac-item--selected", i === sel);
			}
		}
		const item = this._labItems ? this._labItems[sel] : null;
		this._labTag = (item && item.tag) || null;
		this.#refreshPreviewPanel();
	}

	#fpsMonitorStart() {
		if (this._fpsRun) return;
		this._fpsRun = true;
		this._ltN = 0;
		this._ltMs = 0;
		let po = null;
		if (typeof PerformanceObserver === "function") {
			try {
				po = new PerformanceObserver((list) => {
					for (const e of list.getEntries()) {
						this._ltN++;
						this._ltMs += e.duration;
					}
				});
				po.observe({ entryTypes: ["longtask"] });
			} catch {
				po = null;
			}
		}
		this._ltPo = po;
		let frames = 0;
		let last = performance.now();
		const tick = () => {
			if (!this._fpsRun || !PERF_ON || !this.perfBox?.isConnected) {
				this._fpsRun = false;
				if (this._ltPo) {
					try {
						this._ltPo.disconnect();
					} catch {
						void 0;
					}
					this._ltPo = null;
				}
				return;
			}
			frames++;
			const now = performance.now();
			if (now - last >= 1000) {
				const fps = Math.round((frames * 1000) / (now - last));
				this.perfFps.textContent =
					`实时 ${fps}fps · 主线程长任务(>50ms) 本次开面板累计 ${this._ltN} 次 / ${Math.round(this._ltMs)}ms` +
					(fps >= 55 && this._ltN === 0 ? "（健康）" : "（有掉帧，见下方定位建议或诊断日志）");
				frames = 0;
				last = now;
			}
			requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	}

	#runBench() {
		this.perfBench.replaceChildren(
			$el("div.dbtags-ac-styler-hint", { textContent: "跑分中…（6 词 × 20 遍，约 2–5 秒）" }),
		);
		Perf.benchmark((partial) => this.#renderBench(partial)).then(
			(rows) => this.#renderBench(rows),
			(e) => this.perfBench.replaceChildren(
				$el("div.dbtags-ac-styler-hint", { textContent: `跑分失败：${e.message}` }),
			),
		);
	}

	#renderBench(rows) {
		if (!this.perfBench?.isConnected) return;
		const table = $el("table.dbtags-ac-styler-perf-table");
		const head = $el("tr");
		for (const h of ["查询", "命中", "P50", "P95", "max"]) head.append($el("th", { textContent: h }));
		table.append(head);
		for (const r of rows) {
			const tr = $el("tr");
			const cells = [
				`"${r.term}"`,
				String(r.hits),
				`${pr1(r.p50)}ms`,
				`${pr1(r.p95)}ms`,
				`${pr1(r.max)}ms`,
			];
			for (let i = 0; i < cells.length; i++) {
				const td = $el("td", { textContent: cells[i] });
				if (i >= 2 && r.p95 > 16) td.style.color = "#e5484d";
				tr.append(td);
			}
			table.append(tr);
		}
		this.perfBench.replaceChildren(table);
	}

	#syncPreviewPanel() {
		const on = (el, show) => { el.style.display = show ? "" : "none"; };
		on(this.pSummary, Config.get("showSummary", "true") !== "false");
		on(this.pLinks, Config.get("showLinks", "true") !== "false");
		on(this.pImg, Config.get("showImage", "true") !== "false");
		on(this.panelWrap, Config.get("showWiki", "true") !== "false");
		this.panelWrap.classList.toggle("dbtags-ac-imgprior", Config.get("panelImg", "false") !== "false");
	}
	#dataInfo() {
		if (!index) return `插件 ${VERSION} · 词库未加载`;
		let mn = Infinity;
		for (const t of index.tags) if (t.post_count < mn) mn = t.post_count;
		return `插件 ${VERSION} · 词库 v${index.version} · ${index.count} 标签 · 源站热度下限 ${mn} · 构建于 ${index.built_at}`;
	}

	/* 标签类别：从 catalog.json 动态生成的分类库开关。勾选=把该分类索引文件
	   并入当前工作词库（检索/跳转/HUD/图同时覆盖），取消=移出。通用库恒开。 */
	#renderCatGroup() {
		if (!this.gCat) return;
		this.gCat.querySelectorAll(".dbtags-ac-styler-row").forEach((r) => r.remove());
		const cats = (_categories && _categories.length)
			? _categories
			: [{ key: BASE_CAT_KEY, label: "通用", count: index?.count || 0 }];
		const on = new Set(enabledCatKeys());
		for (const c of cats) {
			const isBase = c.key === BASE_CAT_KEY;
			const loaded = _catData[c.key];
			const cnt = loaded ? loaded.length : (c.count || 0);
			const lab = this.#lab(
				`${c.label || c.key}（${cnt.toLocaleString()}）`, "",
				isBase ? "核心通用词库，始终启用" : "勾选后并入当前词库：参与检索、跳转与示例图");
			const cb = $el("input", { type: "checkbox" });
			cb.checked = isBase || on.has(c.key);
			cb.disabled = isBase;
			cb.style.cursor = isBase ? "default" : "pointer";
			cb.onchange = async () => {
				if (cb.checked && !_catData[c.key]) await ensureCatLoaded(c.key);
				toggleCat(c.key, cb.checked);
				composeIndex();
				try { applyConfig(); } catch (e) { console.error(e); }
				refreshAllInstances();
				try { this.#labRefresh(); } catch (e) { void 0; }
				if (this.dataHintEl?.isConnected) this.dataHintEl.textContent = this.#dataInfo();
				this.#renderCatGroup();
			};
			this.gCat.append($el("div.dbtags-ac-styler-row", {}, [lab, cb]));
		}
	}

	/* v0.5.3: detail-page missing-image fetch. The trigger choice lives here:
	   auto = request as soon as the detail panel has no image; click = show a
	   placeholder and wait for the user to click it. */
	/* v0.6.0 LoRA manager card: stats, scan/rescan, small-batch preview
	   generation (default limit 5), parameter settings and a preview list. */
	#loraCard() {
		const gPanel = this.#group("面板与插入");
		gPanel.append(
			this.#comboRow("插入内容", "loraInsert", [
				["trigger", "触发词"],
				["trigger_all", "触发词 + 前 N tag"],
				["a1111", "<lora:...>"],
				["a1111+trigger", "<lora:...> + 触发词"],
			], "trigger"),
			this.#boolRow("悬浮 LoRA 面板（可收起）", "loraDock", "true"),
			this.#boolRow("选中 LoRA 节点自动展开/收起", "loraDockAuto", "true"),
			this.#boolRow("候选显示预览缩略图", "loraPreview", "true"),
			this.#numRow("高频 tag 数 N", "loraTopN", 8),
		);
		const gStrength = this.#group("强度与步进");
		gStrength.append(
			this.#floatRow("LoRA 强度", "loraStrength", 0.8, 0, 2, 0.05),
			this.#floatRow("滚轮步进", "loraWheelStep", 0.03, 0.001, 1, 0.01,
				"平铺卡片和强度框上滚轮每格调整 LoRA 强度的步进（默认 0.03）"),
			this.#floatRow("Shift 快调步进", "loraWheelFastStep", 0.5, 0.01, 2, 0.05,
				"按住 Shift 滚轮时的快速步进（默认 0.5）"),
		);
		const g = this.#group("LoRA 资产库");
		const hint = $el("div.dbtags-ac-styler-hint", { textContent: "正在扫描 LoRA…" });
		const stats = $el("div.dbtags-ac-ip-stats", { textContent: "" });
		const status = $el("div.dbtags-ac-lora-status", { textContent: "" });
		const list = $el("div.dbtags-ac-lora-list");
		const baseFilterSel = $el("select.dbtags-ac-lora-basefilter", { title: "按底模筛选 LoRA 列表" });
		let loraBaseFilter = "";
		const baseRow = $el("div.dbtags-ac-styler-row", {}, [
			$el("span.dbtags-ac-styler-label", { textContent: "筛选底模" }),
			baseFilterSel,
		]);
		const btnRescan = $el("button.dbtags-ac-ip-chip.dl", {
			type: "button", textContent: "重新扫描",
			title: "强制重扫 models/loras 的 safetensors 头",
		});
		const btnGen = $el("button.dbtags-ac-ip-chip.dl", {
			type: "button", textContent: "生成缺失预览",
			title: "按「本次生成上限」生成缺失预览图；只在 ComfyUI 队列空闲时跑，结束自动卸载显存",
		});
		const btnCancel = $el("button.dbtags-ac-ip-chip.miss.dl", {
			type: "button", textContent: "取消生成",
			title: "只停后续投递，当前这张跑完后卸载显存",
		});
		btnCancel.style.display = "none";
		const rowBtns = $el("div.dbtags-ac-styler-row", {}, [btnRescan]);
		g.append(hint, stats, rowBtns, baseRow, list);

		const gGen = this.#group("预览图生成");
		gGen.append(this.#numRow("本次生成上限(0=全部)", "loraGenLimit", 5));
		gGen.append($el("div.dbtags-ac-styler-row", {}, [btnGen, btnCancel]));
		gGen.append(status);

		const samplerSel = $el("select");
		const schedulerSel = $el("select");
		const ckptSel = $el("select");
		const fillSel = (sel, values, cur, autoLabel) => {
			sel.replaceChildren();
			if (autoLabel) sel.append($el("option", { value: "", textContent: autoLabel }));
			for (const v of values) sel.append($el("option", { value: v, textContent: v }));
			if (cur && !values.includes(cur)) sel.append($el("option", { value: cur, textContent: cur + "（当前）" }));
			sel.value = cur || "";
		};
		const curSampler = Config.get("loraGenSampler", "euler_ancestral");
		const curScheduler = Config.get("loraGenScheduler", "normal");
		const curCkpt = Config.get("loraGenCkpt", "");
		fillSel(samplerSel, LORA_FALLBACK_OPTIONS.samplers, curSampler);
		fillSel(schedulerSel, LORA_FALLBACK_OPTIONS.schedulers, curScheduler);
		fillSel(ckptSel, [], curCkpt, "自动（按 ss_sd_model_name 映射）");
		samplerSel.onchange = () => this.#set("loraGenSampler", samplerSel.value);
		schedulerSel.onchange = () => this.#set("loraGenScheduler", schedulerSel.value);
		ckptSel.onchange = () => this.#set("loraGenCkpt", ckptSel.value);
		void ensureLoraOptions().then((opts) => {
			if (!g.isConnected) return;
			fillSel(samplerSel, opts.samplers || LORA_FALLBACK_OPTIONS.samplers,
				Config.get("loraGenSampler", "euler_ancestral"));
			fillSel(schedulerSel, opts.schedulers || LORA_FALLBACK_OPTIONS.schedulers,
				Config.get("loraGenScheduler", "normal"));
			fillSel(ckptSel, opts.checkpoints || [], Config.get("loraGenCkpt", ""),
				"自动（按 ss_sd_model_name 映射）");
		});
		gGen.append(this.#foldRow("预览图生成设置", [
			this.#textRow("正向提示词", "loraGenPrompt",
				"{trigger}, masterpiece, best quality, solo, upper body, looking at viewer, simple background",
				"占位符：{trigger}=主触发词，{top_tags}=前 N 高频 tag"),
			this.#textRow("负向提示词", "loraGenNeg",
				"lowres, worst quality, bad anatomy, bad hands, extra digits, watermark, signature"),
			this.#comboRow("尺寸", "loraGenSize", loraSizePresets(), "832x1216"),
			this.#numRow("步数", "loraGenSteps", 28),
			this.#floatRow("CFG", "loraGenCfg", 5, 0.1, 30, 0.1),
			$el("div.dbtags-ac-styler-row", {}, [this.#lab("采样器", "loraGenSampler"), samplerSel]),
			$el("div.dbtags-ac-styler-row", {}, [this.#lab("调度器", "loraGenScheduler"), schedulerSel]),
			this.#numRow("种子", "loraGenSeed", 12345),
			$el("div.dbtags-ac-styler-row", {}, [this.#lab("底模", "loraGenCkpt"), ckptSel]),
		]));

		let baseOptSig = "";
		let lastLoraItems = [];
		const syncBaseOptions = (items) => {
			const counts = new Map();
			for (const it of items) {
				const k = loraBaseFilterKey(it);
				counts.set(k, (counts.get(k) || 0) + 1);
			}
			if (loraBaseFilter && !counts.has(loraBaseFilter)) loraBaseFilter = "";
			const rows = [["", `全部底模（${items.length}）`]];
			for (const [k, n] of [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
				rows.push([k, `${loraBaseLabelByKey(k)}（${n}）`]);
			}
			const sig = rows.map(([k, t]) => `${k}\u0000${t}`).join("\u0001");
			if (sig !== baseOptSig) {
				baseOptSig = sig;
				baseFilterSel.replaceChildren(...rows.map(([k, t]) => $el("option", { value: k, textContent: t })));
			}
			if (baseFilterSel.value !== loraBaseFilter) baseFilterSel.value = loraBaseFilter;
		};
		baseFilterSel.onchange = () => {
			loraBaseFilter = baseFilterSel.value || "";
			renderList(lastLoraItems);
		};
		const renderList = (items) => {
			lastLoraItems = items;
			syncBaseOptions(items);
			list.replaceChildren();
			if (!items.length) {
				list.append($el("div.dbtags-ac-lora-empty", { textContent: "models/loras 里没有 LoRA" }));
				return;
			}
			const filtered = loraBaseFilter ? items.filter((it) => loraBaseFilterKey(it) === loraBaseFilter) : items;
			if (!filtered.length) {
				list.append($el("div.dbtags-ac-lora-empty", { textContent: "这个底模下没有 LoRA" }));
				return;
			}
			for (const it of filtered) {
				const card = $el("div.dbtags-ac-lora-card");
				const thumb = it.preview
					? $el("img.dbtags-ac-lora-card-img", { src: loraPreviewUrl(it), loading: "lazy", alt: "" })
					: $el("span.dbtags-ac-lora-card-img.dbtags-ac-lora-card-img--ph", {
						textContent: (it.name || "?").slice(0, 1).toUpperCase(),
					});
				if (it.preview) {
					thumb.style.cursor = "zoom-in";
					thumb.onclick = () => showLoraPreviewCard(it);
				}
				const meta = [
					it.trigger || "无触发词",
					it.epoch != null ? `e${it.epoch}` : "",
					(it.versions || []).length > 1 ? `×${(it.versions || []).length}` : "",
					it.preview ? "" : "无预览",
					`底模 ${loraBaseLabel(it)}`,
				].filter(Boolean).join(" · ");
				const info = $el("div.dbtags-ac-lora-card-info", {}, [
					$el("div.dbtags-ac-lora-card-name", { textContent: it.name, title: it.file }),
					$el("div.dbtags-ac-lora-card-sub", { textContent: meta }),
					$el("div.dbtags-ac-lora-card-sub", { textContent: loraTopTags(it, 3).join(" ") }),
				]);
				const actions = $el("div.dbtags-ac-lora-card-actions");
				const bTrig = $el("button.dbtags-ac-ip-chip.dl", {
					type: "button", textContent: "+ 触发词",
					title: "插入到最近活动的提示词框（无活动输入框时复制）",
				});
				bTrig.onclick = () => insertTextOrCopy(it.trigger || it.name);
				const bPath = $el("button.dbtags-ac-ip-chip.dl", {
					type: "button", textContent: "复制路径", title: it.file,
				});
				bPath.onclick = () => copyText(it.file);
				const bApply = $el("button.dbtags-ac-ip-chip.dl", {
					type: "button", textContent: "套用",
					title: "套用到当前选中（或唯一的）LoraLoader 节点并插入触发词",
				});
				bApply.onclick = () => quickApplyLora(it);
				actions.append(bTrig, bApply, bPath);
				if (!it.preview) {
					const bGen = $el("button.dbtags-ac-ip-chip.miss.dl", {
						type: "button", textContent: "生成预览",
					});
					bGen.disabled = !it.ckpt && !Config.get("loraGenCkpt", "");
					bGen.title = bGen.disabled
						? "无匹配底模，先在生成设置里选底模"
						: "只生成这一个（1 张）";
					bGen.onclick = () => void startGen({ items: [it.file], limit: 1, force: false });
					actions.append(bGen);
				}
				card.append(thumb, info, actions);
				list.append(card);
			}
		};

		const refresh = async (rescan = false) => {
			hint.textContent = "正在扫描 LoRA…";
			try {
				const items = await reloadLoras(rescan);
				if (!g.isConnected) return;
				const files = new Set();
				for (const it of items) for (const f of (it.files || [it.file])) files.add(f);
				const multi = items.filter((it) => (it.versions || []).length > 1).length;
				const withPrev = items.filter((it) => it.preview).length;
				const noCkpt = items.filter((it) => !it.ckpt).length;
				hint.textContent = `已扫描 ${items.length} 组（${multi} 组多版本）· 预览 ${withPrev}/${items.length}`;
				stats.textContent = `文件 ${files.size} · 无匹配底模 ${noCkpt}`
					+ (noCkpt ? "（可在生成设置里选缺省底模）" : "");
				renderList(items);
			} catch (e) {
				if (!g.isConnected) return;
				hint.textContent = "LoRA 服务不可用：请更新后端并重启 ComfyUI";
				stats.textContent = "";
				list.replaceChildren();
			}
		};

		const buildParams = () => {
			const size = Config.get("loraGenSize", "832x1216") || "832x1216";
			const m = /^(\d+)x(\d+)$/.exec(size);
			return {
				prompt: Config.get("loraGenPrompt", "{trigger}, masterpiece, best quality, solo, upper body, looking at viewer, simple background"),
				negative: Config.get("loraGenNeg", "lowres, worst quality, bad anatomy, bad hands, extra digits, watermark, signature"),
				width: m ? parseInt(m[1], 10) : 832,
				height: m ? parseInt(m[2], 10) : 1216,
				steps: Math.max(1, Math.round(Config.getNum("loraGenSteps", 28))),
				cfg: cfgFloat("loraGenCfg", 5),
				sampler: Config.get("loraGenSampler", "euler_ancestral"),
				scheduler: Config.get("loraGenScheduler", "normal"),
				seed: Math.max(0, Math.round(Config.getNum("loraGenSeed", 12345))),
				strength: cfgFloat("loraStrength", 0.8),
				top_n: Math.max(1, Math.round(Config.getNum("loraTopN", 8))),
				ckpt: Config.get("loraGenCkpt", ""),
			};
		};

		let pollTimer = null;
		const stopPoll = () => {
			if (pollTimer) clearTimeout(pollTimer);
			pollTimer = null;
		};
		const showJob = (j) => {
			if (!j) return;
			if (j.state === "queued" || j.state === "running") {
				btnCancel.style.display = "";
				const total = j.total || 0;
				const done = j.done || 0;
				const elapsed = j.elapsed || 0;
				let txt = j.waiting_for_queue
					? "等待用户队列空闲…"
					: (j.current_name ? `正在生成 ${j.index}/${total}：${j.current_name}` : `排队中 ${done}/${total}`);
				txt += ` · 已用 ${Math.round(elapsed)}s`;
				if (!j.waiting_for_queue && done > 0 && elapsed > 0) {
					const remain = Math.max(0, Math.round((elapsed / done) * (total - done)));
					txt += ` · 预计剩余 ${remain}s`;
				}
				if (j.skipped) txt += ` · 跳过 ${j.skipped}`;
				status.textContent = txt;
				return;
			}
			btnCancel.style.display = "none";
			if (j.state === "done") {
				status.textContent = `完成 ${j.done}/${j.total} 张`
					+ (j.skipped ? ` · 跳过 ${j.skipped}` : "")
					+ (j.unloaded ? " · 已卸载显存" : "")
					+ (j.last_error ? ` · 最近错误：${j.last_error}` : "");
			} else if (j.state === "cancelled") {
				status.textContent = `已取消 · 完成 ${j.done}/${j.total} 张`
					+ (j.unloaded ? " · 已卸载显存" : "");
			} else if (j.state === "error") {
				status.textContent = `失败：${j.last_error || "未知错误"}`
					+ (j.unloaded ? " · 已卸载显存" : "");
			} else {
				status.textContent = "";
			}
		};
		const poll = async () => {
			if (!g.isConnected) { stopPoll(); return; }
			try {
				const r = await fetch("/dbtags/lora/gen", { cache: "no-store" });
				if (!r.ok) throw new Error("gen status");
				const j = await r.json();
				if (!g.isConnected) return;
				showJob(j);
				if (j.state === "queued" || j.state === "running") {
					pollTimer = setTimeout(poll, 800);
					return;
				}
				stopPoll();
				void refresh(false);
			} catch (e) {
				if (g.isConnected) status.textContent = "无法读取生成进度";
			}
		};
		const startGen = async (opts = {}) => {
			stopPoll();
			try {
				const body = {
					limit: opts.limit != null ? opts.limit : Math.max(0, Math.round(Config.getNum("loraGenLimit", 5))),
					params: buildParams(),
					force: !!opts.force,
				};
				if (opts.items) body.items = opts.items;
				const r = await fetch("/dbtags/lora/gen", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
				const j = await r.json().catch(() => ({}));
				if (!r.ok) {
					if (j.job) showJob(j.job);
					else status.textContent = j.error === "no_targets"
						? `没有可生成的目标（跳过 ${j.skipped || 0}：已有预览或无匹配底模）`
						: `无法开始：${j.error || "HTTP " + r.status}`;
					return;
				}
				showJob(j.job);
				pollTimer = setTimeout(poll, 600);
			} catch (e) {
				status.textContent = "无法连接 LoRA 生成服务";
			}
		};
		btnRescan.onclick = () => { status.textContent = ""; void refresh(true); };
		btnGen.onclick = () => void startGen();
		btnCancel.onclick = async () => {
			try {
				const r = await fetch("/dbtags/lora/gen/cancel", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{}",
				});
				if (r.ok) status.textContent = "正在取消（当前这张跑完后停止并卸载显存）…";
				else status.textContent = "当前没有进行中的生成";
			} catch (e) {
				status.textContent = "取消失败";
			}
		};
		void refresh(false);
		void fetch("/dbtags/lora/gen", { cache: "no-store" })
			.then((r) => r.ok ? r.json() : null)
			.then((j) => {
				if (!g.isConnected || !j) return;
				if (j.state === "queued" || j.state === "running") {
					showJob(j);
					pollTimer = setTimeout(poll, 600);
				} else if (j.state === "done" || j.state === "cancelled" || j.state === "error") {
					showJob(j);
				}
			})
			.catch(() => {});
	}

	#fetchCard() {
		const g = this.#group("联网补图");
		g.append(this.#boolRow("启用联网补图", "fetchImg", "true",
			"详细页没有图时，从 Danbooru 取一张代表图并缓存在本地；关闭时完全不出网。"));
		g.append(this.#comboRow("触发方式", "fetchTrigger", [
			["auto", "立即获取"],
			["click", "点击占位后获取"],
		], "click"));
		const cur = new Set((Config.get("fetchRatings", "general,sensitive,questionable,explicit") || "general,sensitive,questionable,explicit")
			.split(",").map((x) => x.trim()).filter(Boolean));
		const rr = $el("div.dbtags-ac-styler-row", {}, [
			this.#lab("内容分级", "fetchRatings",
				"优先级：全年龄 → 敏感 → 存疑 → 成人；取消勾选即关闭该级。勾选后可能显示敏感/成人内容。"),
		]);
		const cbs = [];
		for (const [v, label] of [
			["general", "全年龄"],
			["sensitive", "敏感"],
			["questionable", "存疑"],
			["explicit", "成人"],
		]) {
			const cb = $el("input", { type: "checkbox" });
			cb.checked = cur.has(v);
			cb.onchange = () => {
				let vals = cbs.filter((x) => x.cb.checked).map((x) => x.v);
				if (!vals.length) {
					cbs[0].cb.checked = true;
					vals = ["general"];
				}
				this.#set("fetchRatings", vals.join(","));
			};
			cbs.push({ v, cb });
			rr.append($el("label", { style: { display: "flex", gap: "3px",
				alignItems: "center", fontSize: "12px" } }, [cb, label]));
		}
		g.append(rr);
		g.append($el("div.dbtags-ac-styler-hint", {
			textContent: "优先级：全年龄 → 敏感 → 存疑 → 成人；取消勾选即关闭该级。",
		}));
		const stats = $el("span.dbtags-ac-ip-stats", { textContent: "缓存读取中…" });
		const refresh = async () => {
			try {
				const r = await fetch("/dbtags/status", { cache: "no-store" });
				if (!r.ok) throw new Error("status");
				const j = await r.json();
				const c = j.img_cache || {};
				const bytes = c.bytes || 0;
				stats.textContent = `已缓存 ${c.entries || 0} 张 · `
					+ (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)}MB`
						: `${Math.round(bytes / 1024)}KB`);
			} catch (e) {
				stats.textContent = "缓存不可用";
			}
		};
		const clear = $el("button.dbtags-ac-ip-chip.dl", {
			textContent: "清空缓存",
			title: "删除全部联网补图缓存（不影响图包）",
		});
		clear.style.marginLeft = "auto";
		clear.onclick = async () => {
			if (!confirm("清空全部联网补图缓存？图包不受影响。")) return;
			clear.disabled = true;
			try {
				const r = await fetch("/dbtags/imgcache/clear", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{}",
				});
				if (!r.ok) throw new Error("clear");
			} catch (e) { void 0; }
			clear.disabled = false;
			stats.textContent = "已清空";
			setTimeout(refresh, 500);
		};
		g.append($el("div.dbtags-ac-styler-row", {}, [stats, clear]));
		void refresh();
	}

	/* ---- v0.5 image-pack manager: per-category stats from the
	   loaded category data (independent of the enabled switch - disk state is
	   objective), install status by stride-sampled disk probe through the
	   server route. v0.5.2: the status chip starts a server-side download that
	   unpacks straight into dataset/ (browser JS cannot write there); the old
	   deep link stays as the fallback for servers without the route. ------ */
	#imgpackCard() {
		const g = this.#group("示例图包");
		const hint = $el("div.dbtags-ac-styler-hint", { textContent: "正在统计各分类图包…" });
		g.append(hint);
		void this.#imgpackFill(g, hint);
	}

	async #imgpackFill(g, hint) {
		try {
			for (const c of _categories) {
				if (!_catData[c.key]) await ensureCatLoaded(c.key);
			}
		} catch (e) { /* stats below degrade to what is loaded */ }
		const stats = _categories.map((c) => {
			const tags = _catData[c.key] || [];
			const small = new Set(), large = new Set();
			for (const t of tags) {
				if (!t.images || !t.images.length) continue;
				for (const p of t.images) {
					if (p.startsWith("tag_images_large/")) large.add(p);
					else small.add(p);
				}
			}
			return { c, tags: tags.length, small: [...small], large: [...large] };
		});
		// disk probe: stride sample (files sit under uniform hash dirs) x24 per
		// category per size; old servers 404 this route -> statuses read unknown
		const probe = [];
		const samples = [];
		for (const s of stats) {
			for (const [k, arr] of [["small", s.small], ["large", s.large]]) {
				if (!arr.length) continue;
				const step = Math.max(1, Math.floor(arr.length / 24));
				const sample = arr.filter((_, i) => i % step === 0).slice(0, 24);
				samples.push([s, k, sample]);
				probe.push(...sample);
			}
		}
		let hits = null;
		if (probe.length) {
			try {
				// POST, not GET: ~140 long paths bust aiohttp's 8190-byte request
				// line cap when stuffed into an URL (400 before the handler runs)
				const r = await fetch("/dbtags/imgpack", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ paths: probe }),
				});
				if (r.ok) hits = (await r.json()).hits || null;
			} catch (e) { void 0; }
		}
		if (!g.isConnected) return; // settings closed while probing
		let proxyCfg = null;
		try {
			const pr = await fetch("/dbtags/imgpack/proxy", { cache: "no-store" });
			if (pr.ok) proxyCfg = await pr.json();
		} catch (e) { void 0; }
		if (!g.isConnected) return;
		hint.textContent = "";
		hint.style.display = "none";
		for (const s of stats) {
			const chips = [];
			for (const [k, arr] of [["small", s.small], ["large", s.large]]) {
				if (!arr.length) continue;
				const sizeName = k === "small" ? "小图" : "大图";
				// symbol states per user: green check = installed, grey cross =
				// not installed; no "已装/未装" words on the chips. The chip
				// doubles as the download button when the pack is missing.
				let sym = "?", cls = "miss";
				if (hits) {
					const pair = samples.find((x) => x[0] === s && x[1] === k)[2];
					const n = pair.filter((p) => hits[p]).length;
					const tot = pair.length;
					if (n === tot) { sym = "✓"; cls = "ok"; }
					else if (n === 0) { sym = "×"; cls = "miss"; }
					else { sym = `! ${n}/${tot}`; cls = "part"; }
				}
				if (!hits) {
					// server predates the probe route: nothing to offer yet
					chips.push($el(`span.dbtags-ac-ip-chip.${cls}`, {
						textContent: `${sizeName} ${sym}`,
						title: "状态未知：当前服务端不支持安装探测",
					}));
				} else if (cls === "ok") {
					chips.push($el("span.dbtags-ac-ip-chip.ok", {
						textContent: `${sizeName} ✓`,
						title: "已安装",
					}));
				} else {
					const how = k === "large"
						? "自动下载 7z 分卷并解压（自动准备便携解压器，无需安装 7-Zip）"
						: "自动下载 zip 并解压";
					const btn = $el(`button.dbtags-ac-ip-chip.${cls}.dl`, {
						textContent: `${sizeName} ${sym} ↓`,
						title: cls === "part"
							? `不完整；点击继续安装（${how}，支持断点续传）`
							: `未安装；点击${how}`,
					});
					btn.addEventListener("click",
						() => void this.#imgpackDownload(s.c.key, k, btn, hint, sizeName));
					chips.push(btn);
				}
			}
			if (!s.small.length && !s.large.length) {
				chips.push($el("span.dbtags-ac-ip-chip.miss", {
					textContent: "图源待补",
					title: "该分类暂无可下载图源",
				}));
			}
			g.append($el("div.dbtags-ac-ip-cat", {}, [
				$el("div.dbtags-ac-ip-head", {}, [
					$el("span.dbtags-ac-ip-name", { textContent: s.c.label || s.c.key }),
					$el("span.dbtags-ac-ip-chips", {}, chips),
				]),
				$el("div.dbtags-ac-ip-stats", {
					textContent: (s.small.length || s.large.length)
						? `${s.tags.toLocaleString()} tag · 小图 ${s.small.length.toLocaleString()} · 大图 ${s.large.length.toLocaleString()}`
						: `${s.tags.toLocaleString()} tag · 0 图`,
				}),
			]));
		}
		// installing a pack only needs a re-probe, not a panel reopen; keep the
		// hint line, drop every rendered block (cats + this button row)
		g.append($el("div.dbtags-ac-styler-row", {}, [
			$el("button.dbtags-ac-ip-chip.dl", {
				textContent: "重新检测",
				title: "重扫磁盘安装状态",
				onclick: () => {
					g.querySelectorAll(":scope > :not(.dbtags-ac-styler-hint)").forEach((x) => x.remove());
					void this.#imgpackFill(g, hint);
				},
			}),
		]));
		if (proxyCfg) g.append(this.#imgpackProxyRow(proxyCfg));
	}

	/* v0.5.2 auto-install: POST starts the server job, then poll it and refresh
	   the card when it finishes. The browser cannot write into dataset/, so the
	   download + unzip happens server-side; the old deep link remains the
	   fallback when the route is missing (older server). v0.5.3: large packs
	   ask first, the job can be cancelled (partials kept for resume) and the
	   card shows the server's proxy config. */
	async #imgpackDownload(catKey, size, btn, hint, sizeName) {
		if (btn.dataset.busy) return;
		if (size === "large" && catKey !== "5_meta") {
			const est = catKey === "4_character" ? "约 1.2GB" : "约 1.4GB";
			if (!window.confirm(`${sizeName}包 ${est}，将下载并解压到 dataset/。`
				+ "首次会自动下载便携解压器（约 0.6MB），无需安装 7-Zip；"
				+ "需要约 3GB 临时空间。继续？")) return;
		}
		const pack = `${catKey}_${size}`;
		const original = btn.textContent;
		const fallback = () => window.open(size === "small"
			? IMGPACK_DIRECT + `${catKey}_${size}_example-img.zip`
			: IMGPACK_RELEASE, "_blank");
		btn.dataset.busy = "1";
		btn.textContent = `${sizeName} 连接…`;
		try {
			const r = await fetch("/dbtags/imgpack/download", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pack }),
			});
			if (r.status === 404 || r.status === 405) {
				// server predates the installer: keep the guide-style behavior
				delete btn.dataset.busy;
				btn.textContent = original;
				hint.style.display = "";
				hint.textContent = "当前服务端不支持自动安装，已打开手动下载";
				fallback();
				return;
			}
			const j = await r.json().catch(() => ({}));
			if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
		} catch (e) {
			delete btn.dataset.busy;
			btn.textContent = original;
			hint.style.display = "";
			hint.textContent = `下载失败：${e?.message || e}`;
			return;
		}
		const cancelBtn = $el("button.dbtags-ac-ip-chip.miss.dl", {
			textContent: "取消",
			title: "取消下载；已下载的部分会保留，下次点击继续",
		});
		cancelBtn.addEventListener("click", async () => {
			cancelBtn.disabled = true;
			cancelBtn.textContent = "取消中…";
			try {
				const r = await fetch("/dbtags/imgpack/download/cancel",
					{ method: "POST" });
				const j = await r.json().catch(() => ({}));
				if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
			} catch (e) {
				cancelBtn.disabled = false;
				cancelBtn.textContent = "取消";
				hint.style.display = "";
				hint.textContent = `取消失败：${e?.message || e}`;
			}
		});
		hint.style.display = "";
		hint.textContent = "";
		hint.append(" ", cancelBtn);
		const timer = setInterval(async () => {
			if (!btn.isConnected) { clearInterval(timer); return; } // panel closed
			let st;
			try {
				const sr = await fetch("/dbtags/imgpack/download", { cache: "no-store" });
				if (!sr.ok) throw new Error(`HTTP ${sr.status}`);
				st = await sr.json();
			} catch (e) {
				return; // transient; keep polling
			}
			const stop = (msg) => {
				clearInterval(timer);
				delete btn.dataset.busy;
				btn.textContent = original;
				cancelBtn.remove();
				if (msg) {
					hint.style.display = "";
					hint.textContent = msg;
				} else {
					hint.style.display = "none";
				}
			};
			if (st.state === "idle") {
				stop("安装中断（服务可能重启过），请重试");
			} else if (st.pack && st.pack !== pack) {
				stop("另一个图包正在安装，稍后再试");
			} else if (st.state === "downloading") {
				const pct = st.file_total
					? Math.min(99, Math.floor((st.file_bytes / st.file_total) * 100))
					: (st.total_bytes
						? Math.min(99, Math.floor((st.bytes / st.total_bytes) * 100))
						: null);
				btn.textContent = pct == null ? `${sizeName} 下载…` : `${sizeName} ${pct}%`;
			} else if (st.state === "extracting") {
				btn.textContent = `${sizeName} 解压…`;
				cancelBtn.disabled = true;
				cancelBtn.textContent = "解压中";
			} else if (st.state === "cancelled") {
				stop("已取消；断点已保留，再点一次可续传");
			} else if (st.state === "done") {
				clearInterval(timer);
				delete btn.dataset.busy;
				cancelBtn.remove();
				hint.style.display = "";
				hint.textContent = "安装完成，正在重新检测…";
				const g = hint.parentElement;
				if (!g?.isConnected) return;
				g.querySelectorAll(":scope > :not(.dbtags-ac-styler-hint)")
					.forEach((x) => x.remove());
				void this.#imgpackFill(g, hint);
			} else if (st.state === "error") {
				stop(`安装失败：${st.error || "未知错误"}（断点已保留）`);
			}
		}, 700);
	}

	#imgpackProxyRow(cfg) {
		const mode = cfg?.mode || "auto";
		const sel = $el("select", { title: "自动 = 环境变量/系统代理；手动 = 下面填写的代理" }, [
			$el("option", { value: "auto", textContent: "自动" }),
			$el("option", { value: "off", textContent: "直连" }),
			$el("option", { value: "manual", textContent: "手动" }),
		]);
		sel.value = mode;
		const input = $el("input.dbtags-ac-styler-num", {
			type: "text",
			placeholder: "http://127.0.0.1:7890",
			title: "手动代理地址；端口以你的代理软件为准（Clash 7890 / v2ray 10809）",
		});
		input.value = cfg?.url || "";
		input.disabled = mode !== "manual";
		sel.addEventListener("change", () => {
			input.disabled = sel.value !== "manual";
		});
		const status = $el("span.dbtags-ac-ip-stats", {
			textContent: cfg?.resolved ? `当前：${cfg.resolved}` : "当前：直连",
		});
		status.style.flex = "1";
		status.style.overflow = "hidden";
		status.style.textOverflow = "ellipsis";
		status.style.whiteSpace = "nowrap";
		const save = $el("button.dbtags-ac-ip-chip.dl", { textContent: "保存" });
		save.style.marginLeft = "0";
		const test = $el("button.dbtags-ac-ip-chip.dl", {
			textContent: "测试",
			title: "用当前填写的代理测试 GitHub 资产连通性，不下载文件",
		});
		test.style.marginLeft = "auto";
		test.addEventListener("click", async () => {
			test.disabled = true;
			test.textContent = "测试中…";
			status.textContent = "正在连接 GitHub…";
			try {
				const r = await fetch("/dbtags/imgpack/proxy/test", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ mode: sel.value, url: input.value.trim() }),
				});
				const j = await r.json().catch(() => ({}));
				if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
				status.textContent = j.asset_ok
					? `连通 ${j.status} · ${j.ms}ms`
					: `GitHub 可达，资产 HTTP ${j.status}`;
			} catch (e) {
				status.textContent = `测试失败：${e?.message || e}`;
			}
			test.disabled = false;
			test.textContent = "测试";
		});
		save.addEventListener("click", async () => {
			save.disabled = true;
			save.textContent = "保存中…";
			try {
				const r = await fetch("/dbtags/imgpack/proxy", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ mode: sel.value, url: input.value.trim() }),
				});
				const j = await r.json().catch(() => ({}));
				if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
				status.textContent = "已保存 · 当前：" + (j.resolved || "直连");
			} catch (e) {
				status.textContent = `保存失败：${e?.message || e}`;
			}
			save.disabled = false;
			save.textContent = "保存";
		});
		const label = this.#lab("代理", null,
			"自动＝跟随系统代理；软件没开系统代理时用「手动」。"
			+ "手动填代理软件的 HTTP 端口，如 Clash 7890 / v2ray 10809（以本机为准）。");
		label.style.flex = "0 0 58px";
		return $el("div", {}, [
			$el("div.dbtags-ac-styler-row", {}, [label, sel, input]),
			$el("div.dbtags-ac-styler-row", {}, [status, test, save]),
		]);
	}

	#buildPickers() {
		const c0 = getCustomColors();
		for (const [k, label] of [
			["bg", "列表底色"],
			["bg2", "面板底色"],
			["border", "边框"],
			["text", "标签/标题文字"],
			["sub", "中文小字(列表)"],
			["summary", "wiki 正文"],
			["highlight", "链接/强调"],
			["count", "帖数计数"],
			["fuzzy", "正文命中"],
		]) {
			const inp = $el("input", { type: "color" });
			inp.value = c0[k];
			inp.oninput = () => {
				saveCustomColors({ ...getCustomColors(), [k]: inp.value });
				this.#refreshSwatches();
			};
			this.colorInputs[k] = inp;
			this.pickerBox.append($el("label.dbtags-ac-styler-pick", {}, [
				inp, $el("span", { textContent: label }),
			]));
		}
		this.pickerBox.append($el("button.dbtags-ac-styler-reset", {
			textContent: "重置自定义配色",
			onclick: () => {
				saveCustomColors({ ...CUSTOM_DEFAULT });
				this.#syncPickers();
				this.#refreshSwatches();
			},
		}));
		this.#syncPickers();
	}

	#syncPickers() {
		if (!this.pickerBox) return;
		const show = Config.get("theme", "dark") === "custom";
		this.pickerBox.classList.toggle("dbtags-ac-styler-pickers--on", show);
		if (!show) return;
		const c = getCustomColors();
		for (const [k, inp] of Object.entries(this.colorInputs)) inp.value = c[k];
	}

	#wireDrag(head) {
		let sx = 0, sy = 0, ox = 0, oy = 0, on = false;
		head.addEventListener("pointerdown", (e) => {
			if (e.target.closest("button, input, select, textarea")) return;
			on = true;
			sx = e.clientX; sy = e.clientY;
			ox = parseFloat(this.el.style.left) || 0;
			oy = parseFloat(this.el.style.top) || 0;
			head.setPointerCapture(e.pointerId);
		});
		head.addEventListener("pointermove", (e) => {
			if (!on) return;
			this.el.style.left = Math.max(-this.el.offsetWidth + 90, Math.min(window.innerWidth - 90, ox + e.clientX - sx)) + "px";
			this.el.style.top = Math.max(4, Math.min(window.innerHeight - 40, oy + e.clientY - sy)) + "px";
		});
		head.addEventListener("pointerup", () => on = false);
	}
}

/* ================= v0.6.0 PS-like collapsible LoRA dock =================
   Collapsed form is a small edge tab; expanded form is a theme-aware floating
   panel. It only reads selections / writes widgets via the safe helpers above.
   Selecting a LoRA-capable node auto-expands it (setting loraDockAuto), and
   leaving that selection auto-collapses only when it was auto-opened. */
let _loraDock = null;
const LORA_DOCK_HINT = "Ctrl+Alt+L 展开/收起 · Esc 收起 · 点击激活/再点关闭 · 滚轮调强度";

function syncLoraDock() {
	if (typeof document === "undefined" || !document.body) return;
	const want = Config.get("loraDock", "true") !== "false";
	if (want && !_loraDock) {
		try {
			_loraDock = new LoraDock();
		} catch (e) {
			console.error("[dbtags] LoRA 悬浮面板初始化失败:", e);
			_loraDock = null;
		}
	} else if (!want && _loraDock) {
		try { _loraDock.destroy(); } catch (e) { void 0; }
		_loraDock = null;
	}
}

class LoraDock {
	constructor() {
		this.open = false;
		this.items = [];
		this.hover = null;
		this._lastImageLora = null;
		this._hoverCard = null;
		this._hoverImg = null;
		this._hoverName = null;
		this._hoverTag = null;
		this._hoverLora = null;
		this._hoverUrl = "";
		this._hoverAnchor = null;
		this.view = Config.get("loraDockView", "tiles") === "list" ? "list" : "tiles";
		const savedFilter = Config.get("loraDockFilter", "all");
		this.filter = savedFilter === "fav" ? "fav" : (savedFilter === "active" ? "active" : "all");
		this.activeSlot = null;
		this._savedStrength = {};
		this._autoOpened = false;
		this._autoSuppressKey = null;
		this._lastSelKey = null;
		this._targetKey = null;
		this._indicatorNode = null;
		this._presetResize = null;
		this._rollResize = null;
		this._presetHoverCard = null;
		this._presetHoverImg = null;
		this._presetHoverName = null;
		this._presetHoverUrl = "";
		this._presetHoverAnchor = null;
		this._presetHoverFallback = "";
		this._presetHoverFallbackTried = false;
		this._x = 0;
		this._y = 0;
		this._hintTimer = 0;
		this._wheelAcc = 0;
		this._wheelDir = 0;
		this._wheelTimer = 0;

		// collapsed edge tab
		this.tab = $el("button.dbtags-ac-loradock-tab", {
			type: "button",
			title: "LoRA 快速加载（Ctrl+Alt+L）点击展开",
		});
		this.tab.innerHTML = EDGE_ICON_LORA + "<span>LoRA</span>";
		this.tab.onclick = () => {
			if (this._skipTabClick) {
				this._skipTabClick = false;
				return;
			}
			this.toggle(true);
		};

		// expanded panel
		this.panel = $el("div.dbtags-ac-loradock");
		const title = $el("span.dbtags-ac-loradock-title", { textContent: "LoRA" });
		this.targetEl = $el("span.dbtags-ac-loradock-target", { textContent: "" });
		this.lockBtn = $el("button.dbtags-ac-loradock-btn.dbtags-ac-loradock-lock", {
			type: "button",
			title: "锁定当前目标节点（切换画布选择不影响面板目标）",
		});
		this.lockBtn.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';
		this.lockBtn.setAttribute("aria-label", "锁定目标节点");
		this.lockBtn.setAttribute("aria-pressed", "false");
		this.lockBtn.onclick = (e) => {
			e.stopPropagation();
			this.toggleTargetLock();
		};
		this.viewBtn = $el("button.dbtags-ac-loradock-btn.dbtags-ac-loradock-view", {
			type: "button",
			textContent: this.view === "list" ? "☰" : "▦",
			title: this.view === "list" ? "视图：列表（点击切换到平铺）" : "视图：平铺（点击切换到列表）",
		});
		this.viewBtn.onclick = (e) => {
			e.stopPropagation();
			this.setView(this.view === "tiles" ? "list" : "tiles");
		};
		const rescanBtn = $el("button.dbtags-ac-loradock-btn", {
			type: "button", textContent: "↻", title: "重新扫描 LoRA",
		});
		rescanBtn.onclick = (e) => {
			e.stopPropagation();
			void this.loadAndRender(true);
		};
		const rollBtn = $el("button.dbtags-ac-loradock-btn.dbtags-ac-loradock-roll", {
			type: "button", textContent: "⚄",
			title: "随机抽卡：随机设置当前目标节点所有已激活 LoRA 的权重",
		});
		rollBtn.setAttribute("aria-label", "随机抽卡：LoRA 权重");
		rollBtn.setAttribute("aria-expanded", "false");
		rollBtn.onclick = (e) => {
			e.stopPropagation();
			this.toggleRollPanel(rollBtn);
		};
		this.rollBtn = rollBtn;
		const presetBtn = $el("button.dbtags-ac-loradock-btn.dbtags-ac-loradock-preset", {
			type: "button",
			title: "LoRA 预设：保存/套用当前组合，可设预览图",
		});
		presetBtn.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M6.2 3.5h11.6a.7.7 0 0 1 .7.7v16.3l-6.5-4.1-6.5 4.1V4.2a.7.7 0 0 1 .7-.7z"/></svg>';
		presetBtn.setAttribute("aria-label", "LoRA 预设窗口");
		presetBtn.setAttribute("aria-expanded", "false");
		presetBtn.onclick = (e) => {
			e.stopPropagation();
			this.togglePresetWin(presetBtn);
		};
		this.presetBtn = presetBtn;
		const collapseBtn = $el("button.dbtags-ac-loradock-btn", {
			type: "button", textContent: "—", title: "收起到 LoRA 小标签（Esc）",
		});
		collapseBtn.onclick = (e) => {
			e.stopPropagation();
			this.collapse(true);
		};
		this.head = $el("div.dbtags-ac-loradock-head", {}, [
			title, this.targetEl, this.lockBtn, this.viewBtn, rescanBtn, rollBtn, presetBtn, collapseBtn,
		]);
		this.search = $el("input.dbtags-ac-loradock-search", {
			type: "search",
			placeholder: "搜索 LoRA / 触发词 / tag…",
		});
		this.search.oninput = () => this.renderList();
		this.search.onkeydown = (e) => {
			if (e.key === "Escape") {
				e.stopPropagation();
				this.collapse(true);
			}
		};
		this.filterAllBtn = $el("button.dbtags-ac-loradock-filter", {
			type: "button", textContent: "全部", title: "显示全部 LoRA",
		});
		this.filterFavBtn = $el("button.dbtags-ac-loradock-filter", {
			type: "button", textContent: "★ 星标 0",
			title: "只看星标 LoRA（星标会记住所选 epoch）",
		});
		this.filterActiveBtn = $el("button.dbtags-ac-loradock-filter", {
			type: "button", textContent: "已启用 0",
			title: "只看当前节点已启用的 LoRA（按槽位顺序）",
		});
		this.filterAllBtn.onclick = (e) => { e.stopPropagation(); this.setFilter("all"); };
		this.filterFavBtn.onclick = (e) => { e.stopPropagation(); this.setFilter("fav"); };
		this.filterActiveBtn.onclick = (e) => { e.stopPropagation(); this.setFilter("active"); };
		this.filterRow = $el("div.dbtags-ac-loradock-filters", {}, [
			this.filterAllBtn, this.filterFavBtn, this.filterActiveBtn,
		]);
		this.baseFilter = "";
		this.baseSel = $el("select.dbtags-ac-loradock-base", {
			title: "按底模筛选 LoRA",
		});
		this.baseSel.onclick = (e) => e.stopPropagation();
		this.baseSel.onpointerdown = (e) => e.stopPropagation();
		this.baseSel.onchange = () => {
			this.baseFilter = this.baseSel.value || "";
			this.renderList();
		};
		this.baseRow = $el("div.dbtags-ac-loradock-baserow", {}, [
			$el("span.dbtags-ac-loradock-baselbl", { textContent: "底模" }),
			this.baseSel,
		]);
		this.warnEl = $el("div.dbtags-ac-loradock-warn");
		this.warnEl.style.display = "none";

		this.strength = $el("input.dbtags-ac-loradock-strength", {
			type: "number", min: "0", max: "2", step: "0.05",
			title: "强度 0–2：滚轮调强度（Shift 快调），也可直接输入任意值",
		});
		this.strength.value = String(cfgFloat("loraStrength", 0.8));
		this.strength.addEventListener("wheel", (e) => {
			if (!e.deltaY) return;
			e.preventDefault();
			e.stopPropagation();
			const w = this.wheelDeltaSteps(e);
			if (!w) return;
			const cur = parseFloat(this.strength.value);
			const base = Number.isFinite(cur) ? cur : cfgFloat("loraStrength", 0.8);
			const next = Math.max(0, Math.min(2, Math.round((base + w.dir * w.step * w.steps) * 100) / 100));
			this.strength.value = String(next);
			this.strength.dispatchEvent(new Event("change", { bubbles: true }));
		}, { passive: false });
		this.strength.onchange = () => {
			const v = parseFloat(this.strength.value);
			if (!Number.isFinite(v)) {
				this.strength.value = String(cfgFloat("loraStrength", 0.8));
				return;
			}
			const c = Math.max(0, Math.min(2, Math.round(v * 100) / 100));
			this.strength.value = String(c);
			Config.set("loraStrength", String(c));
			const { node, slots } = this.getTargetState();
			if (node && this.activeSlot != null) {
				const slot = slots.find((sl) => sl.index === this.activeSlot && loraSlotLoaded(sl));
				if (slot) {
					for (const w of loraSlotModelStrengthWidgets(slot)) {
						writeLoraWidget(w, clampLoraStrengthForWidget(w, c, c), node);
					}
					markLoraNodeDirty(node);
					touchLoraEntry(node, normLoraPath(loraSlotValue(slot)));
					this.refreshSlotBadges();
					const skey = normLoraPath(loraSlotValue(slot));
					const sitem = this.items.find((x) => loraSlotItemFiles(x).has(skey));
					if (sitem) loraStrengthRemember(sitem, c);
					this.setHint(`强度 ${c.toFixed(2)}`);
				}
			}
		};
		this.bindBtn = $el("button.dbtags-ac-loradock-bindbtn", {
			type: "button", textContent: "未绑定",
			title: "先点一下要绑定的提示词框，再点这里绑定；触发词将自动写入该框的开头或结尾",
		});
		this.bindBtn.onclick = (e) => {
			e.stopPropagation();
			const info = currentPromptBindInfo();
			if (!info) {
				showLoraToast("请先点一下要绑定的提示词框，再点此绑定");
				return;
			}
			Config.set("loraPromptBind", JSON.stringify(info));
			this.refreshBindUI();
			showLoraToast(`已绑定提示词框：${info.label}`);
		};
		this.bindPos = $el("select.dbtags-ac-loradock-pos", {
			title: "触发词位置：最后 / 最前（绑定框或未绑定插入都生效）",
		});
		this.bindPos.append(
			$el("option", { value: "end", textContent: "最后" }),
			$el("option", { value: "start", textContent: "最前" }),
		);
		this.bindPos.value = Config.get("loraPromptPos", "end") === "start" ? "start" : "end";
		this.bindPos.onchange = () => {
			Config.set("loraPromptPos", this.bindPos.value === "start" ? "start" : "end");
			showLoraToast(`触发词位置：${this.bindPos.value === "start" ? "最前" : "最后"}`);
		};
		this.bindClear = $el("button.dbtags-ac-loradock-btn", {
			type: "button", textContent: "×", title: "解除提示词框绑定",
		});
		this.bindClear.onclick = (e) => {
			e.stopPropagation();
			Config.set("loraPromptBind", "");
			this.refreshBindUI();
			showLoraToast("已解除提示词框绑定");
		};
		this.tileSize = Math.max(72, Math.min(220, Math.round(cfgFloat("loraDockTileSize", 104))));
		const applyTile = (v) => {
			this.tileSize = Math.max(72, Math.min(220, Math.round(Number(v) || 104)));
			Config.set("loraDockTileSize", String(this.tileSize));
			this.applyTileSize();
		};
		this.tileSizeUp = $el("button.dbtags-ac-loradock-tilesize-btn", {
			type: "button", textContent: "▲", title: "增大平铺卡片",
		});
		this.tileSizeDown = $el("button.dbtags-ac-loradock-tilesize-btn", {
			type: "button", textContent: "▼", title: "缩小平铺卡片",
		});
		this.tileSizeUp.onclick = (e) => { e.stopPropagation(); applyTile(this.tileSize + 8); };
		this.tileSizeDown.onclick = (e) => { e.stopPropagation(); applyTile(this.tileSize - 8); };
		this.tileSizeGroup = $el("span.dbtags-ac-loradock-tilesize-group", {}, [
			$el("span.dbtags-ac-loradock-lbl", { textContent: "大小" }),
			this.tileSizeUp,
			this.tileSizeDown,
		]);
		this.toolRow = $el("div.dbtags-ac-loradock-row.dbtags-ac-loradock-tools", {}, [
			$el("span.dbtags-ac-loradock-lbl", { textContent: "强度" }),
			this.strength,
			$el("span.dbtags-ac-loradock-lbl", { textContent: "提示词" }),
			this.bindBtn,
			this.bindPos,
			this.bindClear,
			this.tileSizeGroup,
		]);

		this.list = $el("div.dbtags-ac-loradock-list");
		this.resizeHandle = $el("div.dbtags-ac-loradock-resize", {
			title: "拖动调整窗口大小",
		});
		this.panel.append(this.head, this.search, this.filterRow, this.baseRow, this.warnEl, this.toolRow, this.list, this.resizeHandle);
		this.applyTileSize();
		this.refreshBindUI();

		const px = parseFloat(Config.get("loraDock.x", ""));
		const py = parseFloat(Config.get("loraDock.y", ""));
		const pw = parseFloat(Config.get("loraDock.w", ""));
		const ph = parseFloat(Config.get("loraDock.h", ""));
		this.setSize(Number.isFinite(pw) && pw > 0 ? pw : 360,
			Number.isFinite(ph) && ph > 0 ? ph : 430);
		this.setPos(
			Number.isFinite(px) && px > 0 ? px : Math.max(8, window.innerWidth - this._w - 16),
			Number.isFinite(py) && py > 0 ? py : 84,
		);
		document.body.append(this.tab, this.panel);
		const tx = parseFloat(Config.get("loraDock.tabX", ""));
		const ty = parseFloat(Config.get("loraDock.tabY", ""));
		const defTX = Math.max(8, window.innerWidth - (this.tab.offsetWidth || 84) - 14);
		const defTY = Math.max(8, window.innerHeight * 0.42 - (this.tab.offsetHeight || 38) / 2);
		this.setTabPos(Number.isFinite(tx) ? tx : defTX, Number.isFinite(ty) ? ty : defTY);
		this._wireDrag();
		this._wireTabDrag();
		this._wireResize();
		this._onWinResize = () => {
			this.closeEpochMenu();
			this.hideHoverPreview();
			this.hidePresetHoverPreview();
			this.setSize(this._w, this._h);
			this.setPos(this._x, this._y);
			this.setTabPos(this._tabX, this._tabY);
			if (this._presetWin) {
				const pw = parseFloat(this._presetWin.style.width);
				const ph = parseFloat(this._presetWin.style.height);
				if (Number.isFinite(pw) && pw > 0) {
					this.applyPresetWinSize(pw, Number.isFinite(ph) && ph > 0 ? ph : 0, false);
				}
				this.positionPresetWin();
			}
			if (this._rollPanel) {
				if (this._rollPanel.classList.contains("is-sized")) {
					const rw = parseFloat(this._rollPanel.style.width);
					const rh = parseFloat(this._rollPanel.style.height);
					if (Number.isFinite(rw) && rw > 0 && Number.isFinite(rh) && rh > 0) {
						this.applyRollWinSize(this._rollPanel, rw, rh);
					}
				}
				const l = parseFloat(this._rollPanel.style.left);
				const t = parseFloat(this._rollPanel.style.top);
				if (Number.isFinite(l) && Number.isFinite(t)) this.placeRollPanel(this._rollPanel, l, t);
			}
		};
		window.addEventListener("resize", this._onWinResize);

		this._onKey = (e) => {
			if (e.ctrlKey && e.altKey && !e.shiftKey && !e.metaKey
				&& (e.code === "KeyL" || String(e.key || "").toLowerCase() === "l")) {
				e.preventDefault();
				e.stopPropagation();
				this.toggle(true);
				return;
			}
			if (e.key === "Escape" && this._presetWin) {
				e.preventDefault();
				e.stopPropagation();
				this.closePresetWin();
				return;
			}
			if (e.key === "Escape" && this._rollPanel) {
				e.preventDefault();
				e.stopPropagation();
				this.closeRollPanel();
				return;
			}
			if (e.key === "Escape" && this._epochMenu) {
				e.preventDefault();
				e.stopPropagation();
				this.closeEpochMenu();
				return;
			}
			if (e.key === "Escape" && this.open) this.collapse(true);
		};
		document.addEventListener("keydown", this._onKey, true);
		this.list.addEventListener("scroll", () => this.hideHoverPreview(), { passive: true });
		this.list.addEventListener("mouseleave", () => this.hideHoverPreview());
		if (Config.get("loraDock.open", "false") === "true") this.expand(false);
		else this.collapse(false, true);
		this._timer = setInterval(() => this.syncTarget(), 350);
		this.syncTarget();
	}

	setSize(w, h) {
		const maxW = Math.max(280, Math.min(720, window.innerWidth - 16));
		const maxH = Math.max(220, Math.min(window.innerHeight - 16, 900));
		const nw = Number.isFinite(w) ? w : 360;
		const nh = Number.isFinite(h) ? h : 430;
		this._w = Math.max(280, Math.min(maxW, nw));
		this._h = Math.max(220, Math.min(maxH, nh));
		if (this.panel) {
			this.panel.style.width = this._w + "px";
			this.panel.style.height = this._h + "px";
		}
	}

	setTabPos(x, y) {
		const w = this.tab?.offsetWidth || 84;
		const h = this.tab?.offsetHeight || 38;
		const maxX = Math.max(4, window.innerWidth - w - 4);
		const maxY = Math.max(4, window.innerHeight - h - 4);
		this._tabX = Math.max(4, Math.min(maxX, Number.isFinite(x) ? x : 4));
		this._tabY = Math.max(4, Math.min(maxY, Number.isFinite(y) ? y : 4));
		if (this.tab) {
			this.tab.style.left = this._tabX + "px";
			this.tab.style.top = this._tabY + "px";
		}
	}

	_wireTabDrag() {
		this.tab.addEventListener("pointerdown", (e) => {
			if (e.button != null && e.button !== 0) return;
			e.preventDefault();
			e.stopPropagation();
			const sx = e.clientX, sy = e.clientY;
			const ox = this._tabX, oy = this._tabY;
			let moved = false;
			const prevSelect = document.body.style.userSelect;
			document.body.style.userSelect = "none";
			this.tab.classList.add("is-dragging");
			try { this.tab.setPointerCapture(e.pointerId); } catch (err) { void 0; }
			const onMove = (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				const dx = ev.clientX - sx, dy = ev.clientY - sy;
				if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
				if (!moved) return;
				this.setTabPos(ox + dx, oy + dy);
			};
			const onUp = (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				this.tab.removeEventListener("pointermove", onMove);
				this.tab.removeEventListener("pointerup", onUp);
				this.tab.removeEventListener("pointercancel", onUp);
				try { this.tab.releasePointerCapture?.(e.pointerId); } catch (err) { void 0; }
				document.body.style.userSelect = prevSelect;
				this.tab.classList.remove("is-dragging");
				if (moved) {
					Config.set("loraDock.tabX", String(Math.round(this._tabX)));
					Config.set("loraDock.tabY", String(Math.round(this._tabY)));
				} else {
					this.toggle(true);
				}
				this._skipTabClick = true;
				setTimeout(() => { this._skipTabClick = false; }, 80);
			};
			this.tab.addEventListener("pointermove", onMove);
			this.tab.addEventListener("pointerup", onUp);
			this.tab.addEventListener("pointercancel", onUp);
		});
	}

	setPos(x, y) {
		const maxX = Math.max(4, window.innerWidth - Math.min(this._w || 360, 120));
		const maxY = Math.max(4, window.innerHeight - Math.min(this._h || 430, 60));
		this._x = Math.max(4, Math.min(maxX, x));
		this._y = Math.max(4, Math.min(maxY, y));
		if (this.panel) {
			this.panel.style.left = this._x + "px";
			this.panel.style.top = this._y + "px";
		}
	}

	_wireDrag() {
		this.head.addEventListener("pointerdown", (e) => {
			if (e.button != null && e.button !== 0) return;
			if (e.target?.closest?.("button, input, select, a, textarea")) return;
			e.preventDefault();
			e.stopPropagation();
			this.hideHoverPreview();
			const sx = e.clientX, sy = e.clientY;
			const ox = this._x, oy = this._y;
			let moved = false;
			const prevSelect = document.body.style.userSelect;
			document.body.style.userSelect = "none";
			this.panel.classList.add("is-dragging");
			const onMove = (ev) => {
				const dx = ev.clientX - sx, dy = ev.clientY - sy;
				if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
				if (!moved) return;
				this.setPos(ox + dx, oy + dy);
			};
			const onUp = () => {
				window.removeEventListener("pointermove", onMove, true);
				window.removeEventListener("pointerup", onUp, true);
				window.removeEventListener("pointercancel", onUp, true);
				document.body.style.userSelect = prevSelect;
				this.panel.classList.remove("is-dragging");
				if (moved) {
					Config.set("loraDock.x", String(Math.round(this._x)));
					Config.set("loraDock.y", String(Math.round(this._y)));
				}
			};
			window.addEventListener("pointermove", onMove, true);
			window.addEventListener("pointerup", onUp, true);
			window.addEventListener("pointercancel", onUp, true);
		});
	}

	_wireResize() {
		this.resizeHandle.addEventListener("pointerdown", (e) => {
			if (e.button != null && e.button !== 0) return;
			e.preventDefault();
			e.stopPropagation();
			this.hideHoverPreview();
			const sx = e.clientX, sy = e.clientY;
			const ow = this._w, oh = this._h;
			const prevSelect = document.body.style.userSelect;
			document.body.style.userSelect = "none";
			this.panel.classList.add("is-resizing");
			const onMove = (ev) => {
				this.setSize(ow + ev.clientX - sx, oh + ev.clientY - sy);
			};
			const onUp = () => {
				window.removeEventListener("pointermove", onMove, true);
				window.removeEventListener("pointerup", onUp, true);
				window.removeEventListener("pointercancel", onUp, true);
				document.body.style.userSelect = prevSelect;
				this.panel.classList.remove("is-resizing");
				Config.set("loraDock.w", String(Math.round(this._w)));
				Config.set("loraDock.h", String(Math.round(this._h)));
			};
			window.addEventListener("pointermove", onMove, true);
			window.addEventListener("pointerup", onUp, true);
			window.addEventListener("pointercancel", onUp, true);
		});
	}

	expand(manual = true) {
		this.open = true;
		if (manual) {
			this._autoOpened = false;
			this._autoSuppressKey = null;
		}
		this.panel.style.display = "flex";
		this.tab.style.display = "none";
		Config.set("loraDock.open", "true");
		this.setPos(this._x, this._y);
		this.syncTarget();
		void this.loadAndRender(false);
	}

	collapse(manual = true, silent = false) {
		this.closeEpochMenu();
		this.closeRollPanel();
		this.closePresetWin();
		this.hideHoverPreview();
		this.open = false;
		if (manual) {
			this._autoOpened = false;
			this._autoSuppressKey = this._lastSelKey;
		}
		this.panel.style.display = "none";
		this.tab.style.display = "flex";
		if (!silent) Config.set("loraDock.open", "false");
	}

	toggle(manual = true) {
		if (this.open) this.collapse(manual);
		else this.expand(manual);
	}

	getTargetState() {
		let t = { node: null, candidates: [], reason: "none" };
		try { t = resolveLoraTargetNode(); } catch (e) { void 0; }
		const node = t.node || null;
		return { t, node, slots: node ? loraNodeSlots(node) : [] };
	}

	badgeText(slots, slot) {
		const st = loraSlotStrength(slot).toFixed(2);
		return slots.length > 1 ? `槽${slot.index} ${st}` : st;
	}

	activeLoadedSlot() {
		const { slots } = this.getTargetState();
		if (this.activeSlot != null) {
			const s = slots.find((sl) => sl.index === this.activeSlot && loraSlotLoaded(sl));
			if (s) return s;
		}
		return slots.find((sl) => loraSlotLoaded(sl)) || null;
	}

	async loadAndRender(force = false) {
		if (!this.list) return;
		if (force || !_loras) {
			this.list.replaceChildren($el("div.dbtags-ac-loradock-empty", {
				textContent: force ? "正在重新扫描 LoRA…" : "正在扫描 LoRA…",
			}));
		}
		try {
			this.items = await ensureLoras(force);
		} catch (e) {
			this.items = [];
			if (this.list) {
				this.list.replaceChildren($el("div.dbtags-ac-loradock-empty", {
					textContent: "LoRA 服务不可用（请更新后端并重启 ComfyUI）",
				}));
			}
			return;
		}
		if (!this.panel) return;
		this.renderList();
		if (this._presetWin) {
			this.updatePresetDraftUI();
			this.refreshPresetCurrentImage();
			this.renderPresetList();
		}
		const cur = this.currentTargetLora();
		if (cur) this.showPreview(cur, { card: false });
		else if (!this.hover) this.showPreview(this.filtered()[0] || null, { card: false });
	}

	refreshBaseFilter() {
		if (!this.baseSel) return;
		const counts = new Map();
		for (const it of this.items) {
			const k = loraBaseFilterKey(it);
			counts.set(k, (counts.get(k) || 0) + 1);
		}
		if (this.baseFilter && !counts.has(this.baseFilter)) this.baseFilter = "";
		const rows = [["", `全部底模（${this.items.length}）`]];
		for (const [k, n] of [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
			rows.push([k, `${loraBaseLabelByKey(k)}（${n}）`]);
		}
		const sig = rows.map(([k, t]) => `${k}\u0000${t}`).join("\u0001");
		if (this._baseOptSig !== sig) {
			this._baseOptSig = sig;
			this.baseSel.replaceChildren(...rows.map(([k, t]) => $el("option", { value: k, textContent: t })));
		}
		const want = this.baseFilter || "";
		if (this.baseSel.value !== want) this.baseSel.value = want;
	}

	filtered() {
		const kw = (this.search?.value || "").trim().toLowerCase();
		const favOnly = this.filter === "fav";
		const activeOnly = this.filter === "active";
		let list = activeOnly ? this.activeItems()
			: favOnly ? this.items.filter((it) => loraFavIs(it))
			: this.items.slice();
		if (this.baseFilter) {
			list = list.filter((it) => loraBaseFilterKey(it) === this.baseFilter);
		}
		if (kw) {
			list = list.filter((it) => {
				const hay = [
					it.name, it.dir, it.file, it.trigger,
					...(it.triggers || []),
					...((it.top_tags || []).map((x) => Array.isArray(x) ? x[0] : String(x))),
				].join(" ").toLowerCase();
				return hay.includes(kw);
			});
		}
		if (activeOnly) {
			const { node, slots } = this.getTargetState();
			const rank = new Map();
			for (const it of list) {
				const sl = node ? findLoraSlotForItem(slots, it) : null;
				rank.set(it, sl && loraSlotActive(sl) ? sl.index : 999);
			}
			return list.sort((a, b) => (rank.get(a) - rank.get(b)) || loraFavFirstSort(a, b));
		}
		return list.sort(loraFavFirstSort);
	}

	currentTargetLora() {
		const { node, slots } = this.getTargetState();
		if (!node || !slots.length) return null;
		const slot = this.activeLoadedSlot();
		if (!slot) return null;
		const cur = normLoraPath(loraSlotValue(slot));
		for (const it of this.items) {
			if (loraSlotItemFiles(it).has(cur)) return it;
		}
		return null;
	}

	syncTileButtons() {
		if (!this.tileSizeUp) return;
		this.tileSizeUp.disabled = this.tileSize >= 220;
		this.tileSizeDown.disabled = this.tileSize <= 72;
		this.tileSizeUp.title = `增大平铺卡片（当前 ${this.tileSize}）`;
		this.tileSizeDown.title = `缩小平铺卡片（当前 ${this.tileSize}）`;
	}

	applyTileSize() {
		if (this.list) {
			this.list.style.setProperty("--dbtags-ac-loradock-tile-size", this.tileSize + "px");
		}
		this.syncTileButtons();
	}

	setView(view) {
		this.view = view === "list" ? "list" : "tiles";
		Config.set("loraDockView", this.view);
		this.renderList();
	}

	refreshTargetWarning(node = null) {
		if (!this.warnEl) return;
		const msg = loraTargetWarning(node);
		if (this.warnEl.textContent !== msg) this.warnEl.textContent = msg;
		this.warnEl.style.display = msg ? "" : "none";
	}

	setFilter(f) {
		this.filter = f === "fav" ? "fav" : (f === "active" ? "active" : "all");
		Config.set("loraDockFilter", this.filter);
		this.renderList();
	}

	/* ---- v0.6.1 LoRA weight roll: small popover anchored under the dice header button ---- */
	setRollBtnActive(on) {
		if (!this.rollBtn) return;
		this.rollBtn.classList.toggle("is-active", !!on);
		this.rollBtn.setAttribute("aria-expanded", on ? "true" : "false");
	}

	rollRangeFromInputs(commit = true) {
		const cfg = loraRollRangeCfg();
		const num = (el, dflt) => {
			const v = parseFloat(el?.value);
			return Number.isFinite(v) ? v : dflt;
		};
		const clamp2 = (v) => Math.round(Math.max(0, Math.min(2, v)) * 100) / 100;
		let lo = clamp2(num(this.rollMin, cfg.min));
		let hi = clamp2(num(this.rollMax, cfg.max));
		if (lo > hi) { const t = lo; lo = hi; hi = t; }
		if (this.rollMin && this.rollMin.value !== String(lo)) this.rollMin.value = String(lo);
		if (this.rollMax && this.rollMax.value !== String(hi)) this.rollMax.value = String(hi);
		if (commit) {
			Config.set("loraRollMin", String(lo));
			Config.set("loraRollMax", String(hi));
		}
		return { min: lo, max: hi };
	}

	refreshRollInfo() {
		const { node, slots } = this.getTargetState();
		const activeAll = node ? slots.filter((sl) => loraSlotActive(sl)) : [];
		const lockSet = new Set(loraRollLockList());
		const lockedN = activeAll.filter((sl) => lockSet.has(normLoraPath(loraSlotValue(sl)))).length;
		if (this._rollInfoEl) {
			const n = activeAll.length;
			const txt = !node ? "未找到可用的 LoRA 节点"
				: n ? `当前节点已激活 ${n} 个 LoRA${lockedN ? ` · 已锁定 ${lockedN} 个` : ""} · 范围 0–2`
				: "当前节点没有已激活的 LoRA";
			if (this._rollInfoEl.textContent !== txt) this._rollInfoEl.textContent = txt;
		}
		if (!this._rollLocksBox || !this._rollLocksEl) return;
		const sig = `${node ? node.id : "none"}:` + activeAll.map((sl) => {
			const k = normLoraPath(loraSlotValue(sl));
			return `${sl.index}=${k}:${lockSet.has(k) ? 1 : 0}`;
		}).join("|");
		if (sig === this._rollSig) return;
		this._rollSig = sig;
		this._rollLocksEl.replaceChildren();
		this._rollLocksBox.style.display = activeAll.length ? "" : "none";
		for (const slot of activeAll) {
			const file = String(loraSlotValue(slot) || "");
			const key = normLoraPath(file);
			const locked = lockSet.has(key);
			const base = file.replace(/\\/g, "/").split("/").pop() || file;
			const label = base.replace(/\.[a-z0-9]+$/i, "") || base;
			const rowEl = $el("button.dbtags-ac-loradock-rollslot", {
				type: "button",
				title: `${file}\n点击${locked ? "解锁" : "锁定"}：锁定的槽位在抽卡时保持当前权重不变`,
			});
			if (locked) rowEl.classList.add("is-locked");
			rowEl.setAttribute("aria-pressed", locked ? "true" : "false");
			rowEl.append(
				$el("span.dbtags-ac-loradock-rollslot-box", { textContent: locked ? "✓" : "" }),
				$el("span.dbtags-ac-loradock-rollslot-no", { textContent: `槽${slot.index}` }),
				$el("span.dbtags-ac-loradock-rollslot-name", { textContent: label }),
			);
			rowEl.onclick = (e) => {
				e.preventDefault();
				e.stopPropagation();
				this.toggleRollLock(key);
			};
			this._rollLocksEl.append(rowEl);
		}
		if (this._rollPanel) {
			const l = parseFloat(this._rollPanel.style.left);
			const t = parseFloat(this._rollPanel.style.top);
			if (Number.isFinite(l) && Number.isFinite(t)) this.placeRollPanel(this._rollPanel, l, t);
		}
	}

	toggleRollLock(key) {
		const k = normLoraPath(key);
		if (!k) return;
		const list = loraRollLockList();
		const i = list.indexOf(k);
		if (i >= 0) list.splice(i, 1);
		else list.push(k);
		loraRollLockSave(list);
		this._rollSig = null;
		this.refreshRollInfo();
	}

	toggleRollPanel(anchor) {
		if (this._rollPanel && this._rollAnchor === anchor) {
			this.closeRollPanel();
			return;
		}
		this.closeRollPanel();
		this.openRollPanel(anchor);
	}

	openRollPanel(anchor) {
		if (!anchor || !document.body) return;
		this.closeEpochMenu();
		this.hideHoverPreview();
		const range = loraRollRangeCfg();
		const panel = $el("div.dbtags-ac-loradock-rollpanel", {
			role: "dialog", "aria-label": "LoRA 权重抽卡",
		});
		const close = $el("button.dbtags-ac-loradock-rollclose", {
			type: "button", textContent: "×", title: "关闭抽卡面板",
		});
		close.onclick = (e) => { e.stopPropagation(); this.closeRollPanel(); };
		const head = $el("div.dbtags-ac-loradock-rollhead", {}, [
			$el("span.dbtags-ac-loradock-rolltitle", { textContent: "LoRA 权重抽卡" }),
			close,
		]);
		this.rollMin = $el("input", {
			type: "number", min: "0", max: "2", step: "0.01",
			title: "抽卡权重最低值（0–2，两位小数）",
		});
		this.rollMax = $el("input", {
			type: "number", min: "0", max: "2", step: "0.01",
			title: "抽卡权重最高值（0–2，两位小数）",
		});
		this.rollMin.value = String(range.min);
		this.rollMax.value = String(range.max);
		this.rollMin.onchange = () => { this.rollRangeFromInputs(true); this.hideHoverPreview(); };
		this.rollMax.onchange = () => { this.rollRangeFromInputs(true); this.hideHoverPreview(); };
		const onKey = (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				e.stopPropagation();
				this.rollWeights();
			} else if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				this.closeRollPanel();
			}
		};
		this.rollMin.onkeydown = onKey;
		this.rollMax.onkeydown = onKey;
		const field = (label, input) => $el("label.dbtags-ac-loradock-rollfield", {}, [
			$el("span", { textContent: label }), input,
		]);
		const row = $el("div.dbtags-ac-loradock-rollrow", {}, [
			field("最低", this.rollMin), field("最高", this.rollMax),
		]);
		this._rollInfoEl = $el("div.dbtags-ac-loradock-rollhint");
		this._rollLocksEl = $el("div.dbtags-ac-loradock-rollslist");
		this._rollLocksBox = $el("div.dbtags-ac-loradock-rolllocks", {}, [
			$el("div.dbtags-ac-loradock-rolllocks-head", { textContent: "锁定槽位（不参与抽卡，点击切换）" }),
			this._rollLocksEl,
		]);
		this._rollLocksBox.style.display = "none";
		this._rollSig = null;
		const go = $el("button.dbtags-ac-loradock-rollgo", {
			type: "button", textContent: "随机抽卡",
			title: "按最低–最高范围，为当前目标节点未锁定的已激活 LoRA 随机设置权重（仅模型强度）",
		});
		go.onclick = (e) => { e.stopPropagation(); this.rollWeights(); };
		this.rollGoBtn = go;
		const rollResize = $el("div.dbtags-ac-loradock-resize", { title: "拖动调整窗口大小" });
		this._rollResize = rollResize;
		panel.append(head, row, this._rollInfoEl, this._rollLocksBox, go, rollResize);
		document.body.append(panel);
		const savedRW = parseFloat(Config.get("loraRollWin.w", ""));
		const savedRH = parseFloat(Config.get("loraRollWin.h", ""));
		if (Number.isFinite(savedRW) && savedRW > 0 && Number.isFinite(savedRH) && savedRH > 0) {
			this.applyRollWinSize(panel, savedRW, savedRH);
		}
		this.refreshRollInfo();
		const r = anchor.getBoundingClientRect();
		const pw = panel.offsetWidth || 240;
		const ph = panel.offsetHeight || 150;
		let left = Math.min(r.right - pw, window.innerWidth - pw - 6);
		if (left < 6) left = 6;
		let top = r.bottom + 6;
		if (top + ph > window.innerHeight - 6) top = Math.max(6, r.top - ph - 6);
		panel.style.left = Math.round(left) + "px";
		panel.style.top = Math.round(top) + "px";
		this._rollPanel = panel;
		this._rollAnchor = anchor;
		this._wireRollDrag(panel);
		this._wireRollResize(panel, rollResize);
		this.setRollBtnActive(true);
	}

	_wireRollDrag(panel) {
		const head = panel ? panel.querySelector(".dbtags-ac-loradock-rollhead") : null;
		if (!head) return;
		head.addEventListener("pointerdown", (e) => {
			if (e.button != null && e.button !== 0) return;
			if (e.target?.closest?.("button, input, select, a, textarea")) return;
			e.preventDefault();
			e.stopPropagation();
			const r = panel.getBoundingClientRect();
			const ox = r.left, oy = r.top;
			const sx = e.clientX, sy = e.clientY;
			let moved = false;
			const prevSel = document.body.style.userSelect;
			document.body.style.userSelect = "none";
			panel.classList.add("is-dragging");
			const onMove = (ev) => {
				const dx = ev.clientX - sx, dy = ev.clientY - sy;
				if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
				if (!moved) return;
				this.placeRollPanel(panel, ox + dx, oy + dy);
			};
			const onUp = () => {
				window.removeEventListener("pointermove", onMove, true);
				window.removeEventListener("pointerup", onUp, true);
				window.removeEventListener("pointercancel", onUp, true);
				document.body.style.userSelect = prevSel;
				panel.classList.remove("is-dragging");
			};
			window.addEventListener("pointermove", onMove, true);
			window.addEventListener("pointerup", onUp, true);
			window.addEventListener("pointercancel", onUp, true);
		});
	}

	placeRollPanel(panel, x, y) {
		if (!panel) return;
		const w = panel.offsetWidth || 242;
		const h = panel.offsetHeight || 200;
		const maxX = Math.max(4, window.innerWidth - w - 4);
		const maxY = Math.max(4, window.innerHeight - h - 4);
		panel.style.left = Math.round(Math.max(4, Math.min(maxX, x))) + "px";
		panel.style.top = Math.round(Math.max(4, Math.min(maxY, y))) + "px";
	}

	closeRollPanel() {
		if (this._rollPanel) {
			try { this._rollPanel.remove(); } catch (e) { void 0; }
			this._rollPanel = null;
		}
		this._rollAnchor = null;
		this._rollInfoEl = null;
		this._rollLocksEl = null;
		this._rollLocksBox = null;
		this._rollSig = null;
		this._rollResize = null;
		this.rollMin = null;
		this.rollMax = null;
		this.rollGoBtn = null;
		this.setRollBtnActive(false);
	}

	/* v0.6.1: resize helpers for the roll popover and preset window (both persist size) */
	applyRollWinSize(panel, w, h) {
		if (!panel) return null;
		const maxW = Math.max(220, window.innerWidth - 12);
		const maxH = Math.max(180, window.innerHeight - 12);
		const nw = Math.round(Math.max(220, Math.min(maxW, Number(w) || 242)));
		const nh = Math.round(Math.max(180, Math.min(maxH, Number(h) || 200)));
		panel.style.width = nw + "px";
		panel.style.height = nh + "px";
		panel.classList.add("is-sized");
		return { w: nw, h: nh };
	}

	_wireRollResize(panel, handle) {
		if (!panel || !handle) return;
		handle.addEventListener("pointerdown", (e) => {
			if (e.button != null && e.button !== 0) return;
			e.preventDefault();
			e.stopPropagation();
			const r = panel.getBoundingClientRect();
			const sx = e.clientX, sy = e.clientY;
			const startW = r.width, startH = r.height;
			const left = parseFloat(panel.style.left) || r.left;
			const top = parseFloat(panel.style.top) || r.top;
			const prevSel = document.body.style.userSelect;
			document.body.style.userSelect = "none";
			panel.classList.add("is-resizing");
			const onMove = (ev) => {
				this.applyRollWinSize(panel, startW + (ev.clientX - sx), startH + (ev.clientY - sy));
				this.placeRollPanel(panel, left, top);
			};
			const onUp = () => {
				window.removeEventListener("pointermove", onMove, true);
				window.removeEventListener("pointerup", onUp, true);
				window.removeEventListener("pointercancel", onUp, true);
				document.body.style.userSelect = prevSel;
				panel.classList.remove("is-resizing");
				const rr = panel.getBoundingClientRect();
				const sz = this.applyRollWinSize(panel, rr.width, rr.height);
				this.placeRollPanel(panel, left, top);
				if (sz) {
					Config.set("loraRollWin.w", String(sz.w));
					Config.set("loraRollWin.h", String(sz.h));
				}
			};
			window.addEventListener("pointermove", onMove, true);
			window.addEventListener("pointerup", onUp, true);
			window.addEventListener("pointercancel", onUp, true);
		});
	}

	rollWeights() {
		this.closeEpochMenu();
		this.hideHoverPreview();
		const { node, slots } = this.getTargetState();
		if (!node) {
			showLoraToast("未找到可用的 LoRA 节点");
			this.refreshRollInfo();
			return;
		}
		const allActive = slots.filter((sl) => loraSlotActive(sl));
		if (!allActive.length) {
			showLoraToast("当前没有已激活的 LoRA，无法抽卡");
			this.refreshRollInfo();
			return;
		}
		const lockSet = new Set(loraRollLockList());
		const active = allActive.filter((sl) => !lockSet.has(normLoraPath(loraSlotValue(sl))));
		const lockedN = allActive.length - active.length;
		if (!active.length) {
			showLoraToast(`已激活的 ${lockedN} 个 LoRA 都已锁定，无法抽卡`);
			this.refreshRollInfo();
			return;
		}
		const range = this.rollRangeFromInputs(true);
		let done = 0;
		for (const slot of active) {
			const next = loraRandomStrength(range.min, range.max);
			try {
				for (const w of loraSlotModelStrengthWidgets(slot)) {
					writeLoraWidget(w, clampLoraStrengthForWidget(w, next, next), node);
				}
			} catch (e) { continue; }
			done++;
			const key = normLoraPath(loraSlotValue(slot));
			touchLoraEntry(node, key);
			const item = this.items.find((x) => loraSlotItemFiles(x).has(key));
			if (item) loraStrengthRemember(item, loraSlotStrength(slot));
		}
		if (!done) {
			showLoraToast("抽卡失败：没有可写入的权重控件");
			return;
		}
		markLoraNodeDirty(node);
		if (this.activeSlot == null || !allActive.some((sl) => sl.index === this.activeSlot)) {
			this.activeSlot = active[0].index;
		}
		const aslot = allActive.find((sl) => sl.index === this.activeSlot) || active[0];
		const activeVal = loraSlotStrength(aslot);
		if (this.strength && document.activeElement !== this.strength) this.strength.value = String(activeVal);
		Config.set("loraStrength", String(activeVal));
		this.refreshSlotBadges();
		this.refreshRollInfo();
		showLoraToast(`已随机 ${done} 个 LoRA 权重（${range.min.toFixed(2)}–${range.max.toFixed(2)}）${lockedN ? ` · 跳过 ${lockedN} 个锁定` : ""}`);
	}

	/* ---- v0.6.1 LoRA presets window: save named active-slot set + preview image ---- */
	setPresetBtnActive(on) {
		if (!this.presetBtn) return;
		this.presetBtn.classList.toggle("is-active", !!on);
		this.presetBtn.setAttribute("aria-expanded", on ? "true" : "false");
	}

	presetCurrentLora() {
		const ok = (it) => (it && it.preview && loraPreviewUrl(it)) ? it : null;
		let hit = ok(this.hover) || ok(this._lastImageLora) || ok(this.currentTargetLora());
		if (hit) return hit;
		for (const it of this.activeItems()) {
			hit = ok(it);
			if (hit) return hit;
		}
		return null;
	}

	presetPreviewUrl(pv) {
		if (!pv) return "";
		if (pv.kind === "data") {
			return (typeof pv.data === "string" && pv.data.startsWith("data:image/")) ? pv.data : "";
		}
		if (pv.kind === "lora" && pv.file) {
			const f = normLoraPath(pv.file);
			const it = this.items.find((x) => x && x.file === pv.file)
				|| this.items.find((x) => x && loraSlotItemFiles(x).has(f));
			return it ? loraPreviewUrl(it) : "";
		}
		return "";
	}

	refreshPresetCurrentImage() {
		// fallback label only: "当前图片" normally comes from ComfyUI's temp dir
		if (!this._presetCurNameEl || this._presetTempPending || this._presetTempInfo) return;
		const cur = this.presetCurrentLora();
		const nm = cur ? (cur.name || cur.file || "未命名") : "无";
		if (this._presetCurNameEl.textContent !== nm) this._presetCurNameEl.textContent = nm;
		this._presetCurNameEl.title = cur ? (cur.file || cur.name || "") : "";
	}

	async fetchTempLatest() {
		try {
			const r = await fetch("/dbtags/temp/latest", { cache: "no-store" });
			if (!r.ok) return null;
			const j = await r.json().catch(() => null);
			if (!j || !j.ok || !j.name || !j.url) return null;
			return j;
		} catch (e) {
			return null;
		}
	}

	_presetEncodeImage(img, maxSide, quality) {
		const iw = img.naturalWidth || img.width || 1;
		const ih = img.naturalHeight || img.height || 1;
		const scale = Math.min(1, maxSide / Math.max(iw, ih));
		const w = Math.max(1, Math.round(iw * scale));
		const h = Math.max(1, Math.round(ih * scale));
		const cv = document.createElement("canvas");
		cv.width = w;
		cv.height = h;
		const ctx = cv.getContext("2d");
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(0, 0, w, h);
		ctx.drawImage(img, 0, 0, w, h);
		return cv.toDataURL("image/jpeg", quality);
	}

	presetThumbFromImage(img) {
		return this._presetEncodeImage(img, 360, 0.82);
	}

	/* v0.6.1: local uploads keep a larger in-memory copy so the hover big
	   preview stays sharp instead of upscaling the 360px thumbnail. */
	presetBigFromImage(img) {
		try { return this._presetEncodeImage(img, 1100, 0.85); } catch (e) { return ""; }
	}

	/* URL used by the hover big preview: prefer the original full-res source
	   (ComfyUI temp image / loRA preview / uploaded hi-res copy); the stored
	   thumbnail is only the fallback. */
	presetHoverUrl(pv) {
		if (!pv) return "";
		if (pv.kind === "data" && pv.tempName) {
			let u = "/dbtags/temp/image?name=" + encodeURIComponent(pv.tempName);
			if (pv.tempMtime) u += "&v=" + encodeURIComponent(pv.tempMtime);
			return u;
		}
		if (pv.kind === "data" && typeof pv.big === "string" && pv.big.startsWith("data:image/")) {
			return pv.big;
		}
		return this.presetPreviewUrl(pv);
	}

	loadUrlThumb(url) {
		return new Promise((resolve) => {
			try {
				const img = new Image();
				img.onload = () => {
					try { resolve(this.presetThumbFromImage(img)); } catch (e) { resolve(null); }
				};
				img.onerror = () => resolve(null);
				img.src = url;
			} catch (e) { resolve(null); }
		});
	}

	/* "当前图片" = newest image in ComfyUI's temp dir (first file in the folder);
	   falls back to the current LoRA preview when the temp route has nothing. */
	async syncPresetTempInfo(opts = {}) {
		const win = this._presetWin;
		if (!win) return null;
		const seq = (this._presetSeq = (this._presetSeq || 0) + 1);
		const info = await this.fetchTempLatest();
		if (this._presetWin !== win || seq !== this._presetSeq) return null;
		this._presetTempPending = false;
		this._presetTempInfo = info;
		const curLora = this.presetCurrentLora();
		if (this._presetCurNameEl) {
			if (info) {
				const nm = info.name || "";
				if (this._presetCurNameEl.textContent !== nm) this._presetCurNameEl.textContent = nm;
				this._presetCurNameEl.title = nm;
			} else {
				const nm = curLora ? (curLora.name || curLora.file || "未命名") : "无";
				this._presetCurNameEl.textContent = nm;
				this._presetCurNameEl.title = curLora ? (curLora.file || curLora.name || "") : "";
			}
		}
		const auto = !!opts.autoDraft && !this._presetDraftTouched;
		const explicit = !!opts.explicit;
		if (!auto && !explicit) return info;
		let draft = null;
		if (info) {
			const data = await this.loadUrlThumb(info.url);
			if (this._presetWin !== win || seq !== this._presetSeq) return null;
			if (data) {
				draft = { kind: "data", data, tempName: info.name };
				if (info.mtime_ns != null) draft.tempMtime = String(info.mtime_ns);
			}
		}
		if (!draft && curLora) draft = { kind: "lora", file: curLora.file };
		if (!draft) {
			if (explicit) showLoraToast("当前没有可用的图片");
			return info;
		}
		if (!explicit && this._presetDraftTouched) return info;
		this._presetDraftPreview = draft;
		if (explicit) this._presetDraftTouched = true;
		this.updatePresetDraftUI();
		if (explicit) {
			const label = info ? info.name : (curLora.name || curLora.file || "LoRA 预览");
			showLoraToast(`已设为预览图：${label}`);
		}
		return info;
	}

	updatePresetDraftUI() {
		if (!this._presetDraftThumb || !this._presetDraftImg || !this._presetDraftPh) return;
		if (this._presetHoverAnchor === this._presetDraftThumb) this.hidePresetHoverPreview();
		const url = this.presetPreviewUrl(this._presetDraftPreview);
		if (url) {
			this._presetDraftImg.onerror = () => {
				if (!this._presetDraftImg || !this._presetDraftPh) return;
				this._presetDraftImg.style.display = "none";
				this._presetDraftPh.style.display = "";
				this._presetDraftPh.textContent = "?";
			};
			this._presetDraftImg.src = url;
			this._presetDraftImg.style.display = "";
			this._presetDraftPh.style.display = "none";
		} else {
			this._presetDraftImg.onerror = null;
			this._presetDraftImg.removeAttribute("src");
			this._presetDraftImg.style.display = "none";
			this._presetDraftPh.style.display = "";
			this._presetDraftPh.textContent = "无";
		}
	}

	readPresetImageFile(file) {
		const fail = () => showLoraToast("图片读取失败");
		if (!file || !/^image\//i.test(file.type || "")) {
			showLoraToast("请选择图片文件");
			return;
		}
		try {
			const reader = new FileReader();
			reader.onload = () => {
				const img = new Image();
				img.onload = () => {
					try {
						const data = this.presetThumbFromImage(img);
						const big = this.presetBigFromImage(img);
						if (!this._presetWin || !this._presetDraftThumb) return;
						this._presetDraftPreview = big ? { kind: "data", data, big } : { kind: "data", data };
						this._presetDraftTouched = true;
						this.updatePresetDraftUI();
						showLoraToast("已选择本地图片作为预览图");
					} catch (e) { fail(); }
				};
				img.onerror = fail;
				img.src = String(reader.result || "");
			};
			reader.onerror = fail;
			reader.readAsDataURL(file);
		} catch (e) { fail(); }
	}

	renderPresetList() {
		if (!this._presetListEl) return;
		this.hidePresetHoverPreview();
		const list = loraPresetList();
		if (this._presetCountEl) this._presetCountEl.textContent = list.length ? `${list.length} 个` : "";
		this._presetListEl.replaceChildren();
		if (!list.length) {
			this._presetListEl.append($el("div.dbtags-ac-lorapreset-empty", {
				textContent: "还没有预设：输入名称后点「保存当前」；点「设为当前图片」可把当前图片设为预览图",
			}));
			return;
		}
		const sorted = list.slice().sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
		for (const ps of sorted) {
			const card = $el("div.dbtags-ac-lorapreset-card");
			card.dataset.presetId = ps.id;
			const url = this.presetPreviewUrl(ps.preview);
			const thumb = $el("div.dbtags-ac-lorapreset-thumb");
			const initial = (ps.name || "?").slice(0, 1).toUpperCase();
			if (url) {
				const img = $el("img", { alt: "" });
				img.onerror = () => thumb.replaceChildren($el("span.dbtags-ac-lorapreset-ph", { textContent: initial }));
				img.src = url;
				thumb.append(img);
			} else {
				thumb.append($el("span.dbtags-ac-lorapreset-ph", { textContent: initial }));
			}
			thumb.onmouseenter = () => {
				const big = this.presetHoverUrl(ps.preview);
				if (big) this.showPresetHoverPreview(big, ps.name || "预设", thumb, url);
			};
			thumb.onmouseleave = () => this.hidePresetHoverPreview();
			const items = ps.items || [];
			const strengths = items.slice(0, 5).map((x) => Number(x.strength).toFixed(2)).join(" / ")
				+ (items.length > 5 ? " …" : "");
			const names = items.slice(0, 4).map((x) => String(x.file || "").replace(/\\/g, "/").split("/").pop().replace(/\.[a-z0-9]+$/i, "")).join(" + ")
				+ (items.length > 4 ? " …" : "");
			const info = $el("div.dbtags-ac-lorapreset-info", {}, [
				$el("div.dbtags-ac-lorapreset-name", { textContent: ps.name, title: ps.name }),
				$el("div.dbtags-ac-lorapreset-meta", { textContent: `${items.length} 个 LoRA · ${strengths}` }),
				$el("div.dbtags-ac-lorapreset-meta", { textContent: names, title: items.map((x) => x.file).join("\n") }),
			]);
			const bApply = $el("button.dbtags-ac-lorapreset-act.is-primary", {
				type: "button", textContent: "套用",
				title: "套用该预设到当前 LoRA 节点（槽位与模型强度；触发词写入绑定提示词框，并移除被替换的旧触发词）",
			});
			bApply.onclick = (e) => { e.stopPropagation(); this.applyPreset(ps); };
			const bPrev = $el("button.dbtags-ac-lorapreset-act", {
				type: "button", textContent: "设预览", title: "把当前图片设为该预设的预览图",
			});
			bPrev.onclick = (e) => { e.stopPropagation(); void this.setPresetPreviewById(ps.id); };
			const bDel = $el("button.dbtags-ac-lorapreset-act.is-danger", {
				type: "button", textContent: "删", title: "删除该预设",
			});
			bDel.onclick = (e) => { e.stopPropagation(); this.deletePreset(ps.id); };
			const acts = $el("div.dbtags-ac-lorapreset-acts", {}, [bApply, bPrev, bDel]);
			card.append(thumb, info, acts);
			this._presetListEl.append(card);
		}
	}

	savePresetFromForm() {
		if (!this._presetWin) return;
		const nameInp = this._presetNameInput;
		const name = String(nameInp?.value || "").trim().replace(/\s+/g, " ").slice(0, 60);
		if (!name) {
			showLoraToast("请输入预设名称");
			try { nameInp?.focus(); } catch (e) { void 0; }
			return;
		}
		const { node } = this.getTargetState();
		if (!node) {
			showLoraToast("未找到可用的 LoRA 节点");
			return;
		}
		const entries = loraActiveEntries(node);
		if (!entries.length) {
			showLoraToast("当前节点没有已激活的 LoRA，无法保存预设");
			return;
		}
		const items = entries.slice(0, 16).map((en) => ({
			file: en.nameValue,
			strength: Math.round(Math.max(0, Math.min(2, Number(en.strength) || 0)) * 100) / 100,
		}));
		const list = loraPresetList();
		const idx = list.findIndex((p) => p.name === name);
		if (idx >= 0) {
			let ok = false;
			try { ok = confirm(`已存在同名预设「${name}」，覆盖更新？`); } catch (e) { ok = false; }
			if (!ok) return;
		}
		let preview = null;
		const dp = this._presetDraftPreview;
		if (dp && dp.kind === "lora" && dp.file) preview = { kind: "lora", file: String(dp.file) };
		else if (dp && dp.kind === "data" && typeof dp.data === "string" && dp.data.startsWith("data:image/")) {
			preview = { kind: "data", data: dp.data };
			if (typeof dp.big === "string" && dp.big.startsWith("data:image/")) preview.big = dp.big;
			if (dp.tempName) {
				preview.tempName = dp.tempName;
				if (dp.tempMtime != null) preview.tempMtime = String(dp.tempMtime);
			}
		}
		const now = Date.now();
		if (idx >= 0) {
			list[idx] = { ...list[idx], name, items, preview, updatedAt: now };
		} else {
			list.unshift({
				id: "p" + now.toString(36) + Math.random().toString(36).slice(2, 7),
				name, items, preview, createdAt: now, updatedAt: now,
			});
		}
		let saved = loraPresetSave(list);
		if (!saved && preview && preview.big) {
			// quota guard: keep the small thumbnail, drop the in-storage hi-res copy
			const slim = { kind: "data", data: preview.data };
			if (idx >= 0) list[idx] = { ...list[idx], preview: slim };
			else list[0] = { ...list[0], preview: slim };
			saved = loraPresetSave(list);
		}
		if (!saved) {
			showLoraToast("保存失败：本地存储空间不足");
			return;
		}
		if (nameInp) nameInp.value = "";
		showLoraToast(idx >= 0 ? `已更新预设「${name}」（${items.length} 个 LoRA）` : `已保存预设「${name}」（${items.length} 个 LoRA）`);
		this.renderPresetList();
	}

	syncPresetPromptTriggers(oldItems, newEntries) {
		const trigOf = (item) => String((item && (item.trigger || item.name)) || "").trim();
		const newItems = [];
		for (const en of (newEntries || [])) {
			const item = this.items.find((x) => loraSlotItemFiles(x).has(en.key));
			if (item) newItems.push(item);
		}
		const newList = [];
		const seen = new Set();
		for (const it of newItems) {
			const t = trigOf(it);
			const k = t.toLowerCase();
			if (!t || seen.has(k)) continue;
			seen.add(k);
			newList.push(t);
		}
		let removed = 0;
		const newSet = new Set(newList.map((t) => t.toLowerCase()));
		const oldSeen = new Set();
		for (const it of (oldItems || [])) {
			const t = trigOf(it);
			const k = t.toLowerCase();
			if (!t || newSet.has(k) || oldSeen.has(k)) continue;
			oldSeen.add(k);
			try { if (removeTriggerFromPrompt(t).removed) removed++; } catch (e) { void 0; }
		}
		if (!newList.length) return { mode: "none", inserted: 0, exists: 0, removed, copied: 0 };
		const posStart = Config.get("loraPromptPos", "end") === "start";
		const seq = posStart ? newList.slice().reverse() : newList;
		const b = resolveBoundPrompt();
		if (b) {
			let inserted = 0, exists = 0;
			for (const t of seq) {
				const r = insertTriggerIntoBound(t);
				if (r === "bound") inserted++;
				else if (r === "exists") exists++;
			}
			if (inserted || exists) return { mode: "bound", inserted, exists, removed, copied: 0 };
		}
		const ac = (_lastPromptAC && _lastPromptAC.el && _lastPromptAC.el.isConnected) ? _lastPromptAC
			: (_activeAC && _activeAC.el && _activeAC.el.isConnected ? _activeAC : null);
		if (ac) {
			let inserted = 0;
			for (const t of seq) {
				try {
					const r = insertTextOrCopy(t);
					if (r === "inserted" || r === "bound") inserted++;
				} catch (e) { continue; }
			}
			if (inserted) return { mode: "inserted", inserted, exists: 0, removed, copied: 0 };
		}
		try { copyText(newList.join(", ")); } catch (e) { /* ignore */ }
		return { mode: "copied", inserted: 0, exists: 0, removed, copied: newList.length };
	}

	async setPresetPreviewById(id) {
		const win = this._presetWin;
		if (!win) return;
		const info = await this.fetchTempLatest();
		if (this._presetWin !== win) return;
		let pv = null;
		if (info) {
			const data = await this.loadUrlThumb(info.url);
			if (this._presetWin !== win) return;
			if (data) {
				pv = { kind: "data", data, tempName: info.name };
				if (info.mtime_ns != null) pv.tempMtime = String(info.mtime_ns);
			}
		}
		if (!pv) {
			const cur = this.presetCurrentLora();
			if (cur) pv = { kind: "lora", file: cur.file };
			else if (this._presetDraftPreview) pv = { ...this._presetDraftPreview };
		}
		if (!pv) {
			showLoraToast("当前没有可用的图片");
			return;
		}
		const list = loraPresetList();
		const i = list.findIndex((p) => p.id === id);
		if (i < 0) return;
		list[i] = { ...list[i], preview: pv, updatedAt: Date.now() };
		let saved = loraPresetSave(list);
		if (!saved && pv.big) {
			list[i] = { ...list[i], preview: { kind: "data", data: pv.data } };
			saved = loraPresetSave(list);
		}
		if (!saved) {
			showLoraToast("保存失败：本地存储空间不足");
			return;
		}
		if (info) {
			this._presetTempInfo = info;
			if (this._presetCurNameEl) {
				this._presetCurNameEl.textContent = info.name;
				this._presetCurNameEl.title = info.name;
			}
		}
		this.renderPresetList();
		showLoraToast(`已将当前图片设为预设「${list[i].name}」的预览图`);
	}

	deletePreset(id) {
		const list = loraPresetList();
		const i = list.findIndex((p) => p.id === id);
		if (i < 0) return;
		let ok = false;
		try { ok = confirm(`删除预设「${list[i].name}」？`); } catch (e) { ok = false; }
		if (!ok) return;
		const name = list[i].name;
		list.splice(i, 1);
		if (!loraPresetSave(list)) {
			showLoraToast("删除失败：本地存储不可用");
			return;
		}
		this.renderPresetList();
		showLoraToast(`已删除预设「${name}」`);
	}

	applyPreset(preset) {
		if (!preset) return;
		this.closeEpochMenu();
		this.hideHoverPreview();
		const { t, node } = this.getTargetState();
		if (!node) {
			showLoraToast(t.reason === "multiple" ? "画布有多个 LoRA 节点，请先选中目标节点" : "未找到可用的 LoRA 节点");
			return;
		}
		const all = loraNodeAllSlots(node);
		if (!all.length) {
			showLoraToast("该节点不是可写入的 LoRA 节点");
			return;
		}
		const isMulti = !!loraNodeSlotCountWidget(node);
		const nativeSingle = !isMulti && all.length === 1;
		if (!isMulti && !nativeSingle) {
			showLoraToast("该 LoRA 节点缺少多槽控件（旧版/异常），请删除后重新添加");
			return;
		}
		const optWidget = all[0].nameWidget;
		const wanted = [];
		let missing = 0;
		for (const it of (preset.items || [])) {
			const opt = findLoraOptionValue(optWidget, it.file);
			if (!opt) { missing++; continue; }
			const s = Number(it.strength);
			wanted.push({
				nameValue: opt,
				key: normLoraPath(opt),
				strength: Math.round(Math.max(0, Math.min(2, Number.isFinite(s) ? s : 0.8)) * 100) / 100,
			});
		}
		if (!wanted.length) {
			showLoraToast("预设中的 LoRA 当前都不可用");
			return;
		}
		let entries = wanted;
		let ignored = 0;
		let noteSingle = false;
		if (nativeSingle && entries.length > 1) {
			ignored = entries.length - 1;
			entries = entries.slice(0, 1);
			noteSingle = true;
		} else if (entries.length > all.length) {
			ignored = entries.length - all.length;
			entries = entries.slice(0, all.length);
		}
		const oldItems = [];
		for (const en of loraActiveEntries(node)) {
			const oldItem = this.items.find((x) => loraSlotItemFiles(x).has(en.key));
			if (oldItem) oldItems.push(oldItem);
		}
		let trigSync = null;
		try {
			writeLoraSlots(node, entries);
			for (const en of entries) {
				touchLoraEntry(node, en.key);
				const item = this.items.find((x) => loraSlotItemFiles(x).has(en.key));
				if (item) loraStrengthRemember(item, en.strength);
			}
			trigSync = this.syncPresetPromptTriggers(oldItems, entries);
		} catch (e) {
			showLoraToast("套用预设失败");
			return;
		}
		this.activeSlot = 1;
		this.syncTarget();
		this.renderList();
		const notes = [];
		if (missing) notes.push(`跳过 ${missing} 个不可用 LoRA`);
		if (noteSingle) notes.push(`原生单槽仅套用第一个（忽略 ${ignored} 个）`);
		else if (ignored) notes.push(`仅套用前 ${entries.length} 个（忽略 ${ignored} 个）`);
		let trigMsg = "";
		if (trigSync) {
			if (trigSync.mode === "bound" || trigSync.mode === "inserted") {
				if (trigSync.inserted) {
					trigMsg = trigSync.mode === "bound"
						? ` · 已写入触发词${trigSync.inserted > 1 ? ` ${trigSync.inserted} 个` : ""}`
						: " · 已插入触发词";
				} else if (trigSync.exists) {
					trigMsg = trigSync.mode === "bound" ? " · 触发词已在绑定框" : " · 触发词已存在";
				}
			} else if (trigSync.mode === "copied") {
				trigMsg = " · 已复制触发词";
			}
			if (trigSync.removed) trigMsg += ` · 已移除旧触发词 ${trigSync.removed} 个`;
		}
		showLoraToast(`已套用预设「${preset.name}」→ ${loraNodeLabel(node)}（${entries.length} 个 LoRA）${notes.length ? " · " + notes.join("，") : ""}${trigMsg}`);
	}

	togglePresetWin(anchor) {
		if (this._presetWin) {
			this.closePresetWin();
			return;
		}
		this.openPresetWin(anchor);
	}

	openPresetWin(anchor) {
		if (!anchor || !document.body) return;
		this.closeEpochMenu();
		this.hideHoverPreview();
		this._presetDraftPreview = null;
		this._presetDraftTouched = false;
		this._presetTempInfo = null;
		this._presetTempPending = true;
		this._presetSeq = (this._presetSeq || 0) + 1;
		const win = $el("div.dbtags-ac-lorapreset", { role: "dialog", "aria-label": "LoRA 预设" });
		const head = $el("div.dbtags-ac-lorapreset-head");
		const title = $el("span.dbtags-ac-lorapreset-title", { textContent: "LoRA 预设" });
		this._presetCountEl = $el("span.dbtags-ac-lorapreset-count");
		const close = $el("button.dbtags-ac-lorapreset-close", { type: "button", textContent: "×", title: "关闭预设窗口" });
		close.onclick = (e) => { e.stopPropagation(); this.closePresetWin(); };
		head.append(title, this._presetCountEl, close);

		this._presetNameInput = $el("input.dbtags-ac-lorapreset-name", {
			type: "text", placeholder: "预设名称（如：角色+画风）", title: "预设名称（最长 60 字）",
		});
		this._presetNameInput.setAttribute("maxlength", "60");
		this._presetNameInput.onkeydown = (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				e.stopPropagation();
				this.savePresetFromForm();
			}
		};
		const saveBtn = $el("button.dbtags-ac-lorapreset-save", {
			type: "button", textContent: "保存当前",
			title: "把当前节点已激活的 LoRA（顺序/权重）与预览图保存为预设",
		});
		saveBtn.onclick = (e) => { e.stopPropagation(); this.savePresetFromForm(); };

		this._presetDraftImg = $el("img.dbtags-ac-lorapreset-draftimg", { alt: "" });
		this._presetDraftPh = $el("span.dbtags-ac-lorapreset-ph", { textContent: "无" });
		this._presetDraftThumb = $el("div.dbtags-ac-lorapreset-thumb.dbtags-ac-lorapreset-draft", {}, [
			this._presetDraftImg, this._presetDraftPh,
		]);
		this._presetDraftThumb.onmouseenter = () => {
			const thumb = this.presetPreviewUrl(this._presetDraftPreview);
			const big = this.presetHoverUrl(this._presetDraftPreview);
			if (big) this.showPresetHoverPreview(big, "当前图片", this._presetDraftThumb, thumb);
		};
		this._presetDraftThumb.onmouseleave = () => this.hidePresetHoverPreview();
		this._presetCurNameEl = $el("span.dbtags-ac-lorapreset-curname");
		this._presetCurNameEl.textContent = "读取中…";
		const curLine = $el("div.dbtags-ac-lorapreset-curline", {}, [
			document.createTextNode("当前图片："), this._presetCurNameEl,
		]);
		const setCurBtn = $el("button.dbtags-ac-lorapreset-btn", {
			type: "button", textContent: "设为当前图片",
			title: "把 ComfyUI temp 文件夹里最新的一张图片（第一张）设为预设预览图",
		});
		setCurBtn.onclick = (e) => { e.stopPropagation(); void this.syncPresetTempInfo({ explicit: true }); };
		const pickBtn = $el("button.dbtags-ac-lorapreset-btn", {
			type: "button", textContent: "本地图片…", title: "从本机选择一张图片作为预设预览图（自动缩略）",
		});
		this._presetFileInput = $el("input", { type: "file", accept: "image/*" });
		this._presetFileInput.style.display = "none";
		pickBtn.onclick = (e) => { e.stopPropagation(); this._presetFileInput.click(); };
		this._presetFileInput.onchange = () => {
			const f = this._presetFileInput.files && this._presetFileInput.files[0];
			this._presetFileInput.value = "";
			if (f) this.readPresetImageFile(f);
		};
		const clearBtn = $el("button.dbtags-ac-lorapreset-btn", {
			type: "button", textContent: "清除", title: "清除已选预览图（保存的预设不带预览图）",
		});
		clearBtn.onclick = (e) => {
			e.stopPropagation();
			this._presetDraftPreview = null;
			this._presetDraftTouched = true;
			this.updatePresetDraftUI();
		};

		const form = $el("div.dbtags-ac-lorapreset-form", {}, [
			$el("div.dbtags-ac-lorapreset-namerow", {}, [this._presetNameInput, saveBtn]),
			$el("div.dbtags-ac-lorapreset-prevrow", {}, [
				this._presetDraftThumb,
				$el("div.dbtags-ac-lorapreset-pcol", {}, [
					curLine,
					$el("div.dbtags-ac-lorapreset-btns", {}, [setCurBtn, pickBtn, clearBtn]),
				]),
			]),
			this._presetFileInput,
		]);
		this._presetListHead = $el("div.dbtags-ac-lorapreset-listhead", { textContent: "已保存预设" });
		this._presetListEl = $el("div.dbtags-ac-lorapreset-list");
		this._presetListEl.addEventListener("scroll", () => this.hidePresetHoverPreview(), { passive: true });
		this._presetResize = $el("div.dbtags-ac-loradock-resize", { title: "拖动调整窗口大小" });
		win.append(head, form, this._presetListHead, this._presetListEl, this._presetResize);
		document.body.append(win);
		this._presetWin = win;
		const savedPW = parseFloat(Config.get("loraPresetWin.w", ""));
		const savedPH = parseFloat(Config.get("loraPresetWin.h", ""));
		if (Number.isFinite(savedPW) && savedPW > 0 && Number.isFinite(savedPH) && savedPH > 0) {
			this.applyPresetWinSize(savedPW, savedPH, false);
		}
		this.setPresetBtnActive(true);
		this._wirePresetDrag();
		this._wirePresetResize(this._presetResize);
		this.updatePresetDraftUI();
		this.renderPresetList();
		this.positionPresetWin();
		void this.syncPresetTempInfo({ autoDraft: true });
	}

	applyPresetWinSize(w, h, persist = false) {
		const win = this._presetWin;
		if (!win) return null;
		const maxW = Math.max(300, window.innerWidth - 16);
		const maxH = Math.max(240, window.innerHeight - 16);
		const nw = Math.round(Math.max(300, Math.min(maxW, Number(w) || 388)));
		const hasH = Number.isFinite(Number(h)) && Number(h) > 0;
		const nh = hasH ? Math.round(Math.max(240, Math.min(maxH, Number(h)))) : 0;
		win.style.width = nw + "px";
		if (hasH) win.style.height = nh + "px";
		if (persist) {
			Config.set("loraPresetWin.w", String(nw));
			if (hasH) Config.set("loraPresetWin.h", String(nh));
		}
		return { w: nw, h: hasH ? nh : null };
	}

	_wirePresetResize(handle) {
		const win = this._presetWin;
		if (!win || !handle) return;
		handle.addEventListener("pointerdown", (e) => {
			if (e.button != null && e.button !== 0) return;
			e.preventDefault();
			e.stopPropagation();
			this.hidePresetHoverPreview();
			const r = win.getBoundingClientRect();
			const sx = e.clientX, sy = e.clientY;
			const startW = r.width, startH = r.height;
			const left = parseFloat(win.style.left) || r.left;
			const top = parseFloat(win.style.top) || r.top;
			const prevSel = document.body.style.userSelect;
			document.body.style.userSelect = "none";
			win.classList.add("is-resizing");
			const onMove = (ev) => {
				this.applyPresetWinSize(startW + (ev.clientX - sx), startH + (ev.clientY - sy), false);
				this.placePresetWin(left, top);
			};
			const onUp = () => {
				window.removeEventListener("pointermove", onMove, true);
				window.removeEventListener("pointerup", onUp, true);
				window.removeEventListener("pointercancel", onUp, true);
				document.body.style.userSelect = prevSel;
				win.classList.remove("is-resizing");
				const rr = win.getBoundingClientRect();
				this.applyPresetWinSize(rr.width, rr.height, true);
				this.placePresetWin(left, top);
			};
			window.addEventListener("pointermove", onMove, true);
			window.addEventListener("pointerup", onUp, true);
			window.addEventListener("pointercancel", onUp, true);
		});
	}

	ensurePresetHoverCard() {
		if (this._presetHoverCard) return;
		this._presetHoverImg = $el("img.dbtags-ac-loradock-hoverimg", { alt: "" });
		this._presetHoverName = $el("span.dbtags-ac-loradock-hovername");
		this._presetHoverCard = $el("div.dbtags-ac-loradock-hovercard.dbtags-ac-preset-hovercard", {}, [
			this._presetHoverImg,
			$el("div.dbtags-ac-loradock-hovercap", {}, [this._presetHoverName]),
		]);
		this._presetHoverImg.onload = () => {
			if (this._presetHoverCard && this._presetHoverCard.style.display !== "none") this.positionPresetHoverPreview();
		};
		this._presetHoverImg.onerror = () => {
			if (!this._presetHoverCard || this._presetHoverCard.style.display === "none") return;
			const fb = this._presetHoverFallback;
			if (fb && !this._presetHoverFallbackTried && fb !== this._presetHoverUrl) {
				this._presetHoverFallbackTried = true;
				this._presetHoverUrl = fb;
				this._presetHoverImg.src = fb;
				return;
			}
			this.hidePresetHoverPreview();
		};
		document.body.append(this._presetHoverCard);
	}

	showPresetHoverPreview(url, label, anchor, fallbackUrl) {
		if (!url || !this._presetWin) return;
		this.ensurePresetHoverCard();
		this._presetHoverAnchor = anchor || null;
		this._presetHoverFallback = (fallbackUrl && fallbackUrl !== url) ? fallbackUrl : "";
		this._presetHoverFallbackTried = false;
		if (this._presetHoverUrl !== url) {
			this._presetHoverUrl = url;
			this._presetHoverImg.src = url;
		}
		this._presetHoverName.textContent = label || "预览";
		this._presetHoverName.title = label || "";
		this._presetHoverCard.style.display = "flex";
		this.positionPresetHoverPreview();
	}

	hidePresetHoverPreview() {
		this._presetHoverAnchor = null;
		if (this._presetHoverCard) this._presetHoverCard.style.display = "none";
	}

	positionPresetHoverPreview() {
		const card = this._presetHoverCard;
		const win = this._presetWin;
		if (!card || !win || card.style.display === "none") return;
		const cw = card.offsetWidth || 320;
		const ch = card.offsetHeight || 360;
		const wr = win.getBoundingClientRect();
		const gap = 10;
		let left = wr.left - cw - gap;
		if (left < 8) left = wr.right + gap;
		if (left + cw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - cw - 8);
		if (left < 8) left = 8;
		const anchor = this._presetHoverAnchor && this._presetHoverAnchor.isConnected ? this._presetHoverAnchor : null;
		const ar = anchor ? anchor.getBoundingClientRect() : null;
		let top = ar ? ar.top - 6 : wr.top;
		top = Math.max(8, Math.min(window.innerHeight - ch - 8, top));
		card.style.left = Math.round(left) + "px";
		card.style.top = Math.round(top) + "px";
	}

	_wirePresetDrag() {
		const win = this._presetWin;
		const head = win ? win.querySelector(".dbtags-ac-lorapreset-head") : null;
		if (!win || !head) return;
		head.addEventListener("pointerdown", (e) => {
			if (e.button != null && e.button !== 0) return;
			if (e.target?.closest?.("button, input, select, a, textarea")) return;
			e.preventDefault();
			e.stopPropagation();
			this.hidePresetHoverPreview();
			const sx = e.clientX, sy = e.clientY;
			const r = win.getBoundingClientRect();
			const ox = r.left, oy = r.top;
			let moved = false;
			const prevSel = document.body.style.userSelect;
			document.body.style.userSelect = "none";
			win.classList.add("is-dragging");
			const onMove = (ev) => {
				const dx = ev.clientX - sx, dy = ev.clientY - sy;
				if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
				if (!moved) return;
				this.placePresetWin(ox + dx, oy + dy);
			};
			const onUp = () => {
				window.removeEventListener("pointermove", onMove, true);
				window.removeEventListener("pointerup", onUp, true);
				window.removeEventListener("pointercancel", onUp, true);
				document.body.style.userSelect = prevSel;
				win.classList.remove("is-dragging");
			};
			window.addEventListener("pointermove", onMove, true);
			window.addEventListener("pointerup", onUp, true);
			window.addEventListener("pointercancel", onUp, true);
		});
	}

	placePresetWin(x, y) {
		const win = this._presetWin;
		if (!win) return;
		const w = win.offsetWidth || 388;
		const maxX = Math.max(4, window.innerWidth - w - 4);
		const maxY = Math.max(4, window.innerHeight - 40);
		win.style.left = Math.round(Math.max(4, Math.min(maxX, x))) + "px";
		win.style.top = Math.round(Math.max(4, Math.min(maxY, y))) + "px";
	}

	positionPresetWin() {
		const win = this._presetWin;
		if (!win) return;
		const w = win.offsetWidth || 388;
		const dr = this.panel ? this.panel.getBoundingClientRect() : null;
		let left;
		if (dr) {
			left = dr.left - w - 10;
			if (left < 6) left = dr.right + 10;
		} else left = (window.innerWidth - w) / 2;
		if (left + w > window.innerWidth - 6) left = Math.max(6, window.innerWidth - w - 6);
		const top = dr ? dr.top : 80;
		this.placePresetWin(left, top);
	}

	closePresetWin() {
		this.hidePresetHoverPreview();
		if (this._presetWin) {
			try { this._presetWin.remove(); } catch (e) { void 0; }
			this._presetWin = null;
		}
		this._presetCountEl = null;
		this._presetNameInput = null;
		this._presetDraftImg = null;
		this._presetDraftPh = null;
		this._presetDraftThumb = null;
		this._presetCurNameEl = null;
		this._presetFileInput = null;
		this._presetListEl = null;
		this._presetListHead = null;
		this._presetResize = null;
		this._presetDraftPreview = null;
		this._presetDraftTouched = false;
		this._presetTempInfo = null;
		this._presetTempPending = false;
		this._presetSeq = (this._presetSeq || 0) + 1;
		this.setPresetBtnActive(false);
	}

	activeItems(node = null, slots = null) {
		if (!node) {
			const st = this.getTargetState();
			node = st.node;
			slots = st.slots;
		} else if (!slots) {
			slots = loraNodeSlots(node);
		}
		if (!node || !slots || !slots.length) return [];
		const out = [];
		for (const it of this.items) {
			const sl = findLoraSlotForItem(slots, it);
			if (sl && loraSlotActive(sl)) out.push(it);
		}
		return out;
	}

	activeFilterSig(node, slots) {
		const parts = (slots || []).filter((sl) => loraSlotActive(sl))
			.map((sl) => `${sl.index}=${normLoraPath(loraSlotValue(sl))}`);
		return `${node ? node.id : "none"}:${parts.join("|")}`;
	}

	preferredVersion(it, node = null) {
		if (!it) return null;
		if (node) {
			const slot = findLoraSlotForItem(node, it);
			if (slot) {
				const sv = loraVersionByFile(it, loraSlotValue(slot));
				if (sv) return sv;
			}
		}
		return loraFavVersion(it)
			|| loraEpochPickVersion(it)
			|| loraVersionByFile(it, it.file)
			|| { file: it.file, epoch: it.epoch };
	}

	closeEpochMenu() {
		if (this._epochOnDown) {
			document.removeEventListener("pointerdown", this._epochOnDown, true);
			this._epochOnDown = null;
		}
		if (this._epochOnResize) {
			window.removeEventListener("resize", this._epochOnResize);
			this._epochOnResize = null;
		}
		if (this._epochMenu) {
			try { this._epochMenu.remove(); } catch (e) { void 0; }
			this._epochMenu = null;
		}
		this._epochAnchor = null;
	}

	toggleEpochMenu(it, anchor) {
		if (this._epochMenu && this._epochAnchor === anchor) {
			this.closeEpochMenu();
			return;
		}
		this.openEpochMenu(it, anchor);
	}

	openEpochMenu(it, anchor) {
		this.closeEpochMenu();
		this.hideHoverPreview();
		if (!it || !anchor) return;
		const versions = it.versions || [];
		if (versions.length < 2) return;
		const { node, slots } = this.getTargetState();
		const pref = this.preferredVersion(it, node);
		const slot = node ? findLoraSlotForItem(slots, it) : null;
		const loadedFile = slot && loraSlotActive(slot) ? normLoraPath(loraSlotValue(slot)) : "";
		const prefFile = pref ? normLoraPath(pref.file) : "";
		const menu = $el("div.dbtags-ac-loradock-epochmenu", { role: "menu" });
		menu.append($el("div.dbtags-ac-loradock-epochmenu-head", {}, [
			$el("span.dbtags-ac-loradock-epochmenu-name", {
				textContent: it.name || "", title: it.name || "",
			}),
			$el("span.dbtags-ac-loradock-epochmenu-count", {
				textContent: `${versions.length} 个版本`,
			}),
		]));
		const grid = $el("div.dbtags-ac-loradock-epochmenu-grid");
		versions.forEach((v, i) => {
			if (!v || !v.file) return;
			const vf = normLoraPath(v.file);
			const label = loraVersionLabel(v, it);
			const isLoaded = !!loadedFile && vf === loadedFile;
			const isPick = !!prefFile && vf === prefFile;
			const btn = $el("button.dbtags-ac-loradock-epochmenu-item", {
				type: "button",
				textContent: (isLoaded ? "✓ " : "") + label,
				title: `${label}${i === 0 ? "（最新/默认）" : ""}`
					+ `${isLoaded ? " · 当前已加载" : (isPick ? " · 已选" : "")}\n${v.file}`,
			});
			if (isLoaded) btn.classList.add("is-loaded");
			if (isLoaded || isPick) btn.classList.add("is-current");
			btn.onclick = (e) => {
				e.preventDefault();
				e.stopPropagation();
				this.pickEpoch(it, v);
			};
			grid.append(btn);
		});
		menu.append(grid);
		document.body.append(menu);
		const r = anchor.getBoundingClientRect();
		const mw = menu.offsetWidth || 214;
		const mh = menu.offsetHeight || 120;
		let left = r.left;
		let top = r.bottom + 4;
		if (left + mw > window.innerWidth - 6) left = window.innerWidth - mw - 6;
		if (left < 6) left = 6;
		if (top + mh > window.innerHeight - 6) {
			top = r.top - mh - 4;
			if (top < 6) top = Math.max(6, window.innerHeight - mh - 6);
		}
		menu.style.left = Math.round(left) + "px";
		menu.style.top = Math.round(top) + "px";
		this._epochMenu = menu;
		this._epochAnchor = anchor;
		this._epochOnDown = (ev) => {
			if (menu.contains(ev.target)) return;
			if (anchor === ev.target || anchor.contains(ev.target)) return;
			this.closeEpochMenu();
		};
		this._epochOnResize = () => this.closeEpochMenu();
		document.addEventListener("pointerdown", this._epochOnDown, true);
		window.addEventListener("resize", this._epochOnResize);
	}

	pickEpoch(it, ver) {
		if (!it || !ver) return;
		this.closeEpochMenu();
		setLoraEpochPick(it, ver);
		const { node, slots } = this.getTargetState();
		const rawSlot = node ? findLoraSlotForItem(slots, it) : null;
		const want = normLoraPath(ver.file);
		if (rawSlot && loraSlotActive(rawSlot) && normLoraPath(loraSlotValue(rawSlot)) === want) {
			showLoraToast(`当前已是 ${loraVersionLabel(ver, it)}`);
			this.renderList();
			return;
		}
		this.activateItem(it, ver, { versionChange: true });
	}

	refreshSlotBadges() {
		if (!this.list) return;
		const { node, slots } = this.getTargetState();
		if (this.filterActiveBtn) {
			const n = this.activeItems(node, slots).length;
			const txt = `已启用 ${n}`;
			if (this.filterActiveBtn.textContent !== txt) this.filterActiveBtn.textContent = txt;
		}
		this.list.querySelectorAll("[data-lora-file]").forEach((el) => {
			const it = this.items.find((x) => x.file === el.dataset.loraFile);
			if (!it) return;
			let slot = node ? findLoraSlotForItem(slots, it) : null;
			if (slot && !loraSlotActive(slot)) slot = null;
			el.classList.toggle("is-loaded", !!slot);
			el.classList.toggle("is-active", !!slot && slot.index === this.activeSlot);
			const badge = el.querySelector(".dbtags-ac-loradock-slot");
			if (badge) {
				if (slot) {
					badge.textContent = this.badgeText(slots, slot);
					badge.style.display = "";
				} else {
					badge.textContent = "";
					badge.style.display = "none";
				}
			}
			const chip = el.querySelector(".dbtags-ac-loradock-tile-epoch");
			if (chip) {
				const pv = this.preferredVersion(it, node);
				const label = loraVersionLabel(pv || it, it);
				chip.textContent = label + " ▾";
				chip.dataset.loraEpochFile = (pv && pv.file) || it.file || "";
				chip.title = `选择 epoch（共 ${(it.versions || []).length} 个版本，当前 ${label}）`;
			}
		});
	}

	refreshBindUI() {
		if (!this.bindBtn) return;
		const raw = Config.get("loraPromptBind", "");
		if (!raw) {
			this.bindBtn.textContent = "未绑定";
			this.bindBtn.classList.remove("is-bound");
			this.bindBtn.title = "先点一下要绑定的提示词框，再点这里绑定；触发词将自动写入该框的开头或结尾";
			this.bindClear.style.display = "none";
			return;
		}
		const b = resolveBoundPrompt();
		this.bindClear.style.display = "";
		if (b) {
			this.bindBtn.textContent = b.label;
			this.bindBtn.classList.add("is-bound");
			this.bindBtn.title = `已绑定：${b.label}（点此重新绑定当前提示词框）`;
		} else {
			this.bindBtn.textContent = "绑定已失效";
			this.bindBtn.classList.remove("is-bound");
			this.bindBtn.title = "绑定节点已不在画布上；点此重新绑定当前提示词框";
		}
	}

	makeThumb(it, cls) {
		const url = loraPreviewUrl(it);
		const ph = (phCls) => $el(`span.${phCls}`, {
			textContent: (it.name || "?").slice(0, 1).toUpperCase(),
		});
		if (!url) return ph(cls + "--ph");
		const img = $el(`img.${cls}`, { src: url, loading: "lazy", alt: "" });
		img.onerror = () => img.replaceWith(ph(cls + "--ph"));
		return img;
	}

	renderList() {
		this.closeEpochMenu();
		this.hideHoverPreview();
		if (!this.list) return;
		this.list.classList.toggle("is-tiles", this.view === "tiles");
		if (this.tileSizeGroup) this.tileSizeGroup.style.display = this.view === "tiles" ? "" : "none";
		this.applyTileSize();
		if (this.viewBtn) {
			const tiles = this.view === "tiles";
			const icon = tiles ? "▦" : "☰";
			const tip = tiles ? "视图：平铺（点击切换到列表）" : "视图：列表（点击切换到平铺）";
			if (this.viewBtn.textContent !== icon) this.viewBtn.textContent = icon;
			if (this.viewBtn.title !== tip) this.viewBtn.title = tip;
			this.viewBtn.setAttribute("aria-label", tip);
		}
		const { node, slots } = this.getTargetState();
		this.refreshTargetWarning(node);
		const wsCfg = loraWheelStepsCfg();
		if (this.strength) {
			this.strength.title = `强度 0–2：滚轮 ±${wsCfg.step}（按住 Shift 快调 ±${wsCfg.fast}），也可直接输入任意值`;
		}
		const favCount = this.items.filter((it) => loraFavIs(it)).length;
		const activeCount = this.activeItems(node, slots).length;
		if (this.filterAllBtn) this.filterAllBtn.classList.toggle("is-active", this.filter === "all");
		if (this.filterFavBtn) {
			this.filterFavBtn.classList.toggle("is-active", this.filter === "fav");
			this.filterFavBtn.textContent = `★ 星标 ${favCount}`;
		}
		if (this.filterActiveBtn) {
			this.filterActiveBtn.classList.toggle("is-active", this.filter === "active");
			this.filterActiveBtn.textContent = `已启用 ${activeCount}`;
		}
		this._activeFilterSig = this.filter === "active" ? this.activeFilterSig(node, slots) : null;
		this.refreshBaseFilter();
		const items = this.filtered();
		this.list.replaceChildren();
		if (!items.length) {
			let msg = this.items.length ? "没有匹配的 LoRA" : "models/loras 里没有 LoRA";
			if (this.filter === "fav") {
				msg = favCount ? "星标里没有匹配的 LoRA"
					: "还没有星标：点卡片右上角 ☆ 收藏（会记住当前 epoch）";
			} else if (this.filter === "active") {
				msg = activeCount ? "已启用的 LoRA 里没有匹配的"
					: "当前没有已启用的 LoRA：点击卡片套用后会显示在这里";
			}
			this.list.append($el("div.dbtags-ac-loradock-empty", { textContent: msg }));
			if (!this.hover) this.showPreview(null, { card: false });
			return;
		}
		this.list.append($el("div.dbtags-ac-loradock-listhint", {
			textContent: this.filter === "fav" ? `星标 ${items.length} 个`
				: this.filter === "active" ? `已启用 ${items.length} 个`
				: `共 ${items.length} 个 LoRA`,
		}));
		if (this.view === "tiles") {
			for (const it of items) {
				const versions = it.versions || [];
				const multi = versions.length > 1;
				const prefVer = multi ? this.preferredVersion(it, node) : null;
				const tile = $el("div.dbtags-ac-loradock-tile", {
					title: `点击激活/再点关闭 ${it.name} · 鼠标滚轮 ±${wsCfg.step} 调强度（Shift ±${wsCfg.fast} 快调）`
						+ (multi ? " · 点 eN 选择 epoch 版本" : ""),
				});
				tile.dataset.loraFile = it.file;
				let slot = node ? findLoraSlotForItem(slots, it) : null;
				if (slot && !loraSlotActive(slot)) slot = null;
				if (slot) {
					tile.classList.add("is-loaded");
					if (slot.index === this.activeSlot) tile.classList.add("is-active");
				}
				const wrap = $el("div.dbtags-ac-loradock-tile-wrap");
				if (loraPreviewUrl(it)) {
					const img = $el("img.dbtags-ac-loradock-tile-img", {
						src: loraPreviewUrl(it), loading: "lazy", alt: "",
					});
					img.onerror = () => img.replaceWith($el("span.dbtags-ac-loradock-tile-ph", {
						textContent: (it.name || "?").slice(0, 1).toUpperCase(),
					}));
					wrap.append(img);
				} else {
					wrap.append($el("span.dbtags-ac-loradock-tile-ph", {
						textContent: (it.name || "?").slice(0, 1).toUpperCase(),
					}));
				}
				const badge = $el("span.dbtags-ac-loradock-slot.dbtags-ac-loradock-tile-badge", {
					textContent: slot ? this.badgeText(slots, slot) : "",
				});
				if (!slot) badge.style.display = "none";
				wrap.append(badge);
				const favOn = loraFavIs(it);
				const starVer = prefVer || this.preferredVersion(it, node);
				const starLabel = loraVersionLabel(starVer || it, it);
				const starMulti = (it.versions || []).length > 1;
				const star = $el("button.dbtags-ac-loradock-star.dbtags-ac-loradock-tile-star", {
					type: "button", textContent: favOn ? "★" : "☆",
					title: favOn
						? `取消收藏${starMulti ? `（已记住 ${starLabel}）` : ""}`
						: `收藏（标星置顶${starMulti ? ` · 记住 ${starLabel}` : ""}）`,
				});
				if (favOn) star.classList.add("is-fav");
				star.onclick = (e) => {
					e.preventDefault();
					e.stopPropagation();
					const pv = this.preferredVersion(it, node);
					const on = toggleLoraFavorite(it, pv);
					const ev = on && starMulti ? ` · ${loraVersionLabel(pv || it, it)}` : "";
					showLoraToast(on ? `已收藏 ${it.name}${ev}` : `已取消收藏 ${it.name}`);
					this.renderList();
				};
				wrap.append(star);
				let subEl;
				if (multi) {
					const plabel = loraVersionLabel(prefVer || it, it);
					const chip = $el("button.dbtags-ac-loradock-tile-epoch", {
						type: "button",
						textContent: plabel + " ▾",
						title: `选择 epoch（共 ${versions.length} 个版本，当前 ${plabel}）`,
					});
					chip.dataset.loraEpochFile = (prefVer && prefVer.file) || it.file || "";
					chip.onclick = (e) => {
						e.preventDefault();
						e.stopPropagation();
						this.toggleEpochMenu(it, chip);
					};
					chip.onpointerdown = (e) => e.stopPropagation();
					const subTxt = [it.trigger || "无触发词", `×${versions.length}`].filter(Boolean).join(" · ");
					subEl = $el("div.dbtags-ac-loradock-tile-sub.dbtags-ac-loradock-tile-subrow", {}, [
						chip,
						$el("span.dbtags-ac-loradock-tile-subtxt", { textContent: subTxt }),
					]);
				} else {
					const sub = [
						it.trigger || "无触发词",
						it.epoch != null ? `e${it.epoch}` : "",
					].filter(Boolean).join(" · ");
					subEl = $el("div.dbtags-ac-loradock-tile-sub", { textContent: sub });
				}
				tile.append(
					wrap,
					$el("div.dbtags-ac-loradock-tile-name", { textContent: it.name }),
					subEl,
				);
				tile.onmouseenter = (e) => this.showPreview(it, { anchor: e.currentTarget });
				tile.onmouseleave = () => this.hideHoverPreview();
				tile.onclick = () => {
					const pv = this.preferredVersion(it, node);
					this.activateItem(it, pv || { file: it.file, epoch: it.epoch });
				};
				tile.addEventListener("wheel", (e) => {
					if (e.target.closest?.("select, input, button")) return;
					if (!e.deltaY) return;
					e.preventDefault();
					e.stopPropagation();
					const w = this.wheelDeltaSteps(e);
					if (!w) return;
					this.adjustStrengthForItem(it, w.dir * w.step * w.steps);
				}, { passive: false });
				this.list.append(tile);
			}
			return;
		}
		for (const it of items) {
			const row = $el("div.dbtags-ac-loradock-item", {
				title: `点击激活/再点关闭 ${it.name}`,
			});
			row.dataset.loraFile = it.file;
			let slot = node ? findLoraSlotForItem(slots, it) : null;
			if (slot && !loraSlotActive(slot)) slot = null;
			if (slot) {
				row.classList.add("is-loaded");
				if (slot.index === this.activeSlot) row.classList.add("is-active");
			}
			row.append(this.makeThumb(it, "dbtags-ac-loradock-thumb"));
			const rowVer = this.preferredVersion(it, node);
			const meta = [
				it.trigger || "无触发词",
				rowVer && rowVer.epoch != null ? `e${rowVer.epoch}` : (it.epoch != null ? `e${it.epoch}` : ""),
				(it.versions || []).length > 1 ? `×${(it.versions || []).length}` : "",
				it.preview ? "" : "无预览",
			].filter(Boolean).join(" · ");
			const info = $el("div.dbtags-ac-loradock-info", {}, [
				$el("div.dbtags-ac-loradock-name", { textContent: it.name }),
				$el("div.dbtags-ac-loradock-sub", { textContent: meta }),
				$el("div.dbtags-ac-loradock-sub", { textContent: loraTopTags(it, 3).join(" ") }),
			]);
			row.append(info);
			const favOn = loraFavIs(it);
			const starMulti = (it.versions || []).length > 1;
			const starLabel = loraVersionLabel(rowVer || it, it);
			const star = $el("button.dbtags-ac-loradock-star", {
				type: "button", textContent: favOn ? "★" : "☆",
				title: favOn
					? `取消收藏${starMulti ? `（已记住 ${starLabel}）` : ""}`
					: `收藏（标星置顶${starMulti ? ` · 记住 ${starLabel}` : ""}）`,
			});
			if (favOn) star.classList.add("is-fav");
			star.onclick = (e) => {
				e.preventDefault();
				e.stopPropagation();
				const pv = this.preferredVersion(it, node);
				const on = toggleLoraFavorite(it, pv);
				const ev = on && starMulti ? ` · ${loraVersionLabel(pv || it, it)}` : "";
				showLoraToast(on ? `已收藏 ${it.name}${ev}` : `已取消收藏 ${it.name}`);
				this.renderList();
			};
			row.append(star);
			const badge = $el("span.dbtags-ac-loradock-slot", {
				textContent: slot ? this.badgeText(slots, slot) : "",
				title: "当前 LoRA 槽位/强度",
			});
			if (!slot) badge.style.display = "none";
			row.append(badge);
			let verSel = null;
			if ((it.versions || []).length > 1) {
				verSel = $el("select.dbtags-ac-loradock-ver", {
					title: "选择 epoch 版本（选好后点该行套用/切换）",
				});
				for (const v of it.versions) {
					verSel.append($el("option", {
						value: v.file,
						textContent: loraVersionLabel(v, it),
					}));
				}
				verSel.value = (rowVer && rowVer.file) || it.file;
				verSel.onchange = () => {
					const v = loraVersionByFile(it, verSel.value);
					if (v) setLoraEpochPick(it, v);
				};
				verSel.onclick = (e) => e.stopPropagation();
				verSel.onpointerdown = (e) => e.stopPropagation();
				row.append(verSel);
			}
			row.onmouseenter = (e) => this.showPreview(it, { anchor: e.currentTarget });
			row.onmouseleave = () => this.hideHoverPreview();
			row.onclick = () => {
				const verFile = verSel ? verSel.value : it.file;
				const ver = (it.versions || []).find((v) => v.file === verFile)
					|| { file: it.file, epoch: it.epoch };
				const raw = node ? findLoraSlotForItem(slots, it) : null;
				const versionChange = !!(verSel && raw && loraSlotActive(raw)
					&& normLoraPath(loraSlotValue(raw)) !== normLoraPath(ver.file));
				this.activateItem(it, ver, { versionChange });
			};
			this.list.append(row);
		}
	}

	deactivateSlot(node, slot, it) {
		if (!node || !slot) return;
		loraStrengthRemember(it, loraSlotStrength(slot));
		if (loraNodeSlotCountWidget(node)) {
			const entries = loraActiveEntries(node);
			const files = loraSlotItemFiles(it);
			let idx = entries.findIndex((en) => files.has(en.key));
			if (idx < 0) idx = Math.max(0, Math.min(entries.length - 1, (slot.index || 1) - 1));
			if (idx >= 0) entries.splice(idx, 1);
			writeLoraSlots(node, entries);
			this.activeSlot = entries.length ? Math.min(idx + 1, entries.length) : null;
			const rm = removeTriggerFromPrompt(it.trigger || it.name || "");
			showLoraToast(`已关闭 ${it.name}${rm.removed ? " · 已移除触发词" : ""}`);
			return;
		}
		// native single-slot node: no sentinel option -> 0/0 bypass, save strengths
		const slotFile = normLoraPath(loraSlotValue(slot));
		const key = `${node.id}:${slot.index}:${slotFile}`;
		this._savedStrength[key] = slot.strengthWidgets.map((w) => parseFloat(w.value));
		for (const w of slot.strengthWidgets) writeLoraWidget(w, 0, node);
		markLoraNodeDirty(node);
		const { slots } = this.getTargetState();
		const next = slots.find((sl) => sl.index !== slot.index && loraSlotActive(sl));
		this.activeSlot = next ? next.index : null;
		const rm = removeTriggerFromPrompt(it.trigger || it.name || "");
		showLoraToast(`已关闭 ${it.name}${rm.removed ? " · 已移除触发词" : ""}`);
	}

	/* Keep the 已启用 grid frozen while toggling cards inside it (close or
	   reactivate): slots/prompt triggers change for real, badges/counts update
	   in place, and closed cards stay until an explicit list refresh (tab
	   switch / view toggle / search / rescan / target change). */
	_syncAfterActiveToggle() {
		if (this.filter === "active") {
			const st = this.getTargetState();
			this._activeFilterSig = this.activeFilterSig(st.node, st.slots);
		}
		this.syncTarget();
		if (this.filter !== "active") this.renderList();
	}

	activateItem(it, ver, opts = {}) {
		const { node, slots } = this.getTargetState();
		const rawSlot = node ? findLoraSlotForItem(slots, it) : null;
		const wantFile = normLoraPath((ver && ver.file) || it.file);
		let s = parseFloat(this.strength.value);
		if (!Number.isFinite(s)) s = cfgFloat("loraStrength", 0.8);
		s = Math.max(0, Math.min(2, Math.round(s * 100) / 100));
		if (!(node && rawSlot)) {
			const mem = loraStrengthRecall(it);
			if (mem != null) s = mem;
		}
		if (node && rawSlot) {
			const active = loraSlotActive(rawSlot);
			const slotFile = normLoraPath(loraSlotValue(rawSlot));
			// native single-slot disabled by 0/0 -> reactivate with saved strengths
			if (!active) {
				const key = `${node.id}:${rawSlot.index}:${slotFile}`;
				const saved = this._savedStrength[key];
				const targetStrength = (saved && Number.isFinite(saved[0])) ? saved[0] : s;
				const res = applyLoraToNode(node, it, ver, targetStrength);
				if (res.ok) {
					if (saved && saved.length > 1) {
						const sws = rawSlot.strengthWidgets;
						for (let i = 0; i < sws.length; i++) {
							if (Number.isFinite(saved[i])) {
								writeLoraWidget(sws[i], clampLoraStrengthForWidget(sws[i], saved[i], saved[i]), node);
							}
						}
						markLoraNodeDirty(node);
					}
					this.activeSlot = res.slotIndex;
					delete this._savedStrength[key];
					loraStrengthRemember(it, targetStrength);
					const tr = insertTextOrCopy(it.trigger || it.name || "");
					const tm = tr === "inserted" ? " · 已插入触发词"
						: tr === "copied" ? " · 已复制触发词"
						: tr === "bound" ? " · 已写入绑定框" : tr === "exists" ? " · 触发词已在绑定框" : "";
					showLoraToast(`已重新激活 ${it.name} → ${res.label}${tm}`);
				}
				this._syncAfterActiveToggle();
				return;
			}
			// list dropdown chose a different epoch for the same item -> update version
			if (opts.versionChange && slotFile !== wantFile) {
				const keepStrength = loraSlotStrength(rawSlot);
				const res = applyLoraToNode(node, it, ver, keepStrength);
				if (res.ok) {
					this.activeSlot = res.slotIndex;
					loraStrengthRemember(it, keepStrength);
					showLoraToast(`已切换版本 ${it.name} → ${loraVersionLabel(ver, it)} · 槽${res.slotIndex}`);
				} else {
					showLoraToast(res.error || "切换版本失败");
				}
				this._syncAfterActiveToggle();
				return;
			}
			// loaded -> click closes it (auto-compacts remaining slots).
			// The node slots and prompt trigger are really removed; ONLY the
			// visible 已启用 tab keeps the card until the next view refresh
			// (switch tab / rescan / search / view change), so the grid does
			// not jump under the pointer. Badges/counts still update in place.
			this.deactivateSlot(node, rawSlot, it);
			this._syncAfterActiveToggle();
			return;
		}
		// not loaded -> append/auto-grow (or LRU replace when 16 full)
		Config.set("loraStrength", String(s));
		const res = quickApplyLora(it, ver, { strength: s });
		if (res.ok) loraStrengthRemember(it, s);
		if (res.ok && res.slotIndex) this.activeSlot = res.slotIndex;
		this._syncAfterActiveToggle();
	}

	wheelDeltaSteps(e) {
		if (!e || !e.deltaY) return null;
		const dir = e.deltaY < 0 ? 1 : -1;
		let amt = Math.abs(e.deltaY);
		if (e.deltaMode === 1) amt *= 40;
		else if (e.deltaMode === 2) amt *= 400;
		if (!(amt > 0)) amt = 100;
		if (this._wheelDir !== dir) {
			this._wheelDir = dir;
			this._wheelAcc = 0;
		}
		clearTimeout(this._wheelTimer);
		this._wheelTimer = setTimeout(() => {
			this._wheelAcc = 0;
			this._wheelDir = 0;
		}, 350);
		if (amt < 50) {
			this._wheelAcc = (this._wheelAcc || 0) + amt;
			if (this._wheelAcc < 50) return null;
			amt = this._wheelAcc;
			this._wheelAcc = 0;
		}
		const steps = Math.max(1, Math.round(amt / 100));
		const wcfg = loraWheelStepsCfg();
		return { dir, steps, step: e.shiftKey ? wcfg.fast : wcfg.step };
	}

	adjustStrengthForItem(it, delta) {
		const { node, slots } = this.getTargetState();
		let slot = node ? findLoraSlotForItem(slots, it) : null;
		if (slot && !loraSlotActive(slot)) slot = null;
		if (slot) {
			const cur = loraSlotStrength(slot);
			const next = Math.max(0, Math.min(2, Math.round((cur + delta) * 100) / 100));
			try {
				for (const w of loraSlotModelStrengthWidgets(slot)) {
					writeLoraWidget(w, clampLoraStrengthForWidget(w, next, next), node);
				}
				markLoraNodeDirty(node);
			} catch (e) {
				return;
			}
			this.activeSlot = slot.index;
			touchLoraEntry(node, normLoraPath(loraSlotValue(slot)));
			loraStrengthRemember(it, next);
			if (document.activeElement !== this.strength) this.strength.value = String(next);
			Config.set("loraStrength", String(next));
			this.setHint(`${it.name} · ${slots.length > 1 ? `槽${slot.index} ` : ""}强度 ${next.toFixed(2)}`);
			this.showPreview(it);
			this.refreshSlotBadges();
			return;
		}
		const cur = parseFloat(this.strength.value);
		const base = Number.isFinite(cur) ? cur : cfgFloat("loraStrength", 0.8);
		const next = Math.max(0, Math.min(2, Math.round((base + delta) * 100) / 100));
		this.strength.value = String(next);
		Config.set("loraStrength", String(next));
		loraStrengthRemember(it, next);
		this.setHint(`${it.name} · 待激活强度 ${next.toFixed(2)}`);
		this.showPreview(it);
	}

	showPreview(lora, opts = {}) {
		this.hover = lora || null;
		if (lora && lora.preview && loraPreviewUrl(lora)) this._lastImageLora = lora;
		if (this._presetWin) this.refreshPresetCurrentImage();
		if (opts.card === false) return;
		this.showHoverPreview(lora, opts.anchor || null);
	}

	hideHoverPreview() {
		this._hoverLora = null;
		this._hoverAnchor = null;
		if (this._hoverCard) this._hoverCard.style.display = "none";
	}

	showHoverPreview(lora, anchor = null) {
		if (!this.open || !lora || !lora.preview) {
			this.hideHoverPreview();
			return;
		}
		const url = loraPreviewUrl(lora);
		if (!url) {
			this.hideHoverPreview();
			return;
		}
		if (!this._hoverCard) {
			this._hoverImg = $el("img.dbtags-ac-loradock-hoverimg", { alt: "" });
			this._hoverName = $el("span.dbtags-ac-loradock-hovername");
			this._hoverTag = $el("span.dbtags-ac-loradock-hovertag");
			this._hoverBase = $el("div.dbtags-ac-loradock-hoverbase");
			this._hoverCard = $el("div.dbtags-ac-loradock-hovercard", {}, [
				this._hoverImg,
				$el("div.dbtags-ac-loradock-hovercap", {}, [this._hoverName, this._hoverTag]),
				this._hoverBase,
			]);
			this._hoverImg.onerror = () => {
				if (this._hoverCard) this._hoverCard.style.display = "none";
			};
			this._hoverImg.onload = () => {
				if (this._hoverLora && this._hoverCard) this.positionHoverPreview();
			};
			document.body.append(this._hoverCard);
		}
		if (anchor) this._hoverAnchor = anchor;
		if (this._hoverUrl !== url) {
			this._hoverUrl = url;
			this._hoverImg.src = url;
		}
		this._hoverLora = lora;
		this._hoverName.textContent = lora.name || "";
		this._hoverName.title = lora.name || "";
		this._hoverTag.textContent = lora.epoch != null ? `e${lora.epoch} 预览` : "预览";
		const baseTxt = `底模：${loraBaseLabel(lora)}`;
		if (this._hoverBase) {
			this._hoverBase.textContent = baseTxt;
			this._hoverBase.title = baseTxt;
		}
		this._hoverCard.style.display = "flex";
		this.positionHoverPreview();
	}

	positionHoverPreview() {
		const card = this._hoverCard;
		if (!card || card.style.display === "none" || !this.panel) return;
		const cw = card.offsetWidth || 320;
		const ch = card.offsetHeight || 420;
		const gap = 10;
		const pr = this.panel.getBoundingClientRect();
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const rightSide = pr.right + gap;
		const leftSide = pr.left - cw - gap;
		let left;
		if (rightSide + cw <= vw - 8) left = rightSide;
		else if (leftSide >= 8) left = leftSide;
		else left = Math.max(8, Math.min(vw - cw - 8, leftSide >= rightSide ? leftSide : rightSide));
		let top = pr.top + 44;
		if (this._hoverAnchor && this._hoverAnchor.isConnected) {
			const ar = this._hoverAnchor.getBoundingClientRect();
			top = ar.top - 6;
		}
		top = Math.max(8, Math.min(vh - ch - 8, top));
		card.style.left = Math.round(left) + "px";
		card.style.top = Math.round(top) + "px";
	}

	setHint(text) {
		if (!this.hint) return;
		clearTimeout(this._hintTimer);
		this.hint.textContent = text || LORA_DOCK_HINT;
		if (text) {
			this._hintTimer = setTimeout(() => {
				if (this.hint) this.hint.textContent = LORA_DOCK_HINT;
			}, 2200);
		}
	}

	updateLockBtn(t) {
		if (!this.lockBtn) return;
		const locked = !!(t && t.locked && t.node);
		const hasTarget = !!(t && t.node);
		const lockedNode = locked ? t.node : null;
		if (this._indicatorNode && this._indicatorNode !== lockedNode) {
			loraDetachTargetIndicator(this._indicatorNode);
			this._indicatorNode = null;
		}
		if (lockedNode && this._indicatorNode !== lockedNode) {
			loraAttachTargetIndicator(lockedNode);
			this._indicatorNode = lockedNode;
		}
		this.lockBtn.classList.toggle("is-locked", locked);
		this.lockBtn.setAttribute("aria-pressed", locked ? "true" : "false");
		const tip = locked
			? `已锁定目标：${loraNodeLabel(t.node)}（切换画布选择不影响面板目标，点击解除锁定）`
			: hasTarget
				? `锁定目标：${loraNodeLabel(t.node)}（之后切换画布选择不影响面板目标）`
				: "锁定目标节点：请先在画布上选中一个 LoRA 节点";
		if (this.lockBtn.title !== tip) this.lockBtn.title = tip;
		const aria = locked ? "已锁定目标节点，点击解除锁定" : "锁定目标节点";
		if (this.lockBtn.getAttribute("aria-label") !== aria) this.lockBtn.setAttribute("aria-label", aria);
	}

	toggleTargetLock() {
		const t = resolveLoraTargetNode();
		if (t.locked && t.node) {
			loraLockForget();
			showLoraToast(`已解除锁定 ${loraNodeLabel(t.node)}`);
			this.syncTarget();
			return;
		}
		if (t.node && (t.selected || t.unique)) {
			_loraTargetLock = t.node;
			loraLockPersist(t.node);
			this._autoOpened = false;
			showLoraToast(`已锁定目标 ${loraNodeLabel(t.node)}`);
			this.syncTarget();
			return;
		}
		showLoraToast(t.reason === "multiple"
			? "画布有多个 LoRA 节点，请先选中要锁定的那一个"
			: "请先选中一个 LoRA 节点再锁定");
	}

	syncTarget() {
		if (!this.panel) return;
		let t;
		try {
			t = resolveLoraTargetNode();
		} catch (e) {
			return;
		}
		const slots = t.node ? loraNodeSlots(t.node) : [];
		this.updateLockBtn(t);
		this.refreshBindUI();
		const label = loraTargetLabel();
		if (this.targetEl.textContent !== label) this.targetEl.textContent = label;
		this.refreshTargetWarning(t.node || null);
		const selKey = (t.selected && t.node) ? `node:${t.node.id}` : "none";
		const changed = selKey !== this._lastSelKey;
		this._lastSelKey = selKey;
		if (this._autoSuppressKey && selKey !== this._autoSuppressKey) {
			this._autoSuppressKey = null;
		}
		const key = t.node ? `node:${t.node.id}` : "none";
		if (key !== this._targetKey) {
			this._targetKey = key;
			const loaded = slots.find((sl) => loraSlotLoaded(sl));
			this.activeSlot = loaded ? loaded.index : null;
		} else if (this.activeSlot == null) {
			const loaded = slots.find((sl) => loraSlotLoaded(sl));
			if (loaded) this.activeSlot = loaded.index;
		}
		if (t.node && this.activeSlot != null) {
			const aslot = slots.find((sl) => sl.index === this.activeSlot && loraSlotLoaded(sl));
			if (aslot && document.activeElement !== this.strength) {
				const st = loraSlotStrength(aslot);
				if (parseFloat(this.strength.value) !== st) this.strength.value = String(st);
			}
		}
		if (this.filter === "active") {
			const sig = this.activeFilterSig(t.node, slots);
			if (sig !== this._activeFilterSig) {
				this._activeFilterSig = sig;
				this.renderList();
			}
		} else if (this._activeFilterSig != null) {
			this._activeFilterSig = null;
		}
		this.refreshSlotBadges();
		if (this._rollPanel) this.refreshRollInfo();
		const auto = Config.get("loraDockAuto", "true") !== "false";
		if (auto) {
			if (t.selected && t.node) {
				if (!this.open && selKey !== this._autoSuppressKey) {
					this.expand(false);
					this._autoOpened = true;
				}
			} else if (this.open && this._autoOpened && !t.locked) {
				this.collapse(false);
			}
		}
		if (changed || !this.hover) {
			const cur = this.currentTargetLora();
			if (cur) this.showPreview(cur, { card: false });
			else if (!this.hover) this.showPreview(this.filtered()[0] || null, { card: false });
		}
	}

	destroy() {
		this.closeEpochMenu();
		this.closeRollPanel();
		this.closePresetWin();
		this.hideHoverPreview();
		this.hidePresetHoverPreview();
		if (this._presetHoverCard) {
			try { this._presetHoverCard.remove(); } catch (e) { void 0; }
			this._presetHoverCard = null;
		}
		if (this._indicatorNode) {
			loraDetachTargetIndicator(this._indicatorNode);
			this._indicatorNode = null;
		}
		// Keep the persisted target pointer so the lock returns after reload;
		// only drop the live node reference.
		_loraTargetLock = null;
		clearInterval(this._timer);
		clearTimeout(this._hintTimer);
		clearTimeout(this._wheelTimer);
		this._wheelTimer = 0;
		document.removeEventListener("keydown", this._onKey, true);
		window.removeEventListener("resize", this._onWinResize);
		if (this._hoverCard) {
			try { this._hoverCard.remove(); } catch (e) { void 0; }
			this._hoverCard = null;
		}
		this.tab.remove();
		this.panel.remove();
	}
}

app.registerExtension({
	name: ID,
	async nodeCreated(node) {
		try { setupLoraSlotWidgets(node); } catch (e) { void 0; }
	},
	async loadedGraphNode(node) {
		try { setupLoraSlotWidgets(node); } catch (e) { void 0; }
		try {
			setTimeout(() => {
				try { normalizeLoraNodeSlots(node); } catch (e) { void 0; }
			}, 0);
		} catch (e) { void 0; }
	},
	init() {
		applyConfig();
		loadFonts();
		const STRING = ComfyWidgets.STRING;
		ComfyWidgets.STRING = function (node, inputName, inputData) {
			const r = STRING.apply(this, arguments);
			if (inputData[1]?.multiline) {
				const config = inputData[1]?.["pysssss.autocomplete"];
				const id = `${node.comfyClass}.${inputName}`;
				const skip = config === false || SKIP_WIDGETS.has(id) || isNoteType(node);
				const inputEl = r.widget.inputEl ?? r.widget.element;
				if (inputEl) {
					if (skip) {
						// stamp the opt-out on the ELEMENT too: the focus safety-net
						// below runs for every textarea and must not resurrect a
						// completion the author explicitly disabled (or a SKIP widget)
						inputEl._dbtagsACOptOut = true;
					} else {
						// widget rebuilt (resize/undo/copy): replace, never stack a
						// second instance on the same input
						r.widget._dbtagsAC?.destroy();
						const ac = new DBTagsAutoComplete(inputEl, r.widget);
						r.widget._dbtagsAC = ac;
						// element markers so the focus safety-net skips it (and can
						// recover the widget handle if litegraph keeps the same element)
						inputEl._dbtagsAC = ac;
						inputEl._dbtagsWidget = r.widget;
					}
				}
			}
			return r;
		};

/* v0.4.9: prose hosts - notes/comments stay completion-free. Word-boundary
   on "note(s)" so "notebook"-样式 names are safe; easy-show/display variants
   live outside litegraph naming so they get their own alternatives. */
const NOTE_NODE_RE = /notes?\b|markdownnote|showanything|show_anything|displayanything|display_any/i;
function isNoteType(n) {
	const c = n?.comfyClass || n?.type || "";
	return !!(c && NOTE_NODE_RE.test(c));
}

		// Universal attach safety-net. Subgraph / "merged CLIPTextEncode" nodes and
		// many custom nodes build their prompt <textarea> OUTSIDE ComfyWidgets.STRING
		// (or only lazily once expanded), so the precise factory hook above misses
		// them. Attaching on first focus catches every node prompt textarea no matter
		// how it was created, and self-heals when litegraph rebuilds the DOM. It is
		// node-type agnostic, which is exactly the compatibility the factory path lacks.
		document.addEventListener("focusin", (e) => {
			const t = e.target;
			if (!t || t.tagName !== "TEXTAREA") return;
			if (t.closest?.(".dbtags-ac-styler, .dbtags-ac-wrap, .dbtags-ac-hud, .dbtags-ac-hud-ball")) return;
			if (t._dbtagsAC) {
				if (!t._dbtagsACOptOut
					&& !(Config.get("focusOnlyPrompt", "false") === "true" && !t._dbtagsWidget)) {
					_lastPromptAC = t._dbtagsAC;
				}
				return;
			}
			// v0.4.9: strict mode - only factory-managed widgets keep the completion;
			// late-built/canvas textareas (notes, self-made inputs) stay untouched
			if (Config.get("focusOnlyPrompt", "false") === "true" && !t._dbtagsWidget) return;
			// v0.4.9: prose hosts must never power completion (写小作文弹联想) -
			// Vue widget containers carry data-node-id, map it back to the node
			const _docNode = t.closest?.("[data-node-id]");
			if (_docNode) {
				try {
					const _gn = app?.graph?.getNodeById?.(Number(_docNode.getAttribute("data-node-id")));
					if (isNoteType(_gn)) { t._dbtagsACOptOut = true; return; }
				} catch { /* graph api drift - fall through */ }
			}
			// respect an author's opt-out / SKIP that the factory already marked
			if (t._dbtagsACOptOut) return;
			// never power our own UI (the styler JSON import box is a <textarea>)
			if (t.closest(".dbtags-ac-styler, .dbtags-ac-wrap, .dbtags-ac-hud, .dbtags-ac-hud-ball")) return;
			try {
				t._dbtagsAC = new DBTagsAutoComplete(t, t._dbtagsWidget || null);
				if (!t._dbtagsACOptOut) _lastPromptAC = t._dbtagsAC;
			} catch {
				void 0; // a single bad node must not throw on every focus app-wide
			}
		}, true);

		// Single entry point — every setting lives in the styler window
		// (storage keys unchanged, existing values keep working).
		// `type` as a renderer function is supported by the frontend FormItem
		// (custom setting renderer): we draw a real push button in the panel.
		app.ui.settings.addSetting({
			id: ID + ".openStyler",
			category: ["ComfyUI-Easy-DanWiki-CED", "设置和外观"],
			name: "打开设置和外观",
			type: () => {
				const btn = $el("button.dbtags-settings-btn", {
					type: "button",
					textContent: "打开",
					onclick: () => openStyler(),
				});
				// inline styles: the renderer element may land in a shadow DOM
				// where our stylesheet does not reach; hover via JS for the same reason
				const s = btn.style;
				s.padding = "0.3rem 1.2rem";
				s.borderRadius = "6px";
				s.border = "none";
				s.cursor = "pointer";
				s.fontSize = "0.875rem";
				s.background = "var(--p-primary-color, #00857e)";
				s.color = "var(--p-primary-contrast-color, #fff)";
				btn.addEventListener("mouseenter", () => { s.filter = "brightness(1.15)"; });
				btn.addEventListener("mouseleave", () => { s.filter = ""; });
				return btn;
			},
			defaultValue: false,
		});

		try {
			app.command?.add?.("DbTagsAutocomplete.OpenStyler", {
				name: "ComfyUI-Easy-DanWiki：打开设置和外观",
				description: "打开 ComfyUI-Easy-DanWiki 的外观与行为设置窗口",
				function: () => openStyler(),
			});
		} catch {
			void 0;
		}
		try {
			app.menu?.addSettingsMenu?.({
				id: "dbtags.openStyler.menu",
				title: "ComfyUI-Easy-DanWiki - 设置和外观",
				label: "ComfyUI-Easy-DanWiki - 设置和外观",
				icon: "pi pi-sliders-h",
				callback: () => openStyler(),
			});
		} catch {
			void 0;
		}
	},
	setup() {
		console.log(`[ComfyUI-Easy-DanWiki] ${VERSION} loaded`);
		dlog("C", "extension loaded");
		try { syncLoraDock(); } catch (e) { console.error("[dbtags] LoRA dock setup failed:", e); }
		// fire-and-forget: a ~25MB fetch + parse must not gate ComfyUI startup;
		// everything index-dependent is guarded (onIndexReady / #update)
		void loadIndex();
		void loadGroups();   // tag-group catalogue (structure only, ~0.5MB)
		// warm the LoRA index in the background (server scan ~0.1-2s cold) so
		// the dock / lora: popup opens instantly on first use
		setTimeout(() => { try { void ensureLoras(); } catch (e) { void 0; } }, 1500);
		// pysssss suppression is independent of the index (also fixes the old
		// failure path where a bad index left the other completer active)
		disablePysssss();
	},
});
