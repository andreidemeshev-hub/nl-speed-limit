#!/usr/bin/env python3
"""build_msi.py - turn NDW's monthly matrix-sign shapefile into the compact table the app ships.

Input: ndw_msi_shapefiles_latest.zip from https://opendata.ndw.nu/ (MSI/shapes.shp + .dbf, WGS84 points)
Output: apps/speed_limit/data/msi.json (the build packs data/ into data.pack, see kit/runtime/pack.js)

Each record: [uuid, road, carriageway, lane, km, lat, lon, bearing]
  uuid        NDW sign id, same as <sign_id> in the live Matrixsignaalinformatie feed
  road        A2, A12, N242 ...
  carriageway R / L (main carriageways) or a side letter (m, n, x, y, z, ...)
  lane        1-based lane number on that carriageway
  km          kilometrage along the road (increasing = R, decreasing = L)
  lat, lon    WGS84 degrees of the sign
  bearing     degrees from north of the road at the sign (NDW), 0 if unknown

Stdlib only (struct, gzip, json, zipfile).
"""
import gzip
import json
import struct
import sys
import zipfile


def read_dbf(b):
    nrec, hlen, rlen = struct.unpack('<IHH', b[4:12])
    fields = []
    i = 32
    while b[i] != 0x0D:
        name = b[i:i + 11].split(b'\0')[0].decode('ascii', 'replace')
        flen = b[i + 16]
        fields.append((name, flen))
        i += 32
    rows = []
    for r in range(nrec):
        off = hlen + r * rlen
        rec = b[off:off + rlen]
        pos = 1
        row = {}
        for name, flen in fields:
            row[name] = rec[pos:pos + flen].decode('latin1').strip()
            pos += flen
        rows.append(row)
    return rows


def read_shp_points(b):
    pos = 100
    pts = []
    while pos < len(b):
        recno, clen = struct.unpack('>II', b[pos:pos + 8])
        body = b[pos + 8:pos + 8 + clen * 2]
        shape_type = struct.unpack('<i', body[:4])[0]
        if shape_type == 1:
            pts.append(struct.unpack('<dd', body[4:20]))
        elif shape_type == 8:
            n = struct.unpack('<i', body[36:40])[0]
            for k in range(n):
                pts.append(struct.unpack('<dd', body[40 + 16 * k:56 + 16 * k]))
        else:
            pts.append((None, None))
        pos += 8 + clen * 2
    return pts


def num(s, default=0.0):
    try:
        return float(s)
    except (ValueError, TypeError):
        return default


def main(argv):
    zip_path = argv[1] if len(argv) > 1 else 'ndw_msi_shapefiles_latest.zip'
    out = argv[2] if len(argv) > 2 else 'apps/speed_limit/data/msi.json'
    z = zipfile.ZipFile(zip_path)
    dbf_name = [n for n in z.namelist() if n.lower().endswith('.dbf')][0]
    shp_name = [n for n in z.namelist() if n.lower().endswith('.shp')][0]
    rows = read_dbf(z.read(dbf_name))
    pts = read_shp_points(z.read(shp_name))
    if len(rows) != len(pts):
        raise SystemExit('dbf rows %d != shp points %d' % (len(rows), len(pts)))
    signs = []
    for r, (lon, lat) in zip(rows, pts):
        if lat is None:
            continue
        road = r.get('road', '')
        cw = r.get('carriagew0') or r.get('carriageway') or ''
        uuid = r.get('uuid', '')
        if not uuid or not road:
            continue
        signs.append([
            uuid, road, cw, int(num(r.get('lane'), 0)), round(num(r.get('km'), 0), 3),
            round(lat, 6), round(lon, 6), round(num(r.get('bearing'), 0), 1),
        ])
    doc = {'v': 1, 'source': 'NDW MSI shapefile (opendata.ndw.nu/ndw_msi_shapefiles_latest.zip)', 'signs': signs}
    data = json.dumps(doc, separators=(',', ':')).encode('utf-8')
    with open(out, 'wb') as f:
        f.write(data)
    print('wrote %s: %d signs, %d bytes json' % (out, len(signs), len(data)))


if __name__ == '__main__':
    main(sys.argv)
