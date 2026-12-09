import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {PAIRING_MAX_BYTES, startCoreShare} from '../local-ipc/core-share.mjs';
import {readPairingCode} from '../local-ipc/pairing-input.mjs';
import {readPairingCode as exampleReader} from '../../examples/core-api/pairing-input.mjs';

const cli = fileURLToPath(new URL('../local-ipc/friend-share-cli.mjs', import.meta.url));
const example = fileURLToPath(new URL('../../examples/core-api/client.mjs', import.meta.url));
const launcher = fileURLToPath(new URL('../../tools/friend-share-cli.cmd', import.meta.url));
const cmd = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'cmd.exe') : null;
const testText = '  这是原私聊的合成正文 🐋。  ';
const id = 'fixture:one';

function isolatedDirectory(t) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'conest-friend-share-cli-'));
  t.after(() => fs.rmSync(directory, {recursive:true, force:true, maxRetries:3}));
  return directory;
}

function isolatedEnv(directory, extra = {}) {
  return {...(process.env.SystemRoot ? {SystemRoot:process.env.SystemRoot, WINDIR:process.env.SystemRoot} : {}),
    APPDATA:directory, LOCALAPPDATA:directory, USERPROFILE:directory, HOME:directory,
    TEMP:directory, TMP:directory, PATH:'', ...extra};
}

async function subprocess(executable, args, {directory, input, keepInputOpen = false, env = {}, verbatim = false}) {
  const child = spawn(executable, args, {cwd:directory, env:isolatedEnv(directory,env),
    shell:false, windowsHide:true, windowsVerbatimArguments:verbatim, stdio:['pipe','pipe','pipe'], timeout:10_000});
  const out = [], err = [];
  child.stdout.on('data', chunk => out.push(chunk));
  child.stderr.on('data', chunk => err.push(chunk));
  child.stdin.on('error', () => {});
  if (keepInputOpen) child.stdin.write(input);
  else child.stdin.end(input);
  try {
    const [code, signal] = await once(child,'close');
    assert.equal(signal,null,'the CLI should complete instead of getting killed');
    return {code, stdout:Buffer.concat(out).toString('utf8'),stderr:Buffer.concat(err).toString('utf8')};
  } finally { child.stdin.destroy(); }
}

const run = (directory, args, input, options = {}) => subprocess(process.execPath,
  ['--no-global-search-paths', cli, ...args], {directory,input,...options});

function receipt(result, exitCode, pairing) {
  assert.equal(result.code,exitCode);
  assert.equal(result.stderr,'');
  assert(result.stdout.endsWith('\n') && result.stdout.split('\n').length===2,'stdout is exactly one JSON line');
  if (pairing) {
    assert(!result.stdout.includes(pairing),'do not echo the synthetic pairing code');
    assert(!result.stdout.includes(pairing.split('.')[2]),'do not echo the synthetic pairing key');
  }
  return JSON.parse(result.stdout);
}

// The tests own this in-memory host. There is no Studio, database, provider or real account.
async function fixture(t) {
  const calls = [], turns = new Map();
  const publicTurn = ({turnId, submissionId, state}) => ({turnId, submissionId, state});
  const api = {
    submit(params) {
      calls.push(['submit',params]);
      const previous = turns.get(params.submissionId);
      if (previous && previous.text!==params.text) {
        throw Object.assign(Error('private internal fixture error'), {code:'SUBMISSION_CONFLICT'});
      }
      const row = previous ?? {submissionId:params.submissionId, turnId:`fixture:turn-${turns.size+1}`, text:params.text,state:'queued'};
      turns.set(row.submissionId,row);
      return {...publicTurn(row), reused:!!previous};
    },
    status(params) {
      calls.push(['status',params]);
      const results = [...turns.values()];
      const row = params.submissionId ? turns.get(params.submissionId) :
        params.turnId ? results.find(item => item.turnId===params.turnId) : results.at(-1);
      return row ? publicTurn(row) : null;
    },
    read(params) {
      calls.push(['read',params]);
      const row = [...turns.values()].find(item => item.turnId===params.turnId);
      if (!row) return null;
      return {turnId:row.turnId, state:row.state,
        reply: row.withheld ? {status:'withheld',messageId:'fixture:reply'} : {status:'available',messageId:'fixture:reply',text:'合成回复。'},
        draft: row.withheld ? {status:'withheld',storyId:'fixture:story',version:2} : {status:'none'}};
    },
  };
  const host = await startCoreShare(api);
  t.after(() => host.close());
  return {host, calls, turns};
}

