#!/usr/bin/env python3
"""build_catalog.py - generate MGU Store schema-2 catalog.json and icon asset for the `catalog` GitHub Release.

    python3 kit/tools/build_catalog.py speed_limit \
        --artifact dist/speed_limit@1.0.13.tgz \
        --repo hexlay/idrive7-speed-limit \
        --tag speed_limit@1.0.13 \
        --out dist/catalog \
        [--existing old_catalog.json] [--commit <sha>]

Produces in --out:
    catalog.json      MGU Store catalog (schema 2, validated against mgu-updater's rules)
    <id>.png          App icon copied beside catalog.json (<= 128 KiB)

Standard library only.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import tarfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
ID_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,63}$')
SEMVER_RE = re.compile(r'^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$')
SHA256_RE = re.compile(r'^[0-9a-f]{64}$')
MAX_ICON_BYTES = 128 * 1024


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        while True:
            b = f.read(1 << 20)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def semver_tuple(v):
    if not isinstance(v, str) or not SEMVER_RE.match(v):
        raise ValueError('invalid semver: %r' % (v,))
    return tuple(int(x) for x in v.split('.'))


def verify_artifact_no_sdk(tgz_path, app_id, version):
    """Ensure the release tarball matches <id>@<version>.tgz and contains no redistributable BMW oap-sdk."""
    expected_name = '%s@%s.tgz' % (app_id, version)
    if os.path.basename(tgz_path) != expected_name:
        raise ValueError('artifact basename must be %s (got %s)' % (expected_name, os.path.basename(tgz_path)))
    pkg_json = None
    with tarfile.open(tgz_path, 'r:gz') as tf:
        for m in tf.getmembers():
            norm = m.name.replace('\\', '/').lstrip('./')
            if '/node_modules/oap-sdk' in '/' + norm:
                raise ValueError('release artifact must not contain node_modules/oap-sdk (found %s)' % norm)
            if norm in ('package/package.json', 'package.json'):
                pkg_json = json.loads(tf.extractfile(m).read().decode('utf-8'))
    if not pkg_json:
        raise ValueError('artifact has no package.json')
    if pkg_json.get('name') != app_id or pkg_json.get('version') != version:
        raise ValueError('artifact package.json says %s@%s, expected %s@%s' % (
            pkg_json.get('name'), pkg_json.get('version'), app_id, version))


def build_catalog(app_id, artifact_path, repo, tag, out_dir, author='hexlay',
                  existing_path=None, commit=None, root=ROOT):
    if not ID_RE.match(app_id):
        raise ValueError('invalid app id: %r' % (app_id,))
    spec_path = os.path.join(root, 'apps', app_id, 'app.json')
    spec = json.load(open(spec_path, encoding='utf-8'))
    version = spec['version']
    semver_tuple(version)
    verify_artifact_no_sdk(artifact_path, app_id, version)

    art_name = os.path.basename(artifact_path)
    art_size = os.path.getsize(artifact_path)
    art_sha = sha256_file(artifact_path)
    if art_size <= 0 or not SHA256_RE.match(art_sha):
        raise ValueError('invalid artifact size/sha256')

    icon_src = os.path.join(root, 'apps', app_id, 'icon.png')
    if not os.path.exists(icon_src):
        raise ValueError('missing app icon: ' + icon_src)
    icon_size = os.path.getsize(icon_src)
    if icon_size <= 0 or icon_size > MAX_ICON_BYTES:
        raise ValueError('icon.png must be 1..%d bytes (got %d)' % (MAX_ICON_BYTES, icon_size))
    icon_name = app_id + '.png'
    icon_sha = sha256_file(icon_src)

    # Carry over any existing components and keep `highest` monotonic
    prev_by_id = {}
    if existing_path and os.path.exists(existing_path):
        try:
            old = json.load(open(existing_path, encoding='utf-8'))
            for c in old.get('components') or []:
                if isinstance(c, dict) and c.get('id'):
                    prev_by_id[c['id']] = c
        except Exception as e:
            print('warning: ignoring unreadable existing catalog %s (%s)' % (existing_path, e))

    highest = version
    prev = prev_by_id.get(app_id)
    if prev:
        for cand in (prev.get('highest'), prev.get('version')):
            if isinstance(cand, str) and SEMVER_RE.match(cand) and semver_tuple(cand) > semver_tuple(highest):
                highest = cand

    url = 'https://github.com/%s/releases/download/%s/%s' % (repo.strip('/'), tag, art_name)
    entry = {
        'id': app_id,
        'kind': 'app',
        'title': spec['title'],
        'description': spec.get('description', spec['title']),
        'author': author,
        'version': version,
        'highest': highest,
        'mguHmi': spec.get('mguHmi') or ['ID7'],
        'uninstallable': True,
        'icon': icon_name,
        'iconSha256': icon_sha,
        'artifact': {
            'name': art_name,
            'size': art_size,
            'sha256': art_sha,
            'url': url,
        },
    }
    prev_by_id[app_id] = entry
    catalog = {
        'schema': 2,
        'components': [prev_by_id[k] for k in sorted(prev_by_id.keys())],
    }
    if commit:
        catalog['commit'] = commit

    os.makedirs(out_dir, exist_ok=True)
    shutil.copy(icon_src, os.path.join(out_dir, icon_name))
    out_json = os.path.join(out_dir, 'catalog.json')
    with open(out_json, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(catalog, f, indent=2)
        f.write('\n')
    return catalog, out_json


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('app_id', help='app id under apps/ (e.g. speed_limit)')
    ap.add_argument('--artifact', required=True, help='path to built <id>@<version>.tgz')
    ap.add_argument('--repo', required=True, help='GitHub owner/repo (e.g. hexlay/idrive7-speed-limit)')
    ap.add_argument('--tag', required=True, help='release tag holding the artifact (e.g. speed_limit@1.0.13)')
    ap.add_argument('--out', required=True, help='output folder for catalog.json and <id>.png')
    ap.add_argument('--author', default='hexlay')
    ap.add_argument('--existing', default=None, help='previous catalog.json to preserve highest/other components')
    ap.add_argument('--commit', default=None, help='git commit SHA recorded in catalog.json')
    a = ap.parse_args(argv)
    cat, path = build_catalog(
        a.app_id, a.artifact, a.repo, a.tag, a.out,
        author=a.author, existing_path=a.existing, commit=a.commit,
    )
    e = [c for c in cat['components'] if c['id'] == a.app_id][0]
    print('wrote %s (%s@%s, %d bytes, sha256 %s...)' % (
        path, e['id'], e['version'], e['artifact']['size'], e['artifact']['sha256'][:12]))
    return 0


if __name__ == '__main__':
    sys.exit(main())
