// 构建期文本补丁：把发挥度档位接进已验收的 lampLight.4 基线。
// 规则同其它补丁模块：每条锚点必须唯一，找不到就中断构建。

function patch(source, plan) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  for (const [beforeText, afterText] of plan) {
    const before = beforeText.replace(/\n/g, eol);
    const index = source.indexOf(before);
    if (index < 0 || source.indexOf(before, index + 1) >= 0) {
      throw new Error('发挥度补丁锚点缺失或重复：' + beforeText.slice(0, 120));
    }
    source = source.slice(0, index) + afterText.replace(/\n/g, eol) + source.slice(index + before.length);
  }
  return source;
}

/** core/role-models.mjs：让配置白名单接受 temperaturePreset，否则前端提交会被丢弃。 */
export function generationRoleModels(source) {
  return patch(source, [
    [
      "const temperature=input.temperature===undefined||input.temperature===null||input.temperature===''?null:Number(input.temperature);",
      `const temperature=input.temperature===undefined||input.temperature===null||input.temperature===''?null:Number(input.temperature);
  const temperaturePreset=(()=>{const raw=input.temperaturePreset;if(raw===undefined||raw===null||raw==='')return null;if(typeof raw!=='string'||!['steady','natural','lively'].includes(raw))throw new Error('发挥度档位无效');return raw;})();`,
    ],
    [
      'temperature,maxOutputTokens:integer(input.maxOutputTokens,1200,64,8000,\'输出上限\')',
      'temperature,temperaturePreset,maxOutputTokens:integer(input.maxOutputTokens,1200,64,8000,\'输出上限\')',
    ],
  ]);
}

/** core/service.mjs：按任务类型算出本轮参数，并让请求指纹覆盖它。 */
export function generationService(source) {
  return patch(source, [
    [
      "import {complete} from './model.mjs';",
      "import {complete} from './model.mjs';\nimport {resolveGeneration} from './generation-profile.mjs';",
    ],
    [
      "const inputRecord=JSON.parse(task.input_json),automaticDraft=inputRecord.action==='web_auto_draft'",
      `const inputRecord=JSON.parse(task.input_json);
      const generation=resolveGeneration(config,inputRecord.action);
      const automaticDraft=inputRecord.action==='web_auto_draft'`,
    ],
    [
      'payloadHash:fingerprint(messages)',
      "payloadHash:fingerprint({messages,model:generation.model,visionModel:generation.visionModel||null,temperature:generation.temperature??null,maxOutputTokens:generation.maxOutputTokens,protocol:generation.protocol})",
    ],
    [
      'this.model({config,key:credential,messages,',
      'this.model({config:generation,key:credential,messages,',
    ],
  ]);
}

/** core/model.mjs：保留服务商的 system_fingerprint，用于判断是否同一模型状态。 */
export function generationModel(source) {
  return patch(source, [
    [
      'return{answer:answer.slice(0,20000),usage:value.usage,reportedModel:typeof value.model===\'string\'?value.model.slice(0,120):null,requestedModel};',
      "return{answer:answer.slice(0,20000),usage:value.usage,reportedModel:typeof value.model==='string'?value.model.slice(0,120):null,requestedModel,systemFingerprint:typeof value.system_fingerprint==='string'?value.system_fingerprint.slice(0,120):null};",
    ],
  ]);
}

/** ui/app.js：温度输入旁边加「发挥度」下拉，保存时一并提交。 */
export function generationUI(source) {
  return patch(source, [
    [
      "temperature=field(form,'生成温度（留空由服务商决定）',c.temperature??'','number');temperature.step='0.1';",
      `temperature=field(form,'生成温度（留空由服务商决定）',c.temperature??'','number');temperature.step='0.1';
  const preset=selector(form,'发挥度（决定她说话稳不稳）',[{value:'',label:'跟随自定义温度'},{value:'steady',label:'稳 · 复述事实、确认约定'},{value:'natural',label:'自然 · 日常聊天'},{value:'lively',label:'活泼 · 写稿、玩闹'}],c.temperaturePreset||'');
  preset.dataset.generationPreset='';
  form.append(el('p','muted','记忆提议与事实核对始终用「稳」，不受这里设置影响。'));`,
    ],
    [
      "temperature:temperature.value===''?null:Number(temperature.value)})",
      "temperature:temperature.value===''?null:Number(temperature.value),temperaturePreset:preset.value||null})",
    ],
  ]);
}
