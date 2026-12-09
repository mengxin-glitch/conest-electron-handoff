import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {petBounds,ownedFrame,petProjection} from '../desktop/pet-policy.mjs';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';

test('simulated work areas constrain pets after monitor loss and DIP size changes',()=>{
  const primary={id:1,workArea:{x:0,y:0,width:1920,height:1040}};
  const secondary={id:2,workArea:{x:-1280,y:0,width:1280,height:720}};
  const left=petBounds({displayId:2,x:-4000,y:2000},[primary,secondary]);
  assert.deepEqual(left,{x:-1280,y:420,width:480,height:300,displayId:2});
  const lost=petBounds(left,[primary]);assert.equal(lost.x,0);assert.equal(lost.displayId,1);
  const scaled=petBounds({x:2000,y:3000,displayId:1},[{id:1,workArea:{x:0,y:0,width:640,height:420}}]);
  assert.deepEqual(scaled,{x:160,y:120,width:480,height:300,displayId:1});
  const tiny=petBounds(null,[{id:3,workArea:{x:0,y:20,width:320,height:240}}]);assert.deepEqual(tiny,{x:0,y:20,width:320,height:240,displayId:3});
  assert.throws(()=>petBounds(null,[]));assert(Number.isFinite(petBounds({x:Infinity,y:NaN},[primary]).x));
});

test('pet IPC authority requires the exact live window, main frame, origin and document',()=>{
  const frame={url:'cohabit://pets/index.html'},webContents={mainFrame:frame},window={webContents,isDestroyed:()=>false};
  assert(ownedFrame({sender:webContents,senderFrame:frame},window,'pets'));
  assert(!ownedFrame({sender:{},senderFrame:frame},window,'pets'));
  assert(!ownedFrame({sender:webContents,senderFrame:{url:frame.url}},window,'pets'));
  for(const url of ['cohabit://app/index.html','https://pets/index.html','cohabit://pets.evil/index.html','cohabit://pets/index.html?wrong=1','cohabit://pets/pets.js']){
    frame.url=url;assert(!ownedFrame({sender:webContents,senderFrame:frame},window,'pets'),url);
  }
});

test('pet projection exposes only identity and activity flags and never creates a family',async()=>{
  const report=makeTestTempDir('conest-pet-policy-');
  const vault=fakeVault(),studio=new Studio({directory:fs.mkdtempSync(path.join(report,'policy-')),vault,autoEnrollNewWithdrawals:true});vault.bind(studio.db);
  try{
    assert.equal(petProjection(studio).needsSetup,true);assert.equal(studio.db.roles().length,0);
    const home=studio.family.ensure(),member=home.members[0];
    studio.db.saveRole({...studio.db.role(member.id),persona:'PRIVATE_PERSONA_CANARY',dailyLimit:30000});
    studio.db.addMessage(member.id,'desktop','user','PRIVATE_CHAT_CANARY');
    studio.saveMemory({roleId:member.id,content:'PRIVATE_MEMORY_CANARY'});
    await studio.saveModel({roleId:member.id,baseUrl:'https://example.invalid/PRIVATE_ENDPOINT/v1',model:'PRIVATE_MODEL',authMode:'none'});
    const state=petProjection(studio);assert.doesNotMatch(JSON.stringify(state),/PRIVATE_/);
    assert.deepEqual(Object.keys(state.members[0]).sort(),['busy','id','key','name','paused','ready']);
    assert.equal(state.members[0].ready,true);
    studio.stopScope({type:'platform',id:'all'});assert(petProjection(studio).paused);
  }finally{studio.shutdown();studio.db.close();}
});
