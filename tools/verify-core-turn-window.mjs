import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';

const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out=path.join(root,'preview','core-api');
const profile=process.argv.find(arg=>arg.startsWith('--conest-profile='))?.split('=')[1];
const allowed=profile==='core-api-lab'||/^verify-ui-[a-f0-9]{12}$/u.test(profile||'');
if(!allowed)throw Error('核心演练验收资料编号无效。');

export async function runCoreTurnWindowCheck({window,studio,profile:activeProfile,phase}) {
  if(activeProfile.name!==profile)throw Error('窗口资料与核心接口验收编号不一致。');
  fs.mkdirSync(out,{recursive:true});
  const run=(fn,...args)=>window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const call=(name,args={})=>run((name,args)=>window.studio.invoke(name,args),name,args);
  const wait=async(fn,label,ms=12000)=>{
    const deadline=Date.now()+ms;
    while(Date.now()<deadline){const value=await fn();if(value)return value;await pause(50);}
    throw Error(`等待${label}超时。`);
  };
  const snapshotReply=await call('snapshot');
  assert(snapshotReply.ok,snapshotReply.error);
  const scope=snapshotReply.value.integration?.coreTurn;
  assert(scope?.roleId&&scope?.conversationId);
  const requests=()=>studio.db.db.prepare('SELECT count(*) n FROM model_requests').get().n;
  const checks=[];
  if(phase==='core-turn-reopen') {
    const marker=JSON.parse(fs.readFileSync(path.join(activeProfile.directory,'core-turn-marker.json'),'utf8'));
    assert.equal(marker.roleId,scope.roleId);
    assert.equal(marker.conversationId,scope.conversationId);

    const latest=await call('core.turn.status',{});
    assert(latest.ok,latest.error);
    assert.deepEqual(latest.value,{turnId:marker.cliTurnId,submissionId:marker.cliSubmissionId,state:'completed'});

    const desktop=await call('core.turn.read',{turnId:marker.desktopTurnId});
    assert(desktop.ok,desktop.error);
    assert.equal(desktop.value.reply.status,'available');
    assert.equal(desktop.value.draft.status,'available');
    assert.equal(desktop.value.draft.version,2);

    const cliRead=await call('core.turn.read',{turnId:marker.cliTurnId});
    assert(cliRead.ok,cliRead.error);
    assert.equal(cliRead.value.reply.status,'available');
    assert.equal(cliRead.value.draft.status,'available');
    assert.equal(cliRead.value.draft.version,3);
    assert.equal(requests(),marker.requests);

    await wait(()=>run(id=>!!document.querySelector(`.home-private[data-role-id="${id}"]`),scope.roleId),'客厅私聊入口');
    await run(id=>document.querySelector(`.home-private[data-role-id="${id}"]`).click(),scope.roleId);
    await wait(()=>run(()=>!!document.querySelector('[data-core-turn-card]')),'回合状态面板');
    const panel=await run(()=>({turnId:document.querySelector('[data-core-turn-card]')?.dataset.turnId,
      state:document.querySelector('[data-core-turn-card]')?.dataset.state}));
    assert.equal(panel.turnId,marker.cliTurnId);
    assert.equal(panel.state,'completed');
    checks.push('桌面第 2 稿与 CLI 第 3 稿共用同一角色和私聊，退出重开后都可回读。');
    checks.push('回合面板显示 CLI 最近的已完成回合，启动未触发重复请求。');
  } else {
    await wait(()=>run(()=>!!document.querySelector('[data-core-turn-open]')),'客厅回合入口');
    await run(()=>document.querySelector('[data-core-turn-open]').click());
    await wait(()=>run(()=>!!document.querySelector('[data-core-turn-card]')),'回合面板');
    const text='接着上次写一稿，请保存这一轮回复和第一稿。';
    const before=requests();
    await run((value)=>{
      const input=document.querySelector('.composer textarea'),send=document.querySelector('.composer button.primary');
      if(!input||!send||send.disabled)throw Error('找不到接口演练输入框。');
      input.value=value;input.dispatchEvent(new Event('input'));send.click();
    },text);
    const receipt=await wait(async()=>{
      const value=await call('core.turn.status',{});
      return value.ok&&value.value?.state==='completed'?value.value:null;
    },'回合完成',30000);
    assert(typeof receipt.submissionId==='string'&&receipt.submissionId.length>0);
    const saved=await call('core.turn.read',{turnId:receipt.turnId});
    assert(saved.ok,saved.error);
    assert.equal(saved.value.reply.status,'available');
    assert.equal(saved.value.draft.status,'available');
    assert.equal(saved.value.draft.version,2);

    const repeated=await call('core.turn.submit',{submissionId:receipt.submissionId,text});
    assert(repeated.ok,repeated.error);
    assert.equal(repeated.value.turnId,receipt.turnId);
    assert.equal(repeated.value.reused,true);
    const conflict=await call('core.turn.submit',{submissionId:receipt.submissionId,text:'另一段核心演练正文。'});
    assert.equal(conflict.ok,false);
    assert.equal(conflict.code,'SUBMISSION_CONFLICT');
    assert.equal(requests(),before+1);
    const panel=await run(()=>({turnId:document.querySelector('[data-core-turn-card]')?.dataset.turnId,
      state:document.querySelector('[data-core-turn-card]')?.dataset.state}));
    assert.equal(panel.turnId,receipt.turnId);
    fs.writeFileSync(path.join(activeProfile.directory,'core-turn-marker.json'),JSON.stringify({pid:process.pid,
      roleId:scope.roleId,conversationId:scope.conversationId,desktopTurnId:receipt.turnId,
      desktopSubmissionId:receipt.submissionId,requests:requests()}));
    checks.push('桌面提交进入核心接口，重复同正文只复用原回合，改正文报告 SUBMISSION_CONFLICT。');
    checks.push('核心读取返回已保存回复和下一稿，界面显示相同回合号与状态。');
  }
  fs.writeFileSync(path.join(out,`${phase}.json`),JSON.stringify({ok:true,phase,
    electron:process.versions.electron,checks,requests:requests()},null,2)+'\n');
}
