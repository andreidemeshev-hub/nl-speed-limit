#!/usr/bin/env python3
"""bump_version.py - the next patch version of an app: its app.json and its row in the README's table.

    python3 kit/tools/bump_version.py speed_limit        -> prints the new version (1.0.9 -> 1.0.10)

The README row is the one linking the app's title ("| [Speed Limit](#speed-limit) | 1.0.9 |"). Line endings and
the rest of both files are kept as they are.
"""
import json
import os
import re
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))


def rewrite(path, fn):
    raw = open(path, 'rb').read().decode('utf-8')
    crlf = '\r\n' in raw
    s = fn(raw.replace('\r\n', '\n'))
    open(path, 'wb').write((s.replace('\n', '\r\n') if crlf else s).encode('utf-8'))


def bump(app_id, root=ROOT, part='patch'):
    spec_path = os.path.join(root, 'apps', app_id, 'app.json')
    spec = json.load(open(spec_path, encoding='utf-8'))
    old = spec['version']
    nums = [int(x) for x in old.split('.')]
    if len(nums) != 3:
        raise SystemExit('%s: version %s is not x.y.z' % (app_id, old))
    if part == 'major':
        nums = [nums[0] + 1, 0, 0]
    elif part == 'minor':
        nums = [nums[0], nums[1] + 1, 0]
    elif part == 'patch':
        nums = [nums[0], nums[1], nums[2] + 1]
    else:
        raise SystemExit('unknown bump part: ' + str(part))
    new = '.'.join(str(x) for x in nums)
    n = [0]

    def app_json(s):
        out, k = re.subn(r'("version":\s*")' + re.escape(old) + '"', r'\g<1>' + new + '"', s, count=1)
        n[0] += k
        return out

    def readme(s):
        out, k = re.subn(r'(\| \[' + re.escape(spec['title']) + r'\]\([^)]*\) \| )' + re.escape(old) + r'( \|)', r'\g<1>' + new + r'\g<2>', s, count=1)
        n[0] += k
        return out

    rewrite(spec_path, app_json)
    rewrite(os.path.join(root, 'README.md'), readme)
    if n[0] != 2:
        raise SystemExit('%s: version %s not found in both app.json and the README table' % (app_id, old))
    return new


if __name__ == '__main__':
    if len(sys.argv) not in (2, 3):
        sys.exit(__doc__)
    part = sys.argv[2] if len(sys.argv) == 3 else 'patch'
    print(bump(sys.argv[1], part=part))
