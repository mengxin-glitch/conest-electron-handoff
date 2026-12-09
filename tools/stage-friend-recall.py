"""Stage friends-release Windows x64 local runtimes. No system installation.

py -3.12 -I -B tools/stage-friend-recall.py [--node OFFICIAL_EXE] [--fetch] [--recall]
"""
from __future__ import annotations

import argparse
import json
import os
import stat
import struct
import subprocess
import sys
from contextlib import contextmanager
from hashlib import file_digest, sha256
from pathlib import Path
from tarfile import open as tar_open
from tempfile import TemporaryDirectory
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / 'preview' / 'friends-recall-stage'
STAGE = WORK / 'stage'
NODE_VERSION = '22.23.3'
NODE_DIR = 'resources/runtime/node'
NODE_CHECKSUMS = f'https://nodejs.org/dist/v{NODE_VERSION}/SHASUMS256.txt'
NODE_ASSETS = {
    'node.exe': (f'https://nodejs.org/dist/v{NODE_VERSION}/win-x64/node.exe', 86973768,
                  '9c9245166b4a8e182e0b797da9c20136117ff24368eaff1fec8343a123c8db0e'),
    'LICENSE': (f'https://raw.githubusercontent.com/nodejs/node/v{NODE_VERSION}/LICENSE', 145485,
                 'c738ae413cf561f174e34f6961f8ca458aae2369a73640dda6234c629b98bcc4'),
}
RECALL_DIR = 'resources/recall-engine'
MODEL = 'jinaai/jina-embeddings-v2-base-zh'
MODEL_REV = 'c1ff9086a89a1123d7b5eff58055a665db4fb4b9'
MODEL_HUB = f'https://huggingface.co/{MODEL}/resolve/{MODEL_REV}'
MODEL_CARD = f'https://huggingface.co/{MODEL}/raw/{MODEL_REV}/README.md'
MODEL_HOSTS = frozenset({'huggingface.co', 'us.aws.cdn.hf.co', 'cas-bridge.xethub.hf.co',
                         'cdn-lfs.huggingface.co', 'cdn-lfs-us-1.hf.co'})
# Model owner publishes these exact weights in its Apache-2.0 repository. The
# large SHA-256 comes from the pinned LFS entry. Small files also matched Git blobs.
MODEL_ASSETS = {
    'model_quantized.onnx': ('jina-v2-zh-q8.onnx', f'{MODEL_HUB}/onnx/model_quantized.onnx', 161565239,
                              '0a221ee9e6a6647ccc59cee7bdd26a7b8cf0c0cd3481a65f358d9585a23f02f4'),
    'tokenizer.json': ('jina-v2-zh-tokenizer.json', f'{MODEL_HUB}/tokenizer.json', 2030772,
                       '0046da43cc8c424b317f56b092b0512aaaa65c4f925d2f16af9d9eeb4d0ef902'),
    'tokenizer_config.json': ('jina-v2-zh-tokenizer_config.json', f'{MODEL_HUB}/tokenizer_config.json', 1215,
                              'd291c6652d96d56ffdbcf1ea19d9bae5ed79003f7648c627e725a619227ce8fa'),
    'MODEL-CARD.md': ('jina-v2-zh-card.md', f'{MODEL_HUB}/README.md', 34014,
                      '44e3057eb4a4fd3ddb80c9f64ab41479934fc285b109c8e669230b2ff4310d01'),
    'LICENSE-Apache-2.0.txt': ('Apache-2.0.txt', 'https://www.apache.org/licenses/LICENSE-2.0.txt', 11358,
                               'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30'),
}
ORT_VERSION = '1.31.1'
NOTICE_PACKAGE = ('https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/'
                  '1.31.1/microsoft.ml.onnxruntime.1.31.1.nupkg')
NOTICE_PACKAGE_SIZE = 159626394
NOTICE_PACKAGE_ETAG = '0x8DF34F5F7CA2D73'
ORT_NOTICES = {
    'LICENSE': (1094, 'c250d6278f0b47a6439fb7592b08b58a55eb9f535aa49a1db63211c3f982b674'),
    'ThirdPartyNotices.txt': (344457, 'c53a76501ef60db6f865f20599f220761201ac4057683acefdab37d861b86622'),
}
WASM_FILES = ('package.json', 'dist/ort.node.min.mjs', 'dist/ort-wasm-simd-threaded.mjs',
              'dist/ort-wasm-simd-threaded.wasm')
