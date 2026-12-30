'use strict';
/**
 * maps.js - over-the-air country map selection and monthly updates from GitHub
 * Releases, without updating the app itself. Node 8.
 *
 * Storage in dataDir (never touches data/corrections.json or data/settings.json):
 *   data/map.pack          active downloaded SLIP pack (overrides bundled georgia.pack)
 *   data/map.json          metadata for data/map.pack ({ id, name, data, sha256, size, defaults })
 *   data/maps_catalog.json last fetched maps.json (so the list shows even when offline)
 *   data/map.pack.tmp      in-flight download (cleaned up on startup if power was cut)
 *
 * Downloads stream through zlib.createGunzip() straight to disk while verifying
 * SHA-256 and the SLIP magic header, keeping RAM usage tiny on Node 8. When
 * switching countries (or when disk quota is tight), the previous data/map.pack
 * is deleted before writing the new one; data/corrections.json is always kept.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const urlMod = require('url');
const zlib = require('zlib');
const { LimitPack } = require('./limitpack');

const DEFAULT_BASE = 'https://github.com/andreidemeshev-hub/nl-speed-limit/releases/download/maps/';
const DEFAULT_LIMITS = { living: 20, urban: 60, rural: 90, motorway: 110 };
const QUOTA_SAFE_BYTES = 48 * 1024 * 1024;   // delete old downloaded pack first if old + new exceeds this
const MAX_PACK_BYTES = 60 * 1024 * 1024;     // hard cap on uncompressed pack stream (protects car disk quota)
const MAX_REDIRECTS = 5;
const REQ_TIMEOUT_MS = 20000;
const AUTO_CHECK_MS = 6 * 3600 * 1000;

function writeWhole(file, text) {
    const tmp = file + '.' + process.pid + '.tmp';
    let fd = null;
    try {
        fd = fs.openSync(tmp, 'w');
        fs.writeSync(fd, text, 0, 'utf8');
        try { fs.fsyncSync(fd); } catch (e) { /* tmpfs / unsupported fs */ }
        fs.closeSync(fd);
        fd = null;
        fs.renameSync(tmp, file);
    } catch (e) {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e2) {} }
        try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
        throw e;
    }
}

function fsyncFile(file) {
    let fd = null;
    try {
        fd = fs.openSync(file, 'r+');
        fs.fsyncSync(fd);
    } catch (e) { /* ignore on fs without fsync */ } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e2) {} }
    }
}

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function isSlipPack(file) {
    try {
        const fd = fs.openSync(file, 'r');
        const b = Buffer.alloc(4);
        const n = fs.readSync(fd, b, 0, 4, 0);
        fs.closeSync(fd);
        return n === 4 && b.toString('ascii') === 'SLIP';
    } catch (e) { return false; }
}

function readPackMeta(file) {
    try {
        const p = LimitPack.open(file);
        const m = p.meta;
        p.close();
        return m;
    } catch (e) { return null; }
}

