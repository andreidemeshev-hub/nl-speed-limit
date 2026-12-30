'use strict';
/* tools/check_nl_pack.js - sanity check of the bundled NL pack: matcher limits on real roads (gantries from MSI). */
const zlib = require('zlib'), fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
const { LimitPack, merc } = require(path.join(ROOT, 'apps', 'speed_limit', 'limitpack.js'));
const { Matcher } = require(path.join(ROOT, 'apps', 'speed_limit', 'matcher.js'));
const p = LimitPack.open(path.join(ROOT, 'apps', 'speed_limit', 'netherlands.pack'));
console.log('meta:', JSON.stringify(p.meta));
const doc = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'speed_limit', 'data', 'msi.json'), 'utf8'));
const seen = new Set(); const picks = [];
for (const s of doc.signs) {
    const u = s[0], road = s[1], cw = s[2], km = s[4], lat = s[5], lon = s[6], brg = s[7];
    if (cw !== 'R' && cw !== 'L') continue;
    if (!seen.has(road + cw) && picks.length < 12) { seen.add(road + cw); picks.push([road, cw, km, lat, lon, brg]); }
}
for (const [road, cw, km, lat, lon, brg] of picks) {
    const m = new Matcher(p, { defaults: { living: 15, urban: 50, rural: 80, motorway: 100 } });
    const [x, y] = merc(lat, lon);
    let r;
    for (let i = 0; i < 4; i++) r = m.update({ x, y, heading: brg, speed: 60 }, Date.now() + i * 1000);
    console.log((road + ' ' + cw + ' km ' + km).padEnd(18), 'limit', r.limit, r.inferred ? '(default)' : '(tagged)', 'cls', r.cls, 'dist', Math.round(r.dist) + 'm', r.state);
}
p.close();
