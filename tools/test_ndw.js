'use strict';
/*
 * tools/test_ndw.js - self-contained checks of the NDW live layer (no network, no head unit).
 *
 *   node tools/test_ndw.js
 */
const path = require('path');
const { NdwLayer, parseFeed } = require(path.join(__dirname, '..', 'apps', 'speed_limit', 'ndw.js'));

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
