'use strict';
/*
 * tools/test_conditional.js - checks the time-window limits (maxspeed:conditional -> pack COND section) on the real
 * Netherlands pack. No network, no head unit.
 *
 *   node tools/test_conditional.js
 */
const path = require('path');
const { LimitPack } = require(path.join(__dirname, '..', 'apps', 'speed_limit', 'limitpack.js'));
const { limitOf } = require(path.join(__dirname, '..', 'apps', 'speed_limit', 'matcher.js'));

let failed = 0;
function check(ok, name) { console.log((ok ? '  ok   ' : '  FAIL ') + name); if (!ok) failed++; }

const pack = LimitPack.open(path.join(__dirname, '..', 'apps', 'speed_limit', 'netherlands.pack'));
check(pack.cond.size > 0, 'COND section loaded: ' + pack.cond.size + ' ways with time windows (meta ' + pack.meta.conditional + ')');
const way = 526879948;      // A12 near Zoetermeer: maxspeed 100, maxspeed:conditional 130 @ (19:00-06:00)
const w = pack.cond.get(way);
check(!!w && w.length === 1 && w[0].lim === 130 && w[0].from === 19 * 60 && w[0].to === 6 * 60,
    'A12 way ' + way + ': ' + JSON.stringify(w));

// a piece of that way (search the grid around the way: scan every piece index near its coordinate is slow; take any
// piece whose way matches by walking the PIEC section)
let piece = null;
for (let i = 0; i < pack.count && !piece; i++) { const p = pack.piece(i); if (p.way === way) piece = p; }
check(!!piece && piece.limF === 100 && !!piece.cond, 'piece of the way: base ' + (piece && piece.limF) + ', cond attached ' + !!(piece && piece.cond));

if (piece) {
    const d = { living: 15, urban: 50, rural: 80, motorway: 100 };
    const t = (iso) => Date.parse(iso);
    // winter: local = UTC+1. 12:00 local = 11:00Z; 20:00 local = 19:00Z
    const day = limitOf(piece, 1, d, t('2026-12-31T11:00:00Z'));
    const night = limitOf(piece, 1, d, t('2026-12-31T19:00:00Z'));
    check(day.limit === 100 && !day.conditional, 'winter 12:00 local -> 100 (map)');
    check(night.limit === 130 && night.conditional === true, 'winter 20:00 local -> 130 (conditional)');
    // summer: local = UTC+2. 20:00 local = 18:00Z -> 130; 18:30 local = 16:30Z -> 100 (before 19:00)
    const s1 = limitOf(piece, 1, d, t('2026-07-15T18:00:00Z'));
    const s2 = limitOf(piece, 1, d, t('2026-07-15T16:30:00Z'));
    check(s1.limit === 130 && s1.conditional === true, 'summer 20:00 local (18:00Z) -> 130');
    check(s2.limit === 100 && !s2.conditional, 'summer 18:30 local (16:30Z) -> 100');
}
pack.close();
console.log(failed ? failed + ' FAILED' : 'ok');
process.exit(failed ? 1 : 0);
