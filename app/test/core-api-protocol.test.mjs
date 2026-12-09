import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable,PassThrough} from 'node:stream';
import {setTimeout as pause} from 'node:timers/promises';
import {DEFAULT_PROFILE,LocalError,readFrames,turnParams,takeProfile,writeFrame} from '../../examples/core-api/protocol.mjs';

test('protocol frames preserve split UTF-8 and recover after an oversized line',async()=>{
  const payload=Buffer.from('{"id":1,"text":"小鲸鱼，继续写。"}\n'+
    JSON.stringify({id:2,text:'x'.repeat(96)})+'\n{"id":3,"text":"恢复连接"}\n','utf8');
  const split=payload.indexOf(Buffer.from('鲸'))+1;
  const chunks=[payload.subarray(0,split),payload.subarray(split,split+2),payload.subarray(split+2)];
  const rows=[];
  for await(const item of readFrames(Readable.from(chunks),64))rows.push(item);
  assert.deepEqual(rows[0].value,{id:1,text:'小鲸鱼，继续写。'});
  assert.equal(rows[1].error.code,'LINE_TOO_LONG');
  assert.deepEqual(rows[2].value,{id:3,text:'恢复连接'});
});

test('submission payload is strict and retains exact Unicode text',()=>{
  const params=turnParams('turn.submit',{submissionId:'client:turn-001',text:'  原样保留前后空格的内容。  '});
  assert.equal(params.text,'  原样保留前后空格的内容。  ');
  for(const value of [
    {submissionId:' ',text:'正文'}, {submissionId:'x\n',text:'正文'},
    {submissionId:'a',text:'   '}, {submissionId:'a',text:'x'.repeat(10001)},
    {submissionId:'a',text:'bad\0text'}, {submissionId:'a',text:'正文',roleId:'other'},
  ])assert.throws(()=>turnParams('turn.submit',value),error=>error.code==='BAD_PARAMS');
  assert.deepEqual(turnParams('turn.status',{}),{});
  assert.throws(()=>turnParams('turn.read',{turnId:'t',roleId:'r'}),{code:'BAD_PARAMS'});
});

test('only the local synthetic profiles are routable through the sample host',()=>{
  assert.equal(takeProfile([]),DEFAULT_PROFILE);
  const args=['--profile=verify-ui-012345abcdef','status'];
  assert.equal(takeProfile(args),'verify-ui-012345abcdef');
  assert.deepEqual(args,['status']);
  for(const name of ['daily-copy','rehearsal','verify-ui-012345abc','../life','core-api-lab/../daily-copy']){
    assert.throws(()=>takeProfile([`--profile=${name}`]),{code:'PROFILE_NOT_ALLOWED'});
  }
});

test('response writes are one UTF-8 JSON line and obey the byte limit',async()=>{
  const stream=new PassThrough();
  let data='';stream.setEncoding('utf8');stream.on('data',chunk=>{data+=chunk;});
  await writeFrame(stream,{id:1,text:'蓝色保温杯'},256,new AbortController().signal);
  await pause(0);
  assert.deepEqual(JSON.parse(data),{id:1,text:'蓝色保温杯'});
  assert(data.endsWith('\n'));
  assert.throws(()=>writeFrame(new PassThrough(),{value:'x'.repeat(40)},12,new AbortController().signal),{code:'LINE_TOO_LONG'});
});

test('malformed frames become bounded protocol errors',async()=>{
  const inputs=Readable.from([Buffer.from('{broken}\n{"id":2}\n','utf8')]);
  const frames=[];for await(const item of readFrames(inputs,64))frames.push(item);
  assert.equal(frames[0].error.code,'INVALID_JSON');
  assert.deepEqual(frames[1].value,{id:2});
  const error=new LocalError('TEST','bounded');assert.equal(error.code,'TEST');
});
