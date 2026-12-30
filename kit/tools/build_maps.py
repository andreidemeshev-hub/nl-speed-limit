#!/usr/bin/env python3
"""build_maps.py - validate maps/countries.json and build OTA country packs + maps.json.

    python3 kit/tools/build_maps.py --validate
    python3 kit/tools/build_maps.py --out dist/maps [--only georgia] [--pbf-dir /tmp/osm]

For every country/region in maps/countries.json:
  1. Downloads its Geofabrik .osm.pbf + .md5 (unless already cached in --pbf-dir) and verifies MD5.
  2. Compiles <id>.pack with kit/tools/pack_sli.py using that country's legal defaults.
  3. Checks the uncompressed pack fits within maxPackMiB (so it fits safely inside an iDrive 7 app quota).
  4. Writes gzipped <id>.pack.gz (mtime=0 for reproducibility) and records size, gzSize, sha256, gzSha256,
     OSM data date, pieces, cameras, and defaults into maps.json for the rolling GitHub `maps` release.

Standard library only.
"""
import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
DEFAULT_CONFIG = os.path.join(ROOT, 'maps', 'countries.json')
GEOFABRIK_BASE = 'https://download.geofabrik.de/'
SLUG_RE = re.compile(r'^[a-z0-9][a-z0-9-]{0,31}$')
GEOFABRIK_RE = re.compile(r'^[a-z0-9/_-]+\.osm\.pbf$')
DEF_KEYS = ('living', 'urban', 'rural', 'motorway')

sys.path.insert(0, HERE)
import pack_sli  # noqa: E402


def load_config(path=DEFAULT_CONFIG):
    cfg = json.load(open(path, encoding='utf-8'))
    if cfg.get('schema') != 1:
        raise ValueError('maps/countries.json: schema must be 1')
    max_mib = int(cfg.get('maxPackMiB', 55))
    if max_mib < 10 or max_mib > 80:
        raise ValueError('maxPackMiB must be between 10 and 80')
    countries = cfg.get('countries')
    if not isinstance(countries, list) or not countries:
        raise ValueError('countries must be a non-empty list')
    seen = set()
    for c in countries:
        cid = c.get('id')
        if not isinstance(cid, str) or not SLUG_RE.match(cid):
            raise ValueError('invalid country id %r (use lowercase a-z, 0-9, -)' % (cid,))
        if cid in seen:
            raise ValueError('duplicate country id %r' % cid)
        seen.add(cid)
        name = c.get('name')
        if not isinstance(name, str) or not name.strip() or len(name) > 40:
            raise ValueError('%s: name must be 1..40 chars' % cid)
        gf = c.get('geofabrik')
        if not isinstance(gf, str) or not GEOFABRIK_RE.match(gf) or '..' in gf or gf.startswith('/'):
            raise ValueError('%s: invalid geofabrik path %r' % (cid, gf))
        defs = c.get('defaults')
        if not isinstance(defs, dict) or set(defs.keys()) != set(DEF_KEYS):
            raise ValueError('%s: defaults must have keys %s' % (cid, ', '.join(DEF_KEYS)))
        for k in DEF_KEYS:
            v = defs[k]
            if not isinstance(v, int) or isinstance(v, bool) or v < 0 or v > 250:
                raise ValueError('%s: defaults.%s must be integer 0..250 km/h' % (cid, k))
    return cfg


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        while True:
            b = f.read(1 << 20)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def md5_file(path):
    h = hashlib.md5()
    with open(path, 'rb') as f:
        while True:
            b = f.read(1 << 20)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def read_meta(pack_path):
    with open(pack_path, 'rb') as f:
        b = f.read(4096)
        if b[:4] != b'SLIP':
            raise ValueError(pack_path + ': not a SLIP pack')
        _, nsec, _, _ = struct.unpack_from('<HHII', b, 4)
        for i in range(nsec):
            sid, off, ln = struct.unpack_from('<4sII', b, 16 + 12 * i)
            if sid == b'META':
                f.seek(off)
                return json.loads(f.read(ln).decode('utf-8'))
    raise ValueError(pack_path + ': no META section')


def download(url, dest):
    tmp = dest + '.tmp'
    curl = shutil.which('curl')
    if curl:
        r = subprocess.run(
            [curl, '-4', '-sSfL', '--connect-timeout', '30', '--max-time', '300',
             '-A', 'idrive7-speed-limit map', '-o', tmp, url],
            capture_output=True, text=True,
        )
        if r.returncode != 0:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise RuntimeError((r.stderr or r.stdout or ('curl exit %d' % r.returncode)).strip())
        os.replace(tmp, dest)
        return
    # Fallback when curl is unavailable: force IPv4 to avoid ENETUNREACH on IPv4-only CI runners
    orig_gai = socket.getaddrinfo
    socket.getaddrinfo = lambda h, p, f=0, *a, **kw: orig_gai(h, p, socket.AF_INET, *a, **kw)
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'idrive7-speed-limit map'})
        with urllib.request.urlopen(req, timeout=120) as r, open(tmp, 'wb') as out:
            while True:
                b = r.read(1 << 18)
                if not b:
                    break
                out.write(b)
    finally:
        socket.getaddrinfo = orig_gai
    os.replace(tmp, dest)