function fmtSize(bytes) {
    if (!bytes || bytes <= 0) return '';
    return bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

function normalizeDefaults(d) {
    if (!d || typeof d !== 'object') return Object.assign({}, DEFAULT_LIMITS);
    const num = (k) => (typeof d[k] === 'number' && isFinite(d[k]) && d[k] >= 0 ? d[k] : DEFAULT_LIMITS[k]);
    return { living: num('living'), urban: num('urban'), rural: num('rural'), motorway: num('motorway') };
}

/** Lazy-load clock-drift-safe HTTPS client from kit/runtime/tls_dates.js. */
let tlsDates = null;
function httpsClient() {
    if (!tlsDates) {
        try { tlsDates = require('./kit/tls_dates'); } catch (e) { tlsDates = require('https'); }
    }
    return tlsDates;
}

/** HTTP(S) GET following up to MAX_REDIRECTS redirects. Resolves with IncomingMessage. */
function httpGet(rawUrl, opts, depth) {
    const d = depth || 0;
    const o = opts || {};
    return new Promise((resolve, reject) => {
        let u;
        try { u = new urlMod.URL(rawUrl); } catch (e) { return reject(new Error('invalid URL')); }
        const isHttps = u.protocol === 'https:';
        const isLocalHttp = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
        if (!isHttps && !isLocalHttp) return reject(new Error('refused non-HTTPS URL'));
        const mod = isHttps ? httpsClient() : http;
        let settled = false, timer = null;
        const finish = (err, res) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (err) reject(err); else resolve(res);
        };
        const req = mod.get({
            hostname: u.hostname,
            port: u.port || (isHttps ? 443 : 80),
            path: u.pathname + u.search,
            headers: { 'User-Agent': 'idrive7-speed-limit/' + (o.version || '1') },
            timeout: REQ_TIMEOUT_MS,
        }, (res) => {
            const code = res.statusCode || 0;
            if ([301, 302, 303, 307, 308].indexOf(code) >= 0 && res.headers.location) {
                res.resume();
                if (d >= MAX_REDIRECTS) return finish(new Error('too many redirects'));
                let next;
                try { next = new urlMod.URL(res.headers.location, rawUrl).toString(); } catch (e) { return finish(new Error('invalid redirect URL')); }
                return httpGet(next, o, d + 1).then((r) => finish(null, r), (e) => finish(e));
            }
            if (code !== 200) {
                res.resume();
                return finish(new Error('HTTP ' + code));
            }
            finish(null, res);
        });
        if (o.onReq) o.onReq(req);
        timer = setTimeout(() => { try { req.abort(); } catch (e) {} finish(new Error('timed out')); }, REQ_TIMEOUT_MS);
        req.on('error', (e) => finish(e));
        req.on('timeout', () => { try { req.abort(); } catch (e) {} finish(new Error('timed out')); });
    });
}

class MapManager {
    constructor(opts) {
        const o = opts || {};
        this.dataDir = o.dataDir || '.';
        this.bundledPath = o.bundledPath || path.join(__dirname, 'netherlands.pack');
        this.baseUrl = String(o.baseUrl || process.env.SL_MAPS_BASE || DEFAULT_BASE).replace(/\/?$/, '/');
        this.uplink = o.uplink || null;
        this.log = o.log || { info() {}, warn() {}, error() {} };
        this.version = o.version || '';
        this._onlineOverride = o.online;        // optional () => bool for tests
        this.packFile = path.join(this.dataDir, 'map.pack');
        this.metaFile = path.join(this.dataDir, 'map.json');
        this.tmpFile = path.join(this.dataDir, 'map.pack.tmp');
        this.catalogFile = path.join(this.dataDir, 'maps_catalog.json');
        this.listeners = [];
        this.catalog = null;                    // cached maps.json ({ generated, maps: [...] })
        this.lastChecked = 0;
        this.busy = null;                       // null | { kind: 'check' | 'download', entry, pct, done, total, req, cancelled }
        this.message = '';                      // transient status / error text for SL_MAPS

        // Clean up any partial download left by an ignition-off / power cut
        try { if (fs.existsSync(this.tmpFile)) fs.unlinkSync(this.tmpFile); } catch (e) { /* ignore */ }
        const cached = readJson(this.catalogFile);
        if (cached && Array.isArray(cached.maps)) this.catalog = cached;
        this._active = this._probeActive();
    }

    onChange(fn) { this.listeners.push(fn); }
    _emit() { for (let i = 0; i < this.listeners.length; i++) { try { this.listeners[i](); } catch (e) {} } }

    isOnline() {
        if (typeof this._onlineOverride === 'function') return !!this._onlineOverride();
        if (process.platform === 'linux' && this.uplink && typeof this.uplink.isOnlineSync === 'function') {
            return this.uplink.isOnlineSync();
        }
        return true;
    }

