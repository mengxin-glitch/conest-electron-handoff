"""Exercise the core-turn API through Electron and the independent CLI client."""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
PROFILES = ROOT / 'profiles'
OUTPUT = ROOT / 'preview' / 'core-api'
EXE = ROOT / 'runtime' / 'CohabitStudio.exe'
CLIENT = ROOT / 'examples' / 'core-api' / 'client.mjs'


def run_phase(profile, phase, env):
    log = OUTPUT / f'{phase}.log'
    report = OUTPUT / f'{phase}.json'
    report.unlink(missing_ok=True)
    with log.open('wb') as stream:
        code = subprocess.run([str(EXE), str(ROOT/'tools'/'run-host-verify.mjs'), f'--conest-profile={profile}',
                               f'--integration-check={phase}'], cwd=ROOT, env=env,
                              stdin=subprocess.DEVNULL, stdout=stream, stderr=stream, timeout=75).returncode
    if code or not report.is_file():
        raise RuntimeError(f'{phase} 未通过，日志：{log}')
    data=json.loads(report.read_text(encoding='utf-8'))
    assert data['ok'] and data['phase']==phase
    return data


def cli(profile, args, env):
    result=subprocess.run(['node',str(CLIENT),f'--profile={profile}',*args],cwd=ROOT,env=env,
                          capture_output=True,text=True,timeout=45)
    assert result.stdout.strip(), (args,result.stderr)
    value=json.loads(result.stdout.strip().splitlines()[-1])
    return result.returncode,value


def main():
    OUTPUT.mkdir(parents=True,exist_ok=True)
    temp=PROFILES/'.temp';temp.mkdir(parents=True,exist_ok=True)
    env={key:value for key,value in os.environ.items() if key.upper() not in
         {'NODE_OPTIONS','NODE_PATH','COHABIT_DATA_DIR','ELECTRON_RUN_AS_NODE'}}
    env.update({'TEMP':str(temp),'TMP':str(temp)})
    original=Path(os.environ['APPDATA'])/'CohabitStudio/library/life.sqlite'
    before=sha256(original.read_bytes()).hexdigest()
    profile='verify-ui-'+uuid4().hex[:12]
    desktop = run_phase(profile,'core-turn-submit',env)
    marker_path = PROFILES/profile/'core-turn-marker.json'
    marker = json.loads(marker_path.read_text(encoding='utf-8'))

    # The Electron process has released the SQLite execution lock before the independent client starts.
    submission_id = 'cli_' + uuid4().hex
    text = '继续上次的故事并保存下一稿。'
    code, submitted = cli(profile,['submit',submission_id,text],env)
    assert code == 0 and submitted['ok'] and submitted['value']['state'] == 'completed'
    assert submitted['value']['reused'] is False
    assert submitted['value']['turnId'] != marker['desktopTurnId']

    code, repeated = cli(profile,['submit',submission_id,text],env)
    assert code == 0 and repeated['ok'] and repeated['value']['reused'] is True
    assert repeated['value']['turnId'] == submitted['value']['turnId']
    code, conflict = cli(profile,['submit',submission_id,'一段不同的文字。'],env)
    assert code == 1 and conflict['ok'] is False and conflict['error']['code'] == 'SUBMISSION_CONFLICT'
    code, status = cli(profile,['status','--submission-id',submission_id],env)
    assert code == 0 and status['ok'] and status['value']['state'] == 'completed'
    code, cli_read = cli(profile,['read',submitted['value']['turnId']],env)
    assert code == 0 and cli_read['ok'] and cli_read['value']['draft']['version'] == 3

    library=PROFILES/profile/'library/life.sqlite'
    with sqlite3.connect(library.as_uri()+'?mode=ro&immutable=1',uri=True) as db:
        marker['requests']=db.execute('SELECT count(*) FROM model_requests').fetchone()[0]
    marker.update({'cliTurnId':submitted['value']['turnId'],'cliSubmissionId':submission_id})
    marker_path.write_text(json.dumps(marker),encoding='utf-8')
    reopened = run_phase(profile,'core-turn-reopen',env)
    code, latest = cli(profile,['status'],env)
    assert code == 0 and latest['ok'] and latest['value']['turnId'] == submitted['value']['turnId']
    code, final_read = cli(profile,['read',marker['desktopTurnId']],env)
    assert code == 0 and final_read['ok'] and final_read['value']['draft']['version'] == 2
    assert sha256(original.read_bytes()).hexdigest() == before
    shutil.rmtree(PROFILES/profile,ignore_errors=True)
    report={'ok':True,'originalDatabaseUnchanged':True,'desktop':desktop,'cliSubmit':submitted,
            'cliStatus':status,'cliRead':cli_read,'cliRepeated':repeated,'cliConflict':conflict,
            'reopenedDesktop':reopened,'cliLatestAfterDesktopReopen':latest,'desktopTurnAfterReopen':final_read}
    (OUTPUT/'window-check.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps(report,ensure_ascii=False,indent=2),flush=True)


if __name__=='__main__':
    main()