def fetch_pbf(country, pbf_dir, retries=6, retry_wait=300):
    os.makedirs(pbf_dir, exist_ok=True)
    pbf = os.path.join(pbf_dir, country['id'] + '.osm.pbf')
    md5p = pbf + '.md5'
    url = GEOFABRIK_BASE + country['geofabrik']
    for attempt in range(1, retries + 1):
        try:
            download(url, pbf)
            download(url + '.md5', md5p)
            want = open(md5p, encoding='utf-8').read().split()[0].lower()
            got = md5_file(pbf).lower()
            if want == got:
                return pbf
            print('  %s: MD5 mismatch (want %s, got %s)' % (country['id'], want, got), flush=True)
        except Exception as e:
            print('  %s: download try %d failed: %s' % (country['id'], attempt, e), flush=True)
        if attempt < retries:
            time.sleep(retry_wait)
    raise RuntimeError('failed to download ' + url)


def gzip_pack(src, dst):
    tmp = dst + '.tmp'
    with open(src, 'rb') as fin, gzip.GzipFile(tmp, 'wb', compresslevel=6, mtime=0) as fout:
        while True:
            b = fin.read(1 << 20)
            if not b:
                break
            fout.write(b)
    os.replace(tmp, dst)


def build_entry(country, pbf_path, out_dir, max_mib):
    cid = country['id']
    defs = country['defaults']
    pack_path = os.path.join(out_dir, cid + '.pack')
    gz_path = os.path.join(out_dir, cid + '.pack.gz')
    def_arg = ','.join(str(defs[k]) for k in DEF_KEYS)
    pack_sli.main([pbf_path, '-o', pack_path, '--id', cid, '--region', country['name'], '--defaults', def_arg])
    raw_size = os.path.getsize(pack_path)
    if raw_size > max_mib * 1024 * 1024:
        raise RuntimeError('%s: pack is %.1f MiB, over the %d MiB car disk budget (split into Geofabrik sub-regions)' %
                           (cid, raw_size / (1024 * 1024), max_mib))
    gzip_pack(pack_path, gz_path)
    meta = read_meta(pack_path)
    return {
        'id': cid,
        'name': country['name'],
        'data': meta.get('data') or time.strftime('%Y-%m-%d', time.gmtime()),
        'pieces': meta.get('pieces', 0),
        'cameras': meta.get('cameras', 0),
        'size': raw_size,
        'gzSize': os.path.getsize(gz_path),
        'sha256': sha256_file(pack_path),
        'gzSha256': sha256_file(gz_path),
        'defaults': defs,
        'file': cid + '.pack.gz',
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--config', default=DEFAULT_CONFIG)
    ap.add_argument('--validate', action='store_true', help='validate maps/countries.json and exit')
    ap.add_argument('--out', default=os.path.join(ROOT, 'dist', 'maps'))
    ap.add_argument('--pbf-dir', default=None, help='folder for downloaded/cached .osm.pbf files')
    ap.add_argument('--only', default=None, help='comma-separated country ids to build (default: all)')
    ap.add_argument('--merge-existing', default=None, help='existing maps.json to keep unchanged countries from')
    ap.add_argument('--no-download', action='store_true', help='use <pbf-dir>/<id>.osm.pbf as-is without downloading')
    a = ap.parse_args(argv)

    cfg = load_config(a.config)
    if a.validate:
        print('ok: %d country/region entries valid (%s)' % (
            len(cfg['countries']), ', '.join(c['id'] for c in cfg['countries'])))
        return 0

    only = set(x.strip() for x in a.only.split(',') if x.strip()) if a.only else None
    selected = [c for c in cfg['countries'] if not only or c['id'] in only]
    if only and not selected:
        raise SystemExit('no matching country ids in --only: ' + a.only)

    os.makedirs(a.out, exist_ok=True)
    pbf_dir = a.pbf_dir or os.path.join(a.out, '_pbf')
    max_mib = int(cfg.get('maxPackMiB', 55))

    by_id = {}
    if a.merge_existing and os.path.exists(a.merge_existing):
        try:
            old = json.load(open(a.merge_existing, encoding='utf-8'))
            for m in old.get('maps', []):
                if m.get('id'):
                    by_id[m['id']] = m
        except Exception as e:
            print('warning: ignoring unreadable %s (%s)' % (a.merge_existing, e))

    for c in selected:
        pbf = os.path.join(pbf_dir, c['id'] + '.osm.pbf')
        if not a.no_download:
            pbf = fetch_pbf(c, pbf_dir)
        elif not os.path.exists(pbf):
            raise SystemExit('missing cached PBF: ' + pbf)
        entry = build_entry(c, pbf, a.out, max_mib)
        by_id[c['id']] = entry
        print('  built %s: %s, %.1f MiB (%.1f MiB gz)' % (
            entry['id'], entry['data'], entry['size'] / 1e6, entry['gzSize'] / 1e6), flush=True)

    # Emit maps.json in countries.json order (dropping any country removed from countries.json)
    manifest = {
        'schema': 1,
        'generated': time.strftime('%Y-%m-%d', time.gmtime()),
        'maps': [by_id[c['id']] for c in cfg['countries'] if c['id'] in by_id],
    }
    mpath = os.path.join(a.out, 'maps.json')
    with open(mpath, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(manifest, f, indent=2)
        f.write('\n')
    print('wrote %s (%d maps)' % (mpath, len(manifest['maps'])))
    return 0


if __name__ == '__main__':
    sys.exit(main())
