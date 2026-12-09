"""Start the ordinary friend and complete-candidate Electron entries in independent test profiles."""
from __future__ import annotations

import importlib.util
import json
import shutil
import tempfile
from hashlib import file_digest
from pathlib import Path, PurePosixPath
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / 'preview' / 'friend-extensions'

loader = importlib.util.spec_from_file_location('friend_polish_stage', ROOT / 'tools/check-friend-polish.py')
polish = importlib.util.module_from_spec(loader)
loader.loader.exec_module(polish)

BASE_OVERLAY = (
    'core/safe-mode.mjs',
    'desktop/main.mjs',
    'desktop/host-profile.mjs',
    'desktop/hosts/standard-host.mjs',
    'desktop/adapters/index.mjs',
    'desktop/adapters/media-adapter.mjs',
    'desktop/adapters/recall-adapter.mjs',
    'desktop/review-policy.mjs',
    'ui/app.js', 'ui/home-theme.css', 'ui/review.css',
)
EXTENSION_OVERLAY = (
    'desktop/hosts/complete-extensions.mjs',
    'desktop/adapters/voice-adapter.mjs',
    'desktop/adapters/world-adapter.mjs',
    'desktop/adapters/qq-adapter.mjs',
    'desktop/friend-extensions.mjs',
    'desktop/friend-core-share.mjs',
    'desktop/friend-voice.mjs',
    'desktop/friend-activities.mjs',
    'desktop/friend-qq.mjs',
    'desktop/friend-world.mjs',
    'desktop/friend-world-launch.mjs',
    'desktop/pets.mjs',
    'core/budget.mjs',
    'local-ipc/core-share-control.mjs',
    'local-ipc/core-share.mjs',
    'local-ipc/turn-wire.mjs',
)


def digest_archive():
    with polish.ARCHIVE.open('rb') as archive:
        return file_digest(archive, 'sha256').hexdigest()


def copy_source(staged_app, files):
    for rel in files:
        target = staged_app / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / 'app' / rel, target)


def stage_resources(package_root):
    world = ROOT / 'preview' / 'friends-world-stage' / 'windows-x64'
    world_files = json.loads((world / 'stage.json').read_text(encoding='utf-8'))['artifact']
    for root, prefix, files in ((world, 'resources/world/', {f'resources/world/{name}': info for name, info in world_files.items()}),):
        for name, record in files.items():
            rel = PurePosixPath(name)
            assert name.startswith(prefix) and not rel.is_absolute() and '..' not in rel.parts and ':' not in name and '\\' not in name
            source, dest = root.joinpath(*rel.parts), package_root.joinpath(*rel.parts)
            assert source.resolve() == source and source.stat().st_size == record['bytes']
            with source.open('rb') as body:
                assert file_digest(body, 'sha256').hexdigest() == record['sha256']
                body.seek(0)
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open('xb') as copy:
                    shutil.copyfileobj(body, copy)


def main():
    expected = (polish.ARCHIVE.parent / (polish.FILENAME+'.sha256')).read_text(encoding='ascii').split()[0]
    original = digest_archive()
    if original != expected or original != 'b25a56a6108a79384b8f4cca4fa08df4233b7e89c6f8739eabeb2c5d1f6a62d5':
        raise RuntimeError('原朋友版 ZIP 指纹改变。')
    OUTPUT.mkdir(parents=True, exist_ok=True)
    result = OUTPUT / ('run-' + uuid4().hex[:10])
    result.mkdir()
    print(f'接入实窗记录：{result}', flush=True)
    with tempfile.TemporaryDirectory(prefix='extensions-window-', dir=OUTPUT) as stage:
        resources = Path(stage) / 'resources'
        app = resources / 'app'
        tools = resources / 'tools'
        tools.mkdir(parents=True)
        shutil.copyfile(ROOT/'tools'/'verify-friend-extensions-window.mjs',tools/'verify-review-window.mjs')
        polish.extract_app(app)
        copy_source(app, BASE_OVERLAY)
        profiles = resources / 'profiles' / 'verify-review'
        plain = profiles / 'test-ordinary-extensions'
        same_public_entry = polish.launch(app, plain, 'ordinary', result)
        combined = plain  # Validate updating an existing friend profile in place.
        copy_source(app, EXTENSION_OVERLAY)
        stage_resources(Path(stage))
        manifest = app / 'package.json'
        metadata = json.loads(manifest.read_text(encoding='utf-8'))
        metadata['name'] = 'conest-friend-complete'
        metadata['main'] = 'desktop/main.mjs'
        manifest.write_text(json.dumps(metadata)+'\n', encoding='utf-8')
        initial = polish.launch(app, combined, 'extension-first', result)
        reopened = polish.launch(app, combined, 'extension-reopen', result)
        shutil.copyfile(combined/'connections.png',result/'connections.png')
        assert same_public_entry['conversationId'] == initial['conversationId'] == reopened['conversationId']
        assert same_public_entry['roleId'] == initial['roleId'] == reopened['roleId'] and reopened['requests'] == 1
        report = {'ok':True,'releaseSha256':original,'newZipPublished':False,'speechFixtureOnly':True,'realPackagedNativeAndWorld':True,
                  'sourceWindowChecks':[same_public_entry,initial,reopened]}
        (result/'extension-window.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n', encoding='utf-8')
    assert digest_archive() == original, '源发布 ZIP 已修改。'
    print(json.dumps(report,ensure_ascii=False),flush=True)


if __name__ == '__main__':
    main()