test('distributed CLI sends only status, submit and read over a real paired loopback', {timeout:15_000}, async t => {
  const directory = isolatedDirectory(t);
  const {host,calls,turns} = await fixture(t);
  const pairing = host.pairing;
  const call = async (args, code=0, options={}) => receipt(await run(directory,args,pairing+'\r\n',options),code,pairing);
  assert.equal((await call(['status'],0,{keepInputOpen:true})).value,null);
  const accepted = (await call(['submit',id,testText])).value;
  assert.deepEqual(accepted,{turnId:'fixture:turn-1',submissionId:id,state:'queued',reused:false});
  assert.deepEqual(calls,[['status',{}],['submit',{submissionId:id,text:testText}]],'submit gives only the single acceptance');
  assert.deepEqual((await call(['submit',id,testText])).value,{...accepted,reused:true});
  assert.equal((await call(['submit',id,'另一段合成正文'],1)).error.code,'SUBMISSION_CONFLICT');
  turns.get(id).state = 'completed';
  const saved = {turnId:accepted.turnId,submissionId:id,state:'completed'};
  assert.deepEqual((await call(['status','--submission-id',id])).value,saved);
  assert.deepEqual((await call(['status','--turn-id',accepted.turnId])).value,saved);
  assert.equal((await call(['read',accepted.turnId])).value.reply.text,'合成回复。');
  turns.get(id).withheld = true;
  const record = (await call(['read',accepted.turnId])).value;
  assert.deepEqual(record.reply,{status:'withheld',messageId:'fixture:reply'});
  assert.deepEqual(record.draft,{status:'withheld',storyId:'fixture:story',version:2});
  assert.equal((await call(['read','fixture:missing'])).value,null);
  await host.close();
  assert.equal((await call(['status'],1)).error.code,'SHARE_UNAVAILABLE');
  assert.deepEqual(fs.readdirSync(directory),[]);
});

test('bad inputs never select an endpoint or scope and never echo a pairing code', {timeout:15_000}, async t => {
  const directory = isolatedDirectory(t);
  const {host,calls} = await fixture(t);
  const pairing = host.pairing;
  const argCases = [
    ['--profile=daily-copy','status'], ['--host=127.0.0.1','status'], ['status','--db','fake.sqlite'],
    ['--pairing',pairing,'status'], ['status','--turn-id',pairing], ['submit',id,'误粘贴 '+pairing+'。'],
    ['submit',id,'好的','--no-wait'], ['erase'], ['status','--turn-id','a','--submission-id','b'],
  ];
  for (const args of argCases) assert.equal(receipt(await run(directory,args,pairing+'\n'),2,pairing).error.code,'USAGE');
  for (const args of [['submit',id,'误粘贴 '+pairing.split('.')[2]],['status','--turn-id',pairing.split('.')[2]]]) {
    assert.equal(receipt(await run(directory,args,pairing+'\n'),2,pairing).error.code,'USAGE');
  }
  assert.equal(receipt(await run(directory,['submit',id,'   '],pairing+'\n'),2,pairing).error.code,'BAD_PARAMS');
  assert.equal(receipt(await run(directory,['status'],'',{env:{CONEST_SHARE_PAIRING:pairing,PAIRING:pairing}}),2,pairing)
    .error.code,'SHARE_PAIRING_REQUIRED');
  const wrong = pairing.slice(0,pairing.lastIndexOf('.')+1)+randomBytes(32).toString('base64url');
  assert.equal(receipt(await run(directory,['status'],wrong+'\n'),1,wrong).error.code,'SHARE_AUTH');
  const unsupported = 'v2'+pairing.slice(2);
  assert.equal(receipt(await run(directory,['status'],unsupported+'\n'),2,unsupported).error.code,'SHARE_VERSION');
  assert.equal(receipt(await run(directory,['status'],Buffer.from([0xff,10])),2).error.code,'SHARE_PAIRING_INVALID');
  assert.equal(receipt(await run(directory,['status'],'X'.repeat(PAIRING_MAX_BYTES+1)+'\n'),2)
    .error.code,'SHARE_PAIRING_INVALID');
  const help = await run(directory,['--help'],'');
  assert.equal(help.code,0);
  assert.equal(help.stdout,'');
  assert.match(help.stderr,/friend-share-cli\.cmd submit/);
  assert.deepEqual(calls,[]);
  assert.deepEqual(fs.readdirSync(directory),[]);
});

