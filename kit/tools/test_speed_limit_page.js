'use strict';
/**
 * test_speed_limit_page.js - checks Speed Limit's split-pane settings page:
 *   1. Every focusable item on MAIN has a preview entry and every valueList's
 *      choices match app.json's row count.
 *   2. Every referenced preview-<name>.png exists in apps/speed_limit/images/
 *      and is a valid 957 x 639 PNG.
 *   3. When a built stage (dist/speed_limit) is present, runs it on hu-stub.js
 *      and checks focus events, valueList choice previews, and disabled hints.
 *
 *   node kit/tools/test_speed_limit_page.js [dist/speed_limit]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const APP_DIR = path.join(ROOT, 'apps', 'speed_limit');
const IMG_DIR = path.join(APP_DIR, 'images');
const spec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
const { MAIN: PREVIEWS, HINTS } = require(path.join(APP_DIR, 'previews'));
const fixqr = require(path.join(APP_DIR, 'fixqr'));

let fails = 0;
function check(ok, what) {
    console.log((ok ? 'ok   ' : 'FAIL ') + what);
    if (!ok) fails++;
}

const mainScr = (spec.screens || []).find((s) => s.name === 'MAIN');
check(!!mainScr && mainScr.preview === 'SL_PREVIEW', 'MAIN declares preview SL_PREVIEW');

const FOCUS_KINDS = { button: 1, button2: 1, checkbox: 1, checkbox2: 1, checkbox3: 1, dropdown: 1, valuelist: 1, slider: 1 };
const items = (mainScr && mainScr.items) || [];
const focusables = items.filter((it) => FOCUS_KINDS[it[0]]);
const missingPrev = focusables.filter((it) => !PREVIEWS[it[1]]).map((it) => it[1]);
check(missingPrev.length === 0, 'every focusable control on MAIN has a preview (' + focusables.length + ' controls)');

const badChoices = [];
items.filter((it) => it[0] === 'valuelist').forEach((it) => {
    const p = PREVIEWS[it[1]];
    if (!p || !Array.isArray(p.choices) || p.choices.length !== it[3].length) badChoices.push(it[1]);
});
check(badChoices.length === 0, 'every valueList preview choices array matches app.json');

// verify all referenced PNGs exist and have 957 x 639 dimensions (BMW ID7 preview pane)
const images = new Set();
Object.keys(PREVIEWS).forEach((k) => {
    const p = PREVIEWS[k];
    if (p.image) images.add(p.image);
    (p.choices || []).forEach((c) => { if (c.image) images.add(c.image); });
});
const badPng = [];
images.forEach((name) => {
    const f = path.join(IMG_DIR, 'preview-' + name + '.png');
    if (!fs.existsSync(f)) { badPng.push(name + ':missing'); return; }
    const buf = fs.readFileSync(f);
    if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) { badPng.push(name + ':not-png'); return; }
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    if (w !== 957 || h !== 639) badPng.push(name + ':' + w + 'x' + h);
});
check(badPng.length === 0, 'all ' + images.size + ' preview PNGs exist and are 957x639 (' + (badPng.join(', ') || 'ok') + ')');

// fixqr unit checks: phone-scannable URL QR generation & pagination
const sampleFixes = [
    { way: 59594305, f: 50, b: 50, lat: 41.58993, lon: 44.94827, oneway: true },
    { way: 20647951, f: 70, b: 70, lat: 41.78164, lon: 44.96341, oneway: false },
    { way: 111, f: 60, b: 0, lat: null, lon: null, oneway: false },
];
const bp = fixqr.batchPages(sampleFixes);
check(bp.length === 1 && bp[0].url.indexOf('https://github.com/hexlay/idrive7-speed-limit/issues/new?') === 0 && bp[0].url.indexOf('SLFIX1') > 0,
    'fixqr.batchPages produces phone-scannable GitHub issue URL with SLFIX1');
const manyFixes = [];
for (let i = 0; i < 30; i++) manyFixes.push({ way: 10000000 + i, f: 60, b: 60, lat: 41.7 + i * 0.001, lon: 44.8, oneway: false });
const bpMany = fixqr.batchPages(manyFixes);
check(bpMany.length >= 2 && bpMany.every((p) => Buffer.byteLength(p.url, 'utf8') <= 650) && bpMany.reduce((n, p) => n + p.roads.length, 0) === 30,
    'fixqr.batchPages paginates 30 roads into ' + bpMany.length + ' scannable pages (all <= 650 bytes)');
const qrBuf = fixqr.qrPreviewPng(bp[0].url);
check(qrBuf.readUInt32BE(0) === 0x89504e47 && qrBuf.readUInt32BE(16) === 957 && qrBuf.readUInt32BE(20) === 639,
    'fixqr.qrPreviewPng renders valid 957x639 RGBA PNG (' + qrBuf.length + ' bytes)');

// live UI checks when dist/speed_limit is built (or passed on argv)
const stage = path.resolve(process.argv[2] || path.join(ROOT, 'dist', 'speed_limit'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    if (fs.existsSync(path.join(stage, 'source', 'javascript', 'app.js'))) {
        const { headUnit } = require('./hu-stub');
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl_page_'));
        const log = { info() {}, warn() {}, error() {}, debug() {} };
        const hu = headUnit(stage, { live: true, dataDir, log, fresh: true, sets: { demo: 'off' } });
        hu.start();
        await wait(250);
        const prev = () => (hu.nui.SL_PREVIEW && hu.nui.SL_PREVIEW.cells) || {};

        check(prev().Illustration === 'preview-both.png' && !!prev().Description,
            'initial preview shows current Show on choice (preview-both.png)');

        // hovering choices of an open valueList updates the preview before pressing
        hu.ui.comp('SL_SHOW').emit('focus', { row: 0 });
        await wait(50);
        check(prev().Illustration === 'preview-cluster.png', 'focusing SL_SHOW row 0 previews Cluster');
        hu.ui.comp('SL_SHOW').emit('focus', { row: 1 });
        await wait(50);
        check(prev().Illustration === 'preview-hud.png', 'focusing SL_SHOW row 1 previews HUD');
        hu.ui.comp('SL_SHOW').emit('focus', { row: 3 });
        await wait(50);
        check(prev().Illustration === 'preview-off.png', 'focusing SL_SHOW row 3 previews Off');

        // selecting Cluster greys HUD controls and focusing one shows the disabled hint
        hu.ui.comp('SL_SHOW').emit('action', { row: 0 });
        await wait(50);
        hu.ui.comp('SL_HUD_SIZE').emit('focus', { value: true });
        await wait(50);
        check(prev().Illustration === 'preview-hud-size.png' && prev().Description === HINTS.hud,
            'disabled HUD control shows hud-size art with contextual hint');

        // focusing camera valueList choices previews on/off
        hu.ui.comp('SL_CAMS').emit('focus', { row: 1 });
        await wait(50);
        check(prev().Illustration === 'preview-cam-off.png', 'focusing SL_CAMS Off previews cam-off');

        // focusing Fix / Undo while not on a road / with 0 fixes shows contextual hints
        hu.ui.comp('SL_FIX').emit('focus', { value: true });
        await wait(50);
        check(prev().Description === HINTS.noRoad, 'SL_FIX off-road shows noRoad hint');
        hu.ui.comp('SL_FIX_UNDO').emit('focus', { value: true });
        await wait(50);
        check(prev().Illustration === 'preview-fix-undo.png' && prev().Description === HINTS.noFixes,
            'SL_FIX_UNDO with 0 fixes shows noFixes hint');

        // focusing QR button shows QR preview
        hu.ui.comp('SL_QR_SHOW').emit('focus', { value: true });
        await wait(50);
        check(prev().Illustration === 'preview-qr.png', 'focusing SL_QR_SHOW previews QR illustration');

        // Export corrections screen (SL_EXPORT) with saved roads
        const expDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl_export_'));
        fs.writeFileSync(path.join(expDir, 'corrections.json'), JSON.stringify({
            version: 1,
            roads: [
                { way: 59594305, f: 50, b: 50, lat: 41.58993, lon: 44.94827, at: '2026-12-28T10:00' },
                { way: 20647951, f: 70, b: 70, lat: 41.78164, lon: 44.96341, at: '2026-12-28T10:05' },
            ],
        }));
        const hu2 = headUnit(stage, { live: true, dataDir: expDir, log, sets: { demo: 'off' } });
        delete require.cache[require.resolve(path.join(stage, 'source', 'javascript', 'app.js'))];
        hu2.start();
        await wait(250);
        check(hu2.nui.SL_FIX_EXPORT && hu2.nui.SL_FIX_EXPORT.en === true, 'SL_FIX_EXPORT enabled when corrections exist');
        hu2.ui.comp('SL_FIX_EXPORT').emit('action', {});
        await wait(150);
        check(hu2.ui.isVisible('SL_EXPORT'), 'clicking SL_FIX_EXPORT opens SL_EXPORT');
        const batchPng = hu2.nui.SL_EXP_PREVIEW && hu2.nui.SL_EXP_PREVIEW.img && hu2.nui.SL_EXP_PREVIEW.img.Illustration;
        const batchBuf = batchPng ? Buffer.from(batchPng, 'base64') : Buffer.alloc(0);
        check(batchBuf.length > 100 && batchBuf.readUInt32BE(16) === 957 && batchBuf.readUInt32BE(20) === 639,
            'SL_EXPORT renders 957x639 batch QR PNG into SL_EXP_PREVIEW');
        check(hu2.nui.SL_EXP_R0 && /20647951.*70 km\/h/.test(hu2.nui.SL_EXP_R0.cells.Text || ''),
            'SL_EXPORT lists newest saved road first (SL_EXP_R0)');
        hu2.ui.comp('SL_EXP_R0').emit('focus', { value: true });
        await wait(150);
        const singlePng = hu2.nui.SL_EXP_PREVIEW && hu2.nui.SL_EXP_PREVIEW.img && hu2.nui.SL_EXP_PREVIEW.img.Illustration;
        const singleDesc = hu2.nui.SL_EXP_PREVIEW && hu2.nui.SL_EXP_PREVIEW.cells && hu2.nui.SL_EXP_PREVIEW.cells.Description;
        check(!!singlePng && singlePng !== batchPng && /way 20647951/.test(singleDesc || '') && /maxspeed=70/.test(singleDesc || ''),
            'focusing SL_EXP_R0 swaps preview to single-road OSM editor QR and tag hint');
        // Rapid scroll away and back within debounce window must cancel stale timer and keep SL_EXP_R0's QR
        hu2.ui.comp('SL_EXP_ALL').emit('focus', { value: true });
        await wait(15);
        hu2.ui.comp('SL_EXP_R0').emit('focus', { value: true });
        await wait(120);
        const afterBouncePng = hu2.nui.SL_EXP_PREVIEW && hu2.nui.SL_EXP_PREVIEW.img && hu2.nui.SL_EXP_PREVIEW.img.Illustration;
        check(afterBouncePng === singlePng, 'rapid focus bounce cancels stale QR debounce timer');
    }

    if (fails) { console.log('\n' + fails + ' failed'); process.exit(1); }
    console.log('\nok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
