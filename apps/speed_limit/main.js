'use strict';
/**
 * Speed Limit - the speed limit of the road the car is on, on the cluster's map and the head-up display, from an
 * offline OpenStreetMap pack (georgia.pack, kit/tools/pack_sli.py). Read only: it subscribes to the car's position,
 * speed and power state and writes nothing to any unit.
 *
 * Starts with the car (app.json "autostart": background() runs without screens). It works only while it is shown
 * somewhere (setting "Show on": Cluster, HUD, or both) and the car is on (power state 7 ignition, 8 starting,
 * 10 drive-ready, 12 ending): then it matches the position to a road twice a second (every 2 s, without matching
 * again, while standing still) and
 * shows the limit. Otherwise it idles: the position and speed subscriptions are dropped, the map file is closed,
 * the cluster-render connection goes (the HUD and the cluster are given back) and no timer runs; only the power
 * state stays subscribed, so it wakes with the car.
 *
 * The app's page is the HMI's own list (no GPU renderer), laid out as Maps on cluster's (below). Its settings are
 * app.json "hidden" ones: the page itself shows and changes them.
 *
 * In the car: the driver corrects the limit of the road the car is on (fixes.js, data/corrections.json, kept by app
 * updates and new maps), and the drive log (setting "driveLog") writes a line to the app's log each time the road or
 * the limit changes; the page's "Show the log as QR codes" puts the log on screen for a phone photo (qrlog.js).
 */
const path = require('path');
const mgu = require('./kit/mgu');
const Car = require('./kit/car');
const { LimitPack } = require('./limitpack');
const { Matcher } = require('./matcher');
const { Position, DemoDrive } = require('./position');
const { Cameras, camText } = require('./cameras');
const { Outputs, TARGETS } = require('./outputs');
const { Fixes } = require('./fixes');
const { NdwLayer, laneNote } = require('./ndw');
const { unmerc } = require('./limitpack');
const { MAIN: PREVIEWS, HINTS, FIXV } = require('./previews');
const { MapManager, fmtSize } = require('./maps');

const APP_ID = 'speed_limit';
const PACK = path.join(__dirname, 'netherlands.pack');
const TICK_MS = 500;            // driving: twice a second
const STILL_MS = 2000;          // standing still (a light, a jam): every 2 s
const BOOT_WAIT_MS = 5000;      // at start-up, the time the power state has to arrive before the app runs without it
const VIEW_HOLD_MS = 8000;
const NDW_HOLD_MS = 5000;          // keep the matrix road for this long when the car crosses a gap between gantries
const ACTIVE = { 7: true, 8: true, 10: true, 12: true };
const DRIVE_LOG_PER_MIN = 40;   // the drive log's most lines a minute (a road that flips back and forth)

/* ---------- the engine: runs with or without the app's screens ---------- */
class Engine {
    constructor(bg) {
        this.log = bg.log;
        this.settings = bg.settings;
        this.signals = bg.signals;
        this.maps = new MapManager({
            dataDir: bg.dataDir || '.',
            bundledPath: PACK,
            uplink: bg.uplink || null,
            log: bg.log,
            version: (bg.spec && bg.spec.version) || '',
        });
        this.pack = null;               // open only while active
        this.matcher = null;
        this.meta = null;               // the active map's META (its date and region, for the page)
        this.packError = '';
        this._swapping = false;
        this._probeMap();
        this.fixes = new Fixes(path.join(bg.dataDir || '.', 'corrections.json'), this.log);
        if (this.fixes.count) this.log.info('corrections: ' + this.fixes.count + (this.fixes.count === 1 ? ' road' : ' roads'));
        this.drive = { key: '', minute: 0, n: 0 };   // the drive log's last line and its lines this minute
        this.position = new Position(this.signals, this.log);
        this.outputs = new Outputs(APP_ID, this.log, this.settings);
        this.demoOn = this.settings.get('demo') === 'on';   // the PC's emulator and preview; never set in a car
        this.demo = null;
        this.condition = undefined;
        this.carOn = undefined;         // from the power state; undefined: not known (then it runs)
        this.active = false;
        this.timer = null;
        this.bootTimer = null;
        this.res = null;
        this.view = null;
        this.viewAt = 0;
        this.speed = null;
        this.fix = null;
        this.cams = null;               // speed cameras ahead (the pack's), while active
        this.camera = null;             // { dist, ms } of the one ahead
        this.ndw = new NdwLayer({       // live matrix signs (NL): NDW feed + sign table
            dataDir: path.join(__dirname, 'data'),
            cachePath: path.join(bg.dataDir || '.', 'ndw-feed.json'),
            log: this.log,
        });
        this.ndw.load();
        this.ndwLoc = null;             // where the car is on the matrix network
        this._ndwKey = '';              // last logged NDW state
        this.ndwLimit = null;           // what the last gantry's signs show
        this.listeners = [];
        this.settings.onChange((k) => {
            if (k === 'show') this._evaluate();
            if (/^def/.test(k) && this.matcher) this.matcher.setDefaults(this.defaults());
            if (this.active) this.outputs.update(this.view, Date.now());
            this._changed();
        });
        this.maps.onChange(() => this._changed());
    }

    _probeMap() {
        const file = this.maps.activePath();
        this.meta = null;
        this.packError = '';
        if (!file) { this.packError = 'no map installed'; return; }
        try {
            const p = LimitPack.open(file);
            this.meta = p.meta;
            this.log.info('map: ' + p.describe() + (this.maps.active().bundled ? ' (built-in)' : ' (downloaded)'));
            p.close();
        } catch (e) {
            this.packError = String(e.message || e);
            this.log.error('map: ' + this.packError);
        }
    }

    /** Download & activate a country/update from the OTA catalog while keeping corrections.json intact. */
    installMap(entry) {
        return this.maps.install(entry, {
            beforeSwap: () => {
                this._swapping = true;
                if (this.active) this._setActive(false);
            },
            afterSwap: () => {
                this._swapping = false;
                this._probeMap();
                this._evaluate();
                this._changed();
            },
        });
    }

    defaults() {
        // Use the active country's legal defaults (e.g. Georgia 20/60/90/110, Germany 7/50/100/0)
        return this.maps.defaults();
    }

    async start() {
        // the power state: the one subscription kept while idle
        const sub = await Promise.resolve(this.signals.watch('de.bmw.infrastructure.VehicleCondition', '1', {
            VehicleCondition: (v) => this._condition(Car.conditionOf(v && v.statusConditionVehicle)),
        }, this.log)).catch((e) => ({ error: String(e) }));
        if (this.demoOn) { this.log.info('demo drive (no car)'); this.carOn = true; } else if (sub && sub.error) this.log.warn('power state not available (' + sub.error + '): running while the app runs');
        else if (this.condition === undefined) {
            // the head unit starting up: wait for the power state before running (a parked car's start-up then never
            // opens the map or subscribes to anything); without one after BOOT_WAIT_MS, run while the app runs
            this.bootTimer = setTimeout(() => { this.bootTimer = null; this._evaluate(); }, BOOT_WAIT_MS);
            return;
        }
        this._evaluate();
    }

