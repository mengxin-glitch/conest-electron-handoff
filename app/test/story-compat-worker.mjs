import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {fakeVault} from './fake-vault.mjs';
const directory=path.resolve(process.env.STORY_PROFILE),phase=process.env.STORY_PHASE,version=process.env.STORY_RUNTIME||'current';
assert(directory.startsWith(path.resolve('reports/story-20261107')+path.sep));
const modulePath=process.env.STORY_PACKAGED_COMPAT==='1'?(version==='legacy'?'release-contact-beta2':'release-story-beta2')+'/CohabitStudio-win32-x64/resources/app.asar/core/service.mjs':version==='legacy'?'reports/contact-20261107/candidate-beta2/source/core/service.mjs':'core/service.mjs';
const {Studio}=await import(pathToFileURL(path.resolve(modulePath)));
const proposal={format:'conest-story-v1',reply:'合成共创选择。',decision:'continue',reason:'先写一个有限片段。',plan:{title:'兼容故事的灯',steps:['一起写第一段','讨论修改']},draft:'虚构第一稿：纸灯为小鸟照亮回家的路。',remember:true};
let calls=0,studio,lastPrompt='',roleId;
const vault=fakeVault();
const report=()=>{
  roleId||=studio.db.roles()[0].id;
  const raw=studio.db.db.prepare("SELECT value FROM settings WHERE key LIKE 'story.work.v1:%'").all().map(r=>JSON.parse(r.value));
  const memories=studio.db.memory.listMemories(roleId).map(m=>({...m,available:(()=>{try{studio.db.memory._memory(m.id,studio.db.memory.scope(roleId),new Map());return true;}catch{return false;}})()}));
  let lastContextValid=null;const last=studio.db.db.prepare("SELECT t.context_id FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id WHERE json_extract(t.input_json,'$.action')='story_turn' AND t.state='completed' ORDER BY o.sequence DESC LIMIT 1").get();if(last){try{studio.db.memory.assertContext(last.context_id);lastContextValid=true;}catch{lastContextValid=false;}}
  return {calls,roleId,phase,version,productModule:modulePath,lastPrompt,lastContextValid,work:raw[0],memories,tasks:studio.db.db.prepare('SELECT id,state,reason FROM runtime_tasks ORDER BY created,id').all(),storySources:studio.db.db.prepare("SELECT * FROM content_sources WHERE json_extract(metadata_json,'$.storyProgress') IS NOT NULL ORDER BY created,id").all(),messages:studio.db.history(roleId),storyView:studio.story?studio.story.view({roleId}):null};
};
const save=()=>fs.writeFileSync(path.join(directory,version+'-'+phase+'.json'),JSON.stringify(report()));
const crash=()=>{save();process.exit(0);};
studio=new Studio({directory,vault,autoEnrollNewWithdrawals:true,model:async args=>{
  calls++;lastPrompt=JSON.stringify(args.messages);if(phase==='reopen')throw Error('Unexpected replay');
  if(phase==='submitted')crash();if(phase==='unknown')throw Error('Synthetic unknown transport outcome');
  if(version==='legacy')return {answer:'旧版本进行一次普通私人聊天；没有更新共创。',usage:{prompt_tokens:20,completion_tokens:30}};
  return {answer:JSON.stringify({...proposal,draft:calls===1?proposal.draft:'虚构第二稿：纸灯照见小鸟翅膀上银色的雨。'}),usage:{prompt_tokens:20,completion_tokens:40}};
}});vault.bind(studio.db);
try{
  if(['reopen','chat','continue'].includes(phase)){
    await new Promise(resolve=>setImmediate(resolve));roleId=studio.db.roles()[0].id;assert.equal(calls,0);
    if(phase==='chat')await studio.chat({roleId,content:'在旧版本里正常聊一句。'});
    if(phase==='continue')await studio.chat({roleId,content:'你觉得下一步如何？'});
    save();
  }else{
    const r=studio.saveRole({name:'兼容合成伙伴',dailyLimit:1000000});roleId=r.id;
    await studio.saveModel({roleId,baseUrl:'http://127.0.0.1:9/v1',model:'synthetic-only',authMode:'none'});
    studio.story.start({roleId,allowMemory:true,expectedStoryId:null,expectedVersion:0});
    if(phase==='queued')studio.runner.schedule=()=>crash();
    if(phase==='prepared'){const original=studio.db.runtime.submitAttempt.bind(studio.db.runtime);studio.db.runtime.submitAttempt=(id,...args)=>{if(studio.db.runtime.attempt(id).kind==='model')crash();return original(id,...args);};}
    try{await studio.chat({roleId,content:'写出一个短故事。'});}catch(error){if(phase!=='unknown')throw error;}
    if(phase==='ready')await studio.chat({roleId,content:'再写一稿，记住真实进展。'});
    save();
  }
}finally{studio.shutdown();const lock=studio.db.executionLock;studio.db.close();lock.close();}
