#!/usr/bin/env python3
"""用实际 Windows Electron 主窗口、独立资料和本机示例检查合流的两个进程。"""
import argparse
import json
import os
import secrets
import shutil
import subprocess
from datetime import datetime, time, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def ordinary(path):
    path.mkdir(exist_ok=True)
    if not path.is_dir() or path.resolve(strict=True) != path:
        raise RuntimeError('验收目录必须位于当前工作区。')
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--core-initial', action='store_true')
    args = parser.parse_args()
    base = ROOT
    for piece in ('profiles', 'verify-review'):
        base = ordinary(base / piece)
    suffix = secrets.token_hex(6)
    fixture = base / (('test-core-' if args.core_initial else 'test-daily-') + suffix)
    fixture.mkdir()
    print('实窗验收目录', str(fixture), flush=True)
    for name in ('backups', 'restores', 'temp', 'roaming'):
        (fixture / name).mkdir()
    env = {key: value for key, value in os.environ.items() if key.upper() not in {
        'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'COHABIT_DATA_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
    }}
    env.update(LOCALAPPDATA=str(fixture), APPDATA=str(fixture / 'roaming'), TEMP=str(fixture / 'temp'), TMP=str(fixture / 'temp'),
               CONEST_REVIEW_VERIFY='1', CONEST_DAILY_VERIFY='1', CONEST_CORE_VERIFY='1' if args.core_initial else '0')
    if args.core_initial:
        zone = timezone(timedelta(hours=8))
        tomorrow = datetime.now(zone).date() + timedelta(days=1)
        wall = datetime.combine(tomorrow, time(8, 29, 45), zone)
        (fixture / 'core-clock.json').write_text(json.dumps({'start': round(wall.timestamp() * 1000)}), encoding='utf-8')
    cli = [str(ROOT / 'runtime/CohabitStudio.exe'), str(ROOT / 'tools/run-host-verify.mjs'), '--no-proxy-server']
    reports = []
    for phase in ('first', 'reopen'):
        marker = fixture / (phase + '.json')
        log = fixture / (phase + '.log')
        with log.open('xb') as stream:
            result = subprocess.run(cli, cwd=ROOT, env={**env,'CONEST_REVIEW_FIXTURE_PHASE':phase},
                                    stdin=subprocess.DEVNULL, stdout=stream, stderr=stream, timeout=130)
        detail = json.loads(marker.read_text(encoding='utf-8')) if marker.is_file() else {}
        if result.returncode or not detail.get('ok'):
            print(json.dumps({'phase':phase,'lastCheck':detail.get('lastCheck'),'passed':detail.get('checks',[]),
                              'exitCode':result.returncode,'log':str(log)},ensure_ascii=False),flush=True)
            raise RuntimeError('实窗验收未通过。')
        reports.append(detail)
    if reports[0]['snapshotIdentity'] != reports[1]['snapshotIdentity']:
        raise RuntimeError('重开后资料或角色及会话编号不一致。')
    output = ordinary(ordinary(ROOT / 'preview') / ('core-initial' if args.core_initial else 'daily-convergence')) / ('run-' + suffix)
    output.mkdir()
    for name in ['回家回顾.png', *(['他现在.png', '一起的日子.png'] if args.core_initial else [])]:
        image = fixture / name
        shutil.copyfile(image, output / image.name)
    result = {'ok':True,'fixture':fixture.relative_to(ROOT).as_posix(),'phases':reports,
              'assertions':sum(len(item['checks']) for item in reports)}
    (output / '实窗验收.json').write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps({'evidence':str(output),'checks':result['assertions']},ensure_ascii=False),flush=True)


if __name__ == '__main__':
    main()
