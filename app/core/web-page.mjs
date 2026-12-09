import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';
import {createHash} from 'node:crypto';
import {parse} from 'parse5';
import ipaddr from 'ipaddr.js';

const byteLimit = 768 * 1024;
const maxText = 6000,
  maxParagraphs = 32;
export const webError = (code, message) => Object.assign(Error(message), {code});
const invalid = message => webError('WEB_ADDRESS', message);

export function publicPageUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1800)
    throw invalid('请输入完整的公开 HTTPS 网页地址。');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid('网页地址格式无效。');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    net.isIP(host) ||
    host.includes(':') ||
    !host.includes('.') ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw invalid('只支持使用标准 HTTPS 端口的公开域名。');
  }
  url.hash = '';
  return url.href;
}

function publicAddress(address) {
  try {
    const ip = ipaddr.parse(address);
    return (
      ip.range() === 'unicast' &&
      (ip.kind() === 'ipv4' || (ip.match(ipaddr.parse('2000::'), 3) && !ip.match(ipaddr.parse('3fff::'), 20)))
    );
  } catch {
    return false;
  }
}

async function cancellableLookup(host, signal) {
  signal.throwIfAborted();
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, {once: true});
  });
  try {
    return await Promise.race([dns.lookup(host, {all: true, verbatim: true}), stopped]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** One HTTPS request, pinned to an address from this checked lookup. No cookies or subresources. */
export async function getPageHop(address, {signal, guard, onResponse}) {
  const url = new URL(publicPageUrl(address));
  guard('dns');
  const answers = await cancellableLookup(url.hostname, signal);
  if (!answers.length || answers.some(a => !publicAddress(a.address)))
    throw invalid('该域名包含非公网地址，网页读取已停止。');
  const pinned = answers.find(a => a.family === 4) || answers[0];
  signal.throwIfAborted();
  guard('connect');
  return new Promise((resolve, reject) => {
    const request = https.request(
      url,
      {
        signal,
        agent: false,
        family: pinned.family,
        maxHeaderSize: 16384,
        headers: {
          Accept: 'text/html, text/plain;q=0.8',
          'Accept-Encoding': 'identity',
          'User-Agent': 'CohabitStudio-Reader/1.0',
        },
        lookup: (name, options, cb) => {
          if (name !== url.hostname) return cb(invalid('网页目标已变化。'));
          try {
            guard('socket');
          } catch (e) {
            cb(e);
            return;
          }
          if (options.all) cb(null, [pinned]);
          else cb(null, pinned.address, pinned.family);
        },
      },
      response => {
        const status = response.statusCode || 0;
        onResponse(status);
        const stop = e => {
          response.destroy();
          reject(e);
        };
        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = response.headers.location;
          response.destroy();
          try {
            if (!location) throw invalid('跳转地址缺失。');
            resolve({status, redirect: publicPageUrl(new URL(location, url).href)});
          } catch (e) {
            reject(e);
          }
          return;
        }
        if (status !== 200) {
          stop(webError('WEB_HTTP_' + status, '网页返回 HTTP ' + status + '，没有取得正文。'));
          return;
        }
        const type = String(response.headers['content-type'] || ''),
          mime = type.split(';')[0].trim().toLowerCase();
        if (!['text/html', 'text/plain'].includes(mime)) {
          stop(webError('WEB_TYPE', '这个地址没有返回 HTML 或纯文本网页。'));
          return;
        }
        if (response.headers['content-encoding'] && !/^identity$/i.test(response.headers['content-encoding'])) {
          stop(webError('WEB_ENCODING', '该网页未返回可直接读取的文本编码。'));
          return;
        }
        const chunks = [];
        let total = 0;
        if (Number(response.headers['content-length']) > byteLimit) {
          stop(webError('WEB_SIZE', '网页超过 768 KB 读取上限。'));
          return;
        }
        response.on('data', chunk => {
          total += chunk.length;
          if (total > byteLimit) {
            stop(webError('WEB_SIZE', '网页超过 768 KB 读取上限。'));
            return;
          }
          chunks.push(chunk);
        });
        response.once('aborted', () => reject(webError('WEB_INTERRUPTED', '网页传输中断，正文未保存。')));
        response.once('error', reject);
        response.once('end', () => {
          try {
            signal.throwIfAborted();
            const bytes = Buffer.concat(chunks),
              charset = type.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] || 'utf-8';
            const text = new TextDecoder(charset, {fatal: true}).decode(bytes);
            resolve({status, mime, text, bytes: total, rawHash: createHash('sha256').update(bytes).digest('hex')});
          } catch {
            reject(webError('WEB_ENCODING', '无法正确解码网页文本。'));
          }
        });
      }
    );
    request.once('error', reject);
    request.once('socket', socket => {
      const send = () => {
        try {
          signal.throwIfAborted();
          if (
            socket.authorized !== true ||
            ipaddr.process(socket.remoteAddress).toString() !== ipaddr.process(pinned.address).toString()
          ) {
            throw invalid('连接身份或实际目标与已核对的网页地址不符。');
          }
          guard('http');
          request.end();
        } catch (error) {
          request.destroy(error);
        }
      };
      if (socket.secureConnecting || !socket.authorized) socket.once('secureConnect', send);
      else send();
    });
  });
}

