#!/usr/bin/env python3
"""test_speed_limit_tools.py - Speed Limit's PC tools: the OpenStreetMap review list from corrections
(qrlog_decode.py --osm), the map comparison of the monthly rebuild (sli_diff.py) and the version bump (bump_version.py).

    python3 kit/tools/test_speed_limit_tools.py
"""
import io
import json
import os
import shutil
import sys
import tempfile
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
sys.path.insert(0, HERE)
import qrlog_decode as Q      # noqa: E402  (loads no QR reader: photos only)
import sli_diff               # noqa: E402
import bump_version           # noqa: E402
import build_maps             # noqa: E402

fails = []


def check(ok, what):
    print(('ok   ' if ok else 'FAIL ') + what)
    if not ok:
        fails.append(what)


# ---- the review list: lines as the car writes them when the QR screen opens (main.js logFixes)
log = '\n'.join([
    '-- 2026-11-23 (UTC)',
    '08:56:16 report: speed_limit 1.0.10, map 2026-11-21 (254826 pieces), 3 corrections, on, show=both',
    '+0 correction: way=59594305 set=40/40 map=60d/60d oneway=1 at=41.58993,44.94827 on=2026-11-22T14:23',
    '+0 correction: way=20647951 set=50/50 map=90/90 oneway=0 at=41.78164,44.96341 on=2026-11-22T15:01',
    '+0 correction: way=111 set=60/0 map=90/70 oneway=0 at=- on=-',
    '+30 drive: match way 59594305 40c shown 40c (map 60d) at 41.58993,44.94827 h355 42km/h nav 3m off',
    # a later QR log: the loop corrected again (the newest wins)
    '+60 correction: way=59594305 set=50/50 map=60d/60d oneway=1 at=41.58993,44.94827 on=2026-11-23T08:57',
])
items = Q.corrections(log)
check(len(items) == 3 and [c['way'] for c in items] == [20647951, 111, 59594305], 'corrections: one per road, a newer one replaces the older')
loop = items[-1]
check(loop['f'] == 50 and loop['oneway'] is True and loop['lat'] == '41.58993', 'the newest of the loop: 50, one-way, its place')
text = Q.osm_review(items)
first = text.split('\n1. ')[1].split('\n2. ')[0]
check('way 59594305' in first and 'none tagged (default 60)' in first and 'one-way' in first and '`maxspeed=50`' in first,
      'newest first: the loop, untagged on the map (default 60), maxspeed=50')
check('https://www.openstreetmap.org/way/59594305' in first and 'edit?editor=id&way=59594305' in first and 'mlat=41.58993' in first,
      'links to the road, the editor and the place')
check('http://127.0.0.1:8111/load_object?objects=w59594305&addtags=maxspeed=50' in first,
      '1-click JOSM remote-control link included')
# SLFIX1 compact QR URL / string parsing (both single-line and multi-line)
url = 'https://github.com/hexlay/idrive7-speed-limit/issues/new?labels=speed_limit&title=OSM&body=SLFIX1%0A59594305=50@41.5899,44.9483%0A111=60/0'
sl_items = Q.slfix_corrections(url)
check(len(sl_items) == 2 and sl_items[0]['way'] == 59594305 and sl_items[0]['f'] == 50 and sl_items[1]['way'] == 111 and sl_items[1]['f'] == 60 and sl_items[1]['b'] == 0,
      'slfix_corrections decodes GitHub issue URL with multi-line SLFIX1 payload')
two = text.split('\n2. ')[1].split('\n3. ')[0]
check('way 111' in two and 'maxspeed:forward=60' in two and '90 km/h forward, 70 km/h backward' in two and 'place:' not in two,
      'one direction only: maxspeed:forward, the map\'s two limits, no place when none was known')
check('maxspeed=50' in text.split('\n3. ')[1] and '(both directions)' in text.split('\n3. ')[1], 'both directions the same: maxspeed=50')
check(Q.osm_review([]) == 'No corrections in it.', 'no corrections: says so')

