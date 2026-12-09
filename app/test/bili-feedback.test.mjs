import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {makeClipBoard,clipHash,readBoardFrame,checkedClipFeedback} from '../core/bili-storyboard.mjs';
import {fixture} from './web-study-fixture.mjs';
const page={bvid:'BV1ab411c7de',part:2};
async function build(roleId){
  const imgs=await Promise.all(['#2464c8','#e7ad21'].map(background=>sharp({create:{width:256,height:144,channels:3,background}}).png().toBuffer()));
  const samples=Array.from({length:6},(_,i)=>({at:2.1+i*.31,png:'data:image/png;base64,'+imgs[+(i>=4)].toString('base64')}));
  return makeClipBoard(roleId,page,{ok:true,from:2,to:4,frames:48,samples});
}
function response(meta){return {evidenceId:meta.id,scope:'visual',observations:[{frame:'F1',atMs:meta.frames[0].atMs,description:'蓝色画面'},{frame:'F6',atMs:meta.frames[5].atMs,description:'金黄色画面'}]};}
function grant(f,clip,overrides={}){
  const controller=new AbortController();return {signal:controller.signal,assert:()=>true,verify:async()=>true,...clip,...overrides};
}
const args=(f,clip)=>({...f.scope,expectedConfigId:f.studio.db.modelConfig(f.scope.roleId).id,evidenceId:clip.meta.id,approved:true});
test('six visual samples have a content-addressed source and lossless, time-indexed cells',async()=>{
  const {board,meta}=await build('a');assert.equal(clipHash(board),meta.boardHash);assert.equal(meta.frames.length,6);
  for(const index of [0,5]){
    const f=await readBoardFrame(board,meta,'F'+(index+1)),pixel=await sharp(Buffer.from(f.url.split(',')[1],'base64')).raw().toBuffer();
    assert.deepEqual([...pixel.subarray(0,3)],index?[231,173,33]:[36,100,200]);assert.equal(f.atMs,meta.frames[index].atMs);
  }
  await assert.rejects(readBoardFrame(board,meta,'F0'));await assert.rejects(readBoardFrame(Buffer.from('changed'),meta,'F1'));
  assert.match(checkedClipFeedback(JSON.stringify(response(meta)),meta),/F6 · 3.650/);
  for(const mutate of [v=>v.evidenceId='other',v=>v.scope='audio',v=>v.observations[0].atMs++,v=>v.observations[0].frame='F8',v=>v.observations[0].description='听到音乐',v=>v.audio='new']){
    const v=response(meta);mutate(v);assert.throws(()=>checkedClipFeedback(JSON.stringify(v),meta));
  }
});
test('a single owner-approved vision request contains only the evidence board and can reopen the cited original frames',async()=>{
  let bodyMeta;const f=await fixture({reply:async body=>{
    const parts=body.messages[1].content;assert.equal(body.messages.length,2);assert.equal(parts.filter(p=>p.type==='image_url').length,1);
    assert.ok(!JSON.stringify(body).includes('DO_NOT_SEND_PRIVATE_HISTORY'));
    const posted=Buffer.from(parts[1].image_url.url.split(',')[1],'base64');assert.equal(clipHash(posted),bodyMeta.boardHash);
    return {content:JSON.stringify(response(bodyMeta))};
  }});try{
    const clip=grant(f,await build(f.scope.roleId));bodyMeta=clip.meta;
    f.studio.db.addMessage(f.scope.roleId,'desktop','user','DO_NOT_SEND_PRIVATE_HISTORY');
    await assert.rejects(f.studio.biliFeedback.submit({...args(f,clip),approved:false},clip));await assert.rejects(f.studio.biliFeedback.submit({...args(f,clip),expectedConfigId:'old'},clip));assert.equal(f.bodies.length,0);
    const r=await f.studio.biliFeedback.submit(args(f,clip),clip);assert.match(r.answer,/金黄色/);assert.equal(f.bodies.length,1);
    assert.equal((await f.studio.biliFeedback.frame(f.scope.roleId,r.id,'F6')).atMs,3650);
    assert.throws(()=>f.studio.biliFeedback.view(f.roles[1].id,r.id));await assert.rejects(f.studio.biliFeedback.frame(f.roles[1].id,r.id,'F6'));
    await assert.rejects(f.studio.biliFeedback.submit(args(f,clip),clip));assert.equal(f.bodies.length,1);
  }finally{f.close();}
});
test('a revoked clip fails before the adapter serializes or submits multimodal data and releases its budget',async()=>{
  const f=await fixture();try{
    const clip=grant(f,await build(f.scope.roleId));let allowed=true;
    clip.verify=async()=>{if(!allowed)throw Error('verification overlay');};
    const normal=f.studio.model;f.studio.model=async request=>{allowed=false;return normal(request);};
    await assert.rejects(f.studio.biliFeedback.submit(args(f,clip),clip));assert.equal(f.bodies.length,0);
    assert.equal(f.studio.db.db.prepare("SELECT count(*) n FROM budget_reservations WHERE state IN ('reserved','unknown')").get().n,0);
  }finally{f.close();}
});
test('a response with the wrong evidence is not adopted; an unknown model submission cannot repeat the charge',async()=>{
  for(const mode of ['bad-result','lost']){
    const f=await fixture({reply:async()=>{if(mode==='lost')throw Error('lost');return {content:'{"evidenceId":"wrong specific clip"}'};}});
    try{const clip=grant(f,await build(f.scope.roleId));
      await assert.rejects(f.studio.biliFeedback.submit(args(f,clip),clip));await assert.rejects(f.studio.biliFeedback.submit(args(f,clip),clip));assert.equal(f.bodies.length,1);
      const item=f.studio.biliFeedback.list(f.scope.roleId).items[0],view=f.studio.biliFeedback.view(f.scope.roleId,item.id);
      assert.equal(view.answer,null);assert.equal(view.unknown,mode==='lost');
    }finally{f.close();}
  }
});
test('revocation after server receipt keeps the known usage but never adopts the late visual answer',async()=>{
  let received,release,meta;const sent=new Promise(r=>{received=r;}),hold=new Promise(r=>{release=r;});
  const f=await fixture({reply:async()=>{received();await hold;return {content:JSON.stringify(response(meta))};}});
  try{
    const controller=new AbortController(),clip=grant(f,await build(f.scope.roleId),{signal:controller.signal});meta=clip.meta;
    const work=f.studio.biliFeedback.submit(args(f,clip),clip);await sent;controller.abort();release();
    await assert.rejects(work);assert.equal(f.bodies.length,1);
    const id=f.studio.biliFeedback.list(f.scope.roleId).items[0].id,item=f.studio.biliFeedback.view(f.scope.roleId,id);
    assert.equal(item.answer,null);assert.equal(item.unknown,false);assert.equal(f.studio.db.history(f.scope.roleId).filter(m=>m.speaker==='assistant').length,0);
  }finally{release();f.close();}
});
