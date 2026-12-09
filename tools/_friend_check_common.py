"""Shared verification runner for Windows UIAutomation friend/standalone release checks."""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import stat
import struct
import subprocess
import tempfile
import threading
import zipfile
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = '文件清单.json'
MODEL = 'friend-loopback-fixture'
LOCAL_MODEL = 'conest-local-demo'
LOCAL_LETTER = '朋友版验收：桌上放着一盏测试纸灯。'
HTTP_LETTER = '朋友版验收：现在请用回环模型回一声纸灯。'
HTTP_REPLY = '本机 HTTP 夹具收到：纸灯还在桌上。'
LOCAL_PREFIX = '（本机示例）'


@dataclass(frozen=True)
class FriendCheckConfig:
    artifact: str
    archive: Path
    output: Path
    driver: Path
    package_root: str
    exe_name: str
    db_relative: Path
    standalone: bool = False


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha256_file(stream):
    result = sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b''):
        result.update(block)
    return result.hexdigest()


def digest(path):
    with path.open('rb') as stream:
        return sha256_file(stream)


def ordinary_path(path, *, expected_drive=None):
    drive = (expected_drive or ROOT.drive).upper()
    require(path.is_absolute() and path.drive.upper() == drive, '验收仅使用仓库所在盘的隔离目录。')
    for part in (path, *path.parents):
        try:
            attributes = part.lstat().st_file_attributes
        except FileNotFoundError:
            continue
        require(not attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT, '路径包含重解析点，未访问目标。')


def member_path(value):
    require(isinstance(value, str) and 1 <= len(value) <= 200, '压缩包成员文件名无效。')
    parts = value.split('/')
    for part in parts:
        require(
            part and part not in ('.', '..') and not part.endswith((' ', '.'))
            and not re.search(r'[<>:"\\|?*\x00-\x1f]', part)
            and not re.fullmatch(r'CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]', part.split('.')[0], re.I),
            '压缩包成员不是普通相对文件名。',
        )
    return parts


def extract_verified(archive, destination, *, package_root, exe_name):
    with zipfile.ZipFile(archive) as source:
        items = source.infolist()
        require(20 <= len(items) <= 2500 and sum(x.file_size for x in items) <= 1024**3, '成品 ZIP 数量或解包大小异常。')
        names = {}
        folded = set()
        for item in items:
            parts = member_path(item.orig_filename)
            require(
                len(parts) >= 2 and parts[0] == package_root and not item.is_dir()
                and item.orig_filename == item.filename and item.flag_bits == 0x800
                and stat.S_IFMT(item.external_attr >> 16) in (0, stat.S_IFREG),
                '成品成员不在唯一包根下，或 ZIP 属性不符。',
            )
            rel = '/'.join(parts[1:])
            require(rel.casefold() not in folded, '压缩包内发现重名文件。')
            folded.add(rel.casefold())
            names[rel] = item
        meta = names.get(MANIFEST)
        require(meta is not None and 0 < meta.file_size <= 2 * 1024 * 1024, '未找到符合大小限制的成品文件清单。')
        manifest_bytes = source.read(meta)
        manifest = json.loads(manifest_bytes)
        require(manifest.get('version') == '0.27.0' and manifest.get('entry') == exe_name, '成品版本或入口与朋友测试批次不符。')
        file_rows = manifest.get('files')
        require(isinstance(file_rows, list), '成品清单缺少文件数组。')
        records = {}
        for row in file_rows:
            name, length, checksum = row['path'], row['size'], row['sha256']
            member_path(name)
            require(
                name not in records and type(length) is int and length >= 0
                and isinstance(checksum, str) and re.fullmatch(r'[0-9a-fA-F]{64}', checksum),
                '成品清单的文件身份或指纹格式不符。',
            )
            records[name] = (length, checksum.lower())
        require(set(records) == (set(names) - {MANIFEST}) and exe_name in records, 'ZIP 的实有成员与成品清单不一一对应。')
        for rel, item in names.items():
            dest = destination.joinpath(*rel.split('/'))
            dest.parent.mkdir(parents=True, exist_ok=True)
            with source.open(item) as stream, dest.open('xb') as output:
                shutil.copyfileobj(stream, output, 1024 * 1024)
            if rel != MANIFEST:
                require((dest.stat().st_size, digest(dest)) == records[rel], '解包文件与成品清单指纹不一致。')
        records[MANIFEST] = (len(manifest_bytes), sha256(manifest_bytes).hexdigest())
    with (destination / exe_name).open('rb') as stream:
        require(stream.read(2) == b'MZ', '成品入口不是 Windows 程序。')
        stream.seek(0x3C)
        offset, = struct.unpack('<I', stream.read(4))
        require(64 <= offset <= 1024 * 1024, '成品入口 PE 头位置无效。')
        stream.seek(offset)
        require(stream.read(6) == b'PE\0\0\x64\x86', '成品入口不是 Windows x64。')
    return records


