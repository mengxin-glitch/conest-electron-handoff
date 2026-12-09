"""Run two source Electron processes with isolated storage, model and away-clock fixtures."""
from __future__ import annotations

import base64
import json
import os
import secrets
import sqlite3
import subprocess
import threading
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROFILE_BASE = ROOT / 'profiles' / 'verify-review'
OUTPUT = ROOT / 'preview' / 'review-away' / 'source-window.json'
CAPTURE = OUTPUT.with_name('离家回顾.png')
EXE = ROOT / 'runtime' / 'CohabitStudio.exe'
ENTRY = ROOT / 'tools' / 'run-host-verify.mjs'
MODEL = 'review-loopback-fixture'
API_PATH = '/v1/chat/completions'
REPRODUCE = 'py -3 -B -I tools/check-review-window.py'
AWAY_KEY = 'home.away.v1'
AWAY_START = datetime.fromisoformat('2026-11-24T08:29:45+08:00')
AWAY_TICK = datetime.fromisoformat('2026-11-24T08:30:15+08:00')
AWAY_REOPEN = datetime.fromisoformat('2026-11-27T08:31:15+08:00')

MESSAGES = {
    'ordinary': '纸灯只在周六亮。\n蓝色纸船停在窗台上。',
    'recall': '请核对纸灯和蓝色纸船的约定。',
    'separate': '这段新会话从一张白纸开始。',
    'withdrawn': '请再次核对纸灯和蓝色纸船的约定。',
    'draft1': '开启合成短故事：请保存《潮汐灯塔》的第一稿。',
    'draft2': '重开后继续《潮汐灯塔》，请保存第二稿。',
    'stop': '让合成服务挂起这一轮，等我在运行页暂停。',
    'blocked': '在暂停时，这句话不应发到测试服务。',
    'room': '客厅测试，请大肥鱼说一句就停。',
}
TEXT = {
    'ordinary': '【合成回复】我看到窗台上的蓝纸船了。',
    'recall': '【合成回复】这次只核对原私聊里保留的约定。',
    'separate': '【合成回复】新会话从这里开始。',
    'withdrawn': '【合成回复】我只根据本轮提供的范围回应。',
    'stop': '【合成延迟回复】这一句不得被保存。',
    'room': '【合成客厅回复】我把纸灯留在客厅。',
    'revised': '纸灯和蓝色纸船改为周日核对，记忆标记 REVIEW-SUNDAY-29。',
    'title': '潮汐灯塔',
    'draft1': '【合成第一稿】雾退到礁石背后，蓝纸灯忽然在塔顶亮了一下。',
    'draft2': '【合成第二稿】她沿着塔顶的一闪蓝光，把失散的纸船引回了港口。',
    'conversation': '合成隔离私聊',
}
EXPECTED_FIRST = ['ordinary', 'recall', 'separate', 'withdrawn', 'room', 'draft1', 'stop']
EXPECTED_SECOND = ['draft2']


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def write_json(file, data):
    file.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def read_json(file):
    return json.loads(file.read_text(encoding='utf-8'))


def ordinary_or_new(path):
    # Verify existing parents first so this command never creates a fixture through a junction.
    if path.exists() or path.is_symlink():
        require(path.is_dir() and path.resolve(strict=True) == path, f'目录必须位于本工作区：{path}')
    else:
        path.mkdir()
    return path


