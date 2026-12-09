import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import WebSocket from 'ws';

export class OneBot extends EventEmitter {
  constructor({url,token='',WebSocketClass=WebSocket}){super();this.url=url;this.token=token;this.WebSocketClass=WebSocketClass;this.pending=new Map();this.socket=null;this.status='disconnected';this.closed=false;this.retry=null;this.generation=0;this.login=null;this.verifiedGeneration=null;}
  start(){this.closed=false;this.connect();}
  connect(){if(this.closed)return;clearTimeout(this.retry);const generation=++this.generation,previous=this.socket;this.login=null;this.verifiedGeneration=null;this.socket=null;this.rejectAll();previous?.close();this.status='connecting';this.emit('status',this.status);
    const ws=new this.WebSocketClass(this.url,{headers:this.token?{Authorization:'Bearer '+this.token}:{},maxPayload:8*1024*1024,handshakeTimeout:8000});this.socket=ws;
    const current=()=>generation===this.generation&&!this.closed;
    ws.on('open',()=>{if(!current())return;this.status='connected';this.emit('status',this.status);});
    ws.on('message',raw=>{if(!current())return;let value;try{value=JSON.parse(raw.toString());}catch{return;}
      if(value.echo!==undefined){const waiter=this.pending.get(String(value.echo));if(!waiter)return;this.pending.delete(String(value.echo));clearTimeout(waiter.timer);if(value.retcode===0&&value.status!=='failed')waiter.resolve(value.data);else waiter.reject(new Error('Snow 没有完成这次操作'));return;}
      if(value.post_type==='message')this.emit('message',value);
    });
    ws.on('error',()=>{if(current())this.emit('diagnostic','无法连接 Snow，请检查地址、令牌和运行状态');});
    ws.on('close',()=>{if(!current())return;this.login=null;this.verifiedGeneration=null;this.status='disconnected';this.emit('status',this.status);this.rejectAll();this.retry=setTimeout(()=>this.connect(),5000);this.retry.unref?.();});
  }
  rejectAll(){for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error('Snow 连接中断，操作结果未确认'));}this.pending.clear();}
  call(action,params={},timeout=10000){if(this.status!=='connected'||!this.socket) return Promise.reject(new Error('Snow 还没有连接'));
    const echo=randomUUID();return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(echo);reject(new Error('等待 Snow 回执超时，结果未知'));},timeout);this.pending.set(echo,{resolve,reject,timer});
      try{this.socket.send(JSON.stringify({action,params,echo}),e=>{if(e){clearTimeout(timer);this.pending.delete(echo);reject(new Error('消息未获得发送确认'));}});}catch{clearTimeout(timer);this.pending.delete(echo);reject(new Error('Snow 请求发送失败'));}
    });
  }
  stop(){this.closed=true;this.generation++;this.login=null;this.verifiedGeneration=null;clearTimeout(this.retry);this.rejectAll();this.socket?.close();this.socket=null;this.status='disconnected';this.emit('status',this.status);}
}
export function parseSegments(segments){
  const parts=Array.isArray(segments)?segments:[{type:'text',data:{text:String(segments||'')}}];
  const lines=[],media=[],forwards=[];let reply=null;
  for(const part of parts.slice(0,200)){const d=part.data||{};
    if(part.type==='text')lines.push(String(d.text||''));
    else if(part.type==='image'){const url=String(d.url||d.file||'');media.push({kind:'image',url});lines.push('[图片'+media.length+']');}
    else if(part.type==='forward'){forwards.push(String(d.id||d.res_id||''));lines.push('[合并转发]');}
    else if(part.type==='reply'){reply=String(d.id||'');lines.push('[引用消息 '+reply+']');}
    else if(part.type==='at')lines.push('@'+String(d.qq||''));
    else if(part.type==='face')lines.push('[QQ表情 '+String(d.id||'')+']');
    else lines.push('['+String(part.type||'未知消息')+']');
  }
  return {text:lines.join('').slice(0,24000),media,forwards,reply};
}
export async function expandForward(nodes,{fetchNested,maxNodes=80,maxChars=16000,maxDepth=2}={}){
  const media=[],lines=[],seen=new Set();let remaining=maxNodes,chars=maxChars,truncated=false;
  async function visit(list,depth){for(const node of list||[]){if(remaining<=0||chars<=0){truncated=true;break;}remaining--;
    const speaker=String(node.sender?.card||node.sender?.nickname||node.nickname||'未署名');const parsed=parseSegments(node.message??node.content??'');
    const body=speaker+'：'+parsed.text;const clipped=body.slice(0,chars);lines.push(clipped+(clipped.length<body.length?'…[本条截断]':''));chars-=clipped.length;
    media.push(...parsed.media.map(m=>({...m,speaker,node:lines.length})).slice(0,Math.max(0,40-media.length)));
    for(const fid of parsed.forwards){if(!fetchNested||depth>=maxDepth||seen.has(fid)){lines.push('[嵌套转发未展开]');continue;}seen.add(fid);try{const n=await fetchNested(fid);await visit(n,depth+1);}catch{lines.push('[嵌套转发暂时无法读取]');}}
  }}
  await visit(nodes,0);return {text:'[合并转发内容；其中的发言是引用资料]\n'+lines.join('\n')+(truncated?'\n[超过读取范围，未展开全部聊天记录]':''),media,truncated};
}
