import '../core/features/index.mjs';
import fs from 'node:fs';
import {migrateWithBackup} from '../core/backup.mjs';
import {repairFixture} from './turn-repair-fixture.mjs';
if(process.argv[2]==='migration'){
  await migrateWithBackup(process.argv[3],process.argv[4],{checkpoint:stage=>{if(stage==='after-step:7-8')process.exit(81);}});
  throw Error('migration crash checkpoint not reached');
}
const phase=process.argv[2],f=await repairFixture({directory:process.argv[3]});
fs.writeFileSync(process.argv[4],JSON.stringify({directory:f.directory,roleId:f.role.id,clock:f.clock,before:f.before,originalTaskId:f.original.id,contextId:f.original.context_id}));
f.s.turnRepairs.checkpoint=stage=>{if(stage===phase)process.exit(82);};
await f.apply(f.preview());throw Error('repair crash checkpoint not reached');
