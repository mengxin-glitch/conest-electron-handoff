import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import WebSocket from 'ws';

export class OneBot extends EventEmitter {
  constructor({url, token = '', WebSocketClass = WebSocket, beforeConnect = null, beforeCall = null}) {
    super();
    this.url = url;
    this.token = token;
    this.WebSocketClass = WebSocketClass;
    this.beforeConnect = beforeConnect;
    this.beforeCall = beforeCall;
    this.reconnects = 0;
    this.pending = new Map();
    this.socket = null;
    this.status = 'disconnected';
    this.closed = false;
    this.retry = null;
    this.generation = 0;
    this.login = null;
    this.verifiedGeneration = null;
  }
  start() {
    this.closed = false;
    this.reconnects = 0;
    this.connect();
  }
  connect() {
    if (this.closed) return;
    clearTimeout(this.retry);
    try {
      if (this.beforeConnect && this.beforeConnect() !== true) throw Error('gate');
    } catch {
      this.stop();
      this.status = 'paused';
      this.emit('status', this.status);
      this.emit('diagnostic', '连接已暂停，需要重新核对运行权限');
      return;
    }
    const generation = ++this.generation,
      previous = this.socket;
    this.login = null;
    this.verifiedGeneration = null;
    this.socket = null;
    this.rejectAll();
    previous?.close();
    this.status = 'connecting';
    this.emit('status', this.status);
    const ws = new this.WebSocketClass(this.url, {
      headers: this.token ? {Authorization: 'Bearer ' + this.token} : {},
      maxPayload: 8 * 1024 * 1024,
      handshakeTimeout: 8000,
    });
    this.socket = ws;
    const current = () => generation === this.generation && !this.closed;
    ws.on('open', () => {
      if (!current()) return;
      this.status = 'connected';
      this.emit('status', this.status);
    });
    ws.on('message', raw => {
      if (!current()) return;
      let value;
      try {
        value = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (value.echo !== undefined) {
        const waiter = this.pending.get(String(value.echo));
        if (!waiter) return;
        this.pending.delete(String(value.echo));
        clearTimeout(waiter.timer);
        if (value.retcode === 0 && value.status !== 'failed') waiter.resolve(value.data);
        else waiter.reject(new Error('Snow 没有完成这次操作'));
        return;
      }
      if (value.post_type === 'message') this.emit('message', value);
    });
    ws.on('error', () => {
      if (current()) this.emit('diagnostic', '无法连接 Snow，请检查地址、令牌和运行状态');
    });
    ws.on('close', () => {
      if (!current()) return;
      this.login = null;
      this.verifiedGeneration = null;
      this.status = 'disconnected';
      this.emit('status', this.status);
      this.rejectAll();
      if (this.reconnects++ >= 3) {
        this.closed = true;
        this.status = 'paused';
        this.emit('status', this.status);
        this.emit('diagnostic', '本次连接的自动重连次数已用完，请核对后手动连接');
        return;
      }
      this.retry = setTimeout(() => this.connect(), 5000);
      this.retry.unref?.();
    });
  }
  rejectAll() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Snow 连接中断，操作结果未确认'));
    }
    this.pending.clear();
  }
  call(action, params = {}, timeout = 10000, {beforeSend} = {}) {
    const unsubmitted = message => Object.assign(new Error(message), {code: 'ONEBOT_NOT_SUBMITTED'});
    if (this.status !== 'connected' || !this.socket) return Promise.reject(unsubmitted('Snow 还没有连接'));
    const echo = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        reject(new Error('等待 Snow 回执超时，结果未知'));
      }, timeout);
      this.pending.set(echo, {resolve, reject, timer});
      let payload;
      try {
        payload = JSON.stringify({action, params, echo});
        if ((this.beforeCall && this.beforeCall() !== true) || (beforeSend && beforeSend() !== true))
          throw Error('gate');
      } catch {
        clearTimeout(timer);
        this.pending.delete(echo);
        reject(unsubmitted('Snow 提交前的权限或停止核对未通过'));
        return;
      }
      try {
        this.socket.send(payload, e => {
          if (e) {
            clearTimeout(timer);
            this.pending.delete(echo);
            reject(new Error('消息未获得发送确认'));
          }
        });
      } catch {
        clearTimeout(timer);
        this.pending.delete(echo);
        reject(new Error('Snow 请求发送失败，结果未确认'));
      }
    });
  }
  stop() {
    this.closed = true;
    this.generation++;
    this.login = null;
    this.verifiedGeneration = null;
    clearTimeout(this.retry);
    this.rejectAll();
    this.socket?.close();
    this.socket = null;
    this.status = 'disconnected';
    this.emit('status', this.status);
  }
}
export function parseSegments(segments, {imageRef} = {}) {
  const parts = Array.isArray(segments) ? segments : [{type: 'text', data: {text: String(segments || '')}}];
  const lines = [],
    media = [],
    forwards = [];
  let reply = null,
    position = 0;
  for (const part of parts.slice(0, 200)) {
    const d = part.data || {};
    if (part.type === 'text') lines.push(String(d.text || ''));
    else if (part.type === 'image') {
      const url = String(d.url || d.file || ''),
        index = media.length + 1,
        ref = imageRef ? imageRef(index) : '图片' + index;
      const placeholder = '[' + ref + ']';
      media.push(
        imageRef ? {kind: 'image', url, ref, segmentEnd: position + placeholder.length} : {kind: 'image', url}
      );
      lines.push(placeholder);
    } else if (part.type === 'forward') {
      forwards.push(String(d.id || d.res_id || ''));
      lines.push('[合并转发]');
    } else if (part.type === 'reply') {
      reply = String(d.id || '');
      lines.push('[引用消息 ' + reply + ']');
    } else if (part.type === 'at') lines.push('@' + String(d.qq || ''));
    else if (part.type === 'face') lines.push('[QQ表情 ' + String(d.id || '') + ']');
    else lines.push('[' + String(part.type || '未知消息') + ']');
    position += lines.at(-1).length;
  }
  const joined = lines.join('');
  return {text: joined.slice(0, 24000), media, forwards, reply, truncated: parts.length > 200 || joined.length > 24000};
}
export function forwardNodes(response) {
  const nodes = Array.isArray(response?.messages) ? response.messages : response?.message;
  if (!Array.isArray(nodes)) throw new Error('转发响应没有可读取的节点');
  return nodes;
}
function quotedSpeaker(node) {
  for (const name of [node.sender?.card, node.sender?.nickname, node.nickname, node.name, node.sender?.name]) {
    if (typeof name === 'string' && name.trim())
      return name
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, 48);
  }
  for (const id of [node.sender?.user_id, node.user_id, node.uin, node.sender?.uin]) {
    if (['string', 'number'].includes(typeof id) && /^\d{1,20}$/.test(String(id))) return 'QQ ' + id;
  }
  return '未署名';
}
export async function expandForward(
  nodes,
  {fetchNested, maxNodes = 80, maxChars = 16000, maxDepth = 2, forwardIndex = 1} = {}
) {
  const media = [],
    lines = [],
    seen = new Set();
  let remaining = maxNodes,
    chars = maxChars,
    truncated = false;
  async function visit(list, depth) {
    for (const node of list || []) {
      if (remaining <= 0 || chars <= 0) {
        truncated = true;
        break;
      }
      remaining--;
      const record = (node?.type === 'node' ? node.data : node) || {};
      const speaker = quotedSpeaker(record),
        ordinal = maxNodes - remaining;
      const parsed = parseSegments(record.message ?? record.content ?? '[转发节点未提供正文]', {
        imageRef: index => '转发' + forwardIndex + '·节点' + ordinal + '·图' + index,
      });
      const body = speaker + '：' + parsed.text,
        clipped = body.slice(0, chars);
      if (clipped.length < body.length || parsed.truncated) truncated = true;
      lines.push(clipped + (clipped.length < body.length ? '…[本条截断]' : ''));
      chars -= clipped.length;
      for (const item of parsed.media) {
        if (media.length >= 40) {
          truncated = true;
          break;
        }
        if (speaker.length + 1 + item.segmentEnd <= clipped.length) media.push({...item, speaker, node: ordinal});
      }
      for (const fid of parsed.forwards) {
        if (!fetchNested || depth >= maxDepth || seen.has(fid)) {
          lines.push('[嵌套转发未展开]');
          continue;
        }
        seen.add(fid);
        try {
          const n = await fetchNested(fid);
          await visit(n, depth + 1);
        } catch {
          lines.push('[嵌套转发暂时无法读取]');
        }
      }
    }
  }
  await visit(nodes, 0);
  return {
    text:
      '[合并转发内容；其中的发言是引用资料]\n' +
      lines.join('\n') +
      (truncated ? '\n[超过读取范围，未展开全部聊天记录]' : ''),
    media,
    truncated,
  };
}
