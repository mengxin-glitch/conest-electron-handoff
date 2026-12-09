"""Run isolated regression tests for continuity, recall and withdrawal."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
VERIFY = ROOT / 'profiles' / 'verify'
OUTPUT = ROOT / 'preview' / 'core-iteration'
SUITES = (
    'read-statement', 'daily-memory-recall', 'story-work', 'story-diagnostics',
    'memory-candidates', 'owner-memory-decisions', 'withdrawal-execution',
    'withdrawal-final-boundaries', 'withdrawal-records', 'turn-repair',
    'turn-repair-recovery', 'home-core', 'pet-policy', 'desktop-commands',
    'core-turn-api', 'core-api-protocol', 'core-share-lab', 'core-share-transport',
)


def digest(file):
    return sha256(file.read_bytes()).hexdigest()


def check_suite(title, runtime, env):
    cases = [str(ROOT / 'app' / 'test' / (name + '.test.mjs')) for name in SUITES]
    log = OUTPUT / (title + '-regression.tap')
    with TemporaryDirectory(prefix=title+'-core-regression-',dir=VERIFY) as work:
        with log.open('wb') as fd:
            result = subprocess.run([runtime,'--no-warnings','--test','--test-reporter=tap',*cases],
                                    cwd=work,env=env,stdout=fd,stderr=subprocess.STDOUT,timeout=160)
    text = log.read_text(encoding='utf-8',errors='replace')
    counts = {}
    for key in ('tests','pass','fail','skipped'):
        match = re.search(r'^# '+key+r' (\d+)\s*$',text,re.M)
        counts[key] = int(match.group(1)) if match else None
    print(title,counts,'exit',result.returncode,flush=True)
    if result.returncode or not counts['pass'] or counts['fail'] or counts['skipped']:
        raise RuntimeError(f'请核对回归日志：{log}')
    return {'runtime':title,'status':result.returncode,'counts':counts}


def main():
    temp = ROOT/'profiles'/'.temp'
    for directory in (VERIFY,OUTPUT,temp):
        directory.mkdir(parents=True,exist_ok=True)
    env = {k:v for k,v in os.environ.items() if k.upper() not in
           {'NODE_OPTIONS','NODE_PATH','COHABIT_DATA_DIR','ELECTRON_RUN_AS_NODE'}}
    env.update({'TEMP':str(temp),'TMP':str(temp)})
    source = Path(os.environ['APPDATA'])/'CohabitStudio/library/life.sqlite'
    original = digest(source)
    node = shutil.which('node.exe')
    assert node, '本机 Node.js 未发现。'
    electron = str(ROOT/'runtime'/'CohabitStudio.exe')
    reports = [check_suite('node',node,env),check_suite('electron-node',electron,env|{'ELECTRON_RUN_AS_NODE':'1'})]
    subprocess.run([node,'--no-warnings',str(ROOT/'tools'/'verify-continuity.mjs')],cwd=ROOT,env=env,
                   check=True,timeout=70)
    assert digest(source) == original
    summary = {'ok':True,'originalDatabaseUnchanged':True,'results':reports,'continuity':'../continuity.json'}
    (OUTPUT/'regression.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')


if __name__ == '__main__':
    main()
