import '../core/features/index.mjs';
import fs from 'node:fs';import {migrateWithBackup} from '../core/backup.mjs';
await migrateWithBackup(process.argv[2],process.argv[3],{checkpoint:stage=>{if(stage==='after-step:2-3'){fs.writeSync(1,'P1B_EXIT_BEFORE_COMMIT\n');process.exit(78);}}});
