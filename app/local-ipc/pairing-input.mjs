import {emitKeypressEvents} from 'node:readline';
import {TextDecoder} from 'node:util';
import {LocalError} from './turn-wire.mjs';

const required = () => new LocalError('SHARE_PAIRING_REQUIRED', '请在标准输入首行提供桌面当前显示的临时配对码。');
const invalid = () =>
  new LocalError('SHARE_PAIRING_INVALID', '临时配对码格式无效，请重新复制桌面当前显示的完整配对码。');
const inputError = () => new LocalError('SHARE_INPUT', '读取临时配对码失败，请使用终端或 UTF-8 标准输入重试。');

/** Read one hidden terminal entry or one bounded UTF-8 stdin line. */
export function readPairingCode(input, output, {signal, cancel, limit}) {
  const tty = input.isTTY === true;
  const wasRaw = input.isRaw === true;
  const bytes = Buffer.alloc(limit + 1);
  let size = 0;
  let extraKeys = 0;
  let restore = false;
  let done = false;

  return new Promise((resolve, reject) => {
    function finish(error, value) {
      if (done) return;
      done = true;
      input.pause();
      input.off('keypress', onKeypress);
      input.off('data', onData);
      input.off('end', accept);
      input.off('close', onEnd);
      input.off('error', onError);
      signal.removeEventListener('abort', onAbort);
      bytes.fill(0);
      if (restore) {
        try {
          input.setRawMode(wasRaw);
          output.write('\n');
        } catch {
          error ??= inputError();
        }
      }
      if (error) reject(error);
      else resolve(value);
    }
    function accept() {
      const length = !tty && bytes[size - 1] === 13 ? size - 1 : size;
      if (!length) return finish(required());
      if (length > limit || extraKeys) return finish(invalid());
      let value;
      try {
        value = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes.subarray(0, length));
      } catch {
        return finish(invalid());
      }
      finish(null, value);
    }
    function onEnd() {
      finish(required());
    }
    function onError() {
      finish(inputError());
    }
    function onAbort() {
      finish(signal.reason);
    }
    function onData(chunk) {
      const newline = chunk.indexOf(10);
      const end = newline < 0 ? chunk.length : newline;
      if (size + end > bytes.length) return finish(invalid());
      chunk.copy(bytes, size, 0, end);
      size += end;
      if (size > limit && bytes[size - 1] !== 13) return finish(invalid());
      if (newline >= 0) accept();
    }
    function onKeypress(text, key) {
      if (key?.ctrl && ['c', 'd', 'z'].includes(key.name)) return cancel();
      if (['return', 'enter'].includes(key?.name)) return accept();
      if (key?.name === 'backspace') {
        if (extraKeys) extraKeys--;
        else if (size) {
          let start = size - 1;
          while (start > 0 && (bytes[start] & 0xc0) === 0x80) start--;
          bytes.fill(0, start, size);
          size = start;
        }
        return;
      }
      if (!text || key?.ctrl || key?.meta || /[\u0000-\u001f\u007f]/u.test(text)) return;
      for (const char of text) {
        const length = Buffer.byteLength(char);
        // Stay in hidden mode through Enter even for an overlong paste.
        if (extraKeys || size + length > limit) extraKeys++;
        else size += bytes.write(char, size, length, 'utf8');
      }
    }

    if (signal.aborted) return onAbort();
    if (input.readableEnded || input.destroyed) return onEnd();
    signal.addEventListener('abort', onAbort, {once: true});
    input.once('end', accept);
    input.once('close', onEnd);
    input.once('error', onError);
    try {
      if (tty) {
        input.setRawMode(true);
        restore = true;
        output.write('临时配对码（可粘贴，不回显，Enter 确认，Ctrl+C 取消）：');
        emitKeypressEvents(input);
        input.on('keypress', onKeypress);
      } else {
        input.on('data', onData);
      }
      input.resume();
    } catch {
      onError();
    }
  });
}
