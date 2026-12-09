"""Check the old friends UI and current source, or the released standalone layout, in isolated Windows libraries."""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import tempfile
from hashlib import file_digest
from pathlib import Path, PurePosixPath
from uuid import uuid4
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
FILENAME = 'CoNest-0.27.0-friends-test.1-win-x64.zip'
ARCHIVE = ROOT / 'release' / 'friends-0.27.0-test.1-dist' / FILENAME
OUTPUT = ROOT / 'preview' / 'friend-ui-polish'
PREFIX = 'CoNest-Friends/resources/app/'


def extract_app(stage, archive_path=ARCHIVE, prefix=PREFIX):
    checked = set()
    with ZipFile(archive_path) as archive:
        for entry in archive.infolist():
            if entry.is_dir() or not entry.filename.startswith(prefix):
                continue
            rel = PurePosixPath(entry.filename.removeprefix(prefix))
            name = rel.as_posix().casefold()
            if rel.is_absolute() or '..' in rel.parts or name in checked or ':' in name or '\\' in name:
                raise RuntimeError('压缩包路径不符合冻结版本清单。')
            checked.add(name)
            output = stage.joinpath(*rel.parts)
            output.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(entry) as source, output.open('xb') as dest:
                shutil.copyfileobj(source, dest)


def launch(staged_app, profile, phase, logs):
    system = Path(os.environ['SystemRoot'])
    target = ROOT / 'runtime' / 'CohabitStudio.exe'
    profile.mkdir(parents=True, exist_ok=True)
    temp = profile / '.temp'
    temp.mkdir(exist_ok=True)
    env = {
        'SystemRoot': str(system), 'WINDIR': str(system),
        'PATH': os.pathsep.join((str(system / 'System32'), str(system))),
        'LOCALAPPDATA': str(profile), 'APPDATA': str(profile), 'USERPROFILE': str(profile),
        'TEMP': str(temp), 'TMP': str(temp),
        'CONEST_REVIEW_VERIFY': '1', 'CONEST_FRIEND_POLISH_PHASE': phase,
        'ELECTRON_ENABLE_LOGGING': '1',
    }
    command = [str(target), str(ROOT / 'tools' / 'run-host-verify.mjs'), f'--app-root={staged_app}']
    logfile = logs / (phase + '.log')
    with logfile.open('wb') as log:
        result = subprocess.run(command, cwd=staged_app, env=env, stdout=log, stderr=subprocess.STDOUT, timeout=45)
    report = profile / (phase + '.json')
    if result.returncode or not report.is_file():
        raise RuntimeError(f'窗口验收 {phase!r} 退出 {result.returncode}。日志：{logfile}')
    value = json.loads(report.read_text(encoding='utf-8'))
    if value.get('ok') is not True or value.get('phase') != phase:
        raise RuntimeError(f'窗口验收 {phase!r} 报告不一致。')
    return value


