import '../core/features/index.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {syncBuiltinESMExports} from 'node:module';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {DatabaseSync} from 'node:sqlite';

// Fixed synthetic contents. The worker never accepts a configured user profile.
export const inputText='合成来信：请保留这轮记录。';
export const replyText='合成回信：这是本机确定性测试。';

export function snapshot(db) {
  const task=db.prepare(`SELECT t.id,t.role_id,t.room,t.conversation_id,t.input_id,
    t.state,t.model_state,t.send_state,c.channel
    FROM runtime_tasks t JOIN conversations c ON c.id=t.conversation_id`).get();
  assert(task);
  const count=(sql,...args)=>db.prepare(sql).get(...args).n;
  assert.equal(count('SELECT COUNT(*) n FROM runtime_tasks'),1);
  const attempts=db.prepare("SELECT state,evidence_json FROM task_attempts WHERE task_id=? AND kind='model'").all(task.id);
  const requests=db.prepare('SELECT status FROM model_requests').all();
  assert.equal(attempts.length,1);
  assert.equal(requests.length,1);
  const replies=db.prepare(`SELECT m.id,s.id AS source_id,s.status AS source_status,
      s.conversation_id,d.context_id
    FROM task_messages tm JOIN messages m ON m.id=tm.message_id
    LEFT JOIN content_sources s ON s.kind='message' AND s.ref_id=m.id
    LEFT JOIN message_derivations d ON d.message_id=m.id
    WHERE tm.task_id=? AND tm.phase='output' AND m.role_id=? AND m.room=? AND m.speaker='assistant' AND m.content=?`
  ).all(task.id,task.role_id,task.room,replyText);
  const completeSources=replies.filter(r=>r.source_status==='active'&&r.conversation_id===task.conversation_id&&!!r.context_id);
  const meta=attempts[0].evidence_json?JSON.parse(attempts[0].evidence_json):{};
  return {roleId:task.role_id,conversationId:task.conversation_id,channel:task.channel,
    task:task.state,model:task.model_state,send:task.send_state,request:requests[0].status,
    attempt:attempts[0].state,local:meta.local??null,
    input:count("SELECT count(*) n FROM task_messages tm JOIN messages m ON m.id=tm.message_id WHERE tm.task_id=? AND tm.phase='input' AND m.id=? AND m.speaker='user' AND m.content=?",task.id,task.input_id,inputText),
    replies:replies.length,replySources:completeSources.length,sourceId:completeSources[0]?.source_id??null,
    groupPosts:count("SELECT count(*) n FROM group_posts WHERE task_id=? AND kind='role'",task.id),
    groupMirrors:count(`SELECT count(*) n FROM group_message_links l JOIN group_posts p ON p.id=l.post_id
      JOIN content_sources s ON s.ref_id=l.message_id AND s.kind='message' WHERE p.task_id=?`,task.id),
    outbox:count('SELECT count(*) n FROM outbox_parts WHERE task_id=?',task.id)};
}

function checkDirectory(input) {
  const root=fileURLToPath(new URL('../../profiles/verify/', import.meta.url));
  const directory=fs.realpathSync(input);
  assert.equal(path.dirname(directory).toLowerCase(),path.resolve(root).toLowerCase());
  assert(/^reply-atomic-[A-Za-z0-9]+$/.test(path.basename(directory)));
  return directory;
}

async function main() {
  const [operation,input,kind,phase]=process.argv.slice(2);
  assert(['run','reopen'].includes(operation));
  const directory=checkDirectory(input);
  const library=path.join(directory,'library');
  const file=path.join(library,'life.sqlite');
  if (operation==='run') assert(!fs.existsSync(library));
  else {
    const stat=fs.lstatSync(file);
    assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
    assert.equal(fs.realpathSync(file),file);
  }
  const forbidden=()=>{throw Error('合成回归出现了网络或凭据访问。');};
  globalThis.fetch=globalThis.WebSocket=forbidden;
  for(const module of [http,https]) module.get=module.request=forbidden;
  net.connect=net.createConnection=net.Socket.prototype.connect=forbidden;
  syncBuiltinESMExports();
  const {Studio}=await import('../core/service.mjs');
  let calls=0;
  const model=async ({beforeSubmit})=>{
    calls++;
    assert.equal(operation,'run','重开时应保持零自动重发。');
    beforeSubmit();
    return {answer:replyText,usage:{prompt_tokens:6,completion_tokens:4}};
  };
  const studio=new Studio({directory:library,model,vault:{get:forbidden},connectorFactory:forbidden,autoEnrollNewWithdrawals:true});
  const {db:store}=studio, {db}=store, lock=store.executionLock;
  const emit=value=>fs.writeSync(1,JSON.stringify(value)+'\n');
  try {
    if (operation==='reopen') {
      await new Promise(resolve=>setImmediate(resolve));
      const state=snapshot(db);
      if(state.sourceId) {
        const task=db.prepare('SELECT role_id,room FROM runtime_tasks').get();
        assert.equal(store.memory.readSourceForContext(task.role_id,task.room,state.sourceId).body,replyText);
      }
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
      emit({pid:process.pid,calls,state});
      return;
    }

    assert(['private','group'].includes(kind));
    assert(['before-reply','before-commit','after-commit'].includes(phase));
    const author=studio.saveRole({name:'合成小鲸鱼',persona:'只使用已经核对的资料。',dailyLimit:1000000});
    await studio.saveModel({roleId:author.id,baseUrl:'http://127.0.0.1:9/v1',model:'atomic-fixture',authMode:'none'});
    const peer=kind==='group'?studio.saveRole({name:'合成第二位伙伴'}):null;
    const sceneId=peer?store.groups.create({name:'合成客厅',roleIds:[author.id,peer.id],cooldownMs:0}).scene_id:null;
    const stop=()=>{
      emit({pid:process.pid,phase,inTransaction:db.isTransaction,state:snapshot(db),calls});
      // The test parent terminates this exact child. A timeout fails the worker
      // if the parent is gone, rather than leaving a blocked process behind.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,9_000);
      throw Error('未在落盘检查点结束测试进程。');
    };
    if(phase==='before-reply') {
      if(kind==='group') {
        const confirmedReply=store.groups.confirmedReply;
        store.groups.confirmedReply=function(...args){if(args[2]===replyText)stop();return confirmedReply.apply(this,args);};
      } else {
        const addMessage=store.addMessage;
        store.addMessage=function(...args){if(args[2]==='assistant'&&args[3]===replyText)stop();return addMessage.apply(this,args);};
      }
    } else {
      // Observe the transaction whose success receipt was staged for this reply.
      let staged=false;
      const finishAttempt=store.runtime.finishAttempt;
      store.runtime.finishAttempt=function(...args){
        const result=finishAttempt.apply(this,args);
        if(args[1]==='succeeded'&&args[2]?.local==='adopted')staged=true;
        return result;
      };
      const exec=db.exec;
      db.exec=function(sql){
        const seam=staged&&/^COMMIT\b/i.test(sql);
        if(seam&&phase==='before-commit')stop();
        const result=exec.call(this,sql);
        if(seam&&phase==='after-commit')stop();
        return result;
      };
    }
    if (peer) await studio.groupChat({sceneId,targetRoleId:author.id,content:inputText});
    else await studio.chat({roleId:author.id,content:inputText});
    throw Error('未命中测试检查点。');
  } finally {
    studio.shutdown();
    store.close();
    lock.close();
  }
}

if (process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) await main();