ORT_ESM = '''backend-impl.js backend.js env-impl.js env.js index.js inference-session-impl.js
inference-session.js lora-adapter-impl.js lora-adapter.js onnx-model.js onnx-value.js
package.json tensor-conversion-impl.js tensor-conversion.js tensor-factory-impl.js
 tensor-factory.js tensor-impl-type-mapping.js tensor-impl.js tensor-utils-impl.js
 tensor-utils.js tensor.js trace.js type-helper.js version.js'''.split()
NPM = {
    'onnxruntime-web': (ORT_VERSION, 'MIT', 'onnxruntime-web-1.31.1.tgz', 34586352,
                         'bdccdb9fbb9ab537247c0c734e9b1d2b1b338b4f2a09faa58f0dc1cfa27c312c', WASM_FILES),
    'onnxruntime-common': (ORT_VERSION, 'MIT', 'onnxruntime-common-1.31.1.tgz', 72322,
                            '967acac0c2a22122461e526aeda07305da7289d94f276920d8a6919483f07bfc',
                            ('package.json', *(f'dist/esm/{name}' for name in ORT_ESM))),
    '@huggingface/tokenizers': ('0.1.2', 'Apache-2.0', 'tokenizers-0.1.2.tgz', 70993,
                                'ec30c0ec91b9fc37f923a5eebebaa9b93c4de3678c1b89b5748df00ac7fad05e',
                                ('LICENSE', 'package.json', 'dist/tokenizers.mjs')),
}


class StageError(Exception):
    pass


class _StageChecks:
    BuildError = StageError

    @staticmethod
    def checked_path(path, *, directory=False, missing=False):
        for part in [*reversed(path.parents), path]:
            try:
                info = part.lstat()
            except FileNotFoundError:
                if missing:
                    return None
                raise
            wants_dir = part != path or directory
            if (getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
                    or stat.S_ISLNK(info.st_mode)):
                raise StageError(f'路径含符号链接、目录联接或其他重解析点：{part}')
            if wants_dir and not stat.S_ISDIR(info.st_mode):
                raise StageError(f'应为普通目录：{part}')
            if not wants_dir and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
                raise StageError(f'应为无硬链接的普通文件：{part}')
        return info

    @staticmethod
    def _identity(info):
        return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_nlink

    @classmethod
    @contextmanager
    def opened_file(cls, path):
        before = cls._identity(cls.checked_path(path))
        with path.open('rb') as handle:
            if cls._identity(os.fstat(handle.fileno())) != before:
                raise StageError(f'读取前文件已变化：{path}')
            yield handle
            if (cls._identity(os.fstat(handle.fileno())) != before
                    or cls._identity(cls.checked_path(path)) != before):
                raise StageError(f'读取期间文件已变化：{path}')

    @classmethod
    def make_directory(cls, path):
        cls.checked_path(path.parent, directory=True)
        if cls.checked_path(path, directory=True, missing=True) is None:
            path.mkdir(exist_ok=True)
        cls.checked_path(path, directory=True)

    @classmethod
    def check_exe(cls, path):
        with cls.opened_file(path) as exe:
            dos = exe.read(64)
            if len(dos) != 64 or dos[:2] != b'MZ':
                raise StageError(f'未找到 DOS/PE 头：{path}')
            exe.seek(struct.unpack_from('<I', dos, 0x3C)[0])
            pe = exe.read(26)
        if len(pe) != 26:
            raise StageError(f'PE 头不完整：{path}')
        signature, machine, _, _, _, _, optional_size, flags, magic = struct.unpack('<4sHHIIIHHH', pe)
        if (signature != b'PE\0\0' or machine != 0x8664 or optional_size < 2 or magic != 0x20B
                or not flags & 0x0002 or flags & 0x2000):
            raise StageError(f'预期 Windows x64 PE32+ 可执行文件：{path}')


checks = _StageChecks()


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_):
        raise StageError('官方资源地址发生重定向，请重新核对固定来源。')


def model_url_allowed(url):
    parts = urlsplit(url)
    return parts.scheme == 'https' and parts.hostname in MODEL_HOSTS and parts.username is None and parts.port in (443, None)


class ModelCDNRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not model_url_allowed(newurl):
            raise StageError('模型下载重定向离开固定公开来源。')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def pinned_file(dest, spec, *, fetch, source=None):
    url, size, expected = spec
    if checks.checked_path(dest, missing=True) is not None:
        assert_bytes(dest, size, expected)
        return dest
    if source is None and not fetch:
        raise StageError(f'缺少 {dest.name}，请用 --fetch 获取固定官方文件。')
    with TemporaryDirectory(dir=dest.parent, prefix='input-') as temp:
        pending = Path(temp) / dest.name
        request = Request(url, headers={'Accept-Encoding': 'identity', 'User-Agent': 'CoNest-recall-stage/1'})
        model_cdn = url.startswith(MODEL_HUB + '/')
        read = (checks.opened_file(source.absolute()) if source is not None else
                build_opener(ModelCDNRedirect if model_cdn else NoRedirect).open(request, timeout=35))
        digest = sha256()
        written = 0
        with read as stream, pending.open('xb') as out:
            if source is None and (stream.status != 200 or (stream.geturl() != url and
              not (model_cdn and model_url_allowed(stream.geturl())))):
                raise StageError('官方资源未返回完整文件。')
            while data := stream.read(1 << 20):
                written += len(data)
                if written > size:
                    raise StageError(f'资源大于审阅版本：{dest.name}')
                digest.update(data)
                out.write(data)
        if written != size or digest.hexdigest() != expected:
            raise StageError(f'资源摘要与审阅版本不符：{dest.name}')
        pending.rename(dest)
    return dest


def assert_bytes(file, size, expected):
    with checks.opened_file(file) as inp:
        if os.fstat(inp.fileno()).st_size != size or file_digest(inp, 'sha256').hexdigest() != expected:
            raise StageError(f'文件与固定版本指纹不符：{file.name}')


def minimal_env():
    windows = os.environ.get('SystemRoot')
    if not windows or not Path(windows).is_absolute():
        raise StageError('缺少 Windows 系统目录。')
    return {'SystemRoot': windows, 'WINDIR': windows, 'PATH': str(Path(windows) / 'System32')}


def record(file, value):
    data = (json.dumps(value, indent=2, ensure_ascii=False) + '\n').encode()
    if checks.checked_path(file, missing=True) is not None:
        with checks.opened_file(file) as old:
            if old.read() == data:
                return
        raise StageError(f'已有不同的 {file.name}，保留原记录。')
    with file.open('xb') as out:
        out.write(data)


def stage_node(fetch, executable):
    resources = STAGE / 'resources'
    checks.make_directory(resources)
    runtime = resources / 'runtime'
    checks.make_directory(runtime)
    final = STAGE / NODE_DIR
    with TemporaryDirectory(dir=WORK, prefix='node-stage-') as temp:
        work = Path(temp)
        dest = final if checks.checked_path(final, directory=True, missing=True) is not None else work / 'node'
        if dest == final:
            if {file.name for file in dest.iterdir()} != set(NODE_ASSETS):
                raise StageError('Node 暂存目录成员与白名单不符。')
            for name, (_, size, digest) in NODE_ASSETS.items():
                assert_bytes(dest / name, size, digest)
        else:
            dest.mkdir()
            for name, spec in NODE_ASSETS.items():
                pinned_file(dest / name, spec, fetch=fetch, source=executable if name == 'node.exe' else None)
        checks.check_exe(dest / 'node.exe')
        with checks.opened_file(dest / 'LICENSE') as notice:
            data = notice.read()
        if b'Copyright Node.js contributors' not in data or b'externally maintained libraries used by Node.js' not in data:
            raise StageError('Node 许可正文缺少第三方组件公告。')
        probe = subprocess.run([str(dest / 'node.exe'), '--no-global-search-paths', '--no-warnings', '-p',
                                'JSON.stringify([process.version,process.platform,process.arch,typeof require("node:sqlite").DatabaseSync,typeof require("node:http").createServer])'],
                               cwd=work, env=minimal_env(), capture_output=True, encoding='utf-8', timeout=20)
        if probe.returncode or json.loads(probe.stdout) != [f'v{NODE_VERSION}', 'win32', 'x64', 'function', 'function']:
            raise StageError('独立包内 Node 的 SQLite/HTTP 探测未通过。')
        if dest != final:
            dest.rename(final)
    manifest = {'schemaVersion': 1, 'platform': 'win32-x64', 'version': NODE_VERSION,
                'nodePath': f'{NODE_DIR}/node.exe', 'officialChecksums': NODE_CHECKSUMS,
                'files': {f'{NODE_DIR}/{name}': {'source': url, 'bytes': size, 'sha256': digest}
                          for name, (url, size, digest) in NODE_ASSETS.items()}}
    record(WORK / 'node-manifest.json', manifest)
    record(WORK / 'node-check.json', {'ok': True, 'platform': 'win32-x64', 'node': f'v{NODE_VERSION}',
                                    'systemPathOnly': True, 'userProfileEnv': False, 'nodeSqlite': True, 'nodeHttp': True})
    return manifest


