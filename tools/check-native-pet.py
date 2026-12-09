"""Exercise the native desktop-pet feature from the actual integrated main window."""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import time
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from shutil import rmtree
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
PROFILES = ROOT / 'profiles'
OUTPUT = ROOT / 'preview'
EXE = ROOT / 'runtime' / 'CohabitStudio.exe'
PYTHON = Path(os.environ['LOCALAPPDATA']) / 'Programs/Python/Python312/python.exe'
LOGS = PROFILES / 'verify-logs'
TEMP = PROFILES / '.temp'


def run(profile, phase, env):
    argv = [str(EXE), str(ROOT / 'app'), f'--conest-profile={profile}', f'--integration-check={phase}']
    with (LOGS / f'{profile}-{phase}.log').open('wb') as log:
        return subprocess.run(argv, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                              stdout=log, stderr=log, timeout=40).returncode


def snapshot(source, dest):
    with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as live, \
            closing(sqlite3.connect(dest)) as copy:
        live.backup(copy)
        assert copy.execute('PRAGMA quick_check').fetchone()[0] == 'ok'
        copy.execute('PRAGMA journal_mode=DELETE')


def verify_exit(record):
    handle = record.pop('nativeAtExit')
    probe = [str(PYTHON), '-I', '-B', '-X', 'utf8', str(ROOT/'tools'/'verify-native-hwnd.py'),
             'closed', str(handle['hwnd']), str(handle['pid'])]
    for _ in range(16):
        status = subprocess.run(probe, cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if status.returncode == 0:
            return
        time.sleep(.13)
    raise AssertionError('主程序退出后原生浮窗仍在。')


def main():
    rehearsal = 'verify-ui-' + uuid4().hex[:12]
    archive = 'verify-ui-' + uuid4().hex[:12]
    for folder in (LOGS,TEMP):
        folder.mkdir(exist_ok=True)
    env = {key: value for key, value in os.environ.items() if key.upper() not in
           {'ELECTRON_RUN_AS_NODE','NODE_OPTIONS','NODE_PATH','COHABIT_DATA_DIR'}}
    env.update({'TEMP':str(TEMP),'TMP':str(TEMP)})
    origin = Path(os.environ['APPDATA']) / 'CohabitStudio/library/life.sqlite'
    old_data_hash = sha256(origin.read_bytes()).hexdigest()
    archive_library = PROFILES / archive / 'library'
    archive_library.mkdir(parents=True)
    snapshot(PROFILES/'daily-copy/library/life.sqlite',archive_library/'life.sqlite')
    reports = []
    try:
        for label,phase in [(rehearsal,'native-pet'), (archive,'native-pet-archive')]:
            print('正在验收',phase,label,flush=True)
            if run(label,phase,env) != 0:
                raise RuntimeError('整合版实窗验收未通过，详见 '+str(PROFILES / label / 'integration-startup-error.txt'))
            report = json.loads((OUTPUT/f'{phase}.json').read_text(encoding='utf-8'))
            assert report['ok'] and report['modelRequestsAdded'] == 0
            verify_exit(report)
            report['cleanedOnMainExit'] = True
            reports.append(report)
    except Exception:
        raise
    else:
        rmtree(archive_library.parent)
    assert sha256(origin.read_bytes()).hexdigest() == old_data_hash
    result = {'ok':True,'originalDataFingerprintUnchanged':True,'runs':reports}
    (OUTPUT/'native-window-check.json').write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps(result,ensure_ascii=False,indent=2),flush=True)


if __name__ == '__main__':
    main()