    _probeActive() {
        if (isSlipPack(this.packFile)) {
            const saved = readJson(this.metaFile) || {};
            const meta = readPackMeta(this.packFile) || {};
            const st = (() => { try { return fs.statSync(this.packFile); } catch (e) { return null; } })();
            return {
                path: this.packFile,
                id: saved.id || meta.id || 'custom',
                name: saved.name || meta.region || 'Downloaded map',
                data: saved.data || meta.data || '',
                sha256: saved.sha256 || '',
                size: st ? st.size : (saved.size || 0),
                pieces: meta.pieces || 0,
                cameras: meta.cameras || 0,
                defaults: normalizeDefaults(saved.defaults || meta.defaults),
                bundled: false,
            };
        }
        if (this.bundledPath && isSlipPack(this.bundledPath)) {
            const meta = readPackMeta(this.bundledPath) || {};
            const st = (() => { try { return fs.statSync(this.bundledPath); } catch (e) { return null; } })();
            return {
                path: this.bundledPath,
                id: meta.id || 'netherlands',
                name: meta.region || 'Georgia',
                data: meta.data || '',
                sha256: '',
                size: st ? st.size : 0,
                pieces: meta.pieces || 0,
                cameras: meta.cameras || 0,
                defaults: normalizeDefaults(meta.defaults),
                bundled: true,
            };
        }
        return {
            path: null, id: '', name: '', data: '', sha256: '', size: 0, pieces: 0, cameras: 0,
            defaults: Object.assign({}, DEFAULT_LIMITS), bundled: false,
        };
    }

    active() { return this._active; }
    activePath() { return this._active.path; }
    defaults() { return Object.assign({}, this._active.defaults); }
    countries() { return (this.catalog && Array.isArray(this.catalog.maps)) ? this.catalog.maps : []; }

    /** Catalog entry for the currently installed country (or null). */
    currentEntry() {
        const id = this._active.id;
        return this.countries().find((m) => m.id === id) || null;
    }

    /** True when the catalog has a newer map for the currently installed country. */
    hasUpdate(entry) {
        const e = entry || this.currentEntry();
        if (!e || e.id !== this._active.id) return false;
        if (e.sha256 && this._active.sha256 && e.sha256 === this._active.sha256) return false;
        if (e.data && this._active.data && e.data > this._active.data) return true;
        if (e.sha256 && this._active.sha256 && e.sha256 !== this._active.sha256) return true;
        return false;
    }

    /** Quietly check maps.json when online and stale (only called while UI is open). */
    maybeAutoCheck() {
        if (this.busy || !this.isOnline()) return;
        if (Date.now() - this.lastChecked < AUTO_CHECK_MS) return;
        this.refreshCatalog({ silent: true }).catch(() => {});
    }