WORKER = '''import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {Tokenizer} from '@huggingface/tokenizers';
import * as ort from 'onnxruntime-web';

const MAX_TOKENS = 192;
const MAX_CACHE_ITEMS = 512;
ort.env.wasm.wasmPaths = new URL('./node_modules/onnxruntime-web/dist/', import.meta.url).href;
const cache = new Map();

async function checkedAsset(assets, name) {
  const asset = assets[name];
  const bytes = await readFile(new URL(`./model/${name}`, import.meta.url));
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (!asset || bytes.length !== asset.size || hash !== asset.sha256) throw new Error('ASSET_INTEGRITY');
  return bytes;
}

async function loadEncoder() {
  const manifest = JSON.parse(await readFile(new URL('./model-manifest.json', import.meta.url), 'utf8'));
  const [model, tokenizerBytes, configBytes] = await Promise.all([
    checkedAsset(manifest.files, 'model_quantized.onnx'),
    checkedAsset(manifest.files, 'tokenizer.json'),
    checkedAsset(manifest.files, 'tokenizer_config.json'),
  ]);
  const tokenizerJSON = JSON.parse(tokenizerBytes.toString('utf8'));
  const tokenizerConfig = JSON.parse(configBytes.toString('utf8'));
  const tokenizer = new Tokenizer(tokenizerJSON, tokenizerConfig);
  const sepId = tokenizerJSON.model.vocab[tokenizerConfig.sep_token];
  if (!Number.isSafeInteger(sepId)) throw new Error('TOKENIZER_LAYOUT');
  const session = await ort.InferenceSession.create(model, {executionProviders: ['wasm'], graphOptimizationLevel: 'all'});
  return {tokenizer, sepId, session, dimensions: manifest.dimensions};
}

async function embed({tokenizer, sepId, session, dimensions}, text) {
  let ids = tokenizer.encode(text, {add_special_tokens: true}).ids;
  if (ids.length > MAX_TOKENS) ids = [...ids.slice(0, MAX_TOKENS - 1), sepId];
  const shape = [1, ids.length];
  const feeds = {
    input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), shape),
    attention_mask: new ort.Tensor('int64', new BigInt64Array(ids.length).fill(1n), shape),
  };
  let output;
  try {
    output = (await session.run(feeds))['last_hidden_state'];
    if (output.type !== 'float32' || output.dims[0] !== 1 || output.dims[1] !== ids.length || output.dims[2] !== dimensions) {
      throw new Error('MODEL_SHAPE');
    }
    const vector = new Float32Array(dimensions);
    for (let i = 0; i < ids.length; i++) {
      const offset = i * dimensions;
      for (let j = 0; j < dimensions; j++) vector[j] += output.data[offset + j];
    }
    let squared = 0;
    for (const value of vector) squared += value * value;
    const norm = Math.sqrt(squared);
    if (!Number.isFinite(norm) || norm <= 0) throw new Error('MODEL_VECTOR');
    for (let i = 0; i < vector.length; i++) vector[i] /= norm;
    return vector;
  } finally {
    output?.dispose();
    for (const tensor of Object.values(feeds)) tensor.dispose();
  }
}

async function rowVector(encoder, {key, text}) {
  let vector = cache.get(key);
  if (vector) cache.delete(key);
  else vector = await embed(encoder, text);
  cache.set(key, vector);
  if (cache.size > MAX_CACHE_ITEMS) cache.delete(cache.keys().next().value);
  return vector;
}

const cosine = (a, b) => {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return Math.min(1, Math.max(-1, dot));
};
const reply = message => { if (process.connected) process.send(message, () => {}); };

let encoder, failed = false, queue = Promise.resolve();
async function score({requestId, query, rows}) {
  if (failed) return;
  if (!encoder) {
    try { encoder = await loadEncoder(); }
    catch { failed = true; reply({kind: 'unavailable'}); return; }
  }
  try {
    const queryVector = await embed(encoder, query);
    const entries = [];
    for (const row of rows) entries.push([row.id, cosine(queryVector, await rowVector(encoder, row))]);
    reply({kind: 'scores', requestId, entries});
  } catch { reply({kind: 'scores', requestId, entries: []}); }
}
if (typeof process.send === 'function') {
  process.on('message', message => { queue = queue.then(() => score(message)).catch(() => {}); });
  process.on('disconnect', () => process.exit(0));
}
'''