    enabled() { return this.settings.get('show') !== 'off'; }

    /** Run while shown somewhere and the car is on (or its state is not known). */
    _evaluate() { if (!this.bootTimer && !this._swapping) this._setActive(this.enabled() && this.carOn !== false && !this.packError); }

    _condition(c) {
        if (c === undefined || c === this.condition) return;
        this.condition = c;
        if (this.bootTimer) { clearTimeout(this.bootTimer); this.bootTimer = null; }
        if (!this.demoOn) this.carOn = !!ACTIVE[c];
        this._evaluate();
    }

    _setActive(on) {
        if (on === this.active) return;
        this.active = on;
        if (on) {
            const file = this.maps.activePath();
            if (!file) { this.packError = 'no map installed'; this.active = false; return; }
            this.log.info('on: matching');
            try {
                this.pack = LimitPack.open(file);
                this.matcher = new Matcher(this.pack, { defaults: this.defaults(), fixes: this.fixes });
                this.cams = new Cameras(this.pack.cameras);
                if (this.demoOn) this.demo = new DemoDrive(this.pack, { way: this.settings.get('demoWay'), speed: this.settings.get('demoSpeed') });
            } catch (e) { this.packError = String(e.message || e); this.log.error('map: ' + this.packError); this.active = false; return; }
            if (!this.demoOn) this.position.start().catch((e) => this.log.warn('position: ' + e));
            this.outputs.start();
            this._schedule(0);
        } else {
            this.log.info((this._swapping ? 'map swap' : (this.enabled() ? 'car off' : 'switched off')) + ': idle (subscriptions dropped, map closed, HUD and cluster given back)');
            clearTimeout(this.timer); this.timer = null;
            this.position.stop().catch(() => {});
            this.outputs.stop();
            if (this.pack) this.pack.close();
            this.pack = null; this.matcher = null; this.demo = null; this.cams = null; this.camera = null;
            this.view = null; this.res = null; this.fix = null; this.speed = null;
        }
        this._changed();
    }

