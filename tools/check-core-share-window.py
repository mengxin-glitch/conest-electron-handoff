"""Supervise the isolated Electron core-share live/reopen smoke phases."""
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
OUTPUT = ROOT / 'preview' / 'core-share'
TEMP = OUTPUT / 'temp'
EXE = ROOT / 'runtime' / 'CohabitStudio.exe'
MARKER_NAME = 'core-share-marker.json'


def digest(file: Path) -> str:
    value = sha256()
    with file.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def read_report(phase: str, profile: str) -> dict:
    report_path = OUTPUT / f'{phase}.json'
    if not report_path.is_file():
        raise RuntimeError(f'{phase} 未生成验收报告；检查专用资料 {profile}。')
    value = json.loads(report_path.read_text(encoding='utf-8'))
    if value.get('ok') is not True or value.get('phase') != phase:
        raise RuntimeError(f'{phase} 报告未通过；检查专用资料 {profile}。')
    if not isinstance(value.get('checks'), list) or not value['checks']:
        raise RuntimeError(f'{phase} 报告缺少 checks。')
    return value


def run_phase(profile: str, phase: str, env: dict[str, str], expected_exit: int) -> dict:
    report_path = OUTPUT / f'{phase}.json'
    report_path.unlink(missing_ok=True)
    args = [str(EXE), str(ROOT / 'tools' / 'run-host-verify.mjs'), f'--conest-profile={profile}', f'--integration-check={phase}']
    try:
        result = subprocess.run(args, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=150)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f'{phase} 超过 150 秒；检查专用资料 {profile}。') from None
    if result.returncode != expected_exit:
        raise RuntimeError(f'{phase} 退出码为 {result.returncode}，预期 {expected_exit}；检查专用资料 {profile}。')
    return read_report(phase, profile)


def main() -> None:
    for required in (EXE, ROOT / 'app' / 'desktop' / 'main.mjs',
                     ROOT / 'tools' / 'verify-core-share-window.mjs',
                     ROOT / 'examples' / 'core-api' / 'client.mjs'):
        if not required.is_file():
            raise RuntimeError(f'验收依赖缺失：{required}')

    appdata = os.environ.get('APPDATA')
    if not appdata:
        raise RuntimeError('APPDATA 未设置，无法核对日用资料库指纹。')
    original = Path(appdata) / 'CohabitStudio' / 'library' / 'life.sqlite'
    if not original.is_file():
        raise RuntimeError(f'日用资料库不存在：{original}')

    OUTPUT.mkdir(parents=True, exist_ok=True)
    TEMP.mkdir(parents=True, exist_ok=True)
    PROFILES.mkdir(parents=True, exist_ok=True)
    profile = 'verify-ui-' + uuid4().hex[:12]
    profile_dir = PROFILES / profile
    if profile_dir.exists():
        raise RuntimeError('随机演练资料编号已存在；本次未覆盖现有资料。')

    env = {key: value for key, value in os.environ.items() if key.upper() not in
           {'NODE_OPTIONS', 'NODE_PATH', 'COHABIT_DATA_DIR', 'ELECTRON_RUN_AS_NODE'}}
    env.update({'TEMP': str(TEMP), 'TMP': str(TEMP)})
    before = digest(original)
    reports = []
    succeeded = False
    try:
        print(f'正在验收 core-share-live：{profile}', flush=True)
        live = run_phase(profile, 'core-share-live', env, 77)
        marker_path = profile_dir / MARKER_NAME
        if not marker_path.is_file():
            raise RuntimeError('core-share-live 已退出，但 marker 尚未落盘；未启动 reopen。')
        marker = json.loads(marker_path.read_text(encoding='utf-8'))
        if marker.get('ok') is not True or marker.get('phase') != 'core-share-live' or marker.get('profile') != profile:
            raise RuntimeError('core-share-live marker 与本次专用资料不匹配；未启动 reopen。')
        if not isinstance(marker.get('checks'), list) or not marker['checks']:
            raise RuntimeError('core-share-live marker 缺少 checks；未启动 reopen。')
        if not isinstance(live.get('checks'), list) or not live['checks']:
            raise RuntimeError('core-share-live 报告缺少 checks；未启动 reopen。')
        if marker.get('checks') != live.get('checks'):
            raise RuntimeError('core-share-live 报告与 marker 的检查项不一致；未启动 reopen。')
        if marker.get('requests') != live.get('metrics', {}).get('requestsAfter'):
            raise RuntimeError('core-share-live marker 中的请求计数与报告不一致；未启动 reopen。')
        if not marker.get('crashTurnId') or not marker.get('crashSubmissionId'):
            raise RuntimeError('core-share-live marker 缺少处理中回合 key；未启动 reopen。')
        if marker.get('storyDraftVersion') != 2 or live.get('crashTurnState') != 'submitted':
            raise RuntimeError('core-share-live 缺少第 2 稿或 submitted 崩溃检查证据；未启动 reopen。')
        if live['metrics'].get('modelGateCalls') != 2 or \
                live['metrics'].get('requestsAfter') - live['metrics'].get('requestsBefore') != 2:
            raise RuntimeError('core-share-live 应有两次 smoke 闸门和两条增量模型请求；未启动 reopen。')
        reports.append(live)

        print(f'正在验收 core-share-reopen：{profile}', flush=True)
        reopened = run_phase(profile, 'core-share-reopen', env, 0)
        if reopened.get('metrics', {}).get('requestsAfter') != marker.get('requests'):
            raise RuntimeError('重开阶段模型请求计数与 live marker 不一致。')
        reports.append(reopened)

        after = digest(original)
        if after != before:
            raise RuntimeError('日用资料库 SHA256 前后不一致。')
        shutil.rmtree(profile_dir)
        succeeded = True
        report = {
            'ok': True,
            'profile': profile,
            'originalDatabaseUnchanged': True,
            'liveExitCode': 77,
            'reopenExitCode': 0,
            'modelRequestsAdded': live['metrics']['requestsAfter'] - live['metrics']['requestsBefore'],
            'modelGateCalls': live['metrics']['modelGateCalls'],
            'cliChildren': live['metrics']['cliChildren'] + reopened['metrics']['cliChildren'],
            'checks': {'live': live['checks'], 'reopen': reopened['checks']},
        }
        report_path = OUTPUT / 'window-check.json'
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)
    finally:
        if not succeeded:
            if digest(original) != before:
                raise RuntimeError('日用资料库 SHA256 前后不一致。')


if __name__ == '__main__':
    main()
