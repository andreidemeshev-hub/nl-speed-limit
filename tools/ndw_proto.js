'use strict';
/*
 * ndw_proto.js - prototype of the live matrix-sign layer (NDW) for the Speed Limit app.
 *
 *   node ndw_proto.js <msi.json.gz> <matrix-feed.xml.gz> [lat lon heading ...]
 *
 * Loads the compact MSI table (tools/build_msi.py) and a live Matrixsignaalinformatie snapshot, then, for each
 * position (lat, lon, heading), prints the carriageway it is on, the kilometrage, the last gantry passed and the
 * limit its live display shows.
 */
const fs = require('fs');
const zlib = require('zlib');

function loadMsi(path) {
    const doc = JSON.parse(zlib.gunzipSync(fs.readFileSync(path)).toString('utf8'));
    const gantries = new Map(); // key -> { road, cw, km, lat, lon, lanes: Map(lane -> uuid) }
    for (const [uuid, road, cw, lane, km, lat, lon, bearing] of doc.signs) {
        const key = road + '|' + cw + '|' + km.toFixed(2);
        let g = gantries.get(key);
        if (!g) {
            g = { road, cw, km, lat, lon, bearing, lanes: [] };
            gantries.set(key, g);
        }
        g.lanes.push({ lane, uuid });
    }
    const byRoad = new Map(); // 'road|cw' -> sorted array of gantries
    for (const g of gantries.values()) {
        const k = g.road + '|' + g.cw;
        if (!byRoad.has(k)) byRoad.set(k, []);
        byRoad.get(k).push(g);
    }
    for (const arr of byRoad.values()) arr.sort((a, b) => a.km - b.km);
    return { gantries: Array.from(gantries.values()), byRoad };
}

function parseFeed(gz) {
    const xml = zlib.gunzipSync(gz).toString('utf8');
    const out = new Map(); // uuid -> { type, value, flashing, redRing, ts }
    const re = /<event>([\s\S]*?)<\/event>/g;
    let m;
    while ((m = re.exec(xml)) !== null) {
        const ev = m[1];
        const id = /<sign_id><uuid>([^<]+)<\/uuid><\/sign_id>/.exec(ev);
        if (!id) continue;
        const ts = (/<ts_event>([^<]+)<\/ts_event>/.exec(ev) || [0, ''])[1];
        const rec = out.get(id[1]) || {};
        if (/<display>/.test(ev)) {
            const d = /<display>([\s\S]*?)<\/display>/.exec(ev)[1];
            const sm = /<speedlimit([^>]*)>([^<]*)<\/speedlimit>/.exec(d);
            if (sm) rec.display = { type: 'speedlimit', value: parseInt(sm[2], 10), flashing: /flashing="true"/.test(sm[1]), redRing: /red_ring="true"/.test(sm[1]) };
            else if (/<lane_closed\/>/.test(d)) rec.display = { type: 'lane_closed' };
            else if (/<lane_closed_ahead\/>/.test(d)) rec.display = { type: 'lane_closed_ahead' };
            else if (/<lane_open\/>/.test(d)) rec.display = { type: 'lane_open' };
            else if (/<restriction_end\/>/.test(d)) rec.display = { type: 'restriction_end' };
            else if (/<blank/.test(d)) rec.display = { type: 'blank' };
            else rec.display = { type: 'other' };
            rec.ts = ts;
        }
        out.set(id[1], rec);
    }
    return out;
}

const R = 6371000;
function meters(lat1, lon1, lat2, lon2) {
    const p = Math.PI / 180;
    const x = (lon2 - lon1) * p * Math.cos((lat1 + lat2) / 2 * p) * R;
    const y = (lat2 - lat1) * p * R;
    return { x, y };
}