    /** The next tick: twice a second while driving, every 2 s while standing still; none while idle. */
    _schedule(ms) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { this.timer = null; if (this.active) { this._tick(); if (this.active) this._schedule(this._still() ? STILL_MS : TICK_MS); } }, ms);
    }

    /** Standing still on a matched road: nothing to match again (the position only wanders). */
    _still() { return this.speed !== null && this.speed < 2 && !!this.fix && !!this.res && this.res.state === 'match'; }

    _tick() {
        const now = Date.now();
        if (!this.demo) { this.position.poll(now); this.outputs.tick(now); } else this.outputs.tick(now);
        this.fix = this.demo ? this.demo.fix(now) : this.position.fix(now);
        this.speed = this.demo ? this.demo.speedKmh(now) : this.position.speedKmh(now);
        if (!this._still()) this.res = this.matcher.update(this.fix, now);
        this._ndwTick(now);
        // a speed camera ahead (setting "cameras"): a few multiplications per camera near the car
        this.camera = this.cams && this.settings.get('cameras') !== 'off' ? this.cams.update(this.fix, this.matcher.heading, now) : null;
        this._decide(now);
        this.outputs.update(this.view, now);
        if (this.settings.get('driveLog') !== false) this._driveLog(now);
        this._changed();
    }

    /** Live matrix signs (NDW): locate on the matrix network, poll the feed while on it, read the last gantry. */
    _ndwTick(now) {
        if (this.demo || this.settings.get('ndw') === 'off' || !this.fix) { this.ndwLoc = null; this.ndwLimit = null; return; }
        const loc = this.ndw.locate(this.fix);
        if (loc) { this.ndwLoc = loc; this.ndwAt = now; }
        else if (!(this.ndwLoc && now - this.ndwAt < NDW_HOLD_MS)) { this.ndwLoc = null; this.ndwAt = 0; }   // a gap between gantries at an interchange is not the end of the road
        this.ndw.poll(now, !!this.ndwLoc && (this.speed === null || this.speed >= 20));  // no feed requests while parked
        this.ndwLimit = this.ndwLoc ? this.ndw.limit(this.ndwLoc) : null;
        const laneExtra = this.ndwLimit && (this.ndwLimit.differ || this.ndwLimit.closed) ? ' lanes ' + laneNote(this.ndwLimit) : '';
        const key = this.ndwLoc ? this.ndwLoc.road + '|' + this.ndwLoc.cw + '|' + (this.ndwLimit ? this.ndwLimit.limit : '-') + laneExtra : '';
        if (key !== this._ndwKey) {
            this._ndwKey = key;
            if (this.ndwLoc) this.log.info('ndw: ' + this.ndwLoc.road + ' ' + this.ndwLoc.cw + ' km ' + this.ndwLoc.km.toFixed(1) +
                (this.ndwLimit ? ' live ' + this.ndwLimit.limit + ' km/h' + laneExtra : ' no matrix limit (map limit applies)'));
            else this.log.info('ndw: off the matrix network');
        }
    }

    /** The drive log: a line when the road, its limit or what is shown changes (a few a minute), for a report. */
    _driveLog(now) {
        const r = this.res, v = this.view, f = this.fix;
        const lim = (o) => (o && o.limit ? o.limit + (o.corrected ? 'c' : o.inferred ? 'd' : '') : '-');
        const key = (r ? r.state + ' way ' + (r.way || '-') + ' ' + lim(r) : 'none') + ' shown ' + lim(v) + (v && v.camera ? ' cam' : '') + (v && v.ndw ? ' ndw ' + v.ndw.road + '@' + v.ndw.km.toFixed(1) : '');
        if (key === this.drive.key) return;
        const minute = Math.floor(now / 60000);
        if (minute !== this.drive.minute) { this.drive.minute = minute; this.drive.n = 0; }
        if (++this.drive.n > DRIVE_LOG_PER_MIN) return;
        this.drive.key = key;
        let at = '';
        if (f) {
            const ll = f.lat != null ? [f.lat, f.lon] : unmerc(f.x, f.y);
            at = ' at ' + ll[0].toFixed(5) + ',' + ll[1].toFixed(5) + (this.matcher && this.matcher.heading != null ? ' h' + Math.round(this.matcher.heading) : '') +
                (this.speed != null ? ' ' + Math.round(this.speed) + 'km/h' : '') + (f.source ? ' ' + f.source : '') + (r && r.dist != null ? ' ' + Math.round(r.dist) + 'm off' : '');
        }
        this.log.info('drive: ' + key + (r && r.corrected ? ' (map ' + (r.mapLimit || '-') + (r.mapInferred ? 'd' : '') + ')' : '') + at);
    }

    /** The road the car is on now, for a correction: { way, dir, P } or null. */
    road() {
        const r = this.res;
        if (!this.active || !this.pack || !r || !r.way || r.piece < 0 || (r.state !== 'match' && r.state !== 'hold')) return null;
        return { way: r.way, dir: r.dir, P: this.pack.piece(r.piece) };
    }

    /** Correct the limit of the road the car is on (0: back to the map's). Both directions unless the map gives the
     * two directions different limits (then the one driven). -> true when done. */
    correct(kmh) {
        const rd = this.road();
        if (!rd) return false;
        if (!kmh) { this.fixes.remove(rd.way, 'back to the map on the page'); this._refresh(); return true; }
        const { limitOf } = require('./matcher');
        const d = this.defaults(), same = (rd.P.flags & 1) || rd.dir === 0 || limitOf(rd.P, 1, d).limit === limitOf(rd.P, -1, d).limit;
        const old = this.fixes.get(rd.way) || { f: 0, b: 0 };
        const f = same || rd.dir > 0 ? kmh : old.f, b = same || rd.dir < 0 ? kmh : old.b;
        const ll = this.fix ? (this.fix.lat != null ? [this.fix.lat, this.fix.lon] : unmerc(this.fix.x, this.fix.y)) : null;
        this.fixes.set(rd.way, f, b, ll ? { lat: ll[0], lon: ll[1] } : null);
        this._refresh();
        return true;
    }
    /**
     * Enrich every saved correction with what the map pack says for that road
     * ({ way, f, b, lat, lon, at, map, oneway }). Opens the pack briefly if idle.
     */
    enrichFixes() {
        const list = this.fixes.list;
        if (!list.length) return [];
        const { limitOf } = require('./matcher'), { merc, groundScale } = require('./limitpack');
        let pack = this.pack, opened = false;
        const file = this.maps.activePath();
        try { if (!pack && file) { pack = LimitPack.open(file); opened = true; } } catch (e) { pack = null; }
        const d = this.defaults(), lim = (L) => (L.limit || 0) + (L.inferred ? 'd' : '');
        const out = list.map((r) => {
            let map = null, oneway = null;
            if (pack && r.lat != null) {
                const xy = merc(r.lat, r.lon), ids = pack.near(xy[0], xy[1], 80 / groundScale(xy[1]));
                for (let i = 0; i < ids.length; i++) {
                    const P = pack.piece(ids[i]);
                    if (P.way !== r.way) continue;
                    map = lim(limitOf(P, 1, d)) + '/' + lim(limitOf(P, -1, d));
                    oneway = !!(P.flags & 1);
                    break;
                }
            }
            return Object.assign({}, r, { map, oneway });
        });
        if (opened) pack.close();
        return out;
    }

    /**
     * Every correction into the log, with what the map says of that road, for the QR log (kit/tools/qrlog_decode.py
     * --osm makes them a list of roads to fix in OpenStreetMap):
     *   correction: way=59594305 set=50/50 map=60d/60d oneway=1 at=41.58993,44.94827 on=2026-11-22T14:23
     */
    logFixes() {
        this.enrichFixes().forEach((r) => {
            this.log.info('correction: way=' + r.way + ' set=' + r.f + '/' + r.b + ' map=' + (r.map || '-') +
                ' oneway=' + (r.oneway == null ? '-' : (r.oneway ? '1' : '0')) +
                ' at=' + (r.lat != null ? r.lat + ',' + r.lon : '-') + ' on=' + (r.at || '-'));
        });
    }

    undoFix() { if (this.fixes.undo()) this._refresh(); }
    clearFixes() { if (this.fixes.clear()) this._refresh(); }

    /** The road's limit again after a correction changed (without waiting for the next tick). */
    _refresh() {
        if (this.active && this.matcher && this.matcher.cur && this.res) this.res = this.matcher._result(this.res.state, this.matcher.cur, { candidates: this.res.candidates });
        if (this.active) { this._decide(Date.now()); this.outputs.update(this.view, Date.now()); }
        this._changed();
    }

    _decide(now) {
        const r = this.res, s = this.settings;
        const ov = String(s.get('overspeed'));
        const off = ov === 'off' || ov === '0' || ov === '';
        const thr = off ? 0 : Math.max(0, Number(ov) || 0);        // 'now' -> 0: over at any speed above the limit
        // over from limit + threshold, back under 2 km/h below it: a speed right at it does not flip the sign (and
        // send its pixels) again and again
        const wasOver = !!(this.view && this.view.over);
        const over = (lim) => !off && this.speed !== null && lim > 0 && this.speed > lim + thr - (wasOver ? 2 : 0);
        const live = this.ndwLimit && s.get('ndw') !== 'off' ? this.ndwLimit : null;
        if (live) {
            // the matrix signs above the lanes win over the map: they are what the road says right now
            this.view = { limit: live.limit, inferred: false, over: over(live.limit), corrected: false,
                ndw: { road: live.road, cw: live.carriageway, km: live.km, flashing: live.flashing,
                    differ: !!live.differ, closed: live.closed || 0, lanes: live.lanes } };
            this.viewAt = now;
        } else if (r && r.limit && !(r.inferred && s.get('untagged') === 'hide')) {
            this.view = { limit: r.limit, inferred: r.inferred, over: over(r.limit), corrected: !!r.corrected, conditional: !!r.conditional };
            this.viewAt = now;
        } else if (this.view && this.view.limit && now - this.viewAt < VIEW_HOLD_MS) {
            this.view = { limit: this.view.limit, inferred: this.view.inferred, over: over(this.view.limit), corrected: this.view.corrected, conditional: !!this.view.conditional };
        } else if (s.get('noLimit') === 'dashes') {
            this.view = { limit: null, unknown: true, inferred: false, over: false };     // "---", as BMW's own
        } else this.view = null;
        // the camera's distance in the pill beside the sign (with "---" when no limit is known)
        if (this.camera) {
            const camera = camText(this.camera.dist);
            this.view = this.view ? Object.assign({}, this.view, { camera }) : { limit: null, unknown: true, inferred: false, over: false, camera };
        }
    }

    onChange(fn) { this.listeners.push(fn); }
    _changed() { for (let i = 0; i < this.listeners.length; i++) this.listeners[i](); }
}

async function background(bg) {
    const engine = new Engine(bg);
    await engine.start();
    return engine;
}

/* ---------- the page: the HMI's own list, laid out as Maps on cluster's (app.json screen "menu") ----------
 * General: Show on (Cluster, HUD, Cluster and HUD, Off), Red sign over the limit, When there's no limit (nothing, or
 * "---" as BMW's own), Speed cameras (Warn: a pill with the camera's distance joined to the sign; Off), Speed limit.
 * Cluster (on the phone map, Maps on cluster's): Cluster sign, Size (a slider), Position with Move left / right / up /
 * down and Default position.
 * HUD: HUD sign, Keep HUD sign over BMW's pop-ups, Size, Position, the moves and Default position.
 * This road: what the map says of the road the car is on, Correct its limit (Use the map, 20 ... 130 km/h), how many
 * corrections there are, Undo the last one, Clear all (pressed twice).
 * Drive log: Keep a drive log (on), Show the log as QR codes (the SL_QR screen: Previous, Next, Size).
 * A section's controls are greyed while Show on leaves its display out. Map: the data's date and licence. Info rows
 * read "Name: Value"; a row is written only when it changes, and only while the page shows. ASCII only. */