const omitted = new Set(
  'script style noscript template svg math head nav footer aside form iframe object embed canvas video audio button input select textarea dialog'.split(
    ' '
  )
);
const blocks = new Set(
  'p div section article main h1 h2 h3 h4 h5 h6 li ul ol pre blockquote br tr table dt dd dl header address'.split(' ')
);
function attr(n, key) {
  return n.attrs?.find(a => a.name === key)?.value;
}
function hidden(n) {
  return (
    attr(n, 'hidden') !== undefined ||
    attr(n, 'inert') !== undefined ||
    attr(n, 'aria-hidden')?.toLowerCase() === 'true' ||
    /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\b/i.test(attr(n, 'style') || '')
  );
}
const clean = s => s.replace(/\s+/gu, ' ').trim();
export function extractPage(text, mime) {
  const paragraphs = [];
  let size = 0,
    truncated = false,
    title = '',
    author = '';
  function add(line) {
    line = clean(line);
    if (!line) return;
    if (size >= maxText || paragraphs.length >= maxParagraphs) {
      truncated = true;
      return;
    }
    const slice = line.slice(0, Math.min(1500, maxText - size));
    if (slice.length < line.length) truncated = true;
    paragraphs.push({id: 'P' + (paragraphs.length + 1), text: slice});
    size += slice.length;
  }
  if (mime === 'text/plain') {
    for (const line of text.split(/\r?\n/)) add(line);
  } else {
    if ((text.match(/</g) || []).length > 20000) throw webError('WEB_COMPLEX', '网页标记过多，未提取正文。');
    const doc = parse(text);
    let main = null,
      article = null,
      body = null,
      visits = 0;
    function index(n, depth) {
      if (depth > 100 || ++visits > 60000) throw webError('WEB_COMPLEX', '网页结构过于复杂。');
      if (hidden(n) || (omitted.has(n.tagName) && n.tagName !== 'head')) return;
      if (n.tagName === 'title' && !title)
        title = clean((n.childNodes || []).map(c => c.value || '').join('')).slice(0, 180);
      if (n.tagName === 'meta' && attr(n, 'name')?.toLowerCase() === 'author' && !author)
        author = clean(attr(n, 'content') || '').slice(0, 100);
      if (n.tagName === 'main' && !main) main = n;
      if (n.tagName === 'article' && !article) article = n;
      if (n.tagName === 'body') body = n;
      for (const child of n.childNodes || []) index(child, depth + 1);
    }
    index(doc, 0);
    let line = '';
    const flush = () => {
      add(line);
      line = '';
    };
    function collect(n) {
      if (omitted.has(n.tagName) || hidden(n)) return;
      if (n.nodeName === '#text') {
        line += n.value;
        return;
      }
      const block = blocks.has(n.tagName);
      if (block) flush();
      for (const child of n.childNodes || []) collect(child);
      if (block) flush();
    }
    collect(main || article || body || doc);
    flush();
  }
  if (!paragraphs.length) throw webError('WEB_EMPTY', '没有提取到静态正文。页面可能需要登录或运行脚本。');
  return {title, author, paragraphs, truncated};
}