class Fixture(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, bearer, root):
        super().__init__(('127.0.0.1', 0), Handler)
        self.bearer = bearer
        self.root = root
        self.requests = []
        self.unexpected = []
        self.guard = threading.Lock()
        self.stop_release = threading.Event()
        self.stop_finished = threading.Event()


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def setup(self):
        self.request.settimeout(5)
        super().setup()

    def log_message(self, *_args):
        # Never copy request URLs, headers, or user messages to a log.
        pass

    def reply(self, status, body):
        data = json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True
        self.wfile.write(data)

    def reject(self, status, reason):
        with self.server.guard:
            self.server.unexpected.append(reason)
        self.reply(status, {'error': {'message': reason}})

    def do_GET(self):
        self.reject(405, 'unexpected-get')

    def do_CONNECT(self):
        self.reject(405, 'unexpected-proxy-connect')

    def do_POST(self):
        if self.path != API_PATH or self.client_address[0] != '127.0.0.1':
            return self.reject(404, 'unexpected-route')
        if self.headers.get('Authorization') != 'Bearer ' + self.server.bearer:
            return self.reject(401, 'synthetic-credential-mismatch')
        try:
            length = int(self.headers['Content-Length'])
            if not (1 <= length <= 150_000):
                return self.reject(413, 'unexpected-body-size')
            data = json.loads(self.rfile.read(length))
            messages = data['messages']
            valid = (data['model'] == MODEL and data['stream'] is False and
                     isinstance(data['max_tokens'], int) and len(messages) >= 2 and
                     isinstance(messages, list) and messages[-1]['role'] == 'user' and
                     messages[0]['role'] == 'system' and
                     all(isinstance(message['content'], str) for message in messages))
            if not valid:
                return self.reject(400, 'unexpected-openai-schema')
            mode = next((name for name, value in MESSAGES.items() if value == messages[-1]['content']), None)
            if mode is None or mode == 'blocked':
                return self.reject(400, 'unknown-or-paused-fixture-turn')
        except (KeyError, TypeError, IndexError, ValueError):
            return self.reject(400, 'invalid-json')

        entry = {'case': mode, 'messages': messages, 'result': 'delivering'}
        with self.server.guard:
            self.server.requests.append(entry)
        if mode == 'stop':
            # Signal only after the actual socket request arrives. The driver lets it return after the stop.
            (self.server.root / 'stop-arrived').touch(exist_ok=False)
            if not self.server.stop_release.wait(16):
                with self.server.guard:
                    self.server.unexpected.append('pause-did-not-release-fixture')
        answer = TEXT[mode]
        if mode in ('draft1', 'draft2'):
            answer = json.dumps({
                'format': 'conest-story-v1', 'reply': '【合成共创回应】按灯塔的计划继续。',
                'decision': 'continue', 'reason': '用同一个灯塔意象接续两稿。',
                'plan': {'title': TEXT['title'], 'steps': ['在雾里点灯', '把纸船引回港口']}
                if mode == 'draft1' else None,
                'draft': answer, 'remember': False,
            }, ensure_ascii=False)
        elif mode == 'room':
            answer = json.dumps({'say': answer, 'next': None}, ensure_ascii=False)
        try:
            self.reply(200, {'id': 'local-' + mode, 'object': 'chat.completion', 'model': MODEL,
                             'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': answer},
                                          'finish_reason': 'stop'}],
                             'usage': {'prompt_tokens': 13, 'completion_tokens': 11, 'total_tokens': 24}})
            result = 'response-sent'
        except (ConnectionResetError, BrokenPipeError, ConnectionAbortedError):
            result = 'socket-closed'
        with self.server.guard:
            entry['result'] = result
        if mode == 'stop':
            self.server.stop_finished.set()