const SHOW = ['cluster', 'hud', 'both', 'off'];
const OVER = ['now', '5', '10', '15', '20', 'off'];      // 'now': red as soon as the limit is exceeded
const NOLIMIT = ['nothing', 'dashes'];
const CAMS = ['warn', 'off'];
const isTrue = (raw) => raw === true || raw === 'true' || raw === 1 || raw === '1';
// the slider's sizes (positions 0..10) and the move step on each target
const SIZES = {
    hud: [64, 72, 80, 88, 96, 104, 112, 120, 128, 136, 144],
    map: [70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 180],
};
const STEP = { hud: 10, map: 20 };
/** A section's place: the HUD's, or the cluster's (the phone map). */
function placeOf(k) {
    const target = k === 'hud' ? 'hud' : 'map', T = TARGETS[target];
    return { target, show: k, size: T.size, x: T.x, y: T.y, def: T.def, sizes: SIZES[target], step: STEP[target], row: k === 'hud' ? 'SL_HUD' : 'SL_CL' };
}

function limitText(e) {
    const r = e.res, v = e.view;
    if (e.packError) return 'Speed limit: no map';
    if (!e.active) return 'Speed limit: ' + (e.enabled() ? 'car off' : 'off');
    const cam = v && v.camera ? ', speed camera in ' + v.camera : '';
    if (v && v.limit) return 'Speed limit: ' + v.limit + ' km/h' + (v.inferred ? ' (default for this road)' : '') + (v.conditional ? ' (time window)' : '') + (v.ndw ? ' (live matrix sign ' + v.ndw.road + ' km ' + v.ndw.km.toFixed(1) + (v.ndw.differ ? ', lanes differ' : '') + (v.ndw.closed ? ', ' + v.ndw.closed + ' lane' + (v.ndw.closed > 1 ? 's' : '') + ' closed' : '') + ')' : '') + cam;
    if (cam) return 'Speed limit: not known' + cam;
    if (!r || r.state === 'nofix') return 'Speed limit: waiting for a position';
    if (r.state === 'outside') return 'Speed limit: outside the map';
    return 'Speed limit: no road here';
}

function signState(e, t) {
    const show = e.settings.get('show'), o = e.outputs.diag();
    if (show !== t && show !== 'both') return 'Off';
    if (!e.active) return e.enabled() ? 'Car off' : 'Off';
    if (!o.connected) return 'Unavailable (no cluster-render)';
    if (t === 'cluster' && !o.mapBusy) return 'Waiting for the phone map';
    if (!e.view) return 'No limit to show';
    const st = o[t === 'cluster' ? 'cluster' : 'hud'];
    return /^shown/.test(st) ? 'Shown' : /^waiting|^parked/.test(st) ? 'Waiting (' + st + ')' : 'Waiting';
}

/** How far a sign may move from its default place and stay on its display (outputs.js TARGETS). */
function room(P, s) {
    const T = TARGETS[P.target], z = Number(s.get(P.size)) || P.def;
    return { x0: z / 2 - T.cx, x1: T.w - T.cx - z / 2, y0: z / 2 - T.cy, y1: T.h - T.cy - z / 2 };
}

function posText(x, y) {
    if (!x && !y) return 'Position: Default';
    const h = x > 0 ? x + ' px right' : x < 0 ? -x + ' px left' : '', v = y > 0 ? y + ' px down' : y < 0 ? -y + ' px up' : '';
    return 'Position: ' + (h && v ? h + ', ' + v : h || v);
}

function roadText(e) {
    const rd = e.road(), r = e.res;
    if (!rd) return 'This road: ' + (e.active ? 'not on a road' : '-');
    const lim = (l, inf) => (l ? l + ' km/h' + (inf ? ' (default, none on the map)' : '') : 'none');
    const id = ', OSM way ' + rd.way;
    if (e.ndwLimit) {
        const l = e.ndwLimit, byLane = l.differ || l.closed ? '; lanes from left ' + laneNote(l) : '';
        return 'This road: live matrix ' + l.road + ' km ' + l.km.toFixed(1) + ' shows ' + lim(l.limit, false) + ' (map: ' + lim(r.limit, r.inferred) + ')' + byLane + id;
    }
    if (e.ndwLoc) return 'This road: ' + e.ndwLoc.road + ' km ' + e.ndwLoc.km.toFixed(1) + ', matrix signs show no limit now; map ' + lim(r.limit, r.inferred) + id;
    if (r.corrected) return 'This road: your ' + r.limit + ' km/h (map: ' + lim(r.mapLimit, r.mapInferred) + ')' + id;
    return 'This road: map ' + lim(r.limit, r.inferred) + id;
}

function fixesText(e) {
    const n = e.fixes.count;
    return 'Corrections: ' + (n ? n + (n === 1 ? ' road' : ' roads') + ' (kept by updates)' : 'none');
}

function mapText(e) {
    const a = e.maps ? e.maps.active() : null;
    if (!a || !a.path) return 'Map: none installed';
    const cur = e.maps.currentEntry();
    const upd = cur && e.maps.hasUpdate(cur) ? ' (update ' + cur.data + ' available)' : '';
    const who = (a.name || 'Map') + (a.data ? ' ' + a.data : '');
    return 'Map: ' + who + upd + ', (c) OpenStreetMap contributors, ODbL';
}