test('response validation protects bound IDs, withheld text and the current pairing key', {timeout:15_000}, async t => {
  const directory = isolatedDirectory(t);
  let pairing;
  const host = await startCoreShare({
    submit({submissionId}) { return {turnId:'fixture:turn',submissionId,state:'queued',reused:false,extra:true}; },
    status() { return {turnId:'fixture:other',submissionId:'fixture:wrong-scope',state:'completed'}; },
    read({turnId}) {
      const reply = turnId==='fixture:withheld' ? {status:'withheld',messageId:'fixture:reply',text:'只能在独立测试中出现的文字'} :
        {status:'available',messageId:'fixture:reply',text:pairing};
      return {turnId,state:'completed',reply,draft:{status:'none'}};
    },
  });
  t.after(() => host.close());
  pairing = host.pairing;
  for (const args of [['submit',id,testText],['status','--submission-id',id],['read','fixture:withheld'],['read','fixture:echo']]) {
    const result = await run(directory,args,pairing+'\n');
    assert(!result.stdout.includes('只能在独立测试中出现的文字'));
    assert.equal(receipt(result,1,pairing).error.code,'SHARE_PROTOCOL');
  }
});

test('shared hidden-reader stays compatible and restores terminal state after Enter and Ctrl+C', async () => {
  assert.equal(exampleReader,readPairingCode);
  for (const cancel of [false,true]) {
    const input = new PassThrough();
    input.isTTY = true;
    input.isRaw = false;
    const transitions = [], written = [];
    input.setRawMode = enabled => { transitions.push(enabled); input.isRaw = enabled; };
    const controller = new AbortController();
    const reason = Error('synthetic keyboard cancel');
    const token = `v1.12345.${randomBytes(32).toString('base64url')}`;
    const read = readPairingCode(input,{write(value){written.push(value);}},
      {limit:PAIRING_MAX_BYTES,signal:controller.signal,cancel:()=>controller.abort(reason)});
    const done = cancel ? assert.rejects(read,error => error===reason) : read.then(value => assert(value===token));
    input.write(token);
    input.write(cancel ? '\x03' : '\r');
    await done;
    assert.deepEqual(transitions,[true,false]);
    assert(!written.join('').includes(token));
    assert.equal(input.listenerCount('keypress'),0);
    input.destroy();
  }
});

test('the old example shared mode still works through the common pairing reader', {timeout:10_000}, async t => {
  const directory = isolatedDirectory(t);
  const {host,calls} = await fixture(t);
  const result = await subprocess(process.execPath,['--no-global-search-paths',example,'--shared','status'],
    {directory,input:host.pairing}); // stdin may end without a trailing newline.
  assert.equal(receipt(result,0,host.pairing).value,null);
  assert.deepEqual(calls,[['status',{}]]);
  assert.deepEqual(fs.readdirSync(directory),[]);
});

test('Windows launcher works from an isolated directory using only the fixed bundled executable', {skip:!cmd,timeout:25_000}, async t => {
  const directory = isolatedDirectory(t), install = path.join(directory,'共栖 模拟解包');
  const binary = path.join(install,'resources','runtime','node','node.exe');
  const moduleDir = path.join(install,'resources','app','local-ipc');
  const entry = path.join(install,'friend-share-cli.cmd');
  fs.mkdirSync(moduleDir,{recursive:true});
  fs.copyFileSync(launcher,entry);
  const {host,calls} = await fixture(t);
  const pairing = host.pairing;
  const batch = (args,input,env) => subprocess(cmd,['/d','/v:off','/s','/c',`""${entry}" ${args}"`],
    {directory,input,env,verbatim:true});
  assert.equal(receipt(await batch('status',pairing+'\n'),1,pairing).error.code,'SHARE_RUNTIME_MISSING');
  fs.mkdirSync(path.dirname(binary),{recursive:true});
  fs.copyFileSync(process.execPath,binary);
  for (const file of ['friend-share-cli.mjs','core-share.mjs','turn-wire.mjs','pairing-input.mjs']) {
    fs.copyFileSync(path.join(path.dirname(cli),file),path.join(moduleDir,file));
  }
  const text = '合成正文含空格 & ! < > | 和符号';
  const b = receipt(await batch(`submit ${id} "${text}"`,pairing+'\n',
    {NODE_OPTIONS:'--require missing-cli-fixture.mjs',NODE_DEBUG:'net',NODE_V8_COVERAGE:directory}),0,pairing);
  assert.equal(b.value.state,'queued');
  assert.deepEqual(calls,[['submit',{submissionId:id,text}]]);
  assert.deepEqual(fs.readdirSync(directory),[path.basename(install)]);
});
