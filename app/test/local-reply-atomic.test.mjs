import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync,spawn} from 'node:child_process';

const worker=fileURLToPath(new URL('./local-reply-crash-worker.mjs',import.meta.url));
const verify=fileURLToPath(new URL('../../profiles/verify/',import.meta.url));
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  !['NODE_OPTIONS','NODE_PATH','COHABIT_DATA_DIR'].includes(key.toUpperCase())));
const timeout=15_000;

function crash(directory,kind,phase) {
  return new Promise((resolve,reject)=>{
    const processHandle=spawn(process.execPath,['--no-warnings',worker,'run',directory,kind,phase],
      {env,cwd:directory,stdio:['ignore','pipe','pipe'],windowsHide:true});
    let marker=null,buffer='',stderr='',failure=null,killed=false;
    const alarm=setTimeout(()=>{failure=Error('子进程未在限时内到达写入边界。');processHandle.kill('SIGKILL');},timeout);
    processHandle.stdout.setEncoding('utf8');
    processHandle.stdout.on('data',chunk=>{
      if(marker||failure)return;
      buffer+=chunk;
      if(!buffer.includes('\n'))return;
      try {
        marker=JSON.parse(buffer.split('\n')[0]);
        assert.equal(marker.pid,processHandle.pid);
        assert.equal(marker.phase,phase);
        assert.equal(marker.calls,1);
        killed=processHandle.kill('SIGKILL');
      } catch(error) { failure=error;processHandle.kill('SIGKILL'); }
    });
    processHandle.stderr.setEncoding('utf8');
    processHandle.stderr.on('data',chunk=>{stderr+=chunk;});
    processHandle.once('error',error=>{clearTimeout(alarm);reject(error);});
    processHandle.once('close',(code,signal)=>{
      clearTimeout(alarm);
      if(failure || !marker || !killed || code===0 || stderr.trim()) {
        reject(failure||Error(`未能在 ${phase} 强制结束测试子进程。${stderr}`));
      } else {
        resolve({...marker,exitCode:code,signal});
      }
    });
  });
}

for(const kind of ['private','group']) {
  for(const phase of ['before-reply','before-commit','after-commit']) {
    test(`${kind} ${phase}: the reply and its receipt survive together`,{timeout:30_000},async t=>{
      fs.mkdirSync(verify,{recursive:true});
      assert.equal(path.resolve(fs.realpathSync(verify)),path.resolve(verify));
      const directory=fs.mkdtempSync(path.join(verify,'reply-atomic-'));
      try {
        const stopped=await crash(directory,kind,phase);
        const reopened=JSON.parse(execFileSync(process.execPath,['--no-warnings',worker,'reopen',directory],
          {env,cwd:directory,encoding:'utf8',timeout,windowsHide:true}));
        const {roleId,conversationId,sourceId,...values}=reopened.state;
        t.diagnostic(JSON.stringify({kind,phase,inTransaction:stopped.inTransaction,
          stagedReplies:stopped.state.replies,reopenCalls:reopened.calls,reopened:values}));
        assert.notEqual(reopened.pid,stopped.pid);
        assert.equal(reopened.calls,0);
        assert.equal(roleId,stopped.state.roleId);
        assert.equal(conversationId,stopped.state.conversationId);
        assert.equal(values.channel,kind==='group'?'desktop-group':'desktop');
        assert.equal(values.input,1);
        assert.equal(values.outbox,0);
        assert.equal(values.send,'not_requested');
        if(phase==='after-commit') {
          assert(!stopped.inTransaction);
          assert.equal(values.task,'completed');
          assert.equal(values.model,'completed');
          assert.equal(values.request,'completed');
          assert.equal(values.attempt,'succeeded');
          assert.equal(values.local,'adopted');
          assert.equal(values.replies,1);
          assert.equal(values.replySources,1);
          assert(sourceId);
          assert.equal(values.groupPosts,kind==='group'?1:0);
          assert.equal(values.groupMirrors,kind==='group'?2:0);
        } else {
          assert.equal(values.task,'unknown');
          assert.equal(values.model,'unknown');
          assert.equal(values.request,'interrupted');
          assert.equal(values.attempt,'unknown');
          assert.equal(values.local,'process_restart');
          assert.equal(values.replies,0);
          assert.equal(values.replySources,0);
          assert.equal(values.groupPosts,0);
          assert.equal(values.groupMirrors,0);
          assert.equal(stopped.inTransaction,true);
          assert.equal(stopped.state.replies,phase==='before-commit'?1:0);
          assert.equal(stopped.state.replySources,phase==='before-commit'?1:0);
          if(phase==='before-commit'&&kind==='group')assert.equal(stopped.state.groupMirrors,2);
        }
      } finally {
        fs.rmSync(directory,{recursive:true,force:true,maxRetries:3,retryDelay:100});
      }
    });
  }
}
