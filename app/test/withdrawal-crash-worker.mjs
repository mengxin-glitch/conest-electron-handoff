import fs from 'node:fs';
import {Studio} from '../core/service.mjs';
import {Store} from '../core/database.mjs';
import {migrateWithBackup} from '../core/backup.mjs';
import {fakeVault} from './fake-vault.mjs';
const [directory,stage,mode]=process.argv.slice(2);
const checkpoint=point=>{if(point===stage)process.exit(77);};
if(mode==='migration')await migrateWithBackup(directory,directory+'-before',{checkpoint});
else if(mode==='new-library')new Store(directory,{autoEnrollNewWithdrawals:true,checkpoint}).close();
else {const vault=fakeVault(),s=new Studio({directory,vault});vault.bind(s.db);s.db.withdrawals.checkpoint=checkpoint;
if(mode==='enroll')s.db.withdrawals.enroll();
else s.reviseMemory(JSON.parse(fs.readFileSync(directory+'-operation.json','utf8')));
s.shutdown();s.db.close();}
throw Error('checkpoint not reached: '+stage);
