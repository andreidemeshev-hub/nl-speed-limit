'use strict';
/**
 * ndw.js - live matrix-sign limits from NDW (Nationaal Dataportaal Wegverkeer). Node 8.
 *
 * The static OSM pack (limitpack.js + matcher.js) knows the normal limit of a road. On the Dutch motorways the
 * matrix signs (matrixborden) above the lanes lower it in busy times, and those values are not in OpenStreetMap.
 * NDW publishes the current state of every sign, free and without a key:
 *
 *   https://opendata.ndw.nu/Matrixsignaalinformatie.xml.gz   (~1 MB, updated every minute)
 *
 * Its events carry <sign_id><uuid> and either the sign's place (<lanelocation>: road, carriageway, lane, km) or its
 * current picture (<display>: speedlimit, lane_closed, lane_open, blank ...). The place is given in kilometrage
 * only, so the app ships a table of the sign coordinates built from NDW's monthly shapefile of the same signs
 * (tools/build_msi.py -> data/msi.json.gz): uuid, road, carriageway, lane, km, lat, lon, bearing.
 *
 * What this module does:
 *   - locate({ lat, lon }) -> { road, carriageway, km, gantry } | null  (nearest segment between two gantries of
 *     one carriageway; R = km counts up, L = km counts down)
 *   - limit(loc) -> { limit, flashing, redRing, road, carriageway, km, lanes } | null  (most common speedlimit
 *     among the gantry's open lanes; a blank or lane_open display is null: the road's normal limit applies)
 *   - poll(now, wanted) -> fetch the feed at most every POLL_MS while `wanted` (the car is on a matrix road),
 *     parse it, write a small cache (data/ndw-feed.json) and keep the last good snapshot on disk for the next start
 *
 * Freshness: a snapshot older than STALE_MS (5 min) is not used: a dead connection shows the map's limit again,
 * never a stale sign.
 *
 * Feed and table are public (CC0 / ODbL for the shapefile), no account, no key.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const https = require('https');

const FEED_URL = 'https://opendata.ndw.nu/Matrixsignaalinformatie.xml.gz';
const POLL_MS = 90000;          // while the car is on a matrix road
const RETRY_MS = 300000;        // after a failed fetch (NDW rate-limits: do not hammer)
const STALE_MS = 5 * 60 * 1000; // show live signs only while the snapshot is this fresh
const DATA_RADIUS = 250;        // m: how far a sign may be from the car to pick the road
const SEG_MAX = 45;             // m: the car must be this close to the carriageway's line (gantry to gantry); 150 picked up the N14 from a driveway 160 m away
const HEADING_MAX = 70;         // deg: a carriageway whose travel direction is this far off the car's heading is not the car's
const FLIP_MARGIN = 25;         // m: stay on the current carriageway while it is within this of the nearest one

/** kit/pack: beside the app in the built package, in kit/runtime in the source tree. */
function openPack(dir) {
    let mod;
    try { mod = require('./kit/pack'); } catch (e) { mod = require('../../kit/runtime/pack'); }
    return mod.open(dir);
}

function meters(lat1, lon1, lat2, lon2) {
    const p = Math.PI / 180;
    return {
        x: (lon2 - lon1) * p * Math.cos((lat1 + lat2) / 2 * p) * 6371000,
        y: (lat2 - lat1) * p * 6371000,
    };
}

function projectOnSegment(px, py, ax, ay, bx, by) {
    const vx = bx - ax, vy = by - ay;
    const L2 = vx * vx + vy * vy;
    let t = L2 ? ((px - ax) * vx + (py - ay) * vy) / L2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const qx = ax + t * vx, qy = ay + t * vy;
    return { t, dist: Math.hypot(px - qx, py - qy) };
}

