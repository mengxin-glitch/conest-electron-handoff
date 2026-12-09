#!/usr/bin/env python3
"""Build a standalone, verified Windows x64 Godot stage. Never publishes a ZIP."""

import argparse
import json
import os
import re
import stat
import struct
import subprocess
import sys
import tempfile
from hashlib import file_digest, md5, sha1, sha256
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORLD = ROOT / 'world'
STAGING = ROOT / 'preview/friends-world-stage'
GODOT = '4.7.2.stable'
TEMPLATE_SHA = 'd34d36f3be1a6c49c56525ae86469b92e4f417ddf0b43cf00dd80c385c4b0562'
CABIN_REVISION = 'b07f3da0209d041d572c7b3cc1f0dbfe8935a127'
CABIN_URL = f'https://github.com/BabyBus2022/cabin-world/tree/{CABIN_REVISION}'
GODOT_URL = 'https://raw.githubusercontent.com/godotengine/godot/4.7.2-stable/'
CABIN_RAW = f'https://raw.githubusercontent.com/BabyBus2022/cabin-world/{CABIN_REVISION}/'
NOTICES = {
    'LICENSE-Godot.txt': (GODOT_URL + 'LICENSE.txt', 'b0435e3b3e4e55238f05f4b306f30524a1b2e20147810d436eaa554fa6855c80'),
    'COPYRIGHT-Godot.txt': (GODOT_URL + 'COPYRIGHT.txt', 'cb1980c88089573bcacd7221d777c689bb8bbd778799f24c27fca0fe5f774d6d'),
    'Cabin-World-LICENSE.txt': (CABIN_RAW + 'LICENSE', 'becac3d7927e2c2ca3d997b07b9ef94513eec6cde58c06e2918c0f1a1e9fa341'),
    'Cabin-World-LICENSE-NOTES.md': (CABIN_RAW + 'LICENSE-NOTES.md', '6dd08729f13f895c4f9d796bc76e4f7ecf4584aae2ce4ca1e6c63fcf22765d2d'),
}
# Fixed Git blob IDs from the verified upstream asset tree. Only resources
# actually loaded by the two scenes are in this list.
ASSET_BLOBS = dict(row.split() for row in '''
actors/xiaojingyu-walk.png eab93633f6b60071979b7e670d7d42d2e613fc75
data/home-grid.json 24b87e3148838378b3949260ea347de18cfdcc44
data/park-world.json 9e89a38beefdcdf481b79d1d96500d5f09558d21
map-pieces/ground-grass.png 3b876786d2d10a3eabd95ddfc29f1227fbffb47a
map-pieces/ground-path.png 4309d788b914e6cbfad79cacf2f4948747a189c8
map-pieces/ground-water.png 117672dfe661c44dfb5213ca045752bfb9ebe6e7
park/qianxia-park--bench.png 5e1521b255957281bee69c0cf87721b02d3e44fb
park/qianxia-park--rider.png 53dea2660f0914b7d63abba857c759fed6cef807
park/qianxia-park--seesaw.png 00aa0bda809f90e1b57762c21026fec0f8a09d39
park/qianxia-park--swing.png 814957c8ed53993a7887db34926eb01b7b672d36
seaside/chess-seat-left.png 73611e3cd2c30b458768cf5bcaff89213d5ca819
seaside/chess-seat-right.png 73611e3cd2c30b458768cf5bcaff89213d5ca819
seaside/ground-dynamic.png 3d7af278f35d654da8baffdfe9fa6d5e538cee3e
seaside/quilt.png 4e1f7a1c66ae434e772204f279da727ba6ffa8ec
seaside/xj-accessory_table.png 1c96a064ec46a9538e171800eeec15f5ab091f87
seaside/xj-album-cabinet.png 7f16930e29e4c5cc8423f58f174cceb286b9ace4
seaside/xj-album-seat.png 470e0ca28c253a8a306b4fca21a275a4eaec54ab
seaside/xj-album.png 4c74672a6f53d406f855fc9047ab37a35fea5c62
seaside/xj-bed.png 44c293fe66512deb2c9ae4c5ba75c81029fbd3c6
seaside/xj-bookshelf.png d8caa515925036f8b4f4fec9b3417169057e009a
seaside/xj-computer-chair.png cf0005696e02e0105ec7a821b082afb5b57f687c
seaside/xj-desk-book.png 4ba5d233970bb5d026f090a368dd5e965e9d920f
seaside/xj-desk-chair.png 8a0ae44f142228dcb13ad2df6e87b8dc08e43b3e
seaside/xj-desk.png 5576580ce1fec784b23ec0857de3dfe736d71dde
seaside/xj-easel-seat.png 78b72bb4efdf04165b563b3a5b67bcd9cafc9593
seaside/xj-easel.png 88ef6b6e196f776482c7b8f7bbab1128b1e78b59
seaside/xj-lamp-floor.png ba54b75ac92defb40b251b980a32280673f3231d
seaside/xj-lamp-shelf.png ead114b8d0ddd2fc2feb4f08c338ebe848b917f0
seaside/xj-main-light.png fcdf0d02b97241134fe0183799cbb8705bed9350
seaside/xj-ocean-rug.png 4faa27b1bbb2105b901b7fea7e5ed05e6d8c4531
seaside/xj-phone.png e143a2b568e9407d576bbd5e9d36cba802b326fc
seaside/xj-plant-desk.png 9e264ef45bdf44bdaea50518fc19351dc45141ad
seaside/xj-plant-east.png 36404f922f5b4d6c65bc431785c366131519c060
seaside/xj-plant-shelf.png f847ec5822d7956874c5733eb71df10cfc896936
seaside/xj-plant-west.png fc43bb429f6e72f01ea138add03755d9c1776258
seaside/xj-rabbit.png 8f2f7b74bd485184a106d7e35e350748f3bf350a
seaside/xj-sofa.png b1ccaf7eed0bf05da90cdb352b3f25d7e0a87612
seaside/xj-tank.png 7ed2ec727e0e30b1d15c011089f5f6f3d209ec73
seaside/xj-window.png e6eb0e78d060530f57a7d2a4ad93d9afe3889946
seaside/xj-writing_desk.png 44e4fb622bf2ba293c012645916477fcf286aa7e
'''.strip().splitlines())
SOURCE_FILES = ('project.godot', 'scenes/home_visual.tscn', 'scenes/park_visual.tscn',
                'scripts/home_port.gd', 'scripts/home_visual.gd', 'scripts/park_visual.gd')
