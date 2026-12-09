import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';

const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const output=path.join(root,'preview','core-share');
const markerName='core-share-marker.json';
const client=path.join(root,'examples','core-api','client.mjs');
const inProgress=new Set(['queued','running','ready','sending']);
const replyText='这是一条仅由 core-share smoke model gate 生成的本机回复。';
const crashText='请接着当前合成创作往下写一段，并保存本轮回复。';
const pairingSecrets=new Set();

function check(condition,message) {
  if(!condition)throw new Error(message);
}
function deferred() {
  let resolve;
  const promise=new Promise(done=>{resolve=done;});
  return {promise,resolve};
}
function requests(studio) {
  return studio.db.db.prepare('SELECT count(*) n FROM model_requests').get().n;
}
function writeJson(file,value) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n','utf8');
}
function redact(value) {
  let result=String(value??'');
  for(const secret of pairingSecrets)if(secret)result=result.split(secret).join('[redacted]');
  return result.slice(0,360);
}
function visitFiles(directory,visit) {
  let entries;
  try {entries=fs.readdirSync(directory,{withFileTypes:true});} catch {return;}
  for(const entry of entries) {
    const file=path.join(directory,entry.name);
    if(entry.isSymbolicLink())continue;
    if(entry.isDirectory())visitFiles(file,visit);
    else if(entry.isFile())visit(file);
  }
}
function assertNoPairingCodeOnDisk(profileDirectory) {
  const codes=[...pairingSecrets].filter(Boolean);
  const files=[];
  visitFiles(profileDirectory,file=>files.push(file));
  visitFiles(output,file=>files.push(file));
  for(const file of files) {
    let bytes;
    try {bytes=fs.readFileSync(file);} catch {continue;}
    for(const code of codes) {
      const needle=Buffer.from(code,'utf8');
      let at=bytes.indexOf(needle);
      while(at>=0) {
        const before=at>0?String.fromCharCode(bytes[at-1]):'';
        const after=at+needle.length<bytes.length?String.fromCharCode(bytes[at+needle.length]):'';
        if(!/[A-Za-z0-9_-]/u.test(before)&&!/[A-Za-z0-9_-]/u.test(after)) {
          throw new Error('配对码出现在演练资料或报告文件中。');
        }
        at=bytes.indexOf(needle,at+1);
      }
    }
  }
}
function checkProcessChannels(code) {
  check(!process.argv.some(value=>value===code),'配对码进入了进程参数。');
  check(!Object.values(process.env).some(value=>value===code),'配对码进入了进程环境。');
}