    async refreshCatalog(opts) {
        const silent = !!(opts && opts.silent);
        if (this.busy) return this.catalog;
        if (!this.isOnline()) {
            if (!silent) { this.message = 'Offline: connect internet in MGU Store (Wi-Fi or phone tether)'; this._emit(); }
            return null;
        }
        const job = this.busy = { kind: 'check', req: null, cancelled: false };
        if (!silent) { this.message = 'Checking GitHub for maps...'; this._emit(); }
        try {
            const url = new urlMod.URL('maps.json', this.baseUrl).toString();
            const res = await httpGet(url, { version: this.version, onReq: (r) => { job.req = r; } });
            const chunks = [];
            let total = 0;
            await new Promise((resolve, reject) => {
                let settled = false;
                const done = (err) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(bodyTimer);
                    if (err) { try { res.destroy(); } catch (e) {} reject(err); } else resolve();
                };
                const bodyTimer = setTimeout(() => done(new Error('catalog timed out')), REQ_TIMEOUT_MS);
                res.on('data', (d) => {
                    total += d.length;
                    if (total > 256 * 1024) return done(new Error('maps.json too large'));
                    chunks.push(d);
                });
                res.on('end', () => done(null));
                res.on('error', done);
                res.on('aborted', () => done(new Error('connection dropped')));
            });
            const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!j || j.schema !== 1 || !Array.isArray(j.maps)) throw new Error('invalid maps.json');
            this.catalog = j;
            this.lastChecked = Date.now();
            try { writeWhole(this.catalogFile, JSON.stringify(j, null, 1)); } catch (e) { /* read-only */ }
            const upd = this.hasUpdate();
            if (!silent) {
                const cur = this.currentEntry();
                this.message = upd && cur ? 'Update available for ' + cur.name + ' (' + cur.data + ')'
                    : j.maps.length + (j.maps.length === 1 ? ' country available' : ' countries available');
            }
            this.log.info('maps: catalog loaded (' + j.maps.length + ' entries' + (upd ? ', update available' : '') + ')');
            return j;
        } catch (e) {
            const msg = String(e && e.message || e);
            if (!silent) this.message = 'Check failed: ' + msg;
            this.log.warn('maps: catalog check failed: ' + msg);
            return null;
        } finally {
            if (this.busy === job) this.busy = null;
            this._emit();
        }
    }

    cancel() {
        if (!this.busy) return;
        this.busy.cancelled = true;
        if (this.busy.req) { try { this.busy.req.abort(); } catch (e) {} }
        if (this.busy.res) { try { this.busy.res.destroy(); } catch (e) {} }
        this.message = 'Download cancelled';
        this._emit();
    }

    /**
     * Download and activate a country/region pack from the catalog.
     * hooks: { beforeSwap: () => void, afterSwap: () => void }
     * Custom overrides in data/corrections.json are never modified.
     */
    async install(entry, hooks) {
        if (!entry || !entry.id || !(entry.url || entry.file)) return false;
        if (this.busy) return false;
        if (!this.isOnline()) {
            this.message = 'Offline: connect internet in MGU Store to download ' + entry.name;
            this._emit();
            return false;
        }
        const h = hooks || {};
        const job = this.busy = {
            kind: 'download', entry, pct: 0, done: 0, total: entry.gzSize || entry.size || 0,
            req: null, res: null, cancelled: false,
        };
        const existingBytes = !this._active.bundled ? (this._active.size || 0) : 0;
        let swappedOut = false;

        this.message = 'Downloading ' + entry.name + '...';
        this._emit();

        try {
            // Only delete the previous downloaded map up front when disk quota doesn't have room
            // for both copies during the download; otherwise swap atomically after SHA-256 passes
            // (data/corrections.json and data/settings.json are never touched).
            if (existingBytes > 0 && existingBytes + (entry.size || 0) > QUOTA_SAFE_BYTES) {
                if (h.beforeSwap) h.beforeSwap();
                swappedOut = true;
                try { fs.unlinkSync(this.packFile); } catch (e) { /* none */ }
                try { fs.unlinkSync(this.metaFile); } catch (e) { /* none */ }
                this.log.info('maps: freed previous map (' + this._active.id + ') before downloading ' + entry.id);
            }

            const targetUrl = new urlMod.URL(entry.url || entry.file, this.baseUrl).toString();
            const res = await httpGet(targetUrl, { version: this.version, onReq: (r) => { job.req = r; } });
            job.res = res;
            const totalHeader = Number(res.headers['content-length']) || 0;
            if (totalHeader > 0) job.total = totalHeader;

            const isGz = /\.gz($|\?)/i.test(entry.url || entry.file || '');
            const gzHash = crypto.createHash('sha256');
            const rawHash = crypto.createHash('sha256');
            const out = fs.createWriteStream(this.tmpFile);
            let rawBytes = 0, headBytes = Buffer.alloc(0), lastTick = 0;

            const maxRaw = entry.size > 0 ? Math.min(entry.size, MAX_PACK_BYTES) : MAX_PACK_BYTES;
            await new Promise((resolve, reject) => {
                let done = false, finished = false, closed = false, gunzip = null, idleTimer = null;
                const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };
                const fail = (err) => {
                    if (done) return;
                    done = true;
                    clearIdle();
                    try { res.destroy(); } catch (e) {}
                    try { if (gunzip) gunzip.destroy(); } catch (e) {}
                    let fin = false;
                    const endFail = () => { if (!fin) { fin = true; reject(err); } };
                    out.once('close', endFail);
                    setTimeout(endFail, 60);
                    try { out.destroy(); } catch (e) { endFail(); }
                };
                const succeed = () => {
                    if (done) return;
                    done = true;
                    clearIdle();
                    resolve();
                };
                out.on('close', () => { closed = true; if (finished) succeed(); });
                out.on('finish', () => { if (done) return; finished = true; clearIdle(); if (closed) succeed(); });
                const bumpIdle = () => {
                    clearIdle();
                    idleTimer = setTimeout(() => fail(new Error('download stalled')), REQ_TIMEOUT_MS);
                };
                bumpIdle();
                out.on('error', fail);
                res.on('error', fail);
                res.on('aborted', () => fail(new Error(job.cancelled ? 'cancelled' : 'connection dropped')));

                const onRawChunk = (chunk) => {
                    if (done) return;
                    if (headBytes.length < 4) headBytes = Buffer.concat([headBytes, chunk.slice(0, 4 - headBytes.length)]);
                    rawBytes += chunk.length;
                    if (rawBytes > maxRaw) return fail(new Error('size mismatch'));
                    rawHash.update(chunk);
                };

                if (isGz) {
                    gunzip = zlib.createGunzip();
                    gunzip.on('error', fail);
                    res.on('data', (chunk) => {
                        if (job.cancelled) return fail(new Error('cancelled'));
                        bumpIdle();
                        gzHash.update(chunk);
                        job.done += chunk.length;
                        const now = Date.now();
                        if (now - lastTick >= 400) {
                            lastTick = now;
                            job.pct = job.total ? Math.min(99, Math.round(100 * job.done / job.total)) : 0;
                            this.message = 'Downloading ' + entry.name + ': ' + (job.total ? job.pct + '% (' + fmtSize(job.done) + ' / ' + fmtSize(job.total) + ')' : fmtSize(job.done));
                            this._emit();
                        }
                    });
                    gunzip.on('data', onRawChunk);
                    res.pipe(gunzip).pipe(out);
                } else {
                    res.on('data', (chunk) => {
                        if (job.cancelled) return fail(new Error('cancelled'));
                        bumpIdle();
                        job.done += chunk.length;
                        onRawChunk(chunk);
                        const now = Date.now();
                        if (now - lastTick >= 400) {
                            lastTick = now;
                            job.pct = job.total ? Math.min(99, Math.round(100 * job.done / job.total)) : 0;
                            this.message = 'Downloading ' + entry.name + ': ' + (job.total ? job.pct + '%' : fmtSize(job.done));
                            this._emit();
                        }
                    });
                    res.pipe(out);
                }
            });

            if (job.cancelled) throw new Error('cancelled');
            if (headBytes.toString('ascii') !== 'SLIP') throw new Error('not a valid map pack');
            if (entry.size && rawBytes !== entry.size) throw new Error('size mismatch');
            const gotRaw = rawHash.digest('hex');
            if (entry.sha256 && gotRaw !== entry.sha256.toLowerCase()) throw new Error('checksum mismatch');
            if (isGz && entry.gzSha256 && gzHash.digest('hex') !== entry.gzSha256.toLowerCase()) throw new Error('download checksum mismatch');

            fsyncFile(this.tmpFile);
            if (!swappedOut && h.beforeSwap) { h.beforeSwap(); swappedOut = true; }
            fs.renameSync(this.tmpFile, this.packFile);
            const meta = readPackMeta(this.packFile) || {};
            const info = {
                id: entry.id,
                name: entry.name || meta.region || entry.id,
                data: entry.data || meta.data || '',
                sha256: gotRaw,
                size: rawBytes,
                defaults: normalizeDefaults(entry.defaults || meta.defaults),
            };
            writeWhole(this.metaFile, JSON.stringify(info, null, 1));
            this._active = this._probeActive();
            this.message = entry.name + ' installed (' + (info.data || fmtSize(rawBytes)) + ')';
            this.log.info('maps: installed ' + entry.id + ' (' + info.data + ', ' + fmtSize(rawBytes) + ')');
            if (h.afterSwap) h.afterSwap();
            return true;
        } catch (e) {
            try { if (fs.existsSync(this.tmpFile)) fs.unlinkSync(this.tmpFile); } catch (e2) { /* ignore */ }
            const msg = String(e && e.message || e);
            this.message = job.cancelled ? 'Download cancelled' : 'Download failed: ' + msg;
            this.log.warn('maps: install ' + entry.id + ' failed: ' + msg);
            this._active = this._probeActive();
            if (swappedOut && h.afterSwap) h.afterSwap();
            return false;
        } finally {
            if (this.busy === job) this.busy = null;
            this._emit();
        }
    }
}

module.exports = { MapManager, DEFAULT_BASE, DEFAULT_LIMITS, fmtSize, normalizeDefaults };
