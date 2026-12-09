import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import https from 'node:https';
import dns from 'node:dns/promises';
const maxPixels = 16_000_000;
// A PNG decoder can return the default still image of an APNG without
// reporting its animation. The animation control chunk precedes image data.
// https://www.w3.org/TR/png-3/#acTL-chunk
function pngHasAnimation(bytes) {
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    if (size > bytes.length - offset - 12) throw Error('incomplete PNG chunk');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    offset += size + 12;
  }
  return false;
}
export async function validateStaticImage(buffer, type = imageType(buffer)) {
  if (buffer.length > 10 * 1024 * 1024) throw Error('单张图片请控制在10MB以内');
  const {default: sharp} = await import('sharp');
  const decoder = sharp(buffer, {limitInputPixels: maxPixels, failOn: 'warning'});
  try {
    const metadata = await decoder.metadata();
    if (metadata.format !== type || !metadata.width || !metadata.height) throw Error('invalid image');
    if (metadata.width * metadata.height > maxPixels) throw Error('pixel limit');
    if ((metadata.pages || 1) > 1 || (type === 'png' && pngHasAnimation(buffer))) {
      throw Object.assign(Error('动态 WebP 或 PNG 请转为 GIF 后再发送。'), {code: 'ANIMATED_FORMAT'});
    }
    // Request a complete pixel decode, including image data after the header.
    await decoder.toColourspace('b-w').raw().toBuffer();
  } catch (cause) {
    if (cause.code === 'ANIMATED_FORMAT') throw cause;
    throw Object.assign(Error('图片无法完整解码。请重新保存为 PNG、JPG 或 WebP，并将尺寸控制在 1600 万像素以内。'), {
      code: 'LOCAL_IMAGE_INVALID',
    });
  }
}
export function imageType(b) {
  if (
    b
      .subarray(0, 6)
      .toString()
      .match(/^GIF8[79]a$/)
  )
    return 'gif';
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'jpeg';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'webp';
  throw new Error('暂时只接受 PNG、JPG、WebP 和 GIF 图片');
}
export function gifTimeline(b) {
  if (imageType(b) !== 'gif' || b.length < 13) throw new Error('GIF文件不完整');
  let p = 13,
    delay = 0.1,
    total = 0;
  const frames = [];
  if (!b.readUInt16LE(6) || !b.readUInt16LE(8) || b.readUInt16LE(6) * b.readUInt16LE(8) > maxPixels)
    throw Error('GIF画布尺寸无效或过大，请缩小后再发送');
  if (b[10] & 128) p += 3 * 2 ** ((b[10] & 7) + 1);
  const skip = () => {
    while (p < b.length) {
      const n = b[p++];
      if (!n) return;
      p += n;
      if (p > b.length) throw new Error('GIF数据被截断');
    }
    throw new Error('GIF数据被截断');
  };
  while (p < b.length) {
    const code = b[p++];
    if (code === 59) break;
    if (code === 33) {
      const label = b[p++];
      if (label === 249) {
        if (p + 6 > b.length || b[p] !== 4 || b[p + 5] !== 0) throw new Error('GIF时间信息无效');
        delay = b.readUInt16LE(p + 2) / 100 || 0.1;
        p += 6;
      } else skip();
    } else if (code === 44) {
      if (p + 9 > b.length) throw new Error('GIF画面不完整');
      const width = b.readUInt16LE(p + 4),
        height = b.readUInt16LE(p + 6);
      if (width * height > 16000000) throw new Error('GIF单帧过大');
      const packed = b[p + 8];
      p += 9;
      if (packed & 128) p += 3 * 2 ** ((packed & 7) + 1);
      p++;
      skip();
      frames.push({index: frames.length, at: total, delay});
      total += delay;
      delay = 0.1;
      if (frames.length > 2000 || total > 180) throw new Error('动图过长，请截短后再发');
    } else throw new Error('GIF编码暂不支持');
  }
  if (!frames.length) throw new Error('动图中没有可读画面');
  let selected = frames;
  if (frames.length > 6) {
    selected = [frames[0]];
    for (let slot = 1; slot < 5; slot++) {
      const target = (frames.at(-1).at * slot) / 5;
      let index = selected.at(-1).index + 1;
      const lastAllowed = frames.length - (6 - slot);
      while (index < lastAllowed && frames[index + 1].at <= target) index++;
      selected.push(frames[index]);
    }
    selected.push(frames.at(-1));
  }
  return {frames: frames.length, duration: total, selected};
}
function run(exe, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {windowsHide: true, stdio: 'ignore'});
    let finished = false;
    const done = e => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      e ? reject(e) : resolve();
    };
    const abort = () => {
      child.kill();
      done(new Error('媒体处理已停止'));
    };
    const timer = setTimeout(() => {
      child.kill();
      done(new Error('动图处理超时'));
    }, 20000);
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) abort();
    child.on('error', err =>
      done(
        Object.assign(new Error('没有找到 FFmpeg，请在设置中选择程序路径'), {
          code: err?.code === 'ENOENT' ? 'FFMPEG_NOT_FOUND' : 'FFMPEG_ERROR',
        })
      )
    );
    child.on('close', code => done(code === 0 ? null : new Error('图片转换失败，未假装完成识别')));
  });
}
async function renderGifStoryboardWithSharp(buffer, timeline, signal) {
  signal?.throwIfAborted();
  const {default: sharp} = await import('sharp');
  const cellWidth = 384,
    cellHeight = 288,
    padding = 6,
    margin = 6;
  const n = timeline.selected.length,
    columns = Math.min(3, n),
    rows = Math.ceil(n / columns);
  const canvasWidth = margin * 2 + columns * cellWidth + (columns - 1) * padding;
  const canvasHeight = margin * 2 + rows * cellHeight + (rows - 1) * padding;
  const white = {r: 255, g: 255, b: 255, alpha: 1};
  const composites = [];
  for (let i = 0; i < n; i++) {
    signal?.throwIfAborted();
    const frame = timeline.selected[i];
    const tile = await sharp(buffer, {page: frame.index, pages: 1, limitInputPixels: maxPixels, failOn: 'warning'})
      .flatten({background: white})
      .resize(cellWidth, cellHeight, {fit: 'contain', background: white, withoutEnlargement: false})
      .png()
      .toBuffer();
    const col = i % columns,
      row = Math.floor(i / columns);
    composites.push({
      input: tile,
      left: margin + col * (cellWidth + padding),
      top: margin + row * (cellHeight + padding),
    });
  }
  signal?.throwIfAborted();
  return sharp({create: {width: canvasWidth, height: canvasHeight, channels: 4, background: white}})
    .composite(composites)
    .png({compressionLevel: 9})
    .toBuffer();
}
async function renderGifStoryboard(buffer, timeline, {ffmpeg, signal}) {
  const customFfmpeg = typeof ffmpeg === 'string' && ffmpeg.trim() && ffmpeg.trim() !== 'ffmpeg';
  if (!customFfmpeg) {
    try {
      const png = await renderGifStoryboardWithSharp(buffer, timeline, signal);
      if (!png || png.length > 6 * 1024 * 1024) throw new Error('没有生成可用的动图画面');
      return png;
    } catch (sharpError) {
      if (signal?.aborted) throw new Error('媒体处理已停止');
      throw new Error('图片转换失败，未假装完成识别', {cause: sharpError});
    }
  }
  const n = timeline.selected.length,
    columns = Math.min(3, n),
    rows = Math.ceil(n / columns);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohabit-gif-')),
    input = path.join(dir, 'input.gif'),
    output = path.join(dir, 'storyboard.png');
  try {
    try {
      fs.writeFileSync(input, buffer);
      const select = timeline.selected.map(f => 'eq(n\\,' + f.index + ')').join('+');
      await run(
        ffmpeg.trim(),
        [
          '-hide_banner',
          '-nostdin',
          '-loglevel',
          'error',
          '-xerror',
          '-err_detect',
          'explode',
          '-ignore_loop',
          '1',
          '-i',
          input,
          '-vf',
          `select=${select},scale=384:288:force_original_aspect_ratio=decrease,pad=384:288:(ow-iw)/2:(oh-ih)/2:color=white,tile=${columns}x${rows}:nb_frames=${n}:padding=6:margin=6:color=white`,
          '-frames:v',
          '1',
          '-compression_level',
          '9',
          '-pred',
          'mixed',
          '-y',
          output,
        ],
        signal
      );
      if (!fs.existsSync(output) || fs.statSync(output).size > 6 * 1024 * 1024)
        throw new Error('没有生成可用的动图画面');
      return fs.readFileSync(output);
    } catch (error) {
      if (error?.code !== 'FFMPEG_NOT_FOUND') throw error;
      try {
        const png = await renderGifStoryboardWithSharp(buffer, timeline, signal);
        if (!png || png.length > 6 * 1024 * 1024) throw new Error('没有生成可用的动图画面');
        return png;
      } catch (sharpError) {
        if (signal?.aborted) throw new Error('媒体处理已停止');
        throw new Error('图片转换失败，未假装完成识别', {cause: sharpError});
      }
    }
  } finally {
    for (const f of [input, output])
      try {
        fs.unlinkSync(f);
      } catch {}
    try {
      fs.rmdirSync(dir);
    } catch {}
  }
}