mgu.run({
    background,
    async start(ctx) {
        const { ui, settings: s } = ctx;
        const engine = ctx.background || await background(ctx);
        const done = {};
        const once = (key, value, fn) => { if (done[key] === value) return; done[key] = value; Promise.resolve().then(fn).catch(() => {}); };
        const on = (P) => s.get('show') === P.show || s.get('show') === 'both';
        const sliders = { hud: ui.comp('SL_HUD_SIZE'), cluster: ui.comp('SL_CL_SIZE') };
        let clearArmed = 0;             // Clear all: pressed once at (ms); a second press within 6 s clears
        let focus = { name: 'SL_SHOW', row: null };

        function selectedRow(name) {
            if (name === 'SL_SHOW') return Math.max(0, SHOW.indexOf(s.get('show')));
            if (name === 'SL_OVER') return Math.max(0, OVER.indexOf(String(s.get('overspeed'))));
            if (name === 'SL_NOLIMIT') return Math.max(0, NOLIMIT.indexOf(s.get('noLimit')));
            if (name === 'SL_CAMS') return Math.max(0, CAMS.indexOf(s.get('cameras')));
            if (name === 'SL_FIX') {
                const rd = engine.road(), fx = rd ? engine.fixes.get(rd.way) : null;
                const cur = fx ? (rd.dir < 0 ? fx.b : fx.f) || fx.f || fx.b : 0;
                return Math.max(0, FIXV.indexOf(cur));
            }
            return 0;
        }

        function hintOf(name) {
            if (/^SL_CL_/.test(name)) {
                if (!on(placeOf('cluster'))) return HINTS.cluster;
                if (name === 'SL_CL_DEFAULT' && !(Number(s.get('clusterX')) || 0) && !(Number(s.get('clusterY')) || 0)) return HINTS.atDefault;
            }
            if (/^SL_HUD_/.test(name)) {
                if (!on(placeOf('hud'))) return HINTS.hud;
                if (name === 'SL_HUD_DEFAULT' && !(Number(s.get('hudX')) || 0) && !(Number(s.get('hudY')) || 0)) return HINTS.atDefault;
            }
            if (name === 'SL_FIX' && !engine.road()) return HINTS.noRoad;
            if ((name === 'SL_FIX_EXPORT' || name === 'SL_FIX_UNDO' || name === 'SL_FIX_CLEAR') && engine.fixes.count === 0) return HINTS.noFixes;
            return null;
        }

        function renderPreview() {
            if (!ui.isVisible('MAIN')) return;
            const item = PREVIEWS[focus.name] || PREVIEWS.SL_SHOW;
            // Opening a valueList need not send a new focus event for its saved row;
            // the header's row (UINT_MAX) and the initial highlight share a preview.
            const choice = item.choices && (item.choices[focus.row] || item.choices[selectedRow(focus.name)]);
            const pic = (choice || item).image;
            const text = hintOf(focus.name) || (choice || item).text;
            once('prev:txt', text, () => ui.cells('SL_PREVIEW', 0, { Description: text }));
            once('prev:img', pic, () => ui.resource('SL_PREVIEW', 'Illustration', 'preview-' + pic + '.png'));
        }

        /** A display's section: its status row, size slider, position row and buttons (greyed while it is not chosen). */
        function renderPlace(k) {
            const P = placeOf(k), R = P.row, slider = sliders[k], live = on(P);
            const x = Number(s.get(P.x)) || 0, y = Number(s.get(P.y)) || 0;
            // the slider at the size nearest the setting; its text says the size itself (keyed by the place too: two
            // places can share a slider position with different sizes)
            const size = Number(s.get(P.size)) || P.def;
            let step = 0;
            P.sizes.forEach((v, i) => { if (Math.abs(v - size) < Math.abs(P.sizes[step] - size)) step = i; });
            const st = (k === 'hud' ? 'HUD' : 'Cluster') + ' sign: ' + signState(engine, k);
            once(R, st, () => ui.text(R, st));
            once(R + ':sizeText', P.target + ':' + size, () => ui.cells(R + '_SIZE', 0, { TextDescription: 'Size: ' + size + ' px' }));
            once(R + ':sizeStep', step, () => (slider && slider.setStepValue ? slider.setStepValue(step) : ui.cells(R + '_SIZE', 0, { Value: step })));
            once(R + ':pos', P.target + ':' + x + ',' + y, () => ui.text(R + '_POS', posText(x, y)));
            ['_SIZE', '_LEFT', '_RIGHT', '_UP', '_DOWN'].concat(k === 'hud' ? ['_KEEP', '_ARROWS'] : []).forEach((n) => once('en:' + R + n, live, () => ui.enabled(R + n, live)));
            const back = live && (x !== 0 || y !== 0);
            once('en:' + R + '_DEFAULT', back, () => ui.enabled(R + '_DEFAULT', back));
        }

        function render() {
            if (!ui.isVisible('MAIN')) return;
            const show = Math.max(0, SHOW.indexOf(s.get('show'))), over = Math.max(0, OVER.indexOf(String(s.get('overspeed'))));
            const nolim = Math.max(0, NOLIMIT.indexOf(s.get('noLimit')));
            const lim = limitText(engine);
            once('show', show, () => ui.selected('SL_SHOW', show));
            once('over', over, () => ui.selected('SL_OVER', over));
            once('nolim', nolim, () => ui.selected('SL_NOLIMIT', nolim));
            const cams = Math.max(0, CAMS.indexOf(s.get('cameras')));
            once('cams', cams, () => ui.selected('SL_CAMS', cams));
            once('limit', lim, () => ui.text('SL_LIMIT', lim));
            once('keep', !!s.get('hudKeep'), () => ui.checked('SL_HUD_KEEP', !!s.get('hudKeep')));
            once('arrows', s.get('hudArrows') !== false, () => ui.checked('SL_HUD_ARROWS', s.get('hudArrows') !== false));
            once('map', mapText(engine), () => ui.text('SL_MAP', mapText(engine)));
            // this road and its correction
            const rd = engine.road(), fx = rd ? engine.fixes.get(rd.way) : null;
            const cur = fx ? (rd.dir < 0 ? fx.b : fx.f) || fx.f || fx.b : 0, fi = Math.max(0, FIXV.indexOf(cur));
            once('road', roadText(engine), () => ui.text('SL_ROAD', roadText(engine)));
            once('fix', fi, () => ui.selected('SL_FIX', fi));
            once('en:fix', !!rd, () => ui.enabled('SL_FIX', !!rd));
            const n = engine.fixes.count, armed = n > 0 && Date.now() - clearArmed < 6000;
            once('fixes', fixesText(engine), () => ui.text('SL_FIXES', fixesText(engine)));
            once('en:export', n > 0, () => ui.enabled('SL_FIX_EXPORT', n > 0));
            once('en:undo', n > 0, () => ui.enabled('SL_FIX_UNDO', n > 0));
            once('en:clear', n > 0, () => ui.enabled('SL_FIX_CLEAR', n > 0));
            const ct = armed ? 'Press again to clear all ' + n : 'Clear all corrections';
            once('clear', ct, () => ui.text('SL_FIX_CLEAR', ct));
            once('log', s.get('driveLog') !== false, () => ui.checked('SL_LOG', s.get('driveLog') !== false));
            renderPlace('cluster');
            renderPlace('hud');
            renderPreview();
        }

        // the HMI moves a valueList's choice and the slider itself: only the setting follows
        ui.onClick('SL_SHOW', (ev) => { const v = SHOW[ev.row]; if (v) { done.show = ev.row; focus = { name: 'SL_SHOW', row: ev.row }; s.set('show', v); } });
        ui.onClick('SL_OVER', (ev) => { const v = OVER[ev.row]; if (v != null) { done.over = ev.row; focus = { name: 'SL_OVER', row: ev.row }; s.set('overspeed', v); } });
        ui.onClick('SL_NOLIMIT', (ev) => { const v = NOLIMIT[ev.row]; if (v) { done.nolim = ev.row; focus = { name: 'SL_NOLIMIT', row: ev.row }; s.set('noLimit', v); } });
        ui.onClick('SL_CAMS', (ev) => { const v = CAMS[ev.row]; if (v) { done.cams = ev.row; focus = { name: 'SL_CAMS', row: ev.row }; s.set('cameras', v); } });
        ui.onClick('SL_HUD_KEEP', () => { delete done.keep; if (on(placeOf('hud'))) s.set('hudKeep', !s.get('hudKeep')); else render(); });
        ui.onClick('SL_HUD_ARROWS', () => { delete done.arrows; if (on(placeOf('hud'))) s.set('hudArrows', s.get('hudArrows') === false); else render(); });
        // a correction of the road the car is on; off a road the valueList goes back to what it showed
        ui.onClick('SL_FIX', (ev) => {
            const v = FIXV[ev.row];
            if (v == null || !engine.correct(v)) delete done.fix; else { done.fix = ev.row; focus = { name: 'SL_FIX', row: ev.row }; }
            render();
        });
        ui.onClick('SL_FIX_EXPORT', () => { if (engine.fixes.count > 0) ui.open('SL_EXPORT'); });
        ui.onClick('SL_FIX_UNDO', () => { engine.undoFix(); render(); });
        ui.onClick('SL_FIX_CLEAR', () => {
            if (Date.now() - clearArmed < 6000) { clearArmed = 0; engine.clearFixes(); } else {
                clearArmed = Date.now();
                setTimeout(render, 6100);
            }
            render();
        });
        ui.onClick('SL_LOG', () => { delete done.log; s.set('driveLog', s.get('driveLog') === false); });
        ui.onClick('SL_QR_SHOW', () => { ui.open('SL_QR'); });
        ui.onClick('SL_MAP_OPEN', () => { ui.open('SL_MAPS'); });
        // preview pane follows whichever control or valueList choice is highlighted
        Object.keys(PREVIEWS).forEach((name) => {
            if (!ui.onCompFocus) return;
            const list = !!PREVIEWS[name].choices;
            ui.onCompFocus(name, (ev) => {
                // Only valueLists signal focus by row. Other controls also send
                // row 0 while the HMI lays out the page.
                if (isTrue(ev.value) || (list && ev.value == null && ev.row != null)) {
                    focus = { name, row: ev.row };
                    renderPreview();
                }
            });
        });
        if (ui.onRestore) ui.onRestore(() => { Object.keys(done).forEach((k) => delete done[k]); render(); });
        ['hud', 'cluster'].forEach((k) => {
            const R = k === 'hud' ? 'SL_HUD' : 'SL_CL', slider = sliders[k];
            if (slider && slider.on) slider.on('changed', (step) => { const P = placeOf(k), v = P.sizes[step]; if (v && on(P)) { done[R + ':sizeStep'] = step; s.set(P.size, v); } });
            const move = (dx, dy) => () => {
                const P = placeOf(k);
                if (!on(P)) return;
                const B = room(P, s), x = Number(s.get(P.x)) || 0, y = Number(s.get(P.y)) || 0;
                const nx = Math.round(Math.max(B.x0, Math.min(B.x1, x + dx * P.step))), ny = Math.round(Math.max(B.y0, Math.min(B.y1, y + dy * P.step)));
                if (nx !== x) s.set(P.x, nx);
                if (ny !== y) s.set(P.y, ny);
            };
            ui.onClick(R + '_LEFT', move(-1, 0));
            ui.onClick(R + '_RIGHT', move(1, 0));
            ui.onClick(R + '_UP', move(0, -1));
            ui.onClick(R + '_DOWN', move(0, 1));
            ui.onClick(R + '_DEFAULT', () => { const P = placeOf(k); if (s.get(P.x)) s.set(P.x, 0); if (s.get(P.y)) s.set(P.y, 0); });
        });
        s.onChange(render);
        // the status rows: at most once a second, and only while the page is open
        let timer = null;
        engine.onChange(() => {
            if (timer || !ui.isVisible('MAIN')) return;
            timer = setTimeout(() => { timer = null; render(); }, 1000);
        });
        ui.onVisible((name, v) => {
            if (name !== 'MAIN') return;
            if (!v) { if (timer) { clearTimeout(timer); timer = null; } return; }
            Object.keys(done).forEach((k) => delete done[k]);
            engine.maps.maybeAutoCheck();
            render();
        });
        render();
        mapsScreen(ctx, engine);
        exportScreen(ctx, engine);
        qrScreen(ctx, engine);
    },
});

