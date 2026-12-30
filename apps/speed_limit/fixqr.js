'use strict';
/**
 * fixqr.js - phone-scannable QR codes for exporting Speed Limit road corrections
 * straight to OpenStreetMap (or a pre-filled GitHub issue). Node 8.
 *
 * Unlike qrlog.js (which packs raw binary deflate bytes for PC photo decoding),
 * every QR code here encodes a plain UTF-8 HTTPS URL at ECC Medium so any iPhone
 * or Android camera scans it instantly and opens a one-tap banner:
 *
 *   - Batch pages: GitHub new-issue URL pre-filled with every corrected road,
 *     its exact OSM maxspeed tag, clickable osm.org/edit links, and a compact
 *     SLFIX1 line that kit/tools/qrlog_decode.py --osm also parses (for JOSM).
 *   - Single road: direct https://osm.org/edit?way=<id> URL to edit that road
 *     right away.
 *
 * Renders directly to a 957 x 639 RGBA PNG (QR centred in the top 419 px above
 * ID7's 220 px description overlay) via raw zlib, matching robertn_waze_cluster.
 */
const zlib = require('zlib');
const qr = require('./qr');

const REPO_ISSUES = 'https://github.com/hexlay/idrive7-speed-limit/issues/new';
const MAX_URL_BYTES = 650;     // keeps batch QR codes <= version 15 (ECC M): big, easy-to-scan modules
const WIDTH = 957;
const HEIGHT = 639;
const TOP = 419;               // ID7 overlays Description on the bottom 220 px
const QUIET = 4;

const CRC_TABLE = (() => {
    const t = [];
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t.push(c >>> 0);
    }
    return t;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
}

/** Encode plain UTF-8 text into a 957 x 639 RGBA PNG for ID7 ContentPreview. */
function qrPreviewPng(text) {
    const code = qr.encode(Buffer.from(String(text || ''), 'utf8'), { ecl: 'M' });
    const modules = code.size + 2 * QUIET;
    const scale = Math.max(1, Math.floor(380 / modules));
    const side = modules * scale;
    const left = Math.floor((WIDTH - side) / 2);
    const top = Math.floor((TOP - side) / 2);
    const stride = WIDTH * 4 + 1;
    const raw = Buffer.alloc(stride * HEIGHT);
    const black = Buffer.from([0, 0, 0, 255]);
    for (let y = 0; y < modules; y++) {
        const start = (top + y * scale) * stride + 1 + left * 4;
        raw.fill(255, start, start + side * 4);
        for (let x = 0; x < modules; x++) {
            const mx = x - QUIET, my = y - QUIET;
            if (mx >= 0 && my >= 0 && mx < code.size && my < code.size && code.get(mx, my)) {
                raw.fill(black, start + x * scale * 4, start + (x + 1) * scale * 4);
            }
        }
        for (let i = 1; i < scale; i++) {
            raw.copy(raw, start + i * stride, start, start + side * 4);
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(WIDTH, 0);
    ihdr.writeUInt32BE(HEIGHT, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

/** Exact OSM tag string for a correction { way, f, b, oneway }. */
function osmTag(c) {
    const f = c.f | 0, b = c.b | 0;
    if (c.oneway || (f && f === b)) return 'maxspeed=' + (f || b);
    if (f && !b) return 'maxspeed:forward=' + f;
    if (b && !f) return 'maxspeed:backward=' + b;
    return 'maxspeed:forward=' + f + ' maxspeed:backward=' + b;
}

/** Human-readable limit label for a list row ("50 km/h" or "60/40 km/h"). */
function limitLabel(c) {
    const f = c.f | 0, b = c.b | 0;
    if (c.oneway || (f && f === b)) return (f || b) + ' km/h';
    if (f && !b) return f + ' km/h (fwd)';
    if (b && !f) return b + ' km/h (bwd)';
    return f + '/' + b + ' km/h';
}

/** Compact SLFIX1 token for one road: "59594305=50@41.5899,44.9483" or "111=60/0". */
function compactToken(c) {
    const f = c.f | 0, b = c.b | 0;
    const lim = (c.oneway || (f && f === b)) ? String(f || b) : (f + '/' + b);
    const at = (c.lat != null && c.lon != null) ? '@' + Number(c.lat).toFixed(4) + ',' + Number(c.lon).toFixed(4) : '';
    return c.way + '=' + lim + at;
}

/** Direct OSM iD editor URL for a single way. */
function wayEditUrl(way) {
    return 'https://osm.org/edit?way=' + way;
}

/** Encode a query value while keeping URL-safe punctuation (= , ; @ / : . -) unescaped for compact QRs. */
function compactEncode(s) {
    return encodeURIComponent(s).replace(/%3D/g, '=').replace(/%40/g, '@').replace(/%2C/g, ',').replace(/%3B/g, ';').replace(/%2F/g, '/');
}

/** Build a pre-filled GitHub issue URL for a slice of corrections (newest first). */
function issueUrl(slice, pageIdx, pageCount) {
    const title = 'OSM limits (' + slice.length + (pageCount > 1 ? ', ' + (pageIdx + 1) + '/' + pageCount : '') + ')';
    const body = 'SLFIX1\n' + slice.map(compactToken).join('\n');
    return REPO_ISSUES + '?labels=speed_limit&title=' + encodeURIComponent(title) + '&body=' + compactEncode(body);
}

/**
 * Split corrections (newest first) into phone-scannable batch QR URL pages, each
 * staying under MAX_URL_BYTES so the QR modules stay large and effortless to scan.
 * Returns [{ url, roads, page, pages }].
 */
function batchPages(list) {
    const rev = (list || []).slice().reverse();
    if (!rev.length) return [];
    const groups = [];
    let cur = [];
    for (let i = 0; i < rev.length; i++) {
        const next = cur.concat([rev[i]]);
        if (cur.length && Buffer.byteLength(issueUrl(next, 0, 9), 'utf8') > MAX_URL_BYTES) {
            groups.push(cur);
            cur = [rev[i]];
        } else {
            cur = next;
        }
    }
    if (cur.length) groups.push(cur);
    return groups.map((roads, idx) => ({
        url: issueUrl(roads, idx, groups.length),
        roads,
        page: idx + 1,
        pages: groups.length,
    }));
}

module.exports = { qrPreviewPng, osmTag, limitLabel, compactToken, wayEditUrl, issueUrl, batchPages, WIDTH, HEIGHT };