DATA_PREFIX = 'assets/cabin/'
USER_CACHE = 'CoNestWorld'
NAME = 'CoNestWorld'
DISALLOWED_DEPLOY_FILES = {'project.godot', 'export_presets.cfg', 'home-bridge.json', 'shot.gd'}


class StageError(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise StageError(message)


def ordinary(item, *, directory=False):
    item = item.absolute()
    identity = item.lstat()
    require(not getattr(identity, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            and not item.is_symlink() and item.resolve(strict=True) == item
            and (item.is_dir() if directory else item.is_file() and identity.st_nlink == 1 and identity.st_size > 0),
            f'须使用普通文件或目录：{item.name}')
    return item


def digest(item):
    with ordinary(item).open('rb') as reader:
        return file_digest(reader, 'sha256').hexdigest()


def windows_x64(item):
    with ordinary(item).open('rb') as reader:
        require(reader.read(2) == b'MZ', f'不是 Windows 可执行文件：{item.name}')
        reader.seek(60)
        offset, = struct.unpack('<I', reader.read(4))
        reader.seek(offset)
        require(reader.read(6) == b'PE\0\0\x64\x86', f'不是 Win64 x86_64：{item.name}')


def pin_assets():
    data = {}
    for name, expected in ASSET_BLOBS.items():
        source = ordinary(WORLD / DATA_PREFIX / name).read_bytes()
        blob = sha1(b'blob ' + str(len(source)).encode('ascii') + b'\0' + source).hexdigest()
        require(blob == expected, f'Cabin World 的源素材指纹不匹配：{name}')
        data[name] = source
    return data


def pin_notices(directory):
    result = {}
    for name, (_url, expected) in NOTICES.items():
        source = ordinary(directory / name).read_bytes()
        require(sha256(source).hexdigest() == expected, f'核对官方许可指纹失败：{name}')
        result[name] = source
    return result


def upstream_path(name):
    if name.startswith('park/'):
        return 'game/assets/furniture-views/' + Path(name).stem + '/S.png'
    if name == 'data/home-grid.json':
        return 'game/assets/home-grid.json'
    if name == 'data/park-world.json':
        return 'game/assets/world.json'
    return 'game/assets/' + name


def attribution():
    return (f'''共栖 · 小屋世界 / CoNest World

Cabin World by VADS
Copyright (c) 2026 VADS
Source: {CABIN_URL}
Assets and game data: Creative Commons Attribution 4.0 International (CC BY 4.0)
https://creativecommons.org/licenses/by/4.0/

共栖编写世界界面与核心接线。由 Cabin World 复用的图像保持图面原样，采用了新路径，
由 Godot 转为运行时纹理。公园数据仅保留公园场景，其他场景未随包附带。
Naiwa、shop-cashier 等只适用例外条款的图像未使用或分发。

Godot 4.7.2 (Windows x64): see LICENSE-Godot.txt and COPYRIGHT-Godot.txt.
Cabin World: see Cabin-World-LICENSE.txt and Cabin-World-LICENSE-NOTES.md.

Cabin World 资源来源 / Staged resource paths and original asset paths
''' + '\n'.join(f'{DATA_PREFIX}{name} <- {upstream_path(name)}' for name in sorted(ASSET_BLOBS)) + '\n').encode('utf-8')


def write_new(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('xb') as target:
        target.write(data.encode('utf-8') if isinstance(data, str) else data)


def replace_once(text, expected, replacement):
    require(text.count(expected) == 1, '世界源码结构有变化，需复核导出规则。')
    return text.replace(expected, replacement, 1)


def copy_project(project, assets, template):
    source_records = {}
    for name in SOURCE_FILES:
        source = ordinary(WORLD / name).read_bytes()
        source_records[name] = sha256(source).hexdigest()
        text = source.decode('utf-8').replace('\r\n', '\n')
        if name == 'project.godot':
            text = replace_once(text, '[application]\n', '[application]\n' +
                                f'config/use_custom_user_dir=true\nconfig/custom_user_dir_name="{USER_CACHE}"\n')
        if name in ('scripts/home_visual.gd', 'scripts/park_visual.gd'):
            text = replace_once(text, 'const ShotLib := preload("res://scripts/shot.gd")\n', '')
            text = replace_once(text, '\tawait ShotLib.maybe_capture(self)\n', '')
        require(not re.search(r'(?i)(?<!\w)(?:[a-z]:[\\/]|file:/)', text), f'未列入清单的本机路径：{name}')
        write_new(project / name, text)
    for name, source in assets.items():
        if name == 'data/park-world.json':
            original = json.loads(source)
            source = json.dumps({'scenes': {'qianxia-park': original['scenes']['qianxia-park']}},
                                ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        write_new(project / DATA_PREFIX / name, source)
    # The preset lives in the temporary source project only. No path, template,
    # credential, or export metadata is copied to resources/world.
    write_new(project / 'export_presets.cfg', '''[preset.0]
name="CoNest World Windows x64"
platform="Windows Desktop"
runnable=true
dedicated_server=false
custom_features=""
export_filter="all_resources"
include_filter="assets/cabin/data/*.json"
exclude_filter=""
script_export_mode=2

[preset.0.options]
custom_template/debug=""
custom_template/release=''' + json.dumps(template.as_posix(), ensure_ascii=False) + '''
binary_format/embed_pck=false
binary_format/architecture="x86_64"
binary_format/console_wrapper=0
texture_format/s3tc_bptc=true
texture_format/etc2_astc=false
application/modify_resources=false
application/export_angle=0
application/export_d3d12=0
codesign/enable=false
''')
    return source_records


def godot_env(profile):
    profile.mkdir()
    values = dict.fromkeys(('APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'TEMP', 'TMP',
                            'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME'), str(profile))
    system = os.environ['SystemRoot']
    values.update(SystemRoot=system, WINDIR=system,
                  PATH=os.pathsep.join((str(Path(system) / 'System32'), system)),
                  HOMEDRIVE=profile.drive, HOMEPATH=str(profile)[len(profile.drive):])
    return values


def run(exe, arguments, cwd, env, log=None, timeout=60):
    completed = subprocess.run([str(exe), *arguments], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                               capture_output=True, encoding='utf-8', errors='replace', timeout=timeout,
                               creationflags=subprocess.CREATE_NO_WINDOW)
    combined = '\n'.join((completed.stdout, completed.stderr,
                          log.read_text(encoding='utf-8', errors='replace') if log and log.is_file() else ''))
    if completed.returncode != 0 or re.search(r'(?m)^\s*(?:ERROR|SCRIPT ERROR|Parse Error)\b', combined):
        # Keep diagnostics for this invocation, not a previous run's editor log.
        raise StageError(f'Godot 返回 {completed.returncode}\n' + combined[-5500:])
    return combined


def read_pck_index(file):
    # Godot 4.7.2 writes format v4 with a relative file base and a directory offset.
    with ordinary(file).open('rb') as source:
        magic, format_, major, minor, patch, flags = struct.unpack('<4s5I', source.read(24))
        require((magic, format_, major, minor, patch, flags) == (b'GDPC', 4, 4, 7, 2, 2),
                f'PCK 格式、版本或标志不符：{magic!r}, format={format_}, engine={major}.{minor}.{patch}, flags={flags}.')
        file_base, index_at = struct.unpack('<QQ', source.read(16))
        whole = file.stat().st_size
        require(0 < file_base < index_at < whole, 'PCK 索引偏移不正确。')
        source.seek(index_at)
        count, = struct.unpack('<I', source.read(4))
        require(0 < count <= 200, 'PCK 文件数量超出预期。')
        records = {}
        for _ in range(count):
            length, = struct.unpack('<I', source.read(4))
            require(0 < length <= 512, 'PCK 路径长度超出预期。')
            filename = source.read(length).rstrip(b'\0').decode('utf-8').removeprefix('res://')
            offset, size, checksum, flags = struct.unpack('<QQ16sI', source.read(36))
            require(flags == 0 and file_base + offset + size <= index_at and filename not in records,
                    'PCK 文件项范围不正确或重复。')
            records[filename] = (file_base + offset, size, checksum)
        fingerprints = {}
        for name, (offset, size, checksum) in records.items():
            source.seek(offset)
            payload = source.read(size)
            require(len(payload) == size and md5(payload, usedforsecurity=False).digest() == checksum,
                    f'PCK 资源内容的摘要不匹配：{name}')
            fingerprints[name] = sha256(payload).hexdigest()
        return fingerprints


def check_index(file):
    fingerprints = read_pck_index(file)
    names = set(fingerprints)
    required = {DATA_PREFIX + name + ('.import' if name.endswith('.png') else '') for name in ASSET_BLOBS}
    required.update(('project.binary', 'scenes/home_visual.tscn.remap', 'scenes/park_visual.tscn.remap'))
    require(required <= names, 'PCK 缺少场景、纹理资源或动态 JSON：' + ', '.join(sorted(required - names)))
    for name in names - required:
        allowed = (name in {source + '.remap' for source in SOURCE_FILES if source.endswith('.gd')}
                   or name in {'scripts/'+Path(source).stem+'.gdc' for source in SOURCE_FILES if source.endswith('.gd')}
                   or re.fullmatch(r'\.godot/imported/[a-zA-Z0-9._-]+\.ctex', name)
                   or re.fullmatch(r'\.godot/exported/[0-9]+/export-[0-9a-f]{32}-(?:home_visual|park_visual)\.scn', name)
                   or name in {'.godot/global_script_class_cache.cfg', '.godot/uid_cache.bin', '.godot/extension_list.cfg'})
        require(allowed and Path(name).name not in DISALLOWED_DEPLOY_FILES, f'PCK 有未审阅的文件项：{name}')
    return dict(sorted(fingerprints.items()))


def defaults():
    local = Path(os.environ.get('LOCALAPPDATA', '.'))
    apps = local / 'Microsoft/WinGet/Packages/GodotEngine.GodotEngine_Microsoft.Winget.Source_8wekyb3d8bbwe'
    editor = apps / 'Godot_v4.7.2-stable_win64_console.exe'
    template = Path(os.environ.get('APPDATA', '.')) / 'Godot/export_templates' / GODOT / 'windows_release_x86_64.exe'
    return editor, template


def stage(target, editor, template, assets, notices):
    require(os.name == 'nt', '用 Windows x64 Godot 运行此暂存脚本。')
    ordinary(STAGING.parent, directory=True)
    STAGING.mkdir(exist_ok=True)
    ordinary(STAGING, directory=True)
    require(not os.path.lexists(target), '暂存结果已存在，请使用新名称。')
    with tempfile.TemporaryDirectory(dir=STAGING, prefix='export-') as folder:
        scratch = Path(folder)
        project, result = scratch / 'project', scratch / 'result'
        world = result / 'resources/world'
        world.mkdir(parents=True)
        env = godot_env(scratch / 'artifact-user')
        version = run(editor, ['--version'], scratch, env).strip()
        require(re.fullmatch(r'4\.7\.2\.stable\.official\.[0-9a-f]+', version), 'Godot 编辑器版本未匹配已审阅模板。')
        source_records = copy_project(project, assets, template)
        prefix = ['--headless', '--path', str(project)]
        run(editor, [*prefix, '--editor', '--import'], scratch, env, timeout=110)
        exe = world / (NAME + '.exe')
        pack = world / (NAME + '.pck')
        run(editor, [*prefix, '--export-release', 'CoNest World Windows x64', str(exe)], scratch, env, timeout=110)
        windows_x64(exe)
        contents = check_index(pack)
        require({item.name for item in world.iterdir()} == {exe.name, pack.name}, '有额外导出组件，需先核对发布白名单。')
        # Start the real export from a different directory. Official release
        # templates omit --scene and --path overrides. For a second headless
        # smoke test, change only the default scene in a temporary variant.
        def smoke_exe(target, scene):
            log = scratch / f'{scene}.log'
            run(target, ['--headless', '--quit-after', '20', '--log-file', str(log)],
                scratch, env, log=log, timeout=25)

        smoke_exe(exe, 'home_visual')
        park = scratch / 'park-validation' / exe.name
        park.parent.mkdir()
        project_settings = project / 'project.godot'
        settings = project_settings.read_text(encoding='utf-8')
        project_settings.write_text(replace_once(settings, 'run/main_scene="res://scenes/home_visual.tscn"',
                                                  'run/main_scene="res://scenes/park_visual.tscn"'), encoding='utf-8')
        run(editor, [*prefix, '--export-release', 'CoNest World Windows x64', str(park)], scratch, env, timeout=110)
        variant = check_index(park.with_suffix('.pck'))
        require(variant.keys() == contents.keys() and
                {name for name in contents if contents[name] != variant[name]} == {'project.binary'},
                '公园测试导出只能改变默认场景；运行时资源与生产候选须完全一致。')
        smoke_exe(park, 'park_visual')
        for name, payload in notices.items():
            write_new(world / name, payload)
        write_new(world / 'ASSET-ATTRIBUTION.txt', attribution())
        artifact = {item.name: {'bytes': item.stat().st_size, 'sha256': digest(item)} for item in sorted(world.iterdir())}
        report = {'ok': True, 'stageOnly': True, 'target': 'windows-x64', 'engine': version, 'templateSha256': TEMPLATE_SHA,
                  'standaloneExeSmoke': {'home_visual': 'staged release', 'park_visual': 'validation EXE; only project.binary differs'},
                  'runtimeUserDirectoryName': USER_CACHE,
                  'assets': {name: {'upstream': upstream_path(name), 'gitBlob': blob} for name, blob in sorted(ASSET_BLOBS.items())},
                  'cabinRevision': CABIN_REVISION, 'sourceSha256': source_records,
                  'noticeSources': {name: url for name, (url, _hash) in NOTICES.items()},
                  'packFormatSource': GODOT_URL + 'core/io/file_access_pack.cpp',
                  'packMembers': contents, 'artifact': artifact}
        write_new(result / 'stage.json', json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        require(not os.path.lexists(target), '暂存结果已存在，请使用新名称。')
        result.rename(target)
    print(f'Win64 小屋独立暂存：{target.relative_to(ROOT).as_posix()}')


def main():
    editor, template = defaults()
    parser = argparse.ArgumentParser(description='验证并暂存共栖小屋世界；不写发布目录。')
    operations = parser.add_mutually_exclusive_group(required=True)
    operations.add_argument('--check-inputs', action='store_true')
    operations.add_argument('--stage', action='store_true')
    parser.add_argument('--editor', type=Path, default=editor)
    parser.add_argument('--template', type=Path, default=template)
    parser.add_argument('--notices', type=Path, default=STAGING / 'upstream-notices')
    parser.add_argument('--name', default='windows-x64')
    args = parser.parse_args()
    require(re.fullmatch(r'(?!upstream-notices$)[a-z][a-z0-9-]{2,39}', args.name), '暂存名称无效。')
    editor, template = ordinary(args.editor), ordinary(args.template)
    windows_x64(editor)
    windows_x64(template)
    require(digest(template) == TEMPLATE_SHA and (template.parent / 'version.txt').read_text().strip() == GODOT,
            'Windows x64 release 模板不匹配。')
    assets, notices = pin_assets(), pin_notices(ordinary(args.notices, directory=True))
    if args.stage:
        stage(STAGING / args.name, editor, template, assets, notices)
    else:
        print(f'Godot {GODOT} Win64、{len(assets)} 个实际使用的素材和 {len(notices)} 份官方许可已核对。')


if __name__ == '__main__':
    try:
        main()
    except (OSError, StageError, UnicodeError, struct.error, subprocess.TimeoutExpired, ValueError) as error:
        print('小屋暂存停止：' + str(error), file=sys.stderr)
        sys.exit(1)
