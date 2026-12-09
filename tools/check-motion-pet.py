"""Run the installed two-body feature with isolated simulation and archive copies."""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
PROFILES = ROOT / 'profiles'
OUTPUT = ROOT / 'preview'
MOTION_ENTRY = ROOT / 'runtime' / 'CohabitStudio.exe'
SOURCE_DAILY = PROFILES / 'daily-copy/library/life.sqlite'
ORIGINAL = Path(os.environ['APPDATA']) / 'CohabitStudio/library/life.sqlite'


def snapshot(source, destination):
    destination.parent.mkdir(parents=True)
    with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as live, \
            closing(sqlite3.connect(destination)) as copy:
        live.backup(copy)
        assert copy.execute('PRAGMA quick_check').fetchone()[0] == 'ok'
        copy.execute('PRAGMA journal_mode=DELETE')


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def run(phase, clone_archive, env):
    name = 'verify-ui-' + uuid4().hex[:12]
    profile = PROFILES / name
    if clone_archive:
        snapshot(SOURCE_DAILY, profile / 'library/life.sqlite')
    args = [str(MOTION_ENTRY), str(ROOT / 'app'), f'--conest-profile={name}', f'--integration-check={phase}']
    output_file = OUTPUT / f'{phase}.json'
    output_file.unlink(missing_ok=True)
    log = PROFILES / 'verify-logs' / f'{name}-{phase}.log'
    print('正在验收', phase, name, flush=True)
    with log.open('wb') as stream:
        result = subprocess.run(args, cwd=ROOT, env=env, stdout=stream, stderr=stream,
                                stdin=subprocess.DEVNULL, timeout=58)
    if result.returncode != 0 or not output_file.is_file():
        raise RuntimeError(f'动作试窗未通过实测：{phase}，检查 {profile / "integration-startup-error.txt"} 和 {log}')
    data = json.loads(output_file.read_text(encoding='utf-8'))
    assert data['ok'] and data['modelRequestsAdded'] == 0 and data['archive'] == clone_archive
    shutil.rmtree(profile)
    return data


def main():
    env = {k.upper():v for k,v in os.environ.items() if k.upper() not in
           {'ELECTRON_RUN_AS_NODE','NODE_OPTIONS','NODE_PATH','COHABIT_DATA_DIR'}}
    temp = PROFILES / '.temp'
    for folder in (temp,PROFILES / 'verify-logs'):
        folder.mkdir(exist_ok=True)
    env.update({'TEMP':str(temp),'TMP':str(temp)})
    before = digest(ORIGINAL)
    tests = [run('motion-pet',False,env),run('motion-pet-archive',True,env)]
    assert digest(ORIGINAL) == before
    report = {'ok':True,'originalDatabaseUnchanged':True,'tests':tests}
    (OUTPUT / 'motion-ab-check.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps(report,ensure_ascii=False,indent=2),flush=True)


if __name__ == '__main__':
    main()