class LoopbackProvider(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(6)

    def log_message(self, *_args):
        pass

    def matched_route(self, expected):
        return (
            self.client_address[0] == '127.0.0.1'
            and self.path == expected
            and self.headers.get('Host') == f'127.0.0.1:{self.server.server_port}'
            and self.headers.get('Authorization') is None
        )

    def send_json(self, status, obj):
        payload = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(payload)))
        self.send_header('Connection', 'close')
        self.end_headers()
        try:
            self.wfile.write(payload)
        except OSError:
            # A window switching pages may cancel model-list lookup while it is rendering.
            if self.command == 'POST':
                self.server.observed.append({'kind': 'delivery', 'ok': False})

    def do_GET(self):
        ok = self.matched_route('/v1/models')
        self.server.observed.append({'kind': 'list', 'ok': ok})
        self.send_json(
            200 if ok else 404,
            {'object': 'list', 'data': [{'id': MODEL, 'object': 'model'}]} if ok else {'error': {'message': 'fixture route mismatch'}},
        )

    def do_POST(self):
        checks = {'loopbackRouteAndNoAuth': self.matched_route('/v1/chat/completions')}
        try:
            size = int(self.headers.get('Content-Length', '0'))
            require(0 < size <= 200_000, 'fixture body size')
            body = json.loads(self.rfile.read(size))
            messages = body['messages']
            checks.update(
                expectedModel=body['model'] == MODEL,
                ordinaryCompletion=body.get('stream', False) is False,
                sameRole=messages[0].get('role') == 'system' and '你是大肥鱼' in messages[0].get('content', ''),
                expectedInput=messages[-1] == {'role': 'user', 'content': HTTP_LETTER},
                previousLocalUserInContext=any(row == {'role': 'user', 'content': LOCAL_LETTER} for row in messages[:-1]),
            )
        except (KeyError, IndexError, AttributeError, TypeError, ValueError, OSError, RuntimeError):
            checks['validBody'] = False
        ok = len(checks) >= 6 and all(checks.values())
        self.server.observed.append({'kind': 'chat', 'ok': ok, 'checks': checks})
        self.send_json(
            200 if ok else 400,
            {
                'model': MODEL,
                'choices': [{'message': {'role': 'assistant', 'content': HTTP_REPLY}}],
                'usage': {'prompt_tokens': 24, 'completion_tokens': 12, 'total_tokens': 36},
            }
            if ok
            else {'error': {'message': 'fixture expectation did not match'}},
        )

    def do_HEAD(self):
        self.server.observed.append({'kind': 'unexpected', 'ok': False})
        self.send_response(405)
        self.end_headers()