function projectOnSegment(px, py, ax, ay, bx, by) {
    const vx = bx - ax, vy = by - ay;
    const L2 = vx * vx + vy * vy;
    let t = L2 ? ((px - ax) * vx + (py - ay) * vy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    const qx = ax + t * vx, qy = ay + t * vy;
    return { t, dist: Math.hypot(px - qx, py - qy) };
}

/** Locate the car on the matrix-sign network. Returns {road, cw, km, gantry} or null. */
function locate(msi, lat, lon, heading) {
    // 1. nearest sign among all (a few of them), to pick the road
    const best = new Map(); // 'road|cw' -> dist
    for (const g of msi.gantries) {
        const { x, y } = meters(lat, lon, g.lat, g.lon);
        const d = Math.hypot(x, y);
        if (d > 250) continue;
        const k = g.road + '|' + g.cw;
        if (!best.has(k) || d < best.get(k)) best.set(k, d);
    }
    if (!best.size) return null;
    // main carriageways (R/L) win over side letters when both are within reach
    const cand = Array.from(best.entries()).sort((a, b) => {
        const mainA = /[RL]$/.test(a[0]) ? 0 : 1, mainB = /[RL]$/.test(b[0]) ? 0 : 1;
        return (a[1] + mainA * 20) - (b[1] + mainB * 20);
    });
    const [key] = cand[0];
    const gs = msi.byRoad.get(key);
    if (!gs || gs.length < 2) return null;
    // 2. best segment between consecutive gantries
    let seg = null;
    for (let i = 0; i + 1 < gs.length; i++) {
        const a = gs[i], b = gs[i + 1];
        const A = meters(lat, lon, a.lat, a.lon);
        const B = meters(b.lat, b.lon, a.lat, a.lon);
        const pr = projectOnSegment(0, 0, A.x, A.y, A.x + B.x, A.y + B.y);
        if (!seg || pr.dist < seg.dist) seg = { i, t: pr.t, dist: pr.dist };
    }
    if (!seg || seg.dist > 150) return null;
    const a = gs[seg.i], b = gs[seg.i + 1];
    const est = a.km + (b.km - a.km) * seg.t;
    // 3. the last gantry passed: R = increasing km, L = decreasing km; side letters: by heading
    let wantIncreasing = key.endsWith('|R');
    if (!key.endsWith('|R') && !key.endsWith('|L')) wantIncreasing = true;
    let cur = null;
    for (const g of gs) {
        if (wantIncreasing) { if (g.km <= est + 1e-6) cur = g; }
        else { if (g.km >= est - 1e-6) { cur = g; break; } }
    }
    if (!cur) cur = gs[0];
    return { road: cur.road, cw: cur.cw, km: est, gantry: cur };
}

/** The live limit a gantry shows, or null when its signs show none (blank / lane_open). */
function gantryLimit(gantry, feed) {
    const open = [];
    for (const { lane, uuid } of gantry.lanes) {
        const d = feed.get(uuid) && feed.get(uuid).display;
        if (!d) continue;
        if (d.type === 'lane_closed' || d.type === 'lane_closed_ahead') continue;
        if (d.type === 'speedlimit' && d.value > 0) open.push({ lane, value: d.value, flashing: d.flashing, redRing: d.redRing });
    }
    if (!open.length) return null;
    // most common value among open lanes; on a tie the higher one
    const cnt = new Map();
    for (const o of open) cnt.set(o.value, (cnt.get(o.value) || 0) + 1);
    let best = null;
    for (const [v, c] of cnt) if (!best || c > best.c || (c === best.c && v > best.v)) best = { v, c };
    return best.v;
}

module.exports = { loadMsi, parseFeed, locate, gantryLimit, meters };

if (require.main === module) {
    const [msiPath, feedPath, ...rest] = process.argv.slice(2);
    const msi = loadMsi(msiPath);
    const feed = parseFeed(fs.readFileSync(feedPath));
    console.log('gantries:', msi.gantries.length, 'roads:', msi.byRoad.size, 'feed signs:', feed.size);
    for (let i = 0; i + 2 < rest.length; i += 3) {
        const lat = parseFloat(rest[i]), lon = parseFloat(rest[i + 1]), hdg = parseFloat(rest[i + 2]);
        const loc = locate(msi, lat, lon, hdg);
        if (!loc) { console.log(lat, lon, 'no matrix road'); continue; }
        const lim = gantryLimit(loc.gantry, feed);
        console.log(lat, lon, '->', loc.road, loc.cw, 'km', loc.km.toFixed(2), '| gantry km', loc.gantry.km, '| live limit:', lim);
    }
}