/* ---------- Country & OTA map updates screen (SL_MAPS) ----------
 * Lists every country/region from the rolling GitHub `maps` release (maps.json).
 * Selecting a country downloads and activates it live (deleting the old downloaded
 * pack while preserving data/corrections.json and data/settings.json). */
const MAP_ROWS = 20;
function mapsScreen(ctx, engine) {
    const { ui } = ctx;
    const maps = engine.maps;
    const done = {};
    const once = (key, value, fn) => { if (done[key] === value) return; done[key] = value; Promise.resolve().then(fn).catch(() => {}); };
    const resetDone = () => { Object.keys(done).forEach((k) => delete done[k]); };
    const st = { focus: 'SL_MAPS_CHECK' };

    function fmtDefaults(d) {
        if (!d) return '';
        const m = d.motorway ? d.motorway : 'unlimited';
        return 'Defaults: ' + d.urban + ' urban / ' + d.rural + ' rural / ' + m + ' motorway.';
    }

    function setPreview(img, desc) {
        if (!ui.isVisible('SL_MAPS')) return;
        once('prev:txt', desc, () => ui.cells('SL_MAPS_PREVIEW', 0, { Description: desc }));
        once('prev:img', img, () => ui.resource('SL_MAPS_PREVIEW', 'Illustration', 'preview-' + img + '.png'));
    }

    function renderPreview() {
        if (!ui.isVisible('SL_MAPS')) return;
        const list = maps.countries(), act = maps.active(), busy = maps.busy;
        if (st.focus === 'SL_MAPS_CHECK') {
            if (busy && busy.kind === 'download') {
                setPreview('map-download', 'Press to cancel downloading ' + busy.entry.name + '.');
            } else {
                setPreview('map-update', 'Fetch the latest country list and monthly map dates from GitHub.');
            }
            return;
        }
        if (st.focus === 'SL_MAPS_UPDATE') {
            const cur = maps.currentEntry();
            const info = cur ? cur.name + ' (' + cur.data + ', ' + fmtSize(cur.gzSize || cur.size) + ')' : (act.name || 'map');
            setPreview('map-update', 'Download ' + info + '. Replaces the old map; your road corrections are kept.');
            return;
        }
        const m = /^SL_MAPS_C(\d+)$/.exec(st.focus);
        const c = m && list[Number(m[1])];
        if (c) {
            const same = c.id === act.id;
            const upd = same && maps.hasUpdate(c);
            const sz = fmtSize(c.gzSize || c.size);
            const defs = fmtDefaults(c.defaults);
            if (upd) {
                setPreview('map-update', 'Update ' + c.name + ' to ' + c.data + ' (' + sz + '). ' + defs + ' Road corrections are kept.');
            } else if (same) {
                setPreview('map', c.name + ' (' + c.data + ', ' + sz + ') is installed. ' + defs + ' Press to re-download.');
            } else {
                setPreview('map-download', 'Switch to ' + c.name + ' (' + c.data + ', ' + sz + '). Deletes the old map; your road corrections are kept. ' + defs);
            }
            return;
        }
        setPreview('map', 'Choose a country or check GitHub for monthly OpenStreetMap speed limit updates.');
    }

    function render() {
        if (!ui.isVisible('SL_MAPS')) return;
        const act = maps.active(), list = maps.countries(), cur = maps.currentEntry();
        const busy = maps.busy, upd = !busy && !!cur && maps.hasUpdate(cur);
        if (!upd && st.focus === 'SL_MAPS_UPDATE') st.focus = 'SL_MAPS_CHECK';
        const status = maps.message || (act.path
            ? 'Installed: ' + (act.name || act.id) + (act.data ? ' (' + act.data + ')' : '') + (maps.isOnline() ? '' : ' - offline')
            : 'No map installed');
        once('status', status, () => ui.text('SL_MAPS_STATUS', status));
        const chkText = busy && busy.kind === 'download' ? 'Cancel download' : 'Check for updates';
        once('chk:t', chkText, () => ui.text('SL_MAPS_CHECK', chkText));
        once('chk:en', !(busy && busy.kind === 'check'), () => ui.enabled('SL_MAPS_CHECK', !(busy && busy.kind === 'check')));
        once('upd:v', upd, () => ui.visible('SL_MAPS_UPDATE', upd));
        if (upd) {
            const ut = 'Update ' + cur.name + ' (' + cur.data + ', ' + fmtSize(cur.gzSize || cur.size) + ')';
            once('upd:t', ut, () => ui.text('SL_MAPS_UPDATE', ut));
        }
        const hasList = list.length > 0;
        once('sep:v', hasList, () => ui.visible('SL_MAPS_SEP', hasList));
        once('head:v', hasList, () => ui.visible('SL_MAPS_HEAD', hasList));
        for (let i = 0; i < MAP_ROWS; i++) {
            const c = list[i], id = 'SL_MAPS_C' + i;
            once('v:' + id, !!c, () => ui.visible(id, !!c));
            if (!c) continue;
            const same = c.id === act.id;
            const tag = same ? (maps.hasUpdate(c) ? ' (update: ' + c.data + ')' : ' (installed, ' + (act.data || c.data) + ')')
                : ' (' + fmtSize(c.gzSize || c.size) + ')';
            const label = c.name + tag;
            once('t:' + id, label, () => ui.text(id, label));
            once('en:' + id, !busy, () => ui.enabled(id, !busy));
        }
        renderPreview();
    }

    ui.onClick('SL_MAPS_CHECK', () => {
        if (maps.busy && maps.busy.kind === 'download') { maps.cancel(); return; }
        maps.refreshCatalog();
    });
    ui.onClick('SL_MAPS_UPDATE', () => {
        const cur = maps.currentEntry();
        if (cur && !maps.busy) engine.installMap(cur);
    });
    const focusables = ['SL_MAPS_CHECK', 'SL_MAPS_UPDATE'];
    for (let i = 0; i < MAP_ROWS; i++) {
        const id = 'SL_MAPS_C' + i, idx = i;
        focusables.push(id);
        ui.onClick(id, () => {
            const c = maps.countries()[idx];
            if (c && !maps.busy) engine.installMap(c);
        });
    }
    focusables.forEach((name) => {
        if (!ui.onCompFocus) return;
        ui.onCompFocus(name, (ev) => {
            if (isTrue(ev.value)) { st.focus = name; renderPreview(); }
        });
    });
    maps.onChange(render);
    ui.onVisible((name, v) => {
        if (name !== 'SL_MAPS' || !v) return;
        st.focus = 'SL_MAPS_CHECK';
        resetDone();
        if (!maps.countries().length && maps.isOnline()) maps.refreshCatalog();
        else maps.maybeAutoCheck();
        render();
    });
    if (ui.onRestore) ui.onRestore(() => { if (ui.isVisible('SL_MAPS')) { resetDone(); render(); } });
}