async function runSharedCli(args,code,{timeoutMs=12000}={}) {
  check(typeof code==='string'&&code.length>0,'共享 CLI 缺少内存中的配对码。');
  checkProcessChannels(code);
  const env={...process.env,ELECTRON_RUN_AS_NODE:'1',TEMP:path.join(root,'profiles','.temp'),TMP:path.join(root,'profiles','.temp')};
  for(const key of Object.keys(env))if(['NODE_OPTIONS','NODE_PATH','COHABIT_DATA_DIR'].includes(key.toUpperCase()))delete env[key];
  const child=spawn(process.execPath,[client,'--shared',...args],{cwd:root,env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  const stdout=[],stderr=[];
  let size=0;
  const collect=(target,stream)=>stream.on('data',chunk=>{
    size+=chunk.length;
    if(size>512*1024){child.kill();return;}
    target.push(Buffer.from(chunk));
  });
  collect(stdout,child.stdout);
  collect(stderr,child.stderr);
  const closed=new Promise((resolve,reject)=>{
    child.once('error',()=>reject(new Error('共享 CLI 子进程启动失败。')));
    child.once('close',(status,signal)=>resolve({status,signal}));
  });
  child.stdin.on('error',()=>{});
  child.stdin.end(Buffer.from(code+'\n','utf8'));
  let timer;
  let result;
  try {
    result=await Promise.race([
      closed,
      new Promise((_,reject)=>{timer=setTimeout(()=>{child.kill();reject(new Error('共享 CLI 子进程超时。'));},timeoutMs);})
    ]);
  } finally {clearTimeout(timer);}
  const out=Buffer.concat(stdout).toString('utf8');
  const err=Buffer.concat(stderr).toString('utf8');
  check(!out.includes(code)&&!err.includes(code),'共享 CLI 输出包含配对码。');
  let response;
  for(const line of out.split(/\r?\n/u).reverse()) {
    if(!line.trim())continue;
    try {response=JSON.parse(line);break;} catch {}
  }
  check(response&&typeof response==='object','共享 CLI 没有返回结构化回执。');
  return {status:result.status,response};
}

export async function runCoreShareWindowCheck({window,studio,profile,phase}) {
  const profileName=process.argv.find(arg=>arg.startsWith('--conest-profile='))?.slice('--conest-profile='.length);
  check(profileName===profile.name&&/^verify-ui-[a-f0-9]{12}$/u.test(profile.name),'共享验收资料编号无效。');
  check(['core-share-live','core-share-reopen'].includes(phase),'共享验收阶段无效。');
  fs.mkdirSync(output,{recursive:true});
  const reportFile=path.join(output,`${phase}.json`);
  const markerFile=path.join(profile.directory,markerName);
  const run=(fn,...args)=>window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const invoke=(name,args={})=>run((action,payload)=>window.studio.invoke(action,payload),name,args);
  const wait=async(fn,label,timeout=14000)=>{
    const until=Date.now()+timeout;
    while(Date.now()<until) {
      const value=await fn();
      if(value)return value;
      await pause(45);
    }
    throw new Error(`等待${label}超时。`);
  };
  const checks=[];
  const metrics={cliChildren:0,modelGateCalls:0,requestsBefore:requests(studio),requestsAfter:requests(studio)};
  let originalModel=null;
  let releaseModel=null;
  let gateStarted=false;

  async function currentScope() {
    const snapshot=await invoke('snapshot');
    check(snapshot?.ok===true,'无法读取共享演练界面状态。');
    const scope=snapshot.value?.integration?.coreTurn;
    check(typeof scope?.roleId==='string'&&typeof scope?.conversationId==='string','共享演练资料缺少绑定的角色和私聊。');
    return scope;
  }
  async function waitForPrivateShareControls() {
    await wait(()=>run(()=>!!document.querySelector('[data-core-turn-open]')),'客厅回合入口');
    await run(()=>document.querySelector('[data-core-turn-open]')?.click());
    await wait(()=>run(()=>{
      const button=document.querySelector('[data-core-share-open]');
      return !!button&&!button.disabled&&!button.hidden;
    }),'已启用的私聊共享入口');
    await wait(()=>run(()=>!!document.querySelector('.composer textarea')),'私聊输入区');
  }
  async function state() {
    const result=await invoke('core.share.state',{});
    check(result?.ok===true&&result.value&&typeof result.value.active==='boolean','共享状态接口回执无效。');
    check(!Object.hasOwn(result.value,'pairing'),'共享状态不应返回配对码。');
    return result.value;
  }
  async function clickControl(selector,label) {
    await wait(()=>run(value=>{
      const button=document.querySelector(value);
      return !!button&&!button.disabled&&!button.hidden;
    },selector),label);
    await run(value=>document.querySelector(value)?.click(),selector);
  }
  async function pairingFromUi() {
    const value=await wait(()=>run(()=>{
      const input=document.querySelector('[data-core-share-pairing]');
      return input?.value?{value:input.value,readOnly:input.readOnly}:null;
    }),'只读配对码输入框');
    check(value.readOnly===true,'配对码控件应为只读输入框。');
    pairingSecrets.add(value.value);
    checkProcessChannels(value.value);
    return value.value;
  }
  async function openPairing(previous=null) {
    await clickControl('[data-core-share-open]','开启或更换共享配对码');
    const code=await pairingFromUi();
    if(previous!==null)check(code!==previous,'开启共享没有轮换配对码。');
    const current=await state();
    check(current.active===true,'开启共享后状态仍为关闭。');
    const expiresAt=typeof current.expiresAt==='number'?current.expiresAt:Date.parse(current.expiresAt);
    check(Number.isFinite(expiresAt)&&expiresAt>Date.now(),'共享状态缺少有效过期时间。');
    return code;
  }
  async function enterSyntheticGate(scope) {
    originalModel=studio.model;
    const gate=deferred();
    releaseModel=gate.resolve;
    studio.model=async request=>{
      const taskId=request?.requestContext?.taskId;
      const row=typeof taskId==='string'?studio.db.db.prepare('SELECT role_id,conversation_id FROM runtime_tasks WHERE id=?').get(taskId):null;
      check(request?.requestContext?.roleId===scope.roleId&&row?.role_id===scope.roleId&&row?.conversation_id===scope.conversationId,
        '模型闸门只允许绑定角色的合成回合。');
      metrics.modelGateCalls++;
      gateStarted=true;
      await gate.promise;
      request.signal?.throwIfAborted();
      return {answer:replyText,usage:{prompt_tokens:4,completion_tokens:3},reportedModel:'core-share-local-smoke'};
    };
  }
  function restoreModel() {
    if(originalModel)studio.model=originalModel;
    releaseModel?.();
  }
  async function successfulValue(args,code,label) {
    const result=await runSharedCli(args,code);
    metrics.cliChildren++;
    check(result.status===0&&result.response.ok===true&&result.response.value,label);
    return result.response.value;
  }
  async function rejectedCli(args,code,label) {
    const result=await runSharedCli(args,code);
    metrics.cliChildren++;
    check(result.status!==0||result.response.ok===false,label);
    return result.response;
  }
  async function cliSubmit(code,submissionId,text) {
    return runSharedCli(['submit',submissionId,text,'--no-wait'],code);
  }
  async function writeSuccessReport(extra={}) {
    metrics.requestsAfter=requests(studio);
    const report={ok:true,phase,electron:process.versions.electron,checks,metrics,...extra};
    writeJson(reportFile,report);
    assertNoPairingCodeOnDisk(profile.directory);
    return report;
  }

  try {
    const scope=await currentScope();
    const db=studio.db.db;
    if(phase==='core-share-reopen') {
      check(fs.existsSync(markerFile),'live 阶段的检查 marker 缺失。');
      const marker=JSON.parse(fs.readFileSync(markerFile,'utf8'));
      check(marker.ok===true&&marker.phase==='core-share-live'&&marker.profile===profile.name,'live 阶段 marker 格式或资料编号不匹配。');
      check(Array.isArray(marker.checks)&&marker.checks.length>0,'live 阶段 marker 缺少检查项。');
      check(marker.roleId===scope.roleId&&marker.conversationId===scope.conversationId,'重开后的角色或私聊范围变化。');
      check(requests(studio)===marker.requests,'重开时模型请求计数发生变化。');
      const closed=await state();
      check(closed.active===false,'完整重开后共享应默认为关闭。');
      const completed=await invoke('core.turn.status',{turnId:marker.turnId});
      check(completed?.ok===true&&completed.value?.turnId===marker.turnId&&completed.value?.state==='completed','原已完成回合重开后状态不正确。');
      const latest=await invoke('core.turn.status',{turnId:marker.crashTurnId});
      check(latest?.ok===true&&latest.value?.turnId===marker.crashTurnId&&latest.value?.state==='unknown','硬退出中的回合重开后应恢复为 unknown。');
      const crashByKey=await invoke('core.turn.status',{submissionId:marker.crashSubmissionId});
      check(crashByKey?.ok===true&&crashByKey.value?.turnId===marker.crashTurnId&&crashByKey.value?.state==='unknown',
        '重开后按 crash submission key 查询未恢复 unknown。');
      const retry=await invoke('core.turn.submit',{submissionId:marker.crashSubmissionId,text:crashText});
      check(retry?.ok===true&&retry.value?.turnId===marker.crashTurnId&&retry.value?.state==='unknown'&&retry.value?.reused===true,
        '重开后同号重试未复用 unknown 回合。');
      const desktopRead=await invoke('core.turn.read',{turnId:marker.turnId});
      check(desktopRead?.ok===true&&desktopRead.value?.reply?.status==='withheld'&&!Object.hasOwn(desktopRead.value.reply,'text'),
        '重开后的桌面读取未保留已撤回来源状态。');
      checks.push('进程重开后共享默认为关闭；处理中请求恢复为 unknown，原已完成回合仍按原 turnId 查询。');
      checks.push('重开后按提交 key 查询并重试均复用 unknown 回合，已撤回回复继续 withheld。');
      await waitForPrivateShareControls();
      const newCode=await openPairing();
      const sharedCrashStatus=await successfulValue(['status','--submission-id',marker.crashSubmissionId],newCode,
        '新配对码未能读取 crash key 状态。');
      check(sharedCrashStatus.turnId===marker.crashTurnId&&sharedCrashStatus.state==='unknown','共享 CLI 的 crash key 状态与桌面不一致。');
      const sharedRetry=await successfulValue(['submit',marker.crashSubmissionId,crashText,'--no-wait'],newCode,
        '共享 CLI 原号重试失败。');
      check(sharedRetry.turnId===marker.crashTurnId&&sharedRetry.state==='unknown'&&sharedRetry.reused===true,
        '共享 CLI 原号重试没有复用 unknown 回合。');
      const sharedRead=await successfulValue(['read',marker.turnId],newCode,'新配对码未能读取已完成回合。');
      check(sharedRead.reply?.status==='withheld'&&!Object.hasOwn(sharedRead.reply,'text'),'重开后的共享读取泄露了已撤回正文。');
      checks.push('重新配对后的共享 CLI 可按 crash key 查询 unknown、同号重试复用，并回读原回合 withheld。');
      check(requests(studio)===marker.requests,'重开期间查询或原号重试触发了新模型请求。');
      await writeSuccessReport({reopenedFromMarker:true,originalRequests:marker.requests,crashTurnState:'unknown'});
      return;
    }

    const initial=await state();
    check(initial.active===false,'live 阶段开始时共享应为关闭。');
    await waitForPrivateShareControls();
    let pairing=await openPairing();
    const originalPairing=pairing;
    const beforeStoryRequests=requests(studio);
    const pairingParts=pairing.split('.');
    check(pairingParts.length===3&&pairingParts[2].length===43,'共享配对码格式无效。');
    pairingParts[2]=(pairingParts[2][0]==='A'?'B':'A')+pairingParts[2].slice(1);
    const wrong=pairingParts.join('.');
    pairingSecrets.add(wrong);
    const wrongSubmit=await rejectedCli(['submit','wrong_'+randomUUID(),'错配对码不得提交','--no-wait'],wrong,
      '错误配对码被接受。');
    check(requests(studio)===beforeStoryRequests,'错误配对码触发了模型请求。');
    check(wrongSubmit.ok!==true,'错误配对码返回成功回执。');
    checks.push('真实 CLI 子进程从 UTF-8 stdin 首行读取配对码；错误码在无模型请求时被拒绝。');

    const outOfScope=await invoke('core.turn.submit',{submissionId:'scope_'+randomUUID(),text:'越范围参数不得产生请求。',roleId:randomUUID(),conversationId:randomUUID(),room:'qq'});
    check(outOfScope?.ok===false,'含额外角色、会话和 room 的请求未被拒绝。');
    check(requests(studio)===beforeStoryRequests,'越范围参数触发了模型请求。');
    checks.push('桌面回合接口拒绝额外角色、会话与 room 参数，模型请求计数保持不变。');

    const storySubmissionId='story_'+randomUUID();
    const storyText='接着窗边的纸鲸鱼写下去，请保存第二稿。';
    const storyCli=await cliSubmit(pairing,storySubmissionId,storyText);
    metrics.cliChildren++;
    check(storyCli.status===0&&storyCli.response.ok===true&&storyCli.response.value,'真实 rehearsalModel 的 CLI 续稿未返回受理回执。');
    const storyReceipt=storyCli.response.value;
    check(inProgress.has(storyReceipt.state),'CLI 续稿未先返回进行中的受理回执。');
    await wait(async()=>{
      const result=await invoke('core.turn.status',{turnId:storyReceipt.turnId});
      return result?.ok===true&&result.value?.state==='completed'?result.value:null;
    },'CLI 续写第 2 稿完成',20000);
    const storyRead=await invoke('core.turn.read',{turnId:storyReceipt.turnId});
    check(storyRead?.ok===true&&storyRead.value?.reply?.status==='available'&&storyRead.value?.draft?.status==='available'&&
      storyRead.value.draft.version===2&&storyRead.value.draft.text.startsWith('《窗边的纸鲸鱼》 · 第2稿（虚构作品）\n\n')&&
      storyRead.value.draft.text.includes('远处有人走过，手里提着蓝色杯子。'),
      '真实 CLI 续稿未保存为包含既有事实的第 2 稿。');
    const storyWork=studio.story.view({roleId:scope.roleId,room:'desktop'}).work;
    check(storyWork?.draftCount===2&&storyWork.userPaused===false,'第 2 稿后的共创状态未核对。');
    const paused=await invoke('story.control',{roleId:scope.roleId,room:'desktop',storyId:storyWork.id,
      expectedVersion:storyWork.version,userPaused:true});
    check(paused?.ok===true&&paused.value?.work?.userPaused===true,'smoke 文本闸门前暂停共创失败。');
    checks.push('真实共享 CLI 经原 rehearsalModel 续写并回读第 2 稿，稿件保留纸鲸鱼故事及既有场景事实。');
    checks.push('纯文本 smoke 模型闸门启用前，通过桌面创作控制暂停共创。');
    const baseline=requests(studio);
    metrics.requestsBefore=baseline;
    check(baseline===beforeStoryRequests+1,'第 2 稿应只增加一条合成模型请求。');

    const submissionId='share_'+randomUUID();
    const text='共享桌面回合与 CLI 使用同一个提交编号和正文。';
    await enterSyntheticGate(scope);
    const cliPromise=cliSubmit(pairing,submissionId,text);
    const desktopPromise=invoke('core.turn.submit',{submissionId,text});
    const [cliResult,desktopResult]=await Promise.all([cliPromise,desktopPromise]);
    metrics.cliChildren++;
    check(cliResult.status===0&&cliResult.response.ok===true&&cliResult.response.value,'真实共享 CLI 未返回受理回执。');
    check(desktopResult?.ok===true&&desktopResult.value,'桌面 API 未返回受理回执。');
    const cliReceipt=cliResult.response.value,desktopReceipt=desktopResult.value;
    check(cliReceipt.submissionId===submissionId&&desktopReceipt.submissionId===submissionId,'回执提交编号与本轮不匹配。');
    check(cliReceipt.turnId===desktopReceipt.turnId,'桌面与 CLI 没有绑定同一回合。');
    check(inProgress.has(cliReceipt.state),'共享 --no-wait 没有在回合仍进行时返回。');
    check(typeof cliReceipt.reused==='boolean'&&typeof desktopReceipt.reused==='boolean'&&cliReceipt.reused!==desktopReceipt.reused,
      '桌面与 CLI 的同 key 请求未表现为单次新建加一次复用。');
    await wait(()=>gateStarted,'合成模型闸门启动');
    check(metrics.modelGateCalls===1,'同 key 竞争创建了多个模型调用。');
    check(requests(studio)===baseline+1,'同 key 竞争没有且仅有一条模型请求。');
    const repeated=await invoke('core.turn.submit',{submissionId,text});
    check(repeated?.ok===true&&repeated.value?.turnId===cliReceipt.turnId&&repeated.value.reused===true,
      '桌面重复提交没有复用同一回合。');
    const conflict=await invoke('core.turn.submit',{submissionId,text:'相同提交编号不得绑定另一段正文。'});
    check(conflict?.ok===false&&conflict.code==='SUBMISSION_CONFLICT','改正文没有触发提交编号冲突。');
    check(requests(studio)===baseline+1,'重复或冲突提交改变了模型请求计数。');
    checks.push('真实异步 CLI 子进程以 --no-wait 收到进行中回执并退出；与桌面同时提交同 key 只创建一个回合和一条模型请求。');
    checks.push('相同提交编号与正文复用原回合，修改正文返回 SUBMISSION_CONFLICT。');

    releaseModel();
    const completed=await wait(async()=>{
      const result=await invoke('core.turn.status',{turnId:cliReceipt.turnId});
      return result?.ok===true&&result.value?.state==='completed'?result.value:null;
    },'合成模型闸门释放后的回合完成',20000);
    check(completed.turnId===cliReceipt.turnId,'完成状态指向其他回合。');
    const desktopRead=await invoke('core.turn.read',{turnId:cliReceipt.turnId});
    check(desktopRead?.ok===true&&desktopRead.value?.reply?.status==='available'&&desktopRead.value.reply.text===replyText,
      '桌面读取没有返回合成模型生成的已保存回复。');
    const cliStatus=await successfulValue(['status','--submission-id',submissionId],pairing,'共享 CLI 状态查询失败。');
    check(cliStatus.turnId===cliReceipt.turnId&&cliStatus.state==='completed','共享 CLI 状态与桌面状态不一致。');
    const cliRead=await successfulValue(['read',cliReceipt.turnId],pairing,'共享 CLI 读取失败。');
    check(cliRead.reply?.status==='available'&&cliRead.reply.text===replyText,'共享 CLI 未读取到同一条合成回复。');
    checks.push('模型闸门释放后桌面与共享 CLI 均读取同一条 completed 回复。');

    const source=db.prepare(`SELECT id FROM content_sources
      WHERE kind='message' AND ref_id=? AND role_id=? AND conversation_id=?`).get(desktopRead.value.reply.messageId,scope.roleId,scope.conversationId);
    check(typeof source?.id==='string','本轮回复缺少可撤回的 content_sources 来源记录。');
    const withdrawn=await invoke('memory.source.retract',{roleId:scope.roleId,room:'desktop',id:source.id});
    check(withdrawn?.ok===true,'受信桌面来源撤回调用失败。');
    const withheldDesktop=await invoke('core.turn.read',{turnId:cliReceipt.turnId});
    check(withheldDesktop?.ok===true&&withheldDesktop.value?.reply?.status==='withheld'&&
      !Object.hasOwn(withheldDesktop.value.reply,'text'),'撤回来源后桌面读取仍返回正文。');
    const withheldCli=await successfulValue(['read',cliReceipt.turnId],pairing,'共享 CLI 撤回后读取失败。');
    check(withheldCli.reply?.status==='withheld'&&!Object.hasOwn(withheldCli.reply,'text'),'撤回来源后共享 CLI 仍返回正文。');
    checks.push('从 content_sources 取得本轮来源并经桌面撤回后，桌面和共享 CLI read 均返回 withheld 且不含正文。');

    pairing=await openPairing(pairing);
    const oldAfterRotate=await rejectedCli(['submit','rotated_'+randomUUID(),'旧配对码不得创建回合','--no-wait'],originalPairing,
      '更换配对码后旧码仍可提交。');
    check(oldAfterRotate.ok!==true&&requests(studio)===baseline+1,'更换配对码后的旧码触发了回合或模型请求。');
    check(!Object.hasOwn(oldAfterRotate,'value'),'更换配对码后的旧码返回成功数据。');
    checks.push('在共享开启状态再次调用 open 会轮换配对码，旧码随即失效。');

    const rotatedCode=pairing;
    await clickControl('[data-core-share-stop]','停止共享按钮');
    await wait(async()=>{const value=await state();return value.active===false?value:null;},'停止共享');
    const stopped=await rejectedCli(['submit','stopped_'+randomUUID(),'停止后旧码不得提交','--no-wait'],rotatedCode,
      '停止共享后旧码仍可提交。');
    check(stopped.ok!==true&&requests(studio)===baseline+1,'停止共享后的旧码触发了回合或模型请求。');
    checks.push('通过私聊停止控件关闭共享后，已轮换的旧码无法再发起请求。');

    const freshCode=await openPairing(rotatedCode);
    const recoveredRead=await successfulValue(['read',cliReceipt.turnId],freshCode,'新配对码无法恢复共享读取。');
    check(recoveredRead.reply?.status==='withheld'&&!Object.hasOwn(recoveredRead.reply,'text'),'新配对码读取了已撤回正文。');
    const timeState=await state();
    const expiresAt=typeof timeState.expiresAt==='number'?timeState.expiresAt:Date.parse(timeState.expiresAt);
    check(timeState.active===true&&Number.isFinite(expiresAt)&&expiresAt>Date.now(),'新配对没有有效过期时间。');
    const realNow=Date.now;
    let expired;
    try {
      Date.now=()=>expiresAt+1;
      expired=await rejectedCli(['status','--submission-id',submissionId],freshCode,'过期配对码仍可查询回合。');
    } finally {Date.now=realNow;}
    check(expired.ok!==true&&requests(studio)===baseline+1,'过期配对码触发了成功查询或模型请求。');
    const afterClockRestore=await openPairing(freshCode);
    const timeRecovered=await successfulValue(['read',cliReceipt.turnId],afterClockRestore,'恢复配对后共享读取失败。');
    check(timeRecovered.reply?.status==='withheld'&&!Object.hasOwn(timeRecovered.reply,'text'),'恢复配对后读取了已撤回正文。');
    checks.push('仅在 smoke 脚本中推进时钟验证过期码失效；恢复真实时钟并轮换后，新码可继续读取且未新增模型请求。');

    check(requests(studio)===baseline+1,'进入 crash 回合前模型请求计数不正确。');
    restoreModel();
    originalModel=null;
    releaseModel=null;
    const previousGateCalls=metrics.modelGateCalls;
    await enterSyntheticGate(scope);
    const crashSubmissionId='crash_'+randomUUID();
    const crashCli=await cliSubmit(afterClockRestore,crashSubmissionId,crashText);
    metrics.cliChildren++;
    check(crashCli.status===0&&crashCli.response.ok===true&&crashCli.response.value,'crash 回合 CLI 未返回受理回执。');
    const crashReceipt=crashCli.response.value;
    check(crashReceipt.submissionId===crashSubmissionId&&inProgress.has(crashReceipt.state),
      'crash 回合受理回执不匹配或已结束。');
    await wait(()=>metrics.modelGateCalls===previousGateCalls+1,'crash 回合提交后的 smoke 模型闸门');
    const crashTask=db.prepare('SELECT state,model_state FROM runtime_tasks WHERE id=?').get(crashReceipt.turnId);
    const crashRequest=db.prepare(`SELECT r.status FROM model_requests r JOIN task_attempts a ON a.request_id=r.id
      WHERE a.task_id=? AND a.kind='model' ORDER BY a.ordinal DESC LIMIT 1`).get(crashReceipt.turnId);
    check(crashTask?.model_state==='submitted'&&crashRequest?.status==='submitted',
      '硬退出前 crash 回合没有完成 beforeSubmit 提交标记。');
    metrics.requestsAfter=requests(studio);
    check(metrics.modelGateCalls===2&&metrics.requestsAfter===baseline+2,
      'crash 回合没有恰好新增一条已提交模型请求。');
    checks.push('真实 CLI crash 回合在 --no-wait 返回并退出后停在 Promise 闸门；runtime_tasks.model_state 与 model_requests.status 均为 submitted。');

    const marker={ok:true,phase:'core-share-live',profile:profile.name,roleId:scope.roleId,conversationId:scope.conversationId,
      turnId:cliReceipt.turnId,submissionId,storyTurnId:storyReceipt.turnId,storyDraftVersion:2,
      crashTurnId:crashReceipt.turnId,crashSubmissionId,requests:metrics.requestsAfter,checks:[...checks]};
    writeJson(markerFile,marker);
    await writeSuccessReport({turnState:'completed',crashTurnState:'submitted',withheldOnBothReads:true,pairingCodesPersisted:false});
    assertNoPairingCodeOnDisk(profile.directory);
    process.exit(77);
  } catch(error) {
    restoreModel();
    const safeError=redact(error?.message||error);
    writeJson(reportFile,{ok:false,phase,electron:process.versions.electron,checks,metrics,error:safeError});
    throw new Error('core-share-window-check-failed; see preview/core-share report.');
  } finally {
    if(phase!=='core-share-live'||!gateStarted)restoreModel();
  }
}
