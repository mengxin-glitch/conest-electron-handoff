import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import {randomUUID} from 'node:crypto';import {spawn} from 'node:child_process';import https from 'node:https';import dns from 'node:dns/promises';
export function imageType(b){if(b.subarray(0,6).toString().match(/^GIF8[79]a$/))return'gif';if(b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return'png';if(b[0]===255&&b[1]===216&&b[2]===255)return'jpeg';if(b.subarray(0,4).toString()==='RIFF'&&b.subarray(8,12).toString()==='WEBP')return'webp';throw new Error('暂时只接受 PNG、JPG、WebP 和 GIF 图片');}
export function gifTimeline(b){
  if(imageType(b)!=='gif'||b.length<13)throw new Error('GIF文件不完整');let p=13,delay=.1,total=0;const frames=[];
  if(b[10]&128)p+=3*(2**((b[10]&7)+1));
  const skip=()=>{while(p<b.length){const n=b[p++];if(!n)return;p+=n;if(p>b.length)throw new Error('GIF数据被截断');}throw new Error('GIF数据被截断');};
  while(p<b.length){const code=b[p++];if(code===59)break;
    if(code===33){const label=b[p++];if(label===249){if(p+6>b.length||b[p]!==4)throw new Error('GIF时间信息无效');delay=Math.max(.02,b.readUInt16LE(p+2)/100||.1);p+=6;}else skip();}
    else if(code===44){if(p+9>b.length)throw new Error('GIF画面不完整');const width=b.readUInt16LE(p+4),height=b.readUInt16LE(p+6);if(width*height>16000000)throw new Error('GIF单帧过大');const packed=b[p+8];p+=9;if(packed&128)p+=3*(2**((packed&7)+1));p++;skip();frames.push({index:frames.length,at:total,delay});total+=delay;delay=.1;if(frames.length>2000||total>180)throw new Error('动图过长，请截短后再发');}
    else throw new Error('GIF编码暂不支持');
  }
  if(!frames.length)throw new Error('动图中没有可读画面');
  const selected=[...new Set(Array.from({length:Math.min(6,frames.length)},(_,i)=>{const at=frames.at(-1).at*i/Math.max(1,Math.min(6,frames.length)-1);let index=0;for(const f of frames){if(f.at>at)break;index=f.index;}return index;}))].map(i=>frames[i]);
  return {frames:frames.length,duration:total,selected};
}
function run(exe,args,signal){return new Promise((resolve,reject)=>{const child=spawn(exe,args,{windowsHide:true,stdio:'ignore'});let finished=false;
  const done=(e)=>{if(finished)return;finished=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);e?reject(e):resolve();};
  const abort=()=>{child.kill();done(new Error('媒体处理已停止'));};const timer=setTimeout(()=>{child.kill();done(new Error('动图处理超时'));},20000);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  child.on('error',()=>done(new Error('没有找到 FFmpeg，请在设置中选择程序路径')));child.on('close',code=>done(code===0?null:new Error('图片转换失败，未假装完成识别')));
});}
export async function prepareImage(buffer,{ffmpeg='ffmpeg',signal}={}){
  if(buffer.length>10*1024*1024)throw new Error('单张图片请控制在10MB以内');const type=imageType(buffer);
  if(type!=='gif')return {url:'data:image/'+type+';base64,'+buffer.toString('base64'),note:'静态图片'};
  const timeline=gifTimeline(buffer),dir=fs.mkdtempSync(path.join(os.tmpdir(),'cohabit-gif-')),input=path.join(dir,'input.gif'),output=path.join(dir,'storyboard.png');
  try{fs.writeFileSync(input,buffer);const n=timeline.selected.length,columns=Math.min(3,n),rows=Math.ceil(n/columns);
    const select=timeline.selected.map(f=>'eq(n\\,'+f.index+')').join('+');
    await run(ffmpeg,['-hide_banner','-nostdin','-loglevel','error','-ignore_loop','1','-i',input,'-vf',`select=${select},scale=384:288:force_original_aspect_ratio=decrease,pad=384:288:(ow-iw)/2:(oh-ih)/2:color=white,tile=${columns}x${rows}:nb_frames=${n}:padding=6:margin=6:color=white`,'-frames:v','1','-compression_level','9','-pred','mixed','-y',output],signal);
    if(!fs.existsSync(output)||fs.statSync(output).size>6*1024*1024)throw new Error('没有生成可用的动图画面');const png=fs.readFileSync(output);
    return{url:'data:image/png;base64,'+png.toString('base64'),note:`GIF多帧观察：原图${timeline.frames}帧，时长${timeline.duration.toFixed(2)}秒；按从左到右、从上到下的顺序拼接${n}帧，时间点为${timeline.selected.map(f=>f.at.toFixed(2)+'秒').join('、')}。只依据采样画面判断变化，不能声称看到了采样间的全部动作。`,timeline};
  }finally{for(const f of[input,output])try{fs.unlinkSync(f);}catch{}try{fs.rmdirSync(dir);}catch{}}
}
const privateIP=address=>/^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)||address.includes(':');
/** Only QQ image hosts, resolve once and pin that address; do not forward account credentials. */
export async function qqImage(url,signal,redirects=0,beforeRequest=null){signal?.throwIfAborted();const u=new URL(url);if(u.protocol!=='https:'||u.username||u.password||!/(^|\.)(qq\.com|qpic\.cn|qlogo\.cn)$/.test(u.hostname))throw new Error('这张图片不是可直接读取的QQ图片地址');if(beforeRequest&&beforeRequest({phase:'before_dns',redirects})!==true)throw new Error('图片读取前核对未通过');
  const addresses=await dns.lookup(u.hostname,{all:true});const v4=addresses.find(a=>a.family===4&&!privateIP(a.address));if(!v4||addresses.some(a=>a.family===4&&privateIP(a.address)))throw new Error('图片地址不可用');
  signal?.throwIfAborted();if(beforeRequest&&beforeRequest({phase:'before_http',redirects})!==true)throw new Error('图片读取前核对未通过');
  return new Promise((resolve,reject)=>{const req=https.get(u,{signal,lookup:(_h,_o,cb)=>cb(null,v4.address,4)},res=>{
    if([301,302,303,307,308].includes(res.statusCode)){res.resume();if(redirects>=2)return reject(new Error('图片跳转过多'));qqImage(new URL(res.headers.location,u).href,signal,redirects+1,beforeRequest).then(resolve,reject);return;}
    if(res.statusCode!==200){res.resume();reject(new Error('QQ图片已经过期或无法读取'));return;}let size=0;const chunks=[];
    res.on('data',b=>{size+=b.length;if(size>10*1024*1024){req.destroy();reject(new Error('QQ图片过大'));}else chunks.push(b);});res.on('end',()=>resolve(Buffer.concat(chunks)));res.on('error',()=>reject(new Error('图片下载中断')));
  });req.setTimeout(12000,()=>req.destroy(new Error('图片下载超时')));req.on('error',()=>reject(new Error('图片下载失败')));});
}
