"""Run real Electron boots against separate synthetic and archive test profiles."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
PROFILES = ROOT / 'profiles'
OUTPUT = ROOT / 'preview'
EXE = ROOT / 'runtime' / 'CohabitStudio.exe'
ORIGINAL = Path(os.environ['APPDATA']) / 'CohabitStudio' / 'library' / 'life.sqlite'
AUDIT = json.loads((OUTPUT / 'profile-audit.json').read_text(encoding='utf-8'))
VERIFY_LOGS = PROFILES / 'verify-logs'


def run(profile: str, phase: str):
    argv = [str(EXE), str(ROOT / 'tools' / 'run-host-verify.mjs'), f'--conest-profile={profile}', f'--integration-check={phase}']
    with (VERIFY_LOGS / f'{profile}-{phase}.log').open('wb') as log:
        return subprocess.run(argv, cwd=ROOT, env=ENV, stdin=subprocess.DEVNULL,
                              stdout=log, stderr=log, timeout=32).returncode


def digest(file: Path):
    return sha256(file.read_bytes()).hexdigest()


ENV = {k: v for k, v in os.environ.items()
       if k.upper() not in {'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'COHABIT_DATA_DIR'}}
TEMP = PROFILES / '.temp'
TEMP.mkdir(exist_ok=True)
ENV.update({'TEMP': str(TEMP), 'TMP': str(TEMP)})
VERIFY_LOGS.mkdir(exist_ok=True)


def main():
    rehearsal = 'verify-ui-' + uuid4().hex[:12]
    archive = 'verify-ui-' + uuid4().hex[:12]
    daily_file = PROFILES / 'daily-copy' / 'library' / 'life.sqlite'
    prior = digest(daily_file)
    assert digest(ORIGINAL) == AUDIT['sourceSha256'], '原版日用库已由原版更新，需记录新的基线。'
    archived_library = PROFILES / archive / 'library'
    archived_library.mkdir(parents=True)
    shutil.copyfile(daily_file, archived_library / 'life.sqlite')
    records = []
    for profile, phase in [(rehearsal, 'before-restart'), (rehearsal, 'after-restart'), (archive, 'archive')]:
        print('正在验收', phase, profile, flush=True)
        if run(profile, phase) != 0:
            raise RuntimeError(f'实窗验收未通过：{profile} / {phase}')
        report = json.loads((OUTPUT / f'window-{phase}.json').read_text(encoding='utf-8'))
        assert report['ok'] and report['phase'] == phase
        records.append(report)
    assert digest(ORIGINAL) == AUDIT['sourceSha256']
    assert digest(daily_file) == prior
    report = {'ok': True, 'threeSeparateBoots': True, 'originalSha256Unchanged': True,
              'dailyCopyUsedOnlyAsReadSource': True, 'records': records}
    (OUTPUT / 'window-check.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)


if __name__ == '__main__':
    main()