ATTRIBUTION = '''共栖 · 本机中文向量召回组件

模型：jinaai/jina-embeddings-v2-base-zh（Apache-2.0）
上游：https://huggingface.co/jinaai/jina-embeddings-v2-base-zh
固定修订：c1ff9086a89a1123d7b5eff58055a665db4fb4b9
文件：onnx/model_quantized.onnx、tokenizer.json、tokenizer_config.json
模型卡与 Apache-2.0 全文见 model/MODEL-CARD.md、model/LICENSE-Apache-2.0.txt。
本包模型量化文件按上游发布内容固定指纹，不重新分发其他转换仓。

推理运行时：onnxruntime-web 1.31.1（MIT），CPU/WASM 后端
许可与第三方公告：node_modules/onnxruntime-web/LICENSE、ThirdPartyNotices.txt
不启用 WebGPU、DirectML 或本机 GPU 依赖。

分词：@huggingface/tokenizers 0.1.2（Apache-2.0）
许可：node_modules/@huggingface/tokenizers/LICENSE

评分只在本机子进程内完成；候选正文由调用方在核对角色、来源和版本后提供。
'''

RECALL_EXTRA = [
    'model/model_quantized.onnx', 'model/tokenizer.json', 'model/tokenizer_config.json',
    'model/MODEL-CARD.md', 'model/LICENSE-Apache-2.0.txt',
    'node_modules/onnxruntime-web/package.json', 'node_modules/onnxruntime-web/LICENSE',
    'node_modules/onnxruntime-web/ThirdPartyNotices.txt', 'node_modules/onnxruntime-web/dist/ort.node.min.mjs',
    'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs',
    'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm',
    'node_modules/onnxruntime-common/package.json', 'node_modules/onnxruntime-common/dist/esm/package.json',
    'node_modules/@huggingface/tokenizers/package.json', 'node_modules/@huggingface/tokenizers/LICENSE',
    'node_modules/@huggingface/tokenizers/dist/tokenizers.mjs',
]


def tgz_member(archive, member):
    with tar_open(archive, 'r:gz') as bundle:
        entry = bundle.getmember('package/' + member)
        data = bundle.extractfile(entry).read()
    return data


def write_member(dest, data):
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        if dest.read_bytes() != data:
            raise StageError(f'已有不同的 {dest}，保留原文件。')
        return
    with dest.open('xb') as output:
        output.write(data)


