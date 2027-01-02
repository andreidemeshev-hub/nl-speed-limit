'use strict';
/*
 * tools/test_ndw.js - self-contained checks of the NDW live layer (no network, no head unit).
 *
 *   node tools/test_ndw.js
 */
const path = require('path');
const urlMod = require('url');
const { NdwLayer, parseFeed, laneNote, httpsPath } = require(path.join(__dirname, '..', 'apps', 'speed_limit', 'ndw.js'));

let failed = 0;
function check(ok, name) { console.log((ok ? '  ok   ' : '  FAIL ') + name); if (!ok) failed++; }

const L = new NdwLayer({
    dataDir: path.join(__dirname, '..', 'apps', 'speed_limit', 'data'),
    cachePath: '/tmp/nl-speed-limit-ndw-test.json',
    log: { info() {}, warn() {} },
});
L.load();
check(L.gantries.length > 5000, 'sign table loaded: ' + L.gantries.length + ' gantries on ' + L.roads.size + ' roads');
check(L.roads.has('A12') && L.roads.has('A2'), 'A12 and A2 are matrix roads');
check(httpsPath(urlMod.parse('https://opendata.ndw.nu/Matrixsignaalinformatie.xml.gz')) === '/Matrixsignaalinformatie.xml.gz', 'request path without a query has no "null" hanging off it');
check(httpsPath(urlMod.parse('https://h/x.json?v=1')) === '/x.json?v=1', 'request path keeps its query');

// a gantry on a main carriageway with at least 2 lanes
const g = L.gantries.find((x) => x.road === 'A12' && /[RL]$/.test(x.cw) && x.lanes.length >= 2);
check(!!g, 'found an A12 gantry: ' + (g ? g.cw + ' km ' + g.km + ' lanes ' + g.lanes.length : 'none'));

if (g) {
    const feed = new Map();
    for (const s of g.lanes) feed.set(s.uuid, { display: { type: 'speedlimit', value: 80, flashing: false, redRing: true }, ts: '' });
    L.feed = feed; L.feedAt = Date.now();
    const loc = L.locate({ lat: g.lat, lon: g.lon });
    check(!!loc && loc.road === g.road && loc.cw === g.cw, 'locate: same road and carriageway (' + (loc ? loc.road + ' ' + loc.cw : '-') + ')');
    const lim = loc && L.limit(loc);
    check(!!lim && lim.limit === 80 && lim.redRing === true, 'live limit read from the gantry: ' + (lim ? lim.limit : '-'));

    // a blank gantry is no matrix limit
    const blank = new Map();
    for (const s of g.lanes) blank.set(s.uuid, { display: { type: 'blank' }, ts: '' });
    L.feed = blank;
    check(L.limit(loc) === null, 'blank display -> no live limit (map fallback)');

    // lane_closed lanes are ignored, the open lane decides
    const mixed = new Map();
    g.lanes.forEach((s, i) => mixed.set(s.uuid, { display: i === 0 ? { type: 'lane_closed' } : { type: 'speedlimit', value: 90 }, ts: '' }));
    L.feed = mixed;
    const ml = L.limit(loc);
    check(!!ml && ml.limit === 90, 'closed lanes ignored: ' + (ml ? ml.limit : '-'));

    // stale snapshot is never used
    L.feedAt = Date.now() - 6 * 60 * 1000;
    check(L.limit(loc) === null, 'stale snapshot (> 5 min) -> null');

    // per-lane: lanes numbered from the left, the sign shows the value of most lanes, a tie takes the lower
    const g3 = L.gantries.find((x) => x.road === 'A12' && x.cw === 'R' && x.lanes.length >= 3);
    check(!!g3, 'found a gantry with 3+ lanes');
    if (g3) {
        L.feedAt = Date.now();      // the stale-snapshot test above left the snapshot 6 min old
        const sl = g3.lanes.slice().sort((a, b) => a.lane - b.lane);
        const two = new Map();
        sl.forEach((s, i) => two.set(s.uuid, { display: i === 0 ? { type: 'speedlimit', value: 100 } : i === 1 ? { type: 'speedlimit', value: 80 } : { type: 'blank' }, ts: '' }));
        L.feed = two;
        const l2 = L.limit(L.locate({ lat: g3.lat, lon: g3.lon }));
        check(!!l2 && l2.limit === 80 && l2.differ === true && l2.min === 80 && l2.max === 100, 'lanes 100/80 tie -> lower 80, differ');
        check(!!l2 && l2.lanes.map((e) => e.lane).join(',') === sl.map((s) => s.lane).join(','), 'lanes sorted by number');
        check(!!l2 && /^1:100 2:80/.test(laneNote(l2)), 'laneNote lists lanes from the left: ' + (l2 ? laneNote(l2) : '-'));
        const maj = new Map();
        sl.forEach((s, i) => maj.set(s.uuid, { display: { type: 'speedlimit', value: i === 0 ? 70 : 90 }, ts: '' }));
        L.feed = maj;
        const l3 = L.limit(L.locate({ lat: g3.lat, lon: g3.lon }));
        check(!!l3 && l3.limit === 90 && l3.differ === true, 'one lane 70, the rest 90 -> shows 90 (most lanes)');
        const nonly = new Map();
        sl.forEach((s, i) => nonly.set(s.uuid, { display: i === 0 ? { type: 'lane_closed' } : { type: 'speedlimit', value: 80 }, ts: '' }));
        L.feed = nonly;
        const l4 = L.limit(L.locate({ lat: g3.lat, lon: g3.lon }));
        check(!!l4 && l4.limit === 80 && l4.closed === 1 && l4.differ === false, 'lane 1 closed, others 80 -> closed=1, differ=false');
        check(!!l4 && /^1:closed 2:80/.test(laneNote(l4)), 'laneNote: ' + (l4 ? laneNote(l4) : '-'));
    }

    // far from any matrix road
    check(L.locate({ lat: 52.0, lon: 3.4 }) === null, 'position in the sea -> no matrix road');
}

// parseFeed on a tiny XML sample
const xml = '<event><ts_event>2026-12-30T10:00:00.000Z</ts_event><sign_id><uuid>u1</uuid></sign_id><display><speedlimit flashing="false" red_ring="true">70</speedlimit></display></event>' +
    '<event><ts_event>2026-12-30T10:00:00.000Z</ts_event><sign_id><uuid>u2</uuid></sign_id><display><blank flashing="false"/></display></event>';
const f = parseFeed(xml);
check(f.size === 2 && f.get('u1').display.value === 70 && f.get('u1').display.redRing === true && f.get('u2').display.type === 'blank', 'parseFeed: speedlimit + blank');

console.log(failed ? failed + ' check(s) failed' : 'ok');
process.exit(failed ? 1 : 0);
