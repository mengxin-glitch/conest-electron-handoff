"""Run existing core plus review regressions on system Node and embedded Node."""
from __future__ import annotations

import json
import os
import runpy
import shutil
from hashlib import sha256
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / 'preview' / 'review-away'


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def main():
    old = runpy.run_path(str(ROOT / 'tools' / 'check-core-iteration.py'))
    suite = old['check_suite']
    suite.__globals__['OUTPUT'] = OUTPUT
    suite.__globals__['SUITES'] += ('review-profile', 'review-policy', 'review-recovery', 'friend-trial-core', 'media-input',
                                     'home-away', 'home-away-host', 'memory-core-fixes')
    temp = ROOT / 'profiles' / '.temp'
    for folder in (OUTPUT, old['VERIFY'], temp):
        folder.mkdir(parents=True, exist_ok=True)
    env = {key: value for key, value in os.environ.items() if key.upper() not in
           {'NODE_OPTIONS', 'NODE_PATH', 'COHABIT_DATA_DIR', 'ELECTRON_RUN_AS_NODE'}}
    env.update({'TEMP': str(temp), 'TMP': str(temp)})
    original = Path(os.environ['APPDATA']) / 'CohabitStudio' / 'library' / 'life.sqlite'
    before = digest(original) if original.is_file() else None
    node = shutil.which('node.exe')
    if not node:
        raise RuntimeError('开发回归需要本机 node.exe')
    embedded = str(ROOT / 'runtime' / 'CohabitStudio.exe')
    results = [suite('review-node', node, env), suite('review-electron-node', embedded, env | {'ELECTRON_RUN_AS_NODE': '1'})]
    if before is not None and digest(original) != before:
        raise RuntimeError('原日用数据库的文件指纹已变化')
    report = {'ok': True, 'source': 'source-tree regression', 'originalDatabaseUnchanged': before is not None,
              'results': results}
    (OUTPUT / 'regression.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