def main():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    run_dir = OUTPUT / ('run-' + uuid4().hex[:10])
    run_dir.mkdir()
    with ARCHIVE.open('rb') as archive:
        digest = file_digest(archive, 'sha256').hexdigest()
    expected = (ARCHIVE.parent / (ARCHIVE.name + '.sha256')).read_text(encoding='ascii').split()[0]
    if digest != expected or digest != 'b25a56a6108a79384b8f4cca4fa08df4233b7e89c6f8739eabeb2c5d1f6a62d5':
        raise RuntimeError('原朋友测试包指纹与留档不一致。')
    print(f'实窗记录：{run_dir}', flush=True)
    with tempfile.TemporaryDirectory(prefix='friend-polish-', dir=OUTPUT) as folder:
        stage = Path(folder)
        resources = stage / 'resources'
        app = resources / 'app'
        tools = resources / 'tools'
        tools.mkdir(parents=True)
        extract_app(app)
        shutil.copyfile(ROOT/'tools'/'verify-friend-polish-window.mjs', tools/'verify-review-window.mjs')
        profiles = resources / 'profiles' / 'verify-review'
        profile_a = profiles / 'test-previous-ui'
        profile_b = profiles / 'test-polished-ui'
        baseline = launch(app, profile_a, 'baseline', run_dir)
        for name in ('app.js', 'review.css', 'home-theme.css'):
            shutil.copyfile(ROOT/'app'/'ui'/name, app/'ui'/name)
        first = launch(app, profile_b, 'first', run_dir)
        reopen = launch(app, profile_b, 'reopen', run_dir)
        for profile, prefix in ((profile_a, 'before'), (profile_b, 'after')):
            for part in ('home', 'chat'):
                shutil.copyfile(profile/(part+'.png'), run_dir/(prefix+'-'+part+'.png'))
        shutil.copyfile(profile_b/'home-now.png', run_dir/'home-now.png')
        def counts(profile, phase):
            return json.loads((profile/('counts-'+phase+'.json')).read_text(encoding='utf-8'))
        after_counts = counts(profile_b, 'first')
        before_counts = counts(profile_a, 'baseline')
        assert first['conversationId'] == reopen['conversationId']
        assert first['storyId'] == reopen['storyId'] and reopen['draftCount'] == 2
        report = {'ok':True, 'releaseSha256':digest, 'newZipPublished':False, 'before':before_counts, 'after':after_counts,
                  'sourceWindowChecks':[baseline, first, reopen]}
        (run_dir/'ui-polish.json').write_text(json.dumps(report, ensure_ascii=False, indent=2)+'\n',encoding='utf-8')
        print(json.dumps(report,ensure_ascii=False),flush=True)


def check_standalone():
    edition = 'standalone-preview.1'
    filename = f'CoNest-0.27.0-{edition}-win-x64.zip'
    archive = ROOT / 'release' / f'{edition}-dist' / filename
    with archive.open('rb') as stream:
        checksum = file_digest(stream, 'sha256').hexdigest()
    if archive.with_name(filename + '.sha256').read_text(encoding='ascii').strip() != f'{checksum} *{filename}':
        raise RuntimeError('独立试用包与校验文件不一致。')
    output = ROOT / 'preview' / edition / ('ui-layout-' + uuid4().hex[:10])
    output.mkdir(parents=True)
    print(f'实窗记录：{output}', flush=True)
    with tempfile.TemporaryDirectory(prefix='isolated-ui-', dir=output) as folder:
        resources = Path(folder) / 'resources'
        app = resources / 'app'
        tools = resources / 'tools'
        tools.mkdir(parents=True)
        extract_app(app, archive, 'CoNest/resources/app/')
        manifest = json.loads((app / 'package.json').read_text(encoding='utf-8'))
        if manifest.get('name') != 'conest-standalone':
            raise RuntimeError('归档的独立版应用身份不符。')
        shutil.copyfile(ROOT / 'tools' / 'verify-friend-polish-window.mjs', tools / 'verify-review-window.mjs')
        profile = resources / 'profiles' / 'verify-review' / 'test-standalone-ui'
        first = launch(app, profile, 'first', output)
        reopen = launch(app, profile, 'reopen', output)
        for field in ('roleId', 'conversationId', 'storyId'):
            assert first[field] and first[field] == reopen[field], field
        assert reopen['draftCount'] == 2
        for source, target in (('home.png', '共栖客厅.png'), ('chat.png', '共栖私聊.png'), ('home-now.png', '重开后客厅.png')):
            shutil.copyfile(profile / source, output / target)
    evidence = {'ok': True, 'archiveSha256': checksum, 'runtime': 'Electron',
                'checks': first['checks'] + reopen['checks'], 'reopenedDraftCount': reopen['draftCount']}
    (output / 'layout.json').write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'独立版布局及续稿通过：{output}', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--standalone', action='store_true', help='验收独立试用包的界面布局和续稿')
    if parser.parse_args().standalone:
        check_standalone()
    else:
        main()