def child_environment(profile, bearer):
    excluded = {'NODE_OPTIONS', 'NODE_PATH', 'NODE_USE_ENV_PROXY', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_LOG_FILE',
                'COHABIT_DATA_DIR', 'COHABIT_PROFILE', 'CONEST_REVIEW_VERIFY', 'CONEST_REVIEW_FIXTURE_PHASE',
                'CONEST_REVIEW_FIXTURE_BEARER', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'}
    env = {key: value for key, value in os.environ.items() if key.upper() not in excluded}
    env.update({'LOCALAPPDATA': str(profile), 'APPDATA': str(profile / 'roaming'),
                'TEMP': str(profile / 'temp'), 'TMP': str(profile / 'temp'), 'TMPDIR': str(profile / 'temp'),
                'CONEST_REVIEW_VERIFY': '1', 'CONEST_REVIEW_FIXTURE_BEARER': bearer})
    return env


def run_window(profile, phase, env, server):
    marker = profile / f'{phase}.json'
    log = profile / f'{phase}.log'
    with log.open('xb') as stream:
        result = subprocess.run([str(EXE), str(ENTRY), '--no-proxy-server'], cwd=ROOT,
                                env={**env, 'CONEST_REVIEW_FIXTURE_PHASE': phase},
                                stdin=subprocess.DEVNULL, stdout=stream, stderr=stream, timeout=85)
    if phase == 'first' and (profile / 'stop-arrived').exists():
        require(server.stop_finished.wait(3), '没有收到挂起请求的结束记录。')
    if marker.is_file():
        data = read_json(marker)
    else:
        data = {'ok': False, 'phase': phase, 'error': '源码主窗口未进入验证驱动。'}
    return {**data, 'exitCode': result.returncode, 'log': log.relative_to(ROOT).as_posix(),
            'phaseReport': marker.relative_to(ROOT).as_posix() if marker.is_file() else None}


def expect_phase(result):
    require(result['exitCode'] == 0 and result['ok'],
            f"{result['phase']} 未通过（{result.get('lastCheck', '启动')}），查看 {result['log']}")


def prove_protocol(server):
    requests = server.requests
    actual = [item['case'] for item in requests]
    require(not server.unexpected, '合成服务收到了未预期或格式错误的请求。')
    require(actual == EXPECTED_FIRST + EXPECTED_SECOND, f'实际请求顺序或数量不同：{actual}')
    by_case = {item['case']: item['messages'] for item in requests}

    def prompt(name):
        return by_case[name][0]['content']

    def bodies(name):
        return '\n'.join(item['content'] for item in by_case[name])

    require(TEXT['revised'] in prompt('recall'), '修正后的记忆未进入原私聊的模型输入。')
    require(MESSAGES['ordinary'] not in bodies('separate') and TEXT['revised'] not in bodies('separate') and
            TEXT['ordinary'] not in bodies('separate'), '新私聊的模型输入混入旧私聊。')
    require(TEXT['revised'] not in bodies('withdrawn'), '撤回的内容仍在新模型输入中。')
    require(TEXT['revised'] not in bodies('room') and MESSAGES['ordinary'] not in bodies('room'),
            '原私聊内容混入了客厅请求。')
    require('conest-story-v1' in prompt('draft1') and 'conest-story-v1' in prompt('draft2'),
            '稿件未走正式共创协议。')
    require(TEXT['draft1'] in bodies('draft2') and TEXT['title'] in prompt('draft2'),
            '重开续写请求没有带入先前实际保存的稿件和计划。')
    return {'sessionRequests': dict(Counter(actual)), 'requestOrder': actual, 'fixtureChecks': {
        'exactOpenAIRequestAndSyntheticBearer': True, 'revisedMemoryScopedToOriginal': True,
        'newPrivateContextExcludesOriginal': True, 'withdrawnMemoryExcluded': True,
        'roomExcludesPrivateNotes': True, 'savedDraftInReopenContext': True,
        'pausedRequestOutcome': next(item['result'] for item in requests if item['case'] == 'stop'),
    }}


def inspect_generated_files(profile, bearer, expected_requests):
    live = profile / 'CoNestReview' / 'profile' / 'library' / 'life.sqlite'
    with closing(sqlite3.connect(live.as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
        rows = db.execute('SELECT requested_model,status FROM model_requests').fetchall()
        require(len(rows) == expected_requests and all(model == MODEL for model, _ in rows),
                'SQLite 模型调用与回环服务记录不一致。')
        require(db.execute('SELECT count(*) FROM accounts').fetchone()[0] == 0, '合成档存在额外账户。')
    raw = bearer.encode('ascii')
    variants = (raw, base64.b64encode(raw), bearer.encode('utf-16-le'))
    targets = [file for file in profile.rglob('*') if file.is_file() and
               (file.name in {'life.sqlite', 'life.sqlite-wal', 'life.sqlite-shm', 'Local State'} or
                file.suffix in {'.log', '.json'})]
    for file in targets:
        require(file.resolve(strict=True).is_relative_to(profile), '合成文件跳出了独立资料目录。')
        data = file.read_bytes()
        require(not any(value in data for value in variants), f'生成文件含有合成凭据明文：{file.name}')
    return {'modelRequestStatuses': dict(Counter(status for _, status in rows)),
            'plaintextCredentialAbsent': True, 'scannedFixtureFiles': len(targets)}


def main():
    require(os.name == 'nt' and ROOT.drive.upper() == 'E:', 'Windows 源码实窗测试使用 E 盘工作区。')
    for parent in (PROFILE_BASE.parent, PROFILE_BASE, OUTPUT.parent.parent, OUTPUT.parent):
        ordinary_or_new(parent)
    profile = PROFILE_BASE / ('test-' + secrets.token_hex(8))
    profile.mkdir()
    for child in ('roaming', 'temp', 'backups', 'restores'):
        (profile / child).mkdir()
    bearer = 'review-fixture-' + secrets.token_hex(20)
    env = child_environment(profile, bearer)
    result = {'ok': False, 'format': 1, 'runAt': datetime.now(timezone.utc).isoformat(),
              'mode': 'Electron source acceptance', 'reproduce': REPRODUCE,
              'profile': profile.relative_to(ROOT).as_posix(),
              'network': {'model': 'synthetic OpenAI-compatible loopback service',
                          'bind': '127.0.0.1', 'path': API_PATH,
                          'officialModelAccountsOrPublicEndpointsUsed': False},
              'limitations': ['分发包的黑盒验收独立进行。', '回环模型只验证协议和本机存储，回复为合成文本。'],
              'phases': []}
    with Fixture(bearer, profile) as server:
        fixture_data = {'baseUrl': f'http://127.0.0.1:{server.server_port}/v1', 'model': MODEL,
                        'messages': MESSAGES, 'text': TEXT}
        write_json(profile / 'fixture.json', fixture_data)
        thread = threading.Thread(target=server.serve_forever, name='loopback-model-fixture', daemon=True)
        thread.start()

        def release_on_marker():
            while not server.stop_release.wait(0.05):
                if (profile / 'stop-release').is_file():
                    server.stop_release.set()

        releaser = threading.Thread(target=release_on_marker, name='fixture-stop-release', daemon=True)
        releaser.start()
        try:
            first = run_window(profile, 'first', env, server)
            result['phases'].append(first)
            expect_phase(first)
            require([item['case'] for item in server.requests] == EXPECTED_FIRST, '首进程回环调用记录不匹配。')
            second = run_window(profile, 'reopen', env, server)
            result['phases'].append(second)
            expect_phase(second)
            result.update(prove_protocol(server))
            result['disk'] = inspect_generated_files(profile, bearer, len(server.requests))
            screenshot = profile / 'home-away-review.png'
            require(screenshot.is_file() and not screenshot.is_symlink() and screenshot.resolve(strict=True) == screenshot,
                    '合成回顾实窗未生成有效截图。')
            require(not CAPTURE.is_symlink() and (not CAPTURE.exists() or CAPTURE.resolve(strict=True) == CAPTURE),
                    '截图发布路径必须位于本工作区。')
            png = screenshot.read_bytes()
            require(png.startswith(b'\x89PNG\r\n\x1a\n') and len(png) > 4096, '合成回顾截图格式异常。')
            result['capture'] = {'file': CAPTURE.name, 'sha256': sha256(png).hexdigest(), 'syntheticProfile': True}
            result['systemClockModified'] = False
            screenshot.replace(CAPTURE)
            result['ok'] = True
        except (RuntimeError, OSError, ValueError, sqlite3.Error, subprocess.TimeoutExpired) as error:
            result['error'] = str(error)
            result['network']['observedCases'] = [item['case'] for item in server.requests]
            result['network']['unexpected'] = list(server.unexpected)
        finally:
            server.stop_release.set()
            server.shutdown()
            thread.join(timeout=2)
            releaser.join(timeout=2)
    require(not OUTPUT.is_symlink() and (not OUTPUT.exists() or OUTPUT.resolve(strict=True) == OUTPUT),
            '报告路径必须位于本工作区。')
    # The temporary report stays in the self-created synthetic profile until atomic publication.
    temporary = profile / 'source-window-report.json'
    write_json(temporary, result)
    temporary.replace(OUTPUT)
    print(f"{'PASS' if result['ok'] else 'FAIL'} {OUTPUT.relative_to(ROOT).as_posix()} ({profile.name})", flush=True)
    if not result['ok']:
        raise SystemExit(result['error'])


if __name__ == '__main__':
    main()
