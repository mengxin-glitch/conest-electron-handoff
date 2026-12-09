import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import sharp from 'sharp';
import {Studio} from '../core/service.mjs';import {prepareImage,gifTimeline} from '../core/media.mjs';
import {fakeVault} from './fake-vault.mjs';
import {enableSyntheticAutomatic} from './runtime-fixture.mjs';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'conest-service-'));
test.after(()=>{fs.rmSync(root,{recursive:true,force:true});});
function fixture(model){const directory=fs.mkdtempSync(path.join(root,'service-')),vault=fakeVault(),s=new Studio({directory,vault,model});vault.bind(s.db);enableSyntheticAutomatic(s);return{directory,s};}
test('a real service turn stores a reply and settles model usage for only its role',async()=>{const{s}=fixture(async()=>({answer:'你好，我听见了。',usage:{prompt_tokens:30,completion_tokens:10}}));const a=s.db.saveRole({name:'甲'}),b=s.db.saveRole({name:'乙'});await s.saveModel({roleId:a.id,baseUrl:'https://example.invalid/v1',model:'mock',key:'test'});await s.chat({roleId:a.id,content:'你好'});assert.equal(s.db.history(a.id).length,2);assert.equal(s.db.history(b.id).length,0);assert.equal(s.db.usage(a.id).charged,40);assert.equal(s.db.usage(b.id).calls,0);assert.equal(s.snapshot().model.key,undefined);s.shutdown();s.db.close();});
test('a cancelled model turn cannot save a late answer; reservation remains accounted for',async()=>{let release,started;const ready=new Promise(r=>started=r);const{s}=fixture(async()=>{started();return new Promise(r=>release=r);});const a=s.db.saveRole({name:'停止'});await s.saveModel({roleId:a.id,authMode:'none',baseUrl:'https://example.invalid/v1',model:'mock'});const task=s.chat({roleId:a.id,content:'测试取消'});await ready;s.stop(a.id);release({answer:'不应该显示',usage:{prompt_tokens:10,completion_tokens:2}});await assert.rejects(task,/停止/);assert.equal(s.db.history(a.id).length,1);assert.equal(s.db.usage(a.id).charged,12);s.db.close();});
test('Snow observe mode expands and retains forwarded image descriptors without calling a model or sending',async()=>{let modelCalls=0,sendCalls=0;const{s}=fixture(async()=>{modelCalls++;});const r=s.db.saveRole({name:'观察'});const aid=s.db.saveAccount({roleId:r.id,wsUrl:'ws://127.0.0.1:3001',selfId:'55555',owners:'12345'}),a=s.db.accounts()[0];const c={login:{id:'55555',generation:1},status:'connected',generation:1,verifiedGeneration:1,call:async(action)=>{if(action.startsWith('send_'))sendCalls++;return{messages:[{sender:{nickname:'来自转发的人'},content:[{type:'text',data:{text:'一张图片'}},{type:'image',data:{url:'https://gchat.qpic.cn/a.png'}}]}]};}};s.connections.set(aid,c);
  await s.incoming(a,c,{self_id:55555,user_id:12345,message_type:'private',message_id:9,message:[{type:'forward',data:{id:'forward'}}]});
  const msg=s.db.history(r.id,aid+':private:12345')[0];assert.match(msg.content,/来自转发的人/);assert.equal(s.db.attachments(r.id,msg.id).length,1);assert.equal(modelCalls,0);assert.equal(sendCalls,0);s.connections.clear();s.db.close();});
test('only an explicitly enabled owner private message is sent; duplicate events and unknown receipts never retry',async()=>{let calls=0,sends=0;const{s}=fixture(async()=>{calls++;return{answer:'测试答复',usage:{prompt_tokens:20,completion_tokens:10}};});const r=s.db.saveRole({name:'回执'});await s.saveModel({roleId:r.id,authMode:'none',baseUrl:'https://example.invalid/v1',model:'mock'});
  const aid=s.db.saveAccount({roleId:r.id,wsUrl:'ws://127.0.0.1:3001',selfId:'55555',owners:'12345',replyEnabled:true}),a=s.db.accounts()[0],c={login:{id:'55555',generation:1},status:'connected',generation:1,verifiedGeneration:1,call:async()=>{sends++;throw new Error('timeout');}};s.connections.set(aid,c);
  const message={self_id:55555,user_id:12345,message_type:'private',message_id:9,message:[{type:'text',data:{text:'你好'}}]};await s.incoming(a,c,message);await s.incoming(a,c,message);await s.incoming(a,c,{...message,user_id:77777,message_id:10});await s.incoming(a,c,{...message,message_type:'group',group_id:88888,message_id:11});assert.equal(calls,1);assert.equal(sends,1);assert.equal(s.db.db.prepare('SELECT state FROM outgoing').get().state,'unknown');s.connections.clear();s.db.close();});
test('GIF processing reads multiple time points and produces a bounded storyboard from a real animation',async()=>{
  const w=96,h=64,frames=6,raw=Buffer.alloc(w*h*frames*3);
  for(let i=0;i<frames;i++){
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const p=((i*h+y)*w+x)*3;
      raw[p]=x>=i*12&&x<i*12+20?240:20;raw[p+1]=40+i*25;raw[p+2]=80;
    }
  }
  const buffer=await sharp(raw,{raw:{width:w,height:h*frames,channels:3,pageHeight:h}})
    .gif({delay:Array(frames).fill(500),loop:0})
    .toBuffer();
  const timeline=gifTimeline(buffer);assert.equal(timeline.frames,6);assert.equal(timeline.selected.length,6);assert.equal(timeline.duration,3);
  const result=await prepareImage(buffer,{ffmpeg:process.env.CONEST_FFMPEG_PATH||'ffmpeg'});
  assert.match(result.url,/^data:image\/png;base64,/);assert.match(result.note,/0.00秒/);assert.match(result.note,/2.50秒/);
  assert.ok(Buffer.from(result.url.split(',')[1],'base64').length<1024*1024);
});
