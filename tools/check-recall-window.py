"""Exercise the installed recall lab in two separate Electron processes."""
import json
import os
import shutil
import subprocess
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
PROFILES = ROOT / 'profiles'
OUTPUT = ROOT / 'preview' / 'recall-lab'
EXE = ROOT / 'runtime' / 'CohabitStudio.exe'


def digest(file):
    return sha256(file.read_bytes()).hexdigest()


def main():
    temp = PROFILES / '.temp'
    for folder in (temp, OUTPUT):
        folder.mkdir(parents=True, exist_ok=True)
    env = {key: value for key, value in os.environ.items() if key.upper() not in
           {'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'COHABIT_DATA_DIR'}}
    env.update({'TEMP': str(temp), 'TMP': str(temp)})
    original = Path(os.environ['APPDATA']) / 'CohabitStudio/library/life.sqlite'
    archive = PROFILES / 'daily-copy/library/life.sqlite'
    before = [digest(f) for f in (original, archive)]
    profile = 'verify-ui-' + uuid4().hex[:12]
    reports = []
    for phase in ['recall-lab', 'recall-lab-reopen']:
        print('正在验收', phase, profile, flush=True)
        output = OUTPUT / f'{phase}.json'
        output.unlink(missing_ok=True)
        args = [str(EXE), str(ROOT / 'tools' / 'run-host-verify.mjs'), f'--conest-profile={profile}', f'--integration-check={phase}']
        with (OUTPUT / (phase + '.log')).open('wb') as stream:
            code = subprocess.run(args, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                  stdout=stream, stderr=stream, timeout=70).returncode
        if code != 0 or not output.is_file():
            raise RuntimeError(str(PROFILES / profile / 'integration-startup-error.txt'))
        report = json.loads(output.read_text(encoding='utf-8'))
        assert report['ok'] and report['phase'] == phase
        reports.append(report)
    assert [digest(f) for f in (original, archive)] == before
    shutil.rmtree(PROFILES / profile)
    report = {'ok': True, 'originalAndArchiveFingerprintUnchanged': True, 'tests': reports}
    (OUTPUT / 'window-check.json').write_text(json.dumps(report, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)


if __name__ == '__main__':
    main()
