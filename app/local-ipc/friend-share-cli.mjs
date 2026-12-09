import {connectCoreShare, PAIRING_MAX_BYTES} from './core-share.mjs';
import {readPairingCode} from './pairing-input.mjs';
import {
  exactFields,
  failure,
  isRecord,
  LocalError,
  RESPONSE_BYTES,
  turnParams,
  validId,
  writeFrame,
} from './turn-wire.mjs';

const usage = `共栖本机共享（保持桌面打开，并在原私聊开启共享）
  friend-share-cli.cmd status
  friend-share-cli.cmd status --submission-id <提交号>
  friend-share-cli.cmd status --turn-id <回合号>
  friend-share-cli.cmd submit <提交号> "正文"
  friend-share-cli.cmd read <回合号>
临时配对码只从无回显终端或 UTF-8 标准输入首行读取。
submit 只返回受理回执。断线或超时后，查询原提交号。`;
const states = new Set([
  'queued',
  'running',
  'ready',
  'sending',
  'completed',
  'failed',
  'unknown',
  'cancelled',
  'expired',
]);
const usageErrors = new Set([
  'USAGE',
  'BAD_PARAMS',
  'SHARE_PAIRING_REQUIRED',
  'SHARE_PAIRING_INVALID',
  'SHARE_VERSION',
]);
const possiblePairing = /(?:^|[^A-Za-z0-9_-])v\d{1,4}\.[1-9]\d{0,4}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/u;
const usageError = () =>
  new LocalError('USAGE', '命令或参数无效。请运行 friend-share-cli.cmd --help；配对码只从标准输入读取。');
const protocolError = () => new LocalError('SHARE_PROTOCOL', '本机共享回执未通过核对。已提交时请使用原提交号查询。');
const connectionError = () =>
  new LocalError('SHARE_DISCONNECTED', '本机共享请求未完成。请核对桌面的共享状态，已提交时使用原提交号查询。');

function parseCommand(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return null;
  if (args.some(arg => possiblePairing.test(arg))) throw usageError();
  const [command, ...values] = args;
  let params;
  if (command === 'submit' && values.length === 2) {
    params = {submissionId: values[0], text: values[1]};
  } else if (command === 'read' && values.length === 1) {
    params = {turnId: values[0]};
  } else if (command === 'status' && values.length === 0) {
    params = {};
  } else if (command === 'status' && values.length === 2 && values[0] === '--submission-id') {
    params = {submissionId: values[1]};
  } else if (command === 'status' && values.length === 2 && values[0] === '--turn-id') {
    params = {turnId: values[1]};
  } else {
    throw usageError();
  }
  const method = `turn.${command}`;
  return {method, params: turnParams(method, params)};
}

function validOutput(value, metadata, validMetadata) {
  if (!isRecord(value)) return false;
  if (value.status === 'none') return exactFields(value, ['status']);
  if (value.status === 'withheld' && exactFields(value, ['status'])) return true;
  if (value.status === 'withheld') return exactFields(value, ['status', ...metadata]) && validMetadata(value);
  return (
    value.status === 'available' &&
    exactFields(value, ['status', ...metadata, 'text']) &&
    validMetadata(value) &&
    typeof value.text === 'string'
  );
}

function validResult({method, params}, value) {
  if (value === null) return method !== 'turn.submit';
  if (
    !isRecord(value) ||
    !validId(value.turnId) ||
    !states.has(value.state) ||
    (params.turnId !== undefined && value.turnId !== params.turnId)
  )
    return false;
  if (method === 'turn.read') {
    return (
      exactFields(value, ['turnId', 'state', 'reply', 'draft']) &&
      validOutput(value.reply, ['messageId'], row => validId(row.messageId)) &&
      validOutput(
        value.draft,
        ['storyId', 'version'],
        row => validId(row.storyId) && Number.isSafeInteger(row.version) && row.version > 0
      )
    );
  }
  if (!validId(value.submissionId) || (params.submissionId !== undefined && value.submissionId !== params.submissionId))
    return false;
  const fields = ['turnId', 'state', 'submissionId'];
  if (method === 'turn.status') return exactFields(value, fields);
  return exactFields(value, [...fields, 'reused']) && typeof value.reused === 'boolean';
}

const interrupt = new AbortController();
let exitCode = 0;
function stop(code) {
  if (interrupt.signal.aborted) return;
  exitCode = code;
  interrupt.abort(new LocalError('SHARE_ABORTED', '本机共享操作已中止。'));
}
process.on('SIGINT', () => stop(130));
process.on('SIGTERM', () => stop(143));
process.stdout.on('error', () => stop(1));
process.stderr.on('error', () => stop(1));

let channel, reply;
try {
  const command = parseCommand(process.argv.slice(2));
  if (command === null) {
    process.stderr.write(usage + '\n');
  } else {
    let pairing;
    try {
      pairing = await readPairingCode(process.stdin, process.stderr, {
        signal: interrupt.signal,
        cancel: () => stop(130),
        limit: PAIRING_MAX_BYTES,
      });
    } finally {
      // Only the first line is consumed, including when the pipe stays open.
      if (process.stdin.isTTY) process.stdin.unref();
      else process.stdin.destroy();
    }
    const key = pairing.split('.')[2];
    // Also catch the bare key if it was mistakenly pasted into a call argument.
    if (key?.length === 43 && Object.values(command.params).some(value => value.includes(key))) throw usageError();
    channel = await connectCoreShare(pairing, {signal: interrupt.signal});
    const result = await channel.call(command.method, command.params);
    // Never emit the current pairing key, even if a reply inadvertently contains it.
    if ((result.ok && !validResult(command, result.value)) || JSON.stringify(result).includes(key)) {
      throw protocolError();
    }
    reply = result;
    exitCode = reply.ok ? 0 : 1;
  }
} catch (error) {
  if (!interrupt.signal.aborted) {
    const known = error instanceof LocalError ? error : connectionError();
    reply = failure(null, known);
    exitCode = usageErrors.has(known.code) ? 2 : 1;
  }
} finally {
  // Losing the CLI connection never cancels an already accepted desktop turn.
  if (channel) await channel.close().catch(() => {});
}
if (reply && !interrupt.signal.aborted) {
  try {
    await writeFrame(process.stdout, reply, RESPONSE_BYTES, interrupt.signal);
  } catch {
    stop(1);
  }
}
process.exitCode = exitCode;