/** Compass bearing from a to b, degrees clockwise from north. */
function bearingDeg(a, b) {
    const p1 = a.lat * Math.PI / 180, p2 = b.lat * Math.PI / 180, dl = (b.lon - a.lon) * Math.PI / 180;
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
function angDiff(a, b) { let d = Math.abs((((a - b) % 360) + 360) % 360); return d > 180 ? 360 - d : d; }

/** Parse the Matrixsignaalinformatie XML: uuid -> { display: { type, value, flashing, redRing }, ts }. */
function parseFeed(xml) {
    const out = new Map();
    const re = /<event>([\s\S]*?)<\/event>/g;
    let m;
    while ((m = re.exec(xml)) !== null) {
        const ev = m[1];
        const id = /<sign_id><uuid>([^<]+)<\/uuid><\/sign_id>/.exec(ev);
        if (!id) continue;
        const dm = /<display>([\s\S]*?)<\/display>/.exec(ev);
        if (!dm) continue;
        const d = dm[1];
        let display;
        const sm = /<speedlimit([^>]*)>([^<]*)<\/speedlimit>/.exec(d);
        if (sm) {
            const v = parseInt(sm[2], 10);
            if (v > 0) display = { type: 'speedlimit', value: v, flashing: /flashing="true"/.test(sm[1]), redRing: /red_ring="true"/.test(sm[1]) };
        } else if (/<lane_closed\/>/.test(d)) display = { type: 'lane_closed' };
        else if (/<lane_closed_ahead\/>/.test(d)) display = { type: 'lane_closed_ahead' };
        else if (/<lane_open\/>/.test(d)) display = { type: 'lane_open' };
        else if (/<restriction_end\/>/.test(d)) display = { type: 'restriction_end' };
        else if (/<blank/.test(d)) display = { type: 'blank' };
        if (!display) continue;
        const ts = (/<ts_event>([^<]+)<\/ts_event>/.exec(ev) || [0, ''])[1];
        let rec = out.get(id[1]);
        if (!rec || ts >= rec.ts) out.set(id[1], { display, ts });
    }
    return out;
}


/** One line of lanes for logs and the page: "1:80 2:80 3:50" (lane 1 = leftmost). */
function laneNote(l) {
    if (!l || !l.lanes) return '';
    return l.lanes.map((e) => e.lane + ':' + (
        e.state === 'limit' ? e.value :
        e.state === 'closed' ? 'closed' :
        e.state === 'closed_ahead' ? 'closed ahead' :
        e.state === 'blank' ? 'blank' :
        e.state === 'open' ? 'open' : '-')).join(' ');
}

class NdwLayer {
    /**
     * opts: { dataPath, cachePath, log, feedUrl, pollMs, retryMs, staleMs, fetch }
     *   fetch(url) -> Promise<Buffer>   (tests pass a local reader; the app uses https)
     */
    constructor(opts) {
        const o = opts || {};
        this.dataDir = o.dataDir || path.join(__dirname, 'data');
        this.cachePath = o.cachePath || path.join(__dirname, 'data', 'ndw-feed.json');
        this.log = o.log || { info() {}, warn() {} };
        this.feedUrl = o.feedUrl || FEED_URL;
        this.pollMs = o.pollMs || POLL_MS;
        this.retryMs = o.retryMs || RETRY_MS;
        this.staleMs = o.staleMs || STALE_MS;
        this.fetchImpl = o.fetch || null;
        this.gantries = [];             // [{ road, cw, km, lat, lon, lanes: [{ lane, uuid }] }]
        this.byRoad = new Map();        // 'road|cw' -> sorted gantries
        this.roads = new Set();         // roads that have matrix signs (A2, A12, N242 ...)
        this.feed = new Map();          // uuid -> { display, ts } (current snapshot)
        this.feedAt = 0;                // when the snapshot was fetched (ms)
        this.feedFileAt = 0;            // snapshot time written in the cache file
        this.lastTry = 0;
        this.pending = false;
        this.loaded = false;
        this.blockedUntil = 0;           // HTTP 429: no requests until this time
        this.lastKey = null;             // carriageway picked last time (hysteresis)
    }

    /** Load the sign table (data/msi.json.gz) and the cached snapshot. Safe to call once at app start. */
    load() {
        if (this.loaded) return this;
        try {
            const doc = openPack(this.dataDir).json('msi.json');
            const map = new Map();
            for (const row of doc.signs) {
                const uuid = row[0], road = row[1], cw = row[2], lane = row[3], km = row[4], lat = row[5], lon = row[6];
                const key = road + '|' + cw + '|' + km.toFixed(2);
                let g = map.get(key);
                if (!g) {
                    g = { road, cw, km, lat, lon, sumLat: 0, sumLon: 0, n: 0, lanes: [] };
                    map.set(key, g);
                }
                g.lanes.push({ lane, uuid });
                g.sumLat += lat; g.sumLon += lon; g.n++;
            }
            this.gantries = Array.from(map.values());
            for (const g of this.gantries) {
                // one point per gantry: the middle of its signs
                g.lat = g.sumLat / g.n; g.lon = g.sumLon / g.n;
                delete g.sumLat; delete g.sumLon; delete g.n;
                const k = g.road + '|' + g.cw;
                if (!this.byRoad.has(k)) this.byRoad.set(k, []);
                this.byRoad.get(k).push(g);
                this.roads.add(g.road);
            }
            for (const arr of this.byRoad.values()) arr.sort((a, b) => a.km - b.km);
            this.loaded = true;
            this.log.info('ndw: ' + this.gantries.length + ' gantries on ' + this.roads.size + ' roads');
        } catch (e) {
            this.log.warn('ndw: sign table not loaded: ' + (e && e.message));
        }
        try {
            const c = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
            this.feedFileAt = c.at || 0;
            const feed = new Map();
            for (const [uuid, d] of Object.entries(c.signs || {})) feed.set(uuid, d);
            this.feed = feed;
            this.feedAt = this.feedFileAt;
            this.log.info('ndw: cached snapshot ' + (this.feed.size) + ' signs, age ' + Math.round((Date.now() - this.feedAt) / 1000) + ' s');
        } catch (e) { /* no cache yet */ }
        return this;
    }

    /** True when the road has matrix signs and the snapshot is fresh enough to use. */
    hasLive(road) {
        return !!(road && this.roads.has(road) && this.feed.size && (Date.now() - this.feedAt) < this.staleMs);
    }

    /**
     * Locate the car on the matrix network. fix: { lat, lon, heading? }.
     * The two carriageways run side by side (5-15 m apart), so the nearest one flips with GNSS noise. When the
     * heading is known the carriageway the car is driving along wins (R counts up, L counts down); once picked it
     * stays while it is still a sensible match (hysteresis).
     */
    locate(fix) {
        if (!this.loaded || !fix || fix.lat == null || fix.lon == null) return null;
        const lat = fix.lat, lon = fix.lon;
        const hdg = typeof fix.heading === 'number' && isFinite(fix.heading) ? ((fix.heading % 360) + 360) % 360 : null;
        const best = new Map();
        for (const g of this.gantries) {
            const p = meters(lat, lon, g.lat, g.lon);
            const d = Math.hypot(p.x, p.y);
            if (d > DATA_RADIUS) continue;
            const k = g.road + '|' + g.cw;
            if (!best.has(k) || d < best.get(k)) best.set(k, d);
        }
        if (!best.size) return null;
        const cands = [];
        for (const key of best.keys()) {
            const gs = this.byRoad.get(key);
            if (!gs || gs.length < 2) continue;
            let seg = null;
            for (let i = 0; i + 1 < gs.length; i++) {
                const a = gs[i], b = gs[i + 1];
                const A = meters(lat, lon, a.lat, a.lon);
                const B = meters(b.lat, b.lon, a.lat, a.lon);
                const pr = projectOnSegment(0, 0, A.x, A.y, A.x + B.x, A.y + B.y);
                if (!seg || pr.dist < seg.dist) seg = { i, t: pr.t, dist: pr.dist };
            }
            if (!seg || seg.dist > SEG_MAX) continue;
            const a = gs[seg.i], b = gs[seg.i + 1];
            const up = /\|R$/.test(key), rl = /\|[RL]$/.test(key);
            const bearing = rl ? (up ? bearingDeg(a, b) : bearingDeg(b, a)) : null;    // km runs up on R, down on L
            cands.push({ key, seg, up, bearing });
        }
        if (!cands.length) return null;
        let pool = cands;
        if (hdg !== null) {
            const along = cands.filter((c) => c.bearing === null || angDiff(c.bearing, hdg) <= HEADING_MAX);
            if (along.length) pool = along;        // heading only narrows: a sharp turn never loses the road
        }
        pool.sort((x, y) => x.seg.dist - y.seg.dist);
        let pick = pool[0];
        if (this.lastKey) {
            for (const c of pool) if (c.key === this.lastKey && c.seg.dist <= pick.seg.dist + FLIP_MARGIN) { pick = c; break; }
        }
        this.lastKey = pick.key;
        const gs = this.byRoad.get(pick.key);
        const a = gs[pick.seg.i], b = gs[pick.seg.i + 1];
        const est = a.km + (b.km - a.km) * pick.seg.t;
        let cur = null;
        for (const g of gs) {
            if (pick.up) { if (g.km <= est + 1e-6) cur = g; }
            else if (g.km >= est - 1e-6) { cur = g; break; }
        }
        if (!cur) cur = pick.up ? gs[0] : gs[gs.length - 1];
        return { road: cur.road, cw: cur.cw, km: est, gantry: cur };
    }

    /**
     * The gantry's current picture, lane by lane (lane 1 = leftmost, as NDW's DATEX II profile numbers them).
     * Returns null when no lane shows a speed limit (blank lanes: the road's normal limit applies).
     *   limit     the value of most open lanes; on a tie the lower (stricter) one
     *   lanes     [{ lane, state: 'limit'|'closed'|'closed_ahead'|'open'|'blank'|'none', value, flashing, redRing }]
     *   differ    open lanes show more than one limit;  closed = lanes showing lane_closed(_ahead)
     */
    limit(loc) {
        if (!loc || !this.feed.size || (Date.now() - this.feedAt) >= this.staleMs) return null;
        const lanes = [];
        for (const s of loc.gantry.lanes) {
            const rec = this.feed.get(s.uuid);
            const d = rec && rec.display;
            let e = { lane: s.lane, state: 'none' };
            if (d) {
                if (d.type === 'speedlimit' && d.value > 0) e = { lane: s.lane, state: 'limit', value: d.value, flashing: !!d.flashing, redRing: !!d.redRing };
                else if (d.type === 'lane_closed') e = { lane: s.lane, state: 'closed' };
                else if (d.type === 'lane_closed_ahead') e = { lane: s.lane, state: 'closed_ahead' };
                else if (d.type === 'lane_open') e = { lane: s.lane, state: 'open' };
                else if (d.type === 'blank') e = { lane: s.lane, state: 'blank' };
            }
            lanes.push(e);
        }
        lanes.sort((a, b) => a.lane - b.lane);
        const opened = lanes.filter((e) => e.state === 'limit');
        if (!opened.length) return null;
        const cnt = new Map();
        let flashing = false, redRing = false, closed = 0, min = null, max = null;
        for (const e of lanes) if (e.state === 'closed' || e.state === 'closed_ahead') closed++;
        for (const e of opened) {
            cnt.set(e.value, (cnt.get(e.value) || 0) + 1);
            if (e.flashing) flashing = true;
            if (e.redRing) redRing = true;
            if (min === null || e.value < min) min = e.value;
            if (max === null || e.value > max) max = e.value;
        }
        let best = null;
        for (const [v, c] of cnt) if (!best || c > best.c || (c === best.c && v < best.v)) best = { v, c };
        return { limit: best.v, flashing, redRing, road: loc.gantry.road, carriageway: loc.gantry.cw, km: loc.km,
            liveLanes: opened.length, closed, differ: min !== max, min, max, lanes };
    }

    /** Fetch the feed now (async). Keeps the old snapshot on any failure. */
    async fetchNow(now) {
        if (this.pending) return;
        this.pending = true;
        this.lastTry = now || Date.now();
        try {
            const buf = this.fetchImpl
                ? await this.fetchImpl(this.feedUrl)
                : await httpsGet(this.feedUrl, 20000);
            const xml = zlib.gunzipSync(buf).toString('utf8');
            const feed = parseFeed(xml);
            if (feed.size < 100) throw new Error('feed too small: ' + feed.size);
            this.feed = feed;
            this.feedAt = Date.now();
            this.log.info('ndw: feed ' + feed.size + ' signs');
            this._saveCache();
        } catch (e) {
            const msg = String(e && e.message);
            if (/HTTP 429/.test(msg)) {
                this.blockedUntil = Date.now() + 15 * 60 * 1000;
                this.log.warn('ndw: feed rate-limited (HTTP 429), backing off 15 min');
            } else {
                this.log.warn('ndw: feed failed: ' + msg);
                if (/^HTTP /.test(msg)) this._dnsNote();
            }
        } finally {
            this.pending = false;
        }
    }

    /** Call on every tick: fetches when the car is on a matrix road and the snapshot is getting old. */
    poll(now, wanted) {
        if (!wanted || this.pending || !this.loaded) return;
        if (now < this.blockedUntil) return;
        const age = now - this.feedAt;
        const since = now - this.lastTry;
        if (age >= this.pollMs && since >= (age > this.staleMs ? this.retryMs : 0)) this.fetchNow(now);
    }

    _dnsNote() {
        try {
            const host = require('url').parse(this.feedUrl).hostname;
            require('dns').lookup(host, (e, a) => this.log.warn('ndw: dns ' + host + ' -> ' + (e ? e.message : a)));
        } catch (e) { /* a diagnostic, never a failure */ }
    }

    _saveCache() {
        try {
            const signs = {};
            for (const [uuid, rec] of this.feed) signs[uuid] = rec;
            fs.writeFileSync(this.cachePath, JSON.stringify({ at: this.feedAt, signs }));
        } catch (e) { /* cache is best effort */ }
    }
}

let tlsDates = null;
/** The kit's clock-drift-safe HTTPS client (head unit clock may be days off); plain https elsewhere. */
function httpsClient() {
    if (!tlsDates) {
        try { tlsDates = require('./kit/tls_dates'); } catch (e) { tlsDates = require('https'); }
    }
    return tlsDates;
}

/* The request path of a url.parse() result: its search is null without a query, and + null would write "null" */
function httpsPath(u) { return u.pathname + (u.search || ''); }

function httpsGet(url, timeoutMs, depth) {
    const d = depth || 0;
    return new Promise((resolve, reject) => {
        const u = require('url').parse(url);
        if (u.protocol !== 'https:') return reject(new Error('refused non-HTTPS URL'));
        const mod = httpsClient();
        const req = mod.get({
            hostname: u.hostname,
            port: u.port || 443,
            path: httpsPath(u),
            headers: { 'User-Agent': 'nl-speed-limit/1', 'Accept': '*/*' },
            timeout: timeoutMs || 20000,
        }, (res) => {
            const code = res.statusCode || 0;
            if ([301, 302, 303, 307, 308].indexOf(code) >= 0 && res.headers.location && d < 3) {
                res.resume();
                const next = require('url').resolve(url, res.headers.location);
                return httpsGet(next, timeoutMs, d + 1).then(resolve, reject);
            }
            if (code !== 200) {
                const bits = [];
                res.on('data', (c) => { if (bits.length < 2) bits.push(c); });
                res.on('end', () => reject(new Error('HTTP ' + code + ' srv=' + (res.headers.server || '-') +
                    ' ct=' + (res.headers['content-type'] || '-') + ' loc=' + (res.headers.location || '-') +
                    ' body=' + Buffer.concat(bits).toString('utf8').replace(/\s+/g, ' ').slice(0, 120))));
                return;
            }
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', reject);
        });
        req.on('error', reject);
    });
}

module.exports = { NdwLayer, parseFeed, meters, projectOnSegment, laneNote, FEED_URL, httpsPath };