/* ---------- Export corrections screen (SL_EXPORT): phone-scannable QR codes for OpenStreetMap ----------
 * Uses BMW ID7's native split-pane ContentPreview (LT_State_Regular_ContentHidden), proven reliable for
 * dynamic QR codes in robertn_waze_cluster. Highlight "All corrections" for a pre-filled GitHub / OSM batch
 * URL QR, or highlight any individual road below it to scan a direct osm.org/edit?way=<id> QR code. */
const EXP_ROWS = 12;
function exportScreen(ctx, engine) {
    const { ui } = ctx;
    const fx = require('./fixqr');
    const st = { roads: [], pages: [], page: 0, focus: 'SL_EXP_ALL', lastQr: '', lastDesc: '', qrTimer: null };

    function clearQrTimer() { if (st.qrTimer) { clearTimeout(st.qrTimer); st.qrTimer = null; } }

    function showQr(url, desc, debounceMs) {
        if (!ui.isVisible('SL_EXPORT')) return;
        if (st.lastDesc !== desc) { st.lastDesc = desc; ui.cells('SL_EXP_PREVIEW', 0, { Description: desc }); }
        clearQrTimer();
        if (st.lastQr === url) return;
        const push = () => {
            st.qrTimer = null;
            if (!ui.isVisible('SL_EXPORT') || st.lastQr === url) return;
            st.lastQr = url;
            if (!url) { ui.resource('SL_EXP_PREVIEW', 'Illustration', 'preview-fix-export.png'); return; }
            ui.previewImage('SL_EXP_PREVIEW', fx.qrPreviewPng(url));
        };
        if (debounceMs > 0) st.qrTimer = setTimeout(push, debounceMs); else push();
    }

    function renderPreview(debounceMs) {
        if (!ui.isVisible('SL_EXPORT')) return;
        if (!st.roads.length) {
            showQr('', 'No saved road corrections to export yet.', 0);
            return;
        }
        const m = /^SL_EXP_R(\d+)$/.exec(st.focus);
        if (m) {
            const c = st.roads[Number(m[1])];
            if (c) {
                const had = c.map ? ' (map: ' + c.map.replace(/d/g, ' default') + ')' : '';
                showQr(fx.wayEditUrl(c.way), 'Scan to edit way ' + c.way + ' in OpenStreetMap. Set ' + fx.osmTag(c) + had + '.', debounceMs || 0);
                return;
            }
        }
        const pg = st.pages[st.page] || st.pages[0];
        const multi = pg.pages > 1 ? ' Page ' + pg.page + ' of ' + pg.pages + ' (' + pg.roads.length + ' roads).' : '';
        const hint = st.focus === 'SL_EXP_NEXT' ? 'Press to switch to the next QR page.' : 'Scan with your phone camera to open all saved road limits for OpenStreetMap.';
        showQr(pg.url, hint + multi, debounceMs || 0);
    }

    function refresh() {
        clearQrTimer();
        const enriched = engine.enrichFixes();
        st.roads = enriched.slice().reverse();          // newest first
        st.pages = fx.batchPages(enriched);
        st.page = Math.min(st.page, Math.max(0, st.pages.length - 1));
        const n = st.roads.length;
        ui.text('SL_EXP_SUMMARY', n ? n + (n === 1 ? ' saved road (scan QR on the right)' : ' saved roads (scan QR on the right)') : 'No saved corrections');
        const multi = st.pages.length > 1;
        ui.text('SL_EXP_ALL', multi ? 'All corrections (page ' + (st.page + 1) + ' of ' + st.pages.length + ')' : 'All corrections (GitHub / OSM)');
        ui.enabled('SL_EXP_ALL', n > 0);
        ui.visible('SL_EXP_NEXT', multi);
        if (multi) ui.text('SL_EXP_NEXT', 'Next QR page (' + (st.page + 1) + ' / ' + st.pages.length + ')');
        ui.visible('SL_EXP_SEP', n > 0);
        ui.visible('SL_EXP_HEAD_ROADS', n > 0);
        for (let i = 0; i < EXP_ROWS; i++) {
            const c = st.roads[i], id = 'SL_EXP_R' + i;
            ui.visible(id, !!c);
            if (c) ui.text(id, 'Way ' + c.way + ': ' + fx.limitLabel(c));
        }
        st.lastQr = '';
        st.lastDesc = '';
        renderPreview(0);
    }

    const nextPage = () => {
        if (st.pages.length < 2) return;
        st.page = (st.page + 1) % st.pages.length;
        refresh();
    };
    ui.onClick('SL_EXP_ALL', nextPage);
    ui.onClick('SL_EXP_NEXT', nextPage);
    const focusables = ['SL_EXP_ALL', 'SL_EXP_NEXT'];
    for (let i = 0; i < EXP_ROWS; i++) focusables.push('SL_EXP_R' + i);
    focusables.forEach((name) => {
        if (!ui.onCompFocus) return;
        ui.onCompFocus(name, (ev) => {
            if (isTrue(ev.value)) {
                st.focus = name;
                renderPreview(60);
            }
        });
    });
    ui.onVisible((name, v) => {
        if (name !== 'SL_EXPORT') return;
        clearQrTimer();
        if (!v) {
            st.lastQr = '';
            st.lastDesc = '';
            ui.resource('SL_EXP_PREVIEW', 'Illustration', 'preview-fix-export.png');
            return;
        }
        st.page = 0;
        st.focus = 'SL_EXP_ALL';
        refresh();
    });
    if (ui.onRestore) ui.onRestore(() => { if (ui.isVisible('SL_EXPORT')) refresh(); });
}

