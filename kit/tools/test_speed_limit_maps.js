'use strict';
/**
 * test_speed_limit_maps.js - tests Speed Limit's OTA country map manager (apps/speed_limit/maps.js)
 * against a local HTTP server mimicking GitHub Releases (302 redirects, gzipped SLIP packs,
 * SHA-256 verification, country switching, country defaults, and preserving data/corrections.json).
 *
 *   node kit/tools/test_speed_limit_maps.js
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..', '..');
const { MapManager } = require(path.join(ROOT, 'apps', 'speed_limit', 'maps'));
const { Fixes } = require(path.join(ROOT, 'apps', 'speed_limit', 'fixes'));

let fails = 0;
function check(ok, what) {
    console.log((ok ? 'ok   ' : 'FAIL ') + what);
    if (!ok) fails++;
}

/** Build a tiny valid SLIP binary pack buffer with custom META (id, region, data, defaults). */
function makeMiniPack(metaObj) {
    const meta = Buffer.from(JSON.stringify(Object.assign({
        bbox: [41, 44, 42, 45], grid: { cell: 400, col0: 0, row0: 0, cols: 1, rows: 1 },
        pieces: 0, points: 0, cameras: 0, attribution: '(c) OpenStreetMap contributors (ODbL)',
    }, metaObj)), 'utf8');
    const zero4 = Buffer.alloc(4);
    const secs = [
        ['META', meta],
        ['PIEC', zero4],
        ['PNTS', zero4],
        ['GRID', Buffer.alloc(8)],
        ['CAMS', zero4],
    ];
    let off = 16 + 12 * secs.length;
    const tableParts = [], bodyParts = [];
    secs.forEach(([id, buf]) => {
        const aligned = (off + 3) & ~3;
        if (aligned > off) bodyParts.push(Buffer.alloc(aligned - off));
        const te = Buffer.alloc(12);
        te.write(id, 0, 4, 'ascii');
        te.writeUInt32LE(aligned, 4);
        te.writeUInt32LE(buf.length, 8);
        tableParts.push(te);
        bodyParts.push(buf);
        off = aligned + buf.length;
    });
    const head = Buffer.alloc(16);
    head.write('SLIP', 0, 4, 'ascii');
    head.writeUInt16LE(1, 4);
    head.writeUInt16LE(secs.length, 6);
    head.writeUInt32LE(meta.length, 8);
    return Buffer.concat([head].concat(tableParts, bodyParts));
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sl_maps_'));
    const bundled = path.join(tmp, 'bundled_georgia.pack');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir);

    const geOld = makeMiniPack({ id: 'georgia', region: 'Georgia', data: '2026-12-01', defaults: { living: 20, urban: 60, rural: 90, motorway: 110 } });
    const geNew = makeMiniPack({ id: 'georgia', region: 'Georgia', data: '2027-02-02', defaults: { living: 20, urban: 60, rural: 90, motorway: 110 } });
    const deBay = makeMiniPack({ id: 'germany-bayern', region: 'Germany - Bavaria', data: '2027-02-02', defaults: { living: 7, urban: 50, rural: 100, motorway: 0 } });
    fs.writeFileSync(bundled, geOld);

    const geNewGz = zlib.gzipSync(geNew);
    const deBayGz = zlib.gzipSync(deBay);

    // Pre-populate a custom road override to verify it survives updates and country switches
    const fixesFile = path.join(dataDir, 'corrections.json');
    const fixes = new Fixes(fixesFile, null);
    fixes.set(59594305, 50, 50, { lat: 41.58993, lon: 44.94827 });

    const manifest = {
        schema: 1,
        generated: '2027-02-02',
        maps: [
            {
                id: 'georgia', name: 'Georgia', data: '2027-02-02', pieces: 254939, cameras: 256,
                size: geNew.length, gzSize: geNewGz.length, sha256: sha(geNew), gzSha256: sha(geNewGz),
                defaults: { living: 20, urban: 60, rural: 90, motorway: 110 }, file: 'georgia.pack.gz',
            },
            {
                id: 'germany-bayern', name: 'Germany - Bavaria', data: '2027-02-02', pieces: 410000, cameras: 120,
                size: deBay.length, gzSize: deBayGz.length, sha256: sha(deBay), gzSha256: sha(deBayGz),
                defaults: { living: 7, urban: 50, rural: 100, motorway: 0 }, file: 'germany-bayern.pack.gz',
            },
        ],
    };

    const server = http.createServer((req, res) => {
        if (req.url === '/maps.json') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(manifest));
        } else if (req.url === '/georgia.pack.gz') {
            // Mimic GitHub Release 302 redirect to CDN
            res.writeHead(302, { location: '/cdn/georgia.pack.gz' });
            res.end();
        } else if (req.url === '/cdn/georgia.pack.gz') {
            res.writeHead(200, { 'content-length': geNewGz.length });
            res.end(geNewGz);
        } else if (req.url === '/germany-bayern.pack.gz') {
            res.writeHead(200, { 'content-length': deBayGz.length });
            res.end(deBayGz);
        } else if (req.url === '/drop.pack.gz') {
            res.writeHead(200, { 'content-length': geNewGz.length });
            res.write(geNewGz.slice(0, Math.floor(geNewGz.length / 2)));
            setTimeout(() => req.socket.destroy(), 30);
        } else if (req.url === '/slow.pack.gz') {
            res.writeHead(200, { 'content-length': geNewGz.length });
            res.write(geNewGz.slice(0, 16));
            // keep socket open until cancelled
            req.on('close', () => {});
        } else {
            res.writeHead(404);
            res.end('not found');
        }
    });

    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    let online = true;
    const mgr = new MapManager({
        dataDir,
        bundledPath: bundled,
        baseUrl: 'http://127.0.0.1:' + port + '/',
        online: () => online,
    });

    check(mgr.active().id === 'georgia' && mgr.active().bundled === true && mgr.active().data === '2026-12-01',
        'starts with bundled Georgia fallback');

    const cat = await mgr.refreshCatalog();
    check(!!cat && mgr.countries().length === 2 && mgr.hasUpdate() === true,
        'refreshCatalog fetches maps.json and detects newer Georgia update');

    let swaps = { before: 0, after: 0 };
    const okUpd = await mgr.install(mgr.countries()[0], {
        beforeSwap: () => { swaps.before++; },
        afterSwap: () => { swaps.after++; },
    });
    check(okUpd && swaps.before === 1 && swaps.after === 1 && mgr.active().bundled === false && mgr.active().data === '2027-02-02' && !mgr.hasUpdate(),
        'updates Georgia over 302 redirect + streaming gunzip + SHA-256');

    const okDe = await mgr.install(mgr.countries()[1], {
        beforeSwap: () => { swaps.before++; },
        afterSwap: () => { swaps.after++; },
    });
    const defs = mgr.defaults();
    check(okDe && mgr.active().id === 'germany-bayern' && defs.urban === 50 && defs.rural === 100 && defs.motorway === 0 && defs.living === 7,
        'switches country to Germany - Bavaria and applies its legal defaults (50/100/unlimited)');

    // Re-read corrections.json to verify custom overrides were never touched
    const fixesAfter = new Fixes(fixesFile, null);
    check(fixesAfter.count === 1 && fixesAfter.get(59594305) && fixesAfter.get(59594305).f === 50,
        'data/corrections.json preserved untouched across map update and country switch');

    // Corrupt checksum must fail cleanly and leave no .tmp file
    const badSame = Object.assign({}, mgr.countries()[1], { sha256: '00'.repeat(32) });
    const okBad = await mgr.install(badSame);
    check(!okBad && /checksum/i.test(mgr.message) && !fs.existsSync(mgr.tmpFile) && mgr.active().id === 'germany-bayern',
        'rejects checksum mismatch, cleans up .tmp, keeps existing active map');

    // Size mismatch must fail cleanly and leave no .tmp file
    const badSize = Object.assign({}, mgr.countries()[1], { size: deBay.length + 123 });
    const okSize = await mgr.install(badSize);
    check(!okSize && /size mismatch/i.test(mgr.message) && !fs.existsSync(mgr.tmpFile) && mgr.active().id === 'germany-bayern',
        'rejects size mismatch, cleans up .tmp, keeps existing active map');

    // Mid-download connection drop must fail cleanly, delete .tmp, keep active map
    const dropEntry = Object.assign({}, mgr.countries()[0], { file: 'drop.pack.gz' });
    const okDrop = await mgr.install(dropEntry);
    check(!okDrop && !fs.existsSync(mgr.tmpFile) && mgr.active().id === 'germany-bayern',
        'mid-download TCP drop fails cleanly, deletes .tmp, keeps existing active map');

    // Mid-download user cancel must abort cleanly, delete .tmp, keep active map
    const slowEntry = Object.assign({}, mgr.countries()[0], { file: 'slow.pack.gz' });
    const pCancel = mgr.install(slowEntry);
    setTimeout(() => mgr.cancel(), 40);
    const okCancel = await pCancel;
    check(!okCancel && /cancel/i.test(mgr.message) && !fs.existsSync(mgr.tmpFile) && mgr.active().id === 'germany-bayern',
        'mid-download user cancel aborts cleanly, deletes .tmp, keeps existing active map');

    // Real 14.6 MB Georgia pack end-to-end live download + Engine swap while actively driving!
    const stage = path.join(ROOT, 'dist', 'speed_limit');
    const realPack = path.join(ROOT, 'apps', 'speed_limit', 'georgia.pack');
    if (fs.existsSync(path.join(stage, 'source', 'javascript', 'app.js')) && fs.existsSync(realPack)) {
        const realBuf = fs.readFileSync(realPack);
        const realGz = zlib.gzipSync(realBuf, { level: 1 });
        const realSha = sha(realBuf), realGzSha = sha(realGz);
        const liveServer = http.createServer((req, res) => {
            if (req.url === '/maps.json') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    schema: 1, generated: '2027-03-02',
                    maps: [{
                        id: 'georgia', name: 'Georgia', data: '2027-03-02', pieces: 254939, cameras: 256,
                        size: realBuf.length, gzSize: realGz.length, sha256: realSha, gzSha256: realGzSha,
                        defaults: { living: 20, urban: 60, rural: 90, motorway: 110 }, file: 'georgia.pack.gz',
                    }],
                }));
            } else if (req.url === '/georgia.pack.gz') {
                res.writeHead(200, { 'content-length': realGz.length });
                res.end(realGz);
            } else { res.writeHead(404); res.end(); }
        });
        await new Promise((r) => liveServer.listen(0, '127.0.0.1', r));
        const lport = liveServer.address().port;
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const { headUnit } = require('./hu-stub');
        const liveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl_live_maps_'));
        // Pre-seed maps_base? Override DEFAULT_BASE via env or Maps patch: test via hu.ctx!
        const origEnv = process.env.SL_MAPS_BASE;
        process.env.SL_MAPS_BASE = 'http://127.0.0.1:' + lport + '/';
        delete require.cache[require.resolve(path.join(stage, 'source', 'javascript', 'app.js'))];
        delete require.cache[require.resolve(path.join(stage, 'source', 'javascript', 'maps.js'))];
        const log = { info() {}, warn() {}, error() {}, debug() {} };
        const hu = headUnit(stage, { live: true, dataDir: liveDir, log, fresh: true, sets: { demo: 'off' } });
        hu.start();
        await wait(250);
        // Simulate driving on Tbilisi Bypass Road (90 km/h)
        hu.feed('de.bmw.infrastructure.VehicleCondition', 'VehicleCondition', { statusConditionVehicle: 'FAHREN' });
        hu.feed('de.bmw.infotainment.vehicle.Vehicle2', 'statusCarSpeed2', { speedVehicleCentreOfGravity: Math.round(70 / 0.015625) });
        hu.feed('de.bmw.infotainment.navigation.positioning.Positioning', 'currentLocation',
            { coordinatesValid: true, latitude: 41.782626, longitude: 44.961565, heading: 308, status: 'ON_ROAD' });
        await wait(700);
        // Open SL_MAPS screen via button on MAIN
        hu.ui.comp('SL_MAP_OPEN').emit('action', {});
        await wait(400);
        check(hu.ui.isVisible('SL_MAPS'), 'live app: clicking SL_MAP_OPEN opens SL_MAPS');
        check(hu.nui.SL_MAPS_UPDATE && hu.nui.SL_MAPS_UPDATE.vis === true,
            'live app: SL_MAPS auto-checks catalog and shows Update Georgia button');
        // Click Update while actively driving!
        hu.ui.comp('SL_MAPS_UPDATE').emit('action', {});
        for (let i = 0; i < 40; i++) {
            await wait(150);
            if (fs.existsSync(path.join(liveDir, 'map.json'))) break;
        }
        await wait(600);
        const savedMeta = JSON.parse(fs.readFileSync(path.join(liveDir, 'map.json'), 'utf8'));
        check(savedMeta.id === 'georgia' && savedMeta.data === '2027-03-02' && savedMeta.sha256 === realSha,
            'live app: downloaded full 14.6 MB Georgia pack mid-drive and verified SHA-256');
        // Feed another GPS fix on Tbilisi Bypass Road and verify Engine resumed matching on the new pack!
        hu.feed('de.bmw.infotainment.navigation.positioning.Positioning', 'currentLocation',
            { coordinatesValid: true, latitude: 41.782626, longitude: 44.961565, heading: 308, status: 'ON_ROAD' });
        await wait(600);
        hu.ui.close('SL_MAPS');
        await wait(250);
        check(hu.nui.SL_LIMIT && /90 km\/h/.test(hu.nui.SL_LIMIT.cells.Text || ''),
            'live app: Engine seamlessly resumed matching 90 km/h on Tbilisi Bypass after live map swap');
        if (origEnv === undefined) delete process.env.SL_MAPS_BASE; else process.env.SL_MAPS_BASE = origEnv;
        liveServer.close();
    }

    // Offline guard
    online = false;
    const offCat = await mgr.refreshCatalog();
    check(offCat === null && /offline/i.test(mgr.message), 'offline check fails immediately with clear message');

    // Reload MapManager from disk (simulating app restart): remembers Germany - Bavaria & cached catalog
    const mgr2 = new MapManager({ dataDir, bundledPath: bundled, baseUrl: 'http://127.0.0.1:' + port + '/', online: () => false });
    check(mgr2.active().id === 'germany-bayern' && mgr2.countries().length === 2 && mgr2.defaults().motorway === 0,
        'persists downloaded country, defaults, and cached catalog across restart');

    server.close();
    if (fails) { console.log('\n' + fails + ' failed'); process.exit(1); }
    console.log('\nok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