d = tempfile.mkdtemp()
try:
    cj = os.path.join(d, 'corrections.json')
    with open(cj, 'w', encoding='utf-8') as f:
        json.dump({'version': 1, 'roads': [{'way': 59594305, 'f': 50, 'b': 50, 'lat': 41.58993, 'lon': 44.94827, 'at': '2026-11-22T14:23'}]}, f)
    lg = os.path.join(d, 'speed_limit.log')
    with open(lg, 'w', encoding='utf-8') as f:
        f.write(log)
    buf = io.StringIO()
    with redirect_stdout(buf):
        rc = Q.main(['--osm', cj, lg])
    out = buf.getvalue()
    check(rc == 0 and '(3)' in out and out.count('**way 59594305**') == 1, '--osm: corrections.json and a decoded log together, each road once')

    # ---- the map comparison: the committed map against itself, and against one with a limit changed
    pack = os.path.join(ROOT, 'apps', 'speed_limit', 'georgia.pack')
    same = sli_diff.diff(sli_diff.read(pack), sli_diff.read(pack))
    check(not same['changed'], 'sli_diff: the same map: no change')
    old = sli_diff.read(pack)
    meta, ways, cams = old
    w = next(iter(ways))
    ways2 = dict(ways)
    ways2[w] = {(c, o, 77, 77, 5) for c, o, lf, lb, s in ways[w]}
    moved = sli_diff.diff(old, (meta, ways2, set(list(cams)[1:])))
    check(moved['changed'] and moved['roads_with_new_limits'] == 1 and moved['cameras_removed'] == 1, 'sli_diff: a new limit and a camera gone: changed')
    go = os.path.join(d, 'out.txt')
    with redirect_stdout(io.StringIO()):
        sli_diff.main([pack, pack, '--github-output', go])
    check('changed=false' in open(go, encoding='utf-8').read(), 'sli_diff: GitHub output written')

    # ---- the version bump, on a copy
    os.makedirs(os.path.join(d, 'apps', 'speed_limit'))
    shutil.copy(os.path.join(ROOT, 'apps', 'speed_limit', 'app.json'), os.path.join(d, 'apps', 'speed_limit', 'app.json'))
    shutil.copy(os.path.join(ROOT, 'README.md'), os.path.join(d, 'README.md'))
    v0 = json.load(open(os.path.join(d, 'apps', 'speed_limit', 'app.json'), encoding='utf-8'))['version']
    v1 = bump_version.bump('speed_limit', d)
    want = '.'.join(v0.split('.')[:-1] + [str(int(v0.split('.')[-1]) + 1)])
    readme = open(os.path.join(d, 'README.md'), encoding='utf-8').read()
    check(v1 == want and json.load(open(os.path.join(d, 'apps', 'speed_limit', 'app.json'), encoding='utf-8'))['version'] == want
          and '| [Speed Limit](#speed-limit) | %s |' % want in readme, 'bump_version: %s -> %s in app.json and the README table' % (v0, v1))

    # ---- country registry validation (maps/countries.json)
    cfg = build_maps.load_config()
    check(cfg['schema'] == 1 and any(c['id'] == 'georgia' for c in cfg['countries']),
          'build_maps: maps/countries.json valid with georgia')

    # ---- MGU Store Releases channel catalog (build_catalog.py)
    import io
    import tarfile
    import build_catalog
    art_ver = v0
    art = os.path.join(d, 'speed_limit@%s.tgz' % art_ver)
    with tarfile.open(art, 'w:gz') as tf:
        pkg_bytes = json.dumps({'name': 'speed_limit', 'version': art_ver}).encode('utf-8')
        ti = tarfile.TarInfo('package/package.json')
        ti.size = len(pkg_bytes)
        tf.addfile(ti, io.BytesIO(pkg_bytes))
    old_cat = os.path.join(d, 'old_catalog.json')
    open(old_cat, 'w', encoding='utf-8').write(json.dumps({
        'schema': 2,
        'components': [{'id': 'speed_limit', 'version': '1.0.0', 'highest': '9.9.9'}],
    }))
    cat_out = os.path.join(d, 'catalog_out')
    cat, _ = build_catalog.build_catalog(
        'speed_limit', art, 'hexlay/idrive7-speed-limit', 'speed_limit@' + art_ver,
        cat_out, existing_path=old_cat, commit='deadbeef',
    )
    c0 = cat['components'][0]
    check(cat['schema'] == 2 and c0['id'] == 'speed_limit' and c0['highest'] == '9.9.9'
          and c0['artifact']['name'] == 'speed_limit@%s.tgz' % art_ver
          and c0['artifact']['url'].endswith('/releases/download/speed_limit@%s/speed_limit@%s.tgz' % (art_ver, art_ver))
          and os.path.exists(os.path.join(cat_out, 'speed_limit.png')),
          'build_catalog: schema-2 catalog.json valid and preserves monotonic highest')
    bad_art = os.path.join(d, 'bad_dir', 'speed_limit@%s.tgz' % art_ver)
    os.makedirs(os.path.dirname(bad_art))
    with tarfile.open(bad_art, 'w:gz') as tf:
        for nm, data in [('package/package.json', json.dumps({'name': 'speed_limit', 'version': art_ver}).encode('utf-8')),
                         ('package/node_modules/oap-sdk/index.js', b'module.exports={};')]:
            ti = tarfile.TarInfo(nm)
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
    rejected = False
    try:
        build_catalog.verify_artifact_no_sdk(bad_art, 'speed_limit', art_ver)
    except ValueError:
        rejected = True
    check(rejected, 'build_catalog: rejects tarball containing node_modules/oap-sdk')
finally:
    shutil.rmtree(d, ignore_errors=True)

print('\nok' if not fails else '\nFAIL: ' + '; '.join(fails))
sys.exit(1 if fails else 0)