def stage_recall(fetch):
    resources = STAGE / 'resources'
    checks.make_directory(resources)
    engine = STAGE / RECALL_DIR
    checks.make_directory(engine)
    archives = WORK / 'archives'
    checks.make_directory(archives)
    for name, spec in MODEL_ASSETS.items():
        pinned_file(archives / spec[0], spec[1:], fetch=fetch)
    for name, spec in ORT_NOTICES.items():
        pin = (f'{NOTICE_PACKAGE}/{name}', spec[0], spec[1])
        pinned_file(archives / ('onnxruntime-1.31.1-' + name), pin, fetch=fetch)
    for package, (version, licence, archive, size, digest, files) in NPM.items():
        pin = ('https://registry.npmjs.org/' + package + '/-/' + archive, size, digest)
        pinned_file(archives / archive, pin, fetch=fetch)
    model_dir = engine / 'model'
    model_dir.mkdir(exist_ok=True)
    for name, spec in MODEL_ASSETS.items():
        write_member(model_dir / name, (archives / spec[0]).read_bytes())
    write_member(engine / 'worker.mjs', WORKER.encode())
    write_member(engine / 'ATTRIBUTION.txt', ATTRIBUTION.encode())
    manifest = {
        'schemaVersion': 1, 'platform': 'win32-x64',
        'model': MODEL, 'revision': MODEL_REV, 'license': 'Apache-2.0', 'dimensions': 768,
        'pooling': 'mean', 'files': {
            name: {'source': spec[1], 'size': spec[2], 'sha256': spec[3]}
            for name, spec in MODEL_ASSETS.items() if name != 'MODEL-CARD.md' and name != 'LICENSE-Apache-2.0.txt'
        },
    }
    write_member(engine / 'model-manifest.json', (json.dumps(manifest, indent=2, ensure_ascii=False) + '\n').encode())
    for package, (_, _, archive, _, _, files) in NPM.items():
        for member in files:
            data = tgz_member(archives / archive, member)
            write_member(engine / 'node_modules' / package / member, data)
    write_member(engine / 'node_modules/onnxruntime-web/LICENSE', (archives / 'onnxruntime-1.31.1-LICENSE').read_bytes())
    write_member(engine / 'node_modules/onnxruntime-web/ThirdPartyNotices.txt', (archives / 'onnxruntime-1.31.1-ThirdPartyNotices.txt').read_bytes())
    files = {}
    for file in sorted(engine.rglob('*')):
        if not file.is_file():
            continue
        relative = file.relative_to(STAGE).as_posix()
        files[relative] = {'bytes': file.stat().st_size,
                           'sha256': sha256(file.read_bytes()).hexdigest()}
    record(WORK / 'recall-manifest.json', {'schemaVersion': 1, 'platform': 'win32-x64', 'files': files})
    probe_source = '''import {fork} from 'node:child_process';
const child = fork(process.argv[2], [], {cwd: process.argv[3], execPath: process.argv[4], execArgv: ['--no-global-search-paths'],
  stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  env: {SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, PATH: process.env.SystemRoot + '\\\\System32'}});
child.on('message', message => { console.log(JSON.stringify(message)); child.kill(); process.exit(0); });
child.on('error', error => { console.error(error); process.exit(1); });
child.send({requestId: 1, query: '周末散步要带蓝色保温杯', rows: [
  {id: 'a', key: 'a:1', text: '周日一起散步时带上蓝色保温杯。'},
  {id: 'b', key: 'b:1', text: '今晚试做番茄鸡蛋面。'}]});
setTimeout(() => { console.error('TIMEOUT'); process.exit(2); }, 120000);
'''
    with TemporaryDirectory(dir=WORK, prefix='recall-probe-') as temp:
        script = Path(temp) / 'probe.mjs'
        script.write_text(probe_source, encoding='utf-8')
        probe = subprocess.run(
            [str(STAGE / NODE_DIR / 'node.exe'), '--no-warnings', str(script), str(engine / 'worker.mjs'),
             str(engine), str(STAGE / NODE_DIR / 'node.exe')],
            cwd=engine, env=minimal_env(), capture_output=True, encoding='utf-8', timeout=120)
    line = probe.stdout.splitlines()[-1] if probe.stdout else ''
    try:
        answer = json.loads(line)
    except ValueError:
        raise StageError('向量进程未返回评分：' + (probe.stderr or '')[-500:])
    entries = dict(answer.get('entries') or [])
    if answer.get('kind') != 'scores' or set(entries) != {'a', 'b'} or not entries.get('a', 0) > entries.get('b', 0):
        raise StageError('向量进程评分自检未通过。')
    record(WORK / 'recall-check.json', {'ok': True, 'model': MODEL, 'dimensions': 768,
                                      'engine': 'onnxruntime-web 1.31.1 CPU/WASM', 'scores': answer['entries']})
    return files


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--node', type=Path, help='已匹配官方摘要的同版 node.exe，可省官方 EXE 下载')
    parser.add_argument('--fetch', action='store_true', help='仅获取缺失的官方固定资源')
    parser.add_argument('--recall', action='store_true', help='同时装配增强向量运行时')
    args = parser.parse_args()
    if os.name != 'nt':
        raise StageError('暂存需在 Windows x64 复验。')
    checks.make_directory(WORK)
    checks.make_directory(STAGE)
    manifest = stage_node(args.fetch, args.node)
    summary = {'stagedNode': manifest['nodePath'], 'files': len(manifest['files'])}
    if args.recall:
        files = stage_recall(args.fetch)
        summary.update({'recallFiles': len(files), 'recall': 'staged'})
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (StageError, OSError, ValueError, subprocess.SubprocessError, URLError) as error:
        print(f'共栖本机运行时暂存停止：{error}', file=sys.stderr)
        sys.exit(1)