export async function prepareImage(buffer, {ffmpeg = 'ffmpeg', signal} = {}) {
  if (buffer.length > 10 * 1024 * 1024) throw new Error('单张图片请控制在10MB以内');
  const type = imageType(buffer);
  if (type !== 'gif') {
    await validateStaticImage(buffer, type);
    signal?.throwIfAborted();
    return {url: 'data:image/' + type + ';base64,' + buffer.toString('base64'), note: '静态图片'};
  }
  const timeline = gifTimeline(buffer),
    n = timeline.selected.length;
  const png = await renderGifStoryboard(buffer, timeline, {ffmpeg, signal});
  const coverage = n === timeline.frames ? '全部' + n + '帧' : '抽取的' + n + '帧';
  return {
    url: 'data:image/png;base64,' + png.toString('base64'),
    note: `GIF多帧观察，原图${timeline.frames}帧，时长${timeline.duration.toFixed(2)}秒。按从左到右、从上到下的顺序拼接${coverage}，时间点为${timeline.selected.map(f => f.at.toFixed(2) + '秒').join('、')}。请依据所附画面描述变化。`,
    timeline,
  };
}
const privateIP = address =>
  /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) || address.includes(':');
/** Only QQ image hosts, resolve once and pin that address; do not forward account credentials. */
export async function qqImage(url, signal, redirects = 0, beforeRequest = null) {
  signal?.throwIfAborted();
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.username || u.password || !/(^|\.)(qq\.com|qpic\.cn|qlogo\.cn)$/.test(u.hostname))
    throw new Error('这张图片不是可直接读取的QQ图片地址');
  if (beforeRequest && beforeRequest({phase: 'before_dns', redirects}) !== true)
    throw new Error('图片读取前核对未通过');
  const addresses = await dns.lookup(u.hostname, {all: true});
  const v4 = addresses.find(a => a.family === 4 && !privateIP(a.address));
  if (!v4 || addresses.some(a => a.family === 4 && privateIP(a.address))) throw new Error('图片地址不可用');
  signal?.throwIfAborted();
  if (beforeRequest && beforeRequest({phase: 'before_http', redirects}) !== true)
    throw new Error('图片读取前核对未通过');
  return new Promise((resolve, reject) => {
    const req = https.get(u, {signal, lookup: (_h, _o, cb) => cb(null, v4.address, 4)}, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        res.resume();
        if (redirects >= 2) return reject(new Error('图片跳转过多'));
        qqImage(new URL(res.headers.location, u).href, signal, redirects + 1, beforeRequest).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('QQ图片已经过期或无法读取'));
        return;
      }
      let size = 0;
      const chunks = [];
      res.on('data', b => {
        size += b.length;
        if (size > 10 * 1024 * 1024) {
          req.destroy();
          reject(new Error('QQ图片过大'));
        } else chunks.push(b);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', () => reject(new Error('图片下载中断')));
    });
    req.setTimeout(12000, () => req.destroy(new Error('图片下载超时')));
    req.on('error', () => reject(new Error('图片下载失败')));
  });
}
