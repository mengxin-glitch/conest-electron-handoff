import '../core/features/index.mjs';
import fs from 'node:fs';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';
import {initializeDatabase} from '../core/schema.mjs';import {restoreBackup} from '../core/backup.mjs';
if(process.argv[2]==='migration'){
  const file=process.argv[3];fs.mkdirSync(path.dirname(file),{recursive:true});const db=new DatabaseSync(file);
  initializeDatabase(db,{checkpoint:stage=>{if(stage==='before-commit'){fs.writeSync(1,'INTERRUPTED_BEFORE_COMMIT\n');process.exit(73);}}});
}else if(process.argv[2]==='restore'){
  await restoreBackup(process.argv[3],process.argv[4],{checkpoint:stage=>{if(stage==='after-copy'){fs.writeSync(1,'INTERRUPTED_AFTER_COPY\n');process.exit(74);}}});
}
