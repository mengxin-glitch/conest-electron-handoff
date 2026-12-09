import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {EventEmitter, once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {createFriendVoice, FRIEND_VOICE_MAX_TEXT} from '../desktop/friend-voice.mjs';

const windows = {
  platform: 'win32', env: {SystemRoot: 'C:\\Windows', TEMP: 'C:\\synthetic-temp', HTTP_PROXY: 'synthetic-private-proxy',
    FRIEND_TEST_SECRET: 'do-not-copy-to-worker'},
};

function fake() {
  const runs = [], states = [];
  const adapter = overrides => createFriendVoice({...windows, ...overrides, onChange(status) { states.push(status); },
    spawnChild(binary, args, options) {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const buffers = [], signals = [];
      child.stdin.on('data', chunk => buffers.push(chunk));
      child.kill = signal => { signals.push(signal); return true; };
      runs.push({binary, args, options, child, signals,
        request: () => JSON.parse(Buffer.concat(buffers).toString('utf8')),
        finish(value, code = 0) {
          if (value !== undefined) {
            // Deliberately split the UTF-8 so a chunk is not a whole character.
            const result = Buffer.from(JSON.stringify({format: 1, ...value}));
            for (const byte of result) child.stdout.write(Buffer.from([byte]));
          }
          child.stdout.end(); child.stderr.end(); child.emit('close', code);
        },
      });
      return child;
    },
  });
  return {adapter, runs, states};
}

test('one fixed child command accepts only JSON data and strips the host proxy and unrelated credentials', async () => {
  const {adapter,runs,states} = fake();
  const voice = adapter();
  assert.equal(voice.status().recognition, 'unchecked');
  const probe = voice.probe();
  assert.deepEqual(runs[0].request(), {operation:'probe'});
  assert.equal(voice.status().state, 'probing');
  assert.equal(runs[0].binary, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(runs[0].options.shell, false);
  assert.equal(runs[0].options.windowsHide, true);
  assert.deepEqual(runs[0].options.stdio, ['pipe','pipe','pipe']);
  assert.equal(runs[0].options.env.HTTP_PROXY, undefined);
  assert.equal(runs[0].options.env.FRIEND_TEST_SECRET, undefined);
  runs[0].finish({ok:true,recognitionLocale:'zh-CN',synthesisLocale:'en-US'});
  assert.deepEqual(await probe, {state:'idle',recognition:'available',synthesis:'available',recognitionLocale:'zh-CN',synthesisLocale:'en-US'});
  const text = '你好 $变量 ` " \n 这里是朗读的正文 <speak>🎐</speak>';
  const reading = voice.speak({text});
  assert.equal(voice.status().state, 'speaking');
  assert.deepEqual(runs[1].request(), {operation:'speak',text});
  assert.deepEqual(runs[1].args,runs[0].args);
  assert.equal(runs[1].args.includes(text),false);
  const worker = runs[1].args.at(-1);
  assert.match(worker, /Speak-PrivateText \$synth \$selected\.VoiceInfo\.Culture \$request\.text/u);
  assert.match(worker, /\$prompt\.AppendText\(\$parts\[\$index\]\)/u);
  assert.doesNotMatch(worker, /SpeakSsml|AppendSsml|Invoke-Expression/i);
  runs[1].finish({ok:true,locale:'en-US'});
  assert.equal((await reading).state,'idle');
  const hearing = voice.listen();
  assert.deepEqual(runs[2].request(), {operation:'listen'});
  runs[2].finish({ok:true,locale:'zh-CN',text:' 合成的原话。 ',confidence:0.625});
  assert.deepEqual(await hearing, {text:'合成的原话。',confidence:0.625});
  assert.deepEqual(states.map(s=>s.state), ['probing','idle','speaking','idle','listening','idle']);
  assert.equal((await voice.close()).state,'closed');
});

test('unsupported host, missing assembly, and missing desktop languages are distinct from missing devices', async () => {
  const never = () => assert.fail('unsupported platforms must not spawn');
  const offline = createFriendVoice({platform:'linux',spawnChild:never});
  assert.equal((await offline.probe()).recognition,'unavailable');
  await assert.rejects(offline.listen(), {code:'VOICE_UNAVAILABLE'});
  const {adapter,runs} = fake();
  const voice = adapter();
  const missing = voice.probe();
  runs[0].finish({ok:false,code:'VOICE_COMPONENT'});
  const unavailable = await missing;
  assert.equal(unavailable.recognition,'unavailable');
  assert.equal(unavailable.synthesis,'unavailable');
  assert.match(unavailable.reason,/System\.Speech/);
  const partial = voice.probe();
  runs[1].finish({ok:true,recognitionLocale:null,synthesisLocale:'zh-CN'});
  assert.equal((await partial).recognition,'unavailable');
  assert.equal(voice.status().synthesis,'available');
  const noMic = voice.listen();
  runs[2].finish({ok:false,code:'VOICE_INPUT_DEVICE'});
  await assert.rejects(noMic,{code:'VOICE_INPUT_DEVICE'});
  const noVoice = voice.speak({text:'一句朗读'});
  runs[3].finish({ok:false,code:'VOICE_NO_VOICE'});
  await assert.rejects(noVoice,{code:'VOICE_NO_VOICE'});
  assert.equal(voice.status().synthesis,'unavailable');
  assert.equal(voice.status().synthesisLocale,null);
  const noBinary = voice.probe();
  runs[4].child.emit('error',Object.assign(Error('system executable missing'),{code:'ENOENT'}));
  runs[4].finish(undefined,1);
  assert.match((await noBinary).reason,/PowerShell/);
  await voice.close();
});

test('stop waits for the worker close event, rejects overlapping jobs, and ignores a late transcript', async () => {
  const {adapter,runs} = fake();
  const voice = adapter();
  const hearing = voice.listen();
  const cancelled = assert.rejects(hearing, {code:'VOICE_STOPPED'});
  await assert.rejects(voice.speak({text:'不能并行'}), {code:'VOICE_BUSY'});
  await assert.rejects(voice.probe(), {code:'VOICE_BUSY'});
  let stopped = false;
  const stopping = voice.stop().then(value=>{stopped=true;return value;});
  assert.deepEqual(runs[0].signals,['SIGKILL']);
  assert.equal(voice.status().state,'stopping');
  runs[0].child.emit('exit', 1);
  await Promise.resolve();
  assert.equal(stopped,false);
  await assert.rejects(voice.listen(),{code:'VOICE_BUSY'});
  runs[0].finish({ok:true,locale:'zh-CN',text:'迟到结果',confidence:1});
  await cancelled;
  assert.equal((await stopping).state,'idle');
  assert.equal(voice.status().recognition,'unchecked');
  const next = voice.speak({text:'会被窗口关闭取消'});
  const nextCancelled = assert.rejects(next, {code:'VOICE_STOPPED'});
  const closed = voice.close();
  await assert.rejects(voice.probe(),{code:'VOICE_CLOSED'});
  runs[1].finish(undefined,1);
  await nextCancelled;
  assert.equal((await closed).state,'closed');
  assert.equal((await voice.stop()).state,'closed');
});

test('request timeout attempts cleanup, and unconfirmed termination does not free the worker slot', async () => {
  const {adapter,runs} = fake();
  const voice = adapter({timeouts:{listen:15,stop:25}});
  const hearing = voice.listen();
  const stopped = assert.rejects(hearing,{code:'VOICE_STOP_TIMEOUT'});
  await stopped;
  assert.deepEqual(runs[0].signals,['SIGKILL']);
  assert.equal(voice.status().state,'stopping');
  await assert.rejects(voice.stop(),{code:'VOICE_STOP_TIMEOUT'});
  await assert.rejects(voice.listen(),{code:'VOICE_BUSY'});
  runs[0].finish(undefined,1);
  assert.equal((await voice.stop()).state,'idle');
  const listening = voice.listen();
  const timed = assert.rejects(listening,{code:'VOICE_TIMEOUT'});
  const kill = await new Promise(resolve=>{runs[1].child.kill = signal=>{resolve(signal);return true;};});
  assert.equal(kill,'SIGKILL');
  runs[1].finish(undefined,1);
  await timed;
  await voice.close();
});

test('bad formats, oversized payloads and arbitrary request fields are not adopted', async () => {
  const {adapter,runs} = fake();
  const voice = adapter();
  for (const args of [{text:' '},{text:'鲸'.repeat(FRIEND_VOICE_MAX_TEXT+1)},{text:'\0'},{text:'鲸',script:'not a request field'}]) {
    await assert.rejects(voice.speak(args), {code:'VOICE_ARGUMENTS'});
  }
  assert.equal(runs.length,0);
  const listening = voice.listen();
  runs[0].finish({ok:true,locale:'zh-CN',text:'合成',confidence:2});
  await assert.rejects(listening,{code:'VOICE_PROTOCOL'});
  const probing = voice.probe();
  const rejected = assert.rejects(probing,{code:'VOICE_PROTOCOL'});
  runs[1].child.stdout.write(Buffer.alloc(12_001,1));
  assert.equal(voice.status().state,'stopping');
  runs[1].finish(undefined,1);
  await rejected;
  const noSpeech = voice.listen();
  runs[2].finish({ok:false,code:'VOICE_NO_SPEECH'});
  await assert.rejects(noSpeech,{code:'VOICE_NO_SPEECH'});
  await voice.close();
});

test('Windows can probe installed desktop speech components without using any audio device', {skip:process.platform!=='win32'}, async t => {
  const voice = createFriendVoice();
  t.after(()=>voice.close());
  const state = await voice.probe();
  assert.equal(state.state,'idle');
  for(const key of ['recognition','synthesis']) assert(['available','unavailable'].includes(state[key]));
  t.diagnostic(JSON.stringify(state));
});

test('Windows synthesizes to an isolated WAV and recognizes that file, with no real audio devices', {skip:process.platform!=='win32',timeout:25_000}, async t => {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'friend-voice-audio-'));
  const wave = path.join(directory,'isolated.wav');
  const expectedInput = '$engine.SetInputToDefaultAudioDevice()';
  const expectedOutput = '$synth.SetOutputToDefaultAudioDevice()';
  // Only the test runner swaps device access for one private temp file before
  // spawning. The product worker exposes neither paths nor this test mode.
  const voice = createFriendVoice({spawnChild(binary,args,options) {
    const script = args.at(-1);
    assert.equal(script.split(expectedInput).length,2);
    assert.equal(script.split(expectedOutput).length,2);
    const isolated = script.replace(expectedInput,'$engine.SetInputToWaveFile($env:CONEST_ISOLATED_WAVE)')
      .replace(expectedOutput,'$synth.SetOutputToWaveFile($env:CONEST_ISOLATED_WAVE)');
    assert.doesNotMatch(isolated,/DefaultAudioDevice/);
    return spawn(binary,[...args.slice(0,-1),isolated],{...options,env:{...options.env,CONEST_ISOLATED_WAVE:wave}});
  }});
  t.after(async()=>{try{await voice.close();}finally{fs.rmSync(directory,{recursive:true,force:true,maxRetries:3});}});
  const state = await voice.probe();
  if (state.synthesis === 'unavailable') { t.skip('此机器未安装桌面语音朗读音色'); return; }
  const chinese = /^zh-/i.test(state.synthesisLocale);
  const text = chinese ? '今天天气很好。' : 'Today the weather is very nice.';
  await voice.speak({text});
  const audio = fs.readFileSync(wave);
  assert(audio.length>1024&&audio.subarray(0,4).toString()==='RIFF'&&audio.subarray(8,12).toString()==='WAVE');
  t.diagnostic(`${state.synthesisLocale} WAV ${audio.length} bytes`);
  if (state.recognition==='available' && state.recognitionLocale.split('-')[0]===state.synthesisLocale.split('-')[0]) {
    const result = await voice.listen();
    assert.equal(typeof result.text,'string');
    assert(result.text.trim().length>0);
    assert(result.confidence>=0&&result.confidence<=1);
    t.diagnostic(`${state.recognitionLocale} transcript: ${result.text} (${result.confidence})`);
  } else t.diagnostic('未安装与朗读同语种的桌面识别器；只验证生成 WAV。');
  if (chinese) {
    await voice.speak({text: '别着急，我在听。你可以从刚才那句接着说。'});
    const paced = fs.readFileSync(wave);
    assert.equal(paced.subarray(0,4).toString(),'RIFF');
    assert.ok(paced.length > audio.length);
  }
});

test('Windows stop actually terminates its own real blocked child without opening a device', {skip:process.platform!=='win32',timeout:10_000}, async t => {
  let child;
  const voice = createFriendVoice({spawnChild(binary,args,options) {
    // Test only: a fixed sleeping worker without any speech components.
    child = spawn(binary,[...args.slice(0,-1),'[Console]::WriteLine(\'test-ready\'); Start-Sleep -Seconds 30'],options);
    return child;
  }});
  t.after(()=>voice.close());
  const listening = voice.listen();
  const cancelled = assert.rejects(listening,{code:'VOICE_STOPPED'});
  await once(child.stdout,'data');
  const closed = once(child,'close');
  assert.equal((await voice.stop()).state,'idle');
  await closed;
  await cancelled;
  assert(child.exitCode!==null||child.signalCode!==null);
});
