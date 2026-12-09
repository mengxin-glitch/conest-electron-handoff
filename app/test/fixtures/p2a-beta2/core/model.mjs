import {ModelCallError,rejectionCode} from './model-outcome.mjs';
export function modelEndpoint(base){const u=new URL(base);if(u.username||u.password||u.search||u.hash)throw new Error('模型地址不能包含密码或查询参数');if(u.protocol!=='https:'&&!(u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)))throw new Error('远程模型请使用 HTTPS');u.pathname=u.pathname.replace(/\/+$/,'').replace(/\/chat\/completions$/,'')+'/chat/completions';return u.href;}
export async function complete({config,key,messages,signal,beforeSubmit,fetchImpl=fetch}){
  let endpoint,body,requestedModel;
  try{
    if(!config?.baseUrl||!config?.model)throw new Error('请先在设置里配置模型');
    endpoint=modelEndpoint(config.baseUrl);const visual=messages.some(m=>Array.isArray(m.content)&&m.content.some(p=>p.type==='image_url'));requestedModel=visual&&config.visionModel?config.visionModel:config.model;
    body=JSON.stringify({model:requestedModel,messages,max_tokens:config.maxOutputTokens||1200,stream:false,...(config.temperature!==undefined&&config.temperature!==null?{temperature:config.temperature}:{})});
  }catch{throw new ModelCallError('LOCAL_NOT_SUBMITTED','模型请求在提交前未通过本地检查');}
  if(signal?.aborted)throw new ModelCallError('LOCAL_NOT_SUBMITTED','本轮已停止，尚未提交模型请求');
  try{if(beforeSubmit&&beforeSubmit()!==true)throw new Error('gate');}catch{throw new ModelCallError('LOCAL_NOT_SUBMITTED','模型提交前的来源、权限或停止核对未通过');}
  const controller=new AbortController(),abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});const timer=setTimeout(abort,config.timeoutMs||60000);
  try{
    const response=await fetchImpl(endpoint,{method:'POST',signal:controller.signal,redirect:'error',headers:{'Content-Type':'application/json',...(key?{Authorization:'Bearer '+key}:{})},body});
    if(!response.ok)throw new ModelCallError(rejectionCode(response.status),response.status===401||response.status===403?'模型认证失败，请检查密钥':response.status===429?'模型额度或频率受限，请稍后再试':'模型服务返回错误（'+response.status+'），操作结果需核对');
    const raw=await response.text();if(raw.length>2*1024*1024)throw new ModelCallError('MODEL_RESPONSE_INVALID','模型回复过大');let value;try{value=JSON.parse(raw);}catch{throw new ModelCallError('MODEL_RESPONSE_INVALID','模型响应格式无效，未解析响应正文');}
    if(!value||typeof value!=='object')throw new ModelCallError('MODEL_RESPONSE_INVALID','模型响应格式无效，未解析响应正文');
    const content=value.choices?.[0]?.message?.content,answer=Array.isArray(content)?content.map(p=>p?.text||'').join(''):String(content||'');if(!answer.trim())throw new ModelCallError('MODEL_RESPONSE_INVALID','模型没有返回可显示的文字');
    if(key&&answer.includes(key))throw new ModelCallError('MODEL_RESPONSE_BLOCKED','模型响应包含凭证，已阻止显示和发送');
    return{answer:answer.slice(0,20000),usage:value.usage,reportedModel:typeof value.model==='string'?value.model.slice(0,120):null,requestedModel};
  }catch(error){
    if(error instanceof ModelCallError)throw error;
    if(controller.signal.aborted)throw new ModelCallError(signal?.aborted?'MODEL_CANCELLED_UNKNOWN':'MODEL_TIMEOUT_UNKNOWN',signal?.aborted?'本轮已停止，外部结果尚未确认':'模型回复超时，用量暂无法确认');
    throw new ModelCallError('MODEL_TRANSPORT_UNKNOWN','模型连接中断或无法取得响应，外部结果尚未确认');
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}