def audit_db(sandbox, base, *, db_relative, standalone=False):
    file = sandbox / db_relative
    ordinary_path(file)
    require(
        file.is_file() and file.stat().st_nlink == 1 and list(sandbox.rglob('life.sqlite')) == [file],
        '仅应在本轮受控 LOCALAPPDATA 的朋友版资料根落盘。',
    )
    require(not (sandbox / 'APPDATA' / 'CohabitStudio').exists(), '测试应与旧日用资料目录分离。')
    with closing(sqlite3.connect(file.as_uri() + '?mode=ro', uri=True)) as db:
        db.row_factory = sqlite3.Row

        def scalar(q):
            return db.execute(q).fetchone()[0]

        require(
            scalar('PRAGMA user_version') == 12
            and scalar('PRAGMA integrity_check') == 'ok'
            and not db.execute('PRAGMA foreign_key_check').fetchone(),
            '隔离资料库没有通过版本或完整性核对。',
        )
        require(
            scalar('SELECT count(*) FROM roles') == 3
            and scalar('SELECT count(*) FROM accounts') == 0
            and scalar("SELECT count(*) FROM settings WHERE key LIKE 'secret:%'") == 0,
            '新建朋友资料的三位伙伴、账户或无密钥状态异常。',
        )
        original = db.execute(
            '''SELECT r.id AS role_id,r.name,c.id AS conversation_id,c.scene_id,c.audience_verified,c.route_json
               FROM family_home h JOIN roles r ON r.id=h.fish
               JOIN conversations c ON c.role_id=r.id AND c.room='desktop' AND c.channel='desktop'
               WHERE h.id=1'''
        ).fetchone()
        require(
            original
            and original['name'] == '大肥鱼'
            and original['audience_verified'] == 1
            and json.loads(original['route_json']) == {'kind': 'desktop', 'room': 'desktop', 'owner': 'human:local-owner'},
            '两次模式下应使用朋友版家庭绑定的原桌面私聊。',
        )
        role, conversation, scene = (original[key] for key in ('role_id', 'conversation_id', 'scene_id'))
        messages = db.execute('SELECT id,role_id,room,speaker,content FROM messages ORDER BY created,rowid').fetchall()
        turns = 1 if standalone else 2
        require(
            len(messages) == 2 * turns
            and all((m['role_id'], m['room']) == (role, 'desktop') for m in messages)
            and [m['speaker'] for m in messages] == ['user', 'assistant'] * turns
            and messages[0]['content'] == LOCAL_LETTER
            and messages[1]['content'].startswith(LOCAL_PREFIX)
            and (standalone or (messages[2]['content'], messages[3]['content']) == (HTTP_LETTER, HTTP_REPLY)),
            '验收对话没有在同一角色的原私聊中逐轮保存。',
        )
        memory = db.execute(
            '''SELECT m.content,m.source_id,m.status,v.source_ids_json,v.number,s.id AS source_key,
               s.version,s.body_hash,s.conversation_id
               FROM memories m JOIN memory_heads h ON h.memory_id=m.id
               JOIN memory_versions v ON v.id=h.version_id
               JOIN content_sources s ON s.ref_id=m.source_id AND s.role_id=m.role_id AND s.kind='message'
               WHERE m.role_id=? AND m.room='desktop' ''',
            (role,),
        ).fetchall()
        require(
            len(memory) == 1
            and memory[0]['content'] == LOCAL_LETTER
            and memory[0]['status'] == 'active'
            and memory[0]['source_id'] == messages[0]['id']
            and memory[0]['conversation_id'] == conversation
            and memory[0]['number'] == 1
            and json.loads(memory[0]['source_ids_json'])
            == [{'id': memory[0]['source_key'], 'version': memory[0]['version'], 'hash': memory[0]['body_hash']}],
            '保存的记忆必须指向同一次原私聊来信及其当前来源版本。',
        )
        attempts = db.execute(
            '''SELECT r.id AS request_id,r.role_id,r.room,r.requested_model,r.endpoint,r.status,r.credential_ref,
               u.input,u.output,a.state AS attempt_state,t.id AS task_id,t.conversation_id,t.scene_id,t.input_id,
               t.context_id,t.state AS task_state,t.model_state,s.context_id AS request_context
               FROM model_requests r JOIN usage u ON u.id=r.usage_id
               JOIN task_attempts a ON a.request_id=r.id JOIN runtime_tasks t ON t.id=a.task_id
               JOIN request_contexts s ON s.request_id=r.id ORDER BY r.created,r.rowid'''
        ).fetchall()
        require(
            len(attempts) == scalar('SELECT count(*) FROM model_requests') == scalar('SELECT count(*) FROM runtime_tasks') == turns,
            '保存的回执或任务数与手动发送不符。',
        )
        expected = [(LOCAL_MODEL, None, 0, 0)]
        if not standalone:
            expected.append((MODEL, base + '/chat/completions', 24, 12))
        for i, attempt in enumerate(attempts):
            model, endpoint, input_tokens, output_tokens = expected[i]
            require(
                (attempt['role_id'], attempt['room'], attempt['conversation_id'], attempt['scene_id'])
                == (role, 'desktop', conversation, scene)
                and (attempt['status'], attempt['attempt_state'], attempt['task_state'], attempt['model_state'])
                == ('completed', 'succeeded', 'completed', 'completed')
                and attempt['requested_model'] == model
                and (endpoint is None or endpoint == attempt['endpoint'])
                and attempt['credential_ref'] is None
                and (attempt['input'], attempt['output']) == (input_tokens, output_tokens)
                and attempt['input_id'] == messages[2 * i]['id']
                and attempt['context_id'] == attempt['request_context'],
                '桌面来信、模型用量、任务及原会话的回执关联不一致。',
            )
            derivation = db.execute(
                '''SELECT m.task_id,m.phase,s.conversation_id,d.context_id FROM task_messages m
                   JOIN content_sources s ON s.ref_id=m.message_id AND s.kind='message'
                   JOIN message_derivations d ON d.message_id=m.message_id WHERE m.message_id=?''',
                (messages[2 * i + 1]['id'],),
            ).fetchone()
            require(
                derivation and tuple(derivation) == (attempt['task_id'], 'output', conversation, attempt['context_id']),
                '回复与提交的同一任务、来源和模型上下文没有原子关联。',
            )
        head = db.execute(
            '''SELECT c.settings_json,c.credential_ref FROM role_model_heads h
               JOIN model_configs c ON c.role_id=h.role_id AND c.id=h.config_id WHERE h.role_id=?''',
            (role,),
        ).fetchone()
        settings = json.loads(head['settings_json']) if head else {}
        expected_config = ('http://127.0.0.1:9/v1', LOCAL_MODEL, 'none') if standalone else (base, MODEL, 'none')
        require(
            head
            and head['credential_ref'] is None
            and (settings.get('baseUrl'), settings.get('model'), settings.get('authMode')) == expected_config,
            '重开后没有保留已保存模型配置。',
        )
        return {
            'profileRelative': db_relative.as_posix(),
            'schemaVersion': 12,
            'role': '大肥鱼',
            'roleId': role,
            'originalConversationId': conversation,
            'persistedMessages': len(messages),
            'persistedCompletedTurns': turns,
            'localSampleTokens': 0,
            'loopbackInputTokens': 0 if standalone else 24,
            'loopbackOutputTokens': 0 if standalone else 12,
            'savedMemorySourceMatchesOriginalLetter': True,
            'credentialsOrAccountsCreated': False,
            'sameRoleConversationAndSourceReceipts': True,
            'useOfDailyProfile': False,
        }