/* ---------- the QR screen: the app's log as codes to photograph (qrlog.js), for a report without SSH ----------
 * Made when it opens (the log read, compressed and cut into codes; a report line written first: version, map,
 * corrections, settings), a code drawn when it is shown; the picture is dropped when the screen closes. */
function qrScreen(ctx, engine) {
    const { ui, settings: s, log } = ctx;
    const Q = require('./qrlog'), qr = require('./qr'), { Canvas } = require('./kit/canvas');
    const file = path.join(ctx.dataDir || '.', APP_ID + '.log');
    const st = { size: 'medium', page: 0, list: null, cv: null, timer: null, n: 0 };
    const load = () => {
        st.list = Q.pages(Q.logText(file), st.size, APP_ID + ' ' + ((ctx.spec && ctx.spec.version) || ''));
        st.page = Math.min(st.page, st.list.length - 1);
    };
    // The picture is sent again while the screen is open: the HMI drops an image set while its page is still
    // opening (the app's other screens draw in a loop, so the next frame covers it; this one is drawn once).
    // 0.4, 1.2 and 3 s after a code is drawn, then every 5 s; nothing once the screen is closed.
    const AGAIN = [400, 800, 1800], EVERY = 5000;
    const stop = () => { if (st.timer) { clearTimeout(st.timer); st.timer = null; } };
    const resend = () => {
        st.timer = null;
        if (!st.cv || !ui.isVisible('SL_QR')) return;
        if (ui._invalidate) ui._invalidate();          // the same picture: pushed anyway (the kit skips an unchanged one)
        ui.image('SL_QR_GFX', st.cv);
        st.timer = setTimeout(resend, AGAIN[st.n++] || EVERY);
    };
    const show = () => {
        if (!st.list || !ui.isVisible('SL_QR')) return;
        const cv = st.cv || (st.cv = new Canvas(1600, 520)), q = qr.encode(st.list[st.page], { version: Q.SIZES[st.size].version, ecl: 'L' });
        Q.drawCode(cv, q, { page: st.page + 1, pages: st.list.length, size: Q.SIZES[st.size].label });
        ui.text('SL_QR_TITLE', 'Log: code ' + (st.page + 1) + ' of ' + st.list.length);
        ui.enabled('SL_QR_PREV', st.page > 0);
        ui.enabled('SL_QR_NEXT', st.page < st.list.length - 1);
        stop();
        st.n = 0;
        resend();
    };
    ui.onVisible((name, v) => {
        if (name !== 'SL_QR') return;
        if (!v) { stop(); st.list = null; st.cv = null; return; }
        const m = engine.meta || {}, keys = ['show', 'overspeed', 'noLimit', 'cameras', 'untagged', 'hudKeep', 'hudArrows', 'hudSize', 'clusterSize'];
        log.info('report: ' + APP_ID + ' ' + ((ctx.spec && ctx.spec.version) || '') + ', map ' + (m.data || '-') + ' (' + (m.pieces || 0) + ' pieces), ' +
            engine.fixes.count + ' corrections, ' + (engine.active ? 'on' : 'idle') + ', ' + keys.map((k) => k + '=' + s.get(k)).join(' '));
        engine.logFixes();
        st.page = 0;
        load();
        show();
    });
    ui.onClick('SL_QR_PREV', () => { if (st.list && st.page > 0) { st.page--; show(); } });
    ui.onClick('SL_QR_NEXT', () => { if (st.list && st.page < st.list.length - 1) { st.page++; show(); } });
    ui.onClick('SL_QR_SIZE', () => { st.size = Q.ORDER[(Q.ORDER.indexOf(st.size) + 1) % Q.ORDER.length]; st.page = 0; load(); show(); ui.text('SL_QR_SIZE', 'Size: ' + Q.SIZES[st.size].label); });
}
