import {makeTestTempDir} from './test-temp.mjs';
import fs from 'node:fs';import path from 'node:path';
import {Studio} from '../core/service.mjs';import {fakeVault} from './fake-vault.mjs';
export const root=makeTestTempDir('conest-withdrawal-fixture-');
export const gate=()=>{let resolve;return{promise:new Promise(r=>resolve=r),resolve:x=>resolve(x)};};
export async function withdrawalFixture({auto=true,directory=path.join(fs.mkdtempSync(path.join(root,'case-')),'library'),model}={}){
  const vault=fakeVault(),calls=[],connections=[],s=new Studio({directory,vault,autoEnrollNewWithdrawals:auto,model:async input=>{input.beforeSubmit();calls.push({roleId:input.requestContext.roleId,messages:structuredClone(input.messages)});return model?model(input,calls.length):{answer:'WITHDRAWAL_TEST_REPLY_'+calls.length,usage:{prompt_tokens:1,completion_tokens:1}};},connectorFactory:o=>{connections.push(o);throw Error('unexpected physical connector');}});vault.bind(s.db);const roles=['A','B','C'].map(name=>s.saveRole({name}));for(const r of roles)await s.saveModel({roleId:r.id,baseUrl:'https://example.invalid/v1',model:'mock',authMode:'none'});
  const memory=(content,role=roles[0],room='desktop',sourceId=null)=>s.saveMemory({roleId:role.id,room,content,sourceId,kind:'inference'}),find=(id,role=roles[0])=>s.db.memories(role.id).find(m=>m.id===id),revise=(id,content,role=roles[0])=>s.reviseMemory({roleId:role.id,id,expectedVersionId:find(id,role).version_id,content,kind:'inference'}),retract=(id,role=roles[0])=>s.reviseMemory({roleId:role.id,id,expectedVersionId:find(id,role).version_id,status:'retracted'});
  return{s,vault,roles,calls,connections,directory,home:path.dirname(directory),memory,find,revise,retract,manager:s.db.withdrawals,close(){s.shutdown();s.db.close();}};
}