def write_report(path, data):
    text = json.dumps(data, ensure_ascii=False, indent=2) + '\n'
    with path.open('x', encoding='utf-8') as target:
        target.write(text)


def _run_uia_session(config: FriendCheckConfig, work: Path, package: Path, sandbox: Path, ui_file: Path, server_records: list):
    windows = Path(os.environ['SystemRoot'])
    system32 = windows / 'System32'
    ps = system32 / 'WindowsPowerShell' / 'v1.0' / 'powershell.exe'
    env = {
        'SystemRoot': str(windows),
        'WINDIR': str(windows),
        'ComSpec': str(system32 / 'cmd.exe'),
        'PATH': os.pathsep.join((str(system32), str(windows))),
        'HOMEDRIVE': work.drive,
        'HOMEPATH': str(work)[2:],
        **dict.fromkeys(('APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'TEMP', 'TMP'), str(work)),
    }
    with ThreadingHTTPServer(('127.0.0.1', 0), LoopbackProvider) as server:
        server.observed = server_records
        worker = threading.Thread(target=server.serve_forever, name='friend-loopback', daemon=True)
        worker.start()
        try:
            base = f'http://127.0.0.1:{server.server_port}/v1'
            run_ui = subprocess.run(
                [
                    str(ps),
                    '-NoLogo',
                    '-NoProfile',
                    '-NonInteractive',
                    '-Mta',
                    '-ExecutionPolicy',
                    'RemoteSigned',
                    '-File',
                    str(config.driver),
                    '-Exe',
                    str(package / config.exe_name),
                    '-Sandbox',
                    str(sandbox),
                    '-Report',
                    str(ui_file),
                    '-BaseUrl',
                    base,
                    *(['-Standalone'] if config.standalone else []),
                ],
                cwd=work,
                env=env,
                timeout=175,
                check=False,
            )
            return base, run_ui.returncode
        finally:
            server.shutdown()
            worker.join(timeout=5)


def run_friend_check(config: FriendCheckConfig) -> int:
    require(os.name == 'nt', '本工具只用于 Windows 成品验收。')
    ordinary_path(ROOT)
    ordinary_path(config.output)
    config.output.mkdir(parents=True, exist_ok=True)
    run_id = datetime.now().strftime('%Y%m%d-%H%M%S') + '-' + uuid4().hex[:8]
    report_file = config.output / f'release-check-{run_id}.json'
    ui_file = config.output / f'ui-{run_id}.json'
    report = {
        'ok': False,
        'checkedAt': datetime.now(timezone.utc).isoformat(),
        'artifact': config.artifact,
        'uiReport': ui_file.name,
        'phase': 'package',
        'failure': None,
    }
    server_records = []
    result = 1
    try:
        ordinary_path(config.archive)
        sidecar = config.archive.with_name(config.artifact + '.sha256')
        ordinary_path(sidecar)
        require(config.archive.is_file() and sidecar.is_file() and config.driver.is_file(), '朋友版 ZIP、SHA-256 或 UIAutomation 驱动尚未就绪。')
        checksum = digest(config.archive)
        require(sidecar.read_text(encoding='utf-8-sig').strip() == f'{checksum} *{config.artifact}', 'ZIP 与本批次 SHA-256 侧车不一致。')
        report.update(sha256=checksum, bytes=config.archive.stat().st_size)
        with tempfile.TemporaryDirectory(prefix='friend-ui-', dir=config.output) as run:
            work = Path(run)
            package = work / 'fresh' / config.package_root
            records = extract_verified(config.archive, package, package_root=config.package_root, exe_name=config.exe_name)
            report.update(files=len(records), freshZipExtraction=True, architecture='windows-x64')
            sandbox = work / 'private'
            sandbox.mkdir()
            report['phase'] = 'windows-uia'
            base, uia_code = _run_uia_session(config, work, package, sandbox, ui_file, server_records)
            report['uiaExitCode'] = uia_code
            require(ui_file.is_file(), 'Windows UIAutomation 未写出报告。')
            ui = json.loads(ui_file.read_text(encoding='utf-8-sig'))
            require(isinstance(ui, dict), 'Windows UIAutomation 报告不是 JSON 对象。')
            report['windows'] = ui
            if uia_code == 2:
                result = 2
            failure = ui.get('failure') or {}
            require(
                uia_code == 0 and ui.get('ok') is True,
                'Windows UIAutomation 未通过：' + str(failure.get('detail') or failure.get('code') or uia_code),
            )
            required_steps = {'home-to-private', 'local-chat', 'save-memory', 'desktop-partner', 'reopen-readback', 'reopen-memory-source'}
            required_steps.update({'local-settings'} if config.standalone else {'loopback-config', 'loopback-chat'})
            require(
                required_steps <= {step['id'] for step in ui['steps'] if step['status'] == 'passed'}
                and ui['launchArguments'] == []
                and len(ui['processes']) == 2
                and all(x['gracefulExit'] and x['jobEmpty'] and x['exitCode'] == 0 for x in ui['processes'])
                and ui['exe']['sha256'].lower() == records[config.exe_name][1],
                'UIA 报告未证明成品的两次正常启动、切换及退出。',
            )
            report['phase'] = 'loopback'
            if config.standalone:
                require(not server_records, '本机示例模式不应访问测试模型服务。')
            else:
                require(
                    len([x for x in server_records if x['kind'] == 'chat']) == 1 and all(x['ok'] for x in server_records),
                    '必须恰好一次真实 POST 到本机夹具，且模型、原角色、上一轮聊天和请求体均匹配。',
                )
            report['phase'] = 'isolated-sqlite'
            report['sqlite'] = audit_db(sandbox, base, db_relative=config.db_relative, standalone=config.standalone)
            report['phase'] = 'package-after-run'
            actual = {p.relative_to(package).as_posix() for p in package.rglob('*') if p.is_file()}
            require(actual == set(records), '运行后有额外文件进入发布目录。')
            require(
                all((package / name).stat().st_size == size and digest(package / name) == checksum_ for name, (size, checksum_) in records.items()),
                '重新解包的成品运行后文件指纹变化。',
            )
            require(digest(config.archive) == checksum, '本轮运行期间发布 ZIP 发生变化。')
        report.update(ok=True, phase='completed', packageUnchangedByRun=True, localWindowsOnly=True)
        result = 0
    except Exception as error:
        report['failure'] = {'type': type(error).__name__, 'detail': str(error)}
    finally:
        report['loopback'] = {
            'boundTo': '127.0.0.1',
            'chatRequests': sum(x['kind'] == 'chat' for x in server_records),
            'modelListRequests': sum(x['kind'] == 'list' for x in server_records),
            'observed': server_records,
        }
        report['finishedAt'] = datetime.now(timezone.utc).isoformat()
        write_report(report_file, report)
    print(
        json.dumps(
            {'ok': report['ok'], 'phase': report['phase'], 'report': str(report_file), 'ui': str(ui_file), 'failure': report['failure']},
            ensure_ascii=True,
        ),
        flush=True,
    )
    return result
