export function modelEndpoint(base){const u=new URL(base);if(u.username||u.password||u.search||u.hash)throw new Error('模型地址不能包含密码或查询参数');if(u.protocol!=='https:'&&!(u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)))throw new Error('远程模型请使用 HTTPS');u.pathname=u.pathname.replace(/\/+$/,'').replace(/\/chat\/completions$/,'')+'/chat/completions';return u.href;}
export async function complete({config,key,messages,signal,fetchImpl=fetch}){
  if(!config?.baseUrl||!config?.model)throw new Error('请先在设置里配置模型');
  const controller=new AbortController(),abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();const timer=setTimeout(abort,config.timeoutMs||60000);
  try{
    const visual=messages.some(m=>Array.isArray(m.content)&&m.content.some(p=>p.type==='image_url'));
    const requestedModel=visual&&config.visionModel?config.visionModel:config.model;
    const r=await fetchImpl(modelEndpoint(config.baseUrl),{method:'POST',signal:controller.signal,redirect:'error',headers:{'Content-Type':'application/json',...(key?{Authorization:'Bearer '+key}:{})},body:JSON.stringify({model:requestedModel,messages,max_tokens:config.maxOutputTokens||1200,stream:false,...(config.temperature!==undefined&&config.temperature!==null?{temperature:config.temperature}:{})})});
    if(!r.ok)throw new Error(r.status===401||r.status===403?'模型认证失败，请检查密钥':r.status===429?'模型额度或频率受限，请稍后再试':'模型没有完成请求（'+r.status+'）');
    const raw=await r.text();if(raw.length>2*1024*1024)throw new Error('模型回复过大');let value;try{value=JSON.parse(raw);}catch{throw new Error('模型响应格式无效，未解析响应正文');}const content=value.choices?.[0]?.message?.content;
    const answer=Array.isArray(content)?content.map(p=>p.text||'').join(''):String(content||'');if(!answer.trim())throw new Error('模型没有返回可显示的文字');
    if(key&&answer.includes(key))throw new Error('模型响应包含凭证，已阻止显示和发送');return{answer:answer.slice(0,20000),usage:value.usage,reportedModel:typeof value.model==='string'?value.model.slice(0,120):null,requestedModel};
  }catch(e){if(controller.signal.aborted)throw new Error(signal?.aborted?'本轮已停止':'模型回复超时，用量暂无法确认');if(e instanceof TypeError)throw new Error('模型连接失败，请检查网络与地址');throw e;}
  finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}
