import fs from 'node:fs';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';
import {createCoreTurnApi} from '../core/core-turn-api.mjs';

const [directory,roleId,conversationId,submissionId,markerPath]=process.argv.slice(2);
const apiKey={roleId,conversationId};
const vault=fakeVault();
const studio=new Studio({directory,vault,autoEnrollNewWithdrawals:true,model:async input=>{
  input.beforeSubmit();
  fs.writeFileSync(markerPath,JSON.stringify({pid:process.pid,taskId:input.requestContext.taskId,phase:'provider-submitted'}),'utf8');
  process.exit(77);
},connectorFactory(){throw Error('the crash fixture has no channel connector');}});
vault.bind(studio.db);
let stage='created';
try {
  stage='api';
  const api=createCoreTurnApi(studio,apiKey);
  stage='submit';
  const accepted=api.submit({submissionId,text:'合成崩溃后应保持待核对的回合。'});
  await studio.runner.pending.get(accepted.turnId);
  throw Error('The fixture model unexpectedly returned.');
} catch(error) {
  if(error?.code!=='EXIT') {
    fs.writeSync(2,JSON.stringify({stage,code:error?.code||'CRASH_FIXTURE_FAILED'})+'\n');
    process.exit(1);
  }
}
