import '../core/features/index.mjs';
import fs from 'node:fs';import {restoreBackup} from '../core/backup.mjs';
const [mode,backup,target]=process.argv.slice(2);
if(mode==='before-rename'){
  const rename=fs.renameSync;fs.renameSync=(from,to)=>{if(to===target){fs.writeSync(1,'EXIT_BEFORE_FINAL_RENAME\n');process.exit(91);}return rename(from,to);};
  await restoreBackup(backup,target);
}else if(mode==='after-rename'){
  await restoreBackup(backup,target,{checkpoint:stage=>{if(stage==='after-restore-publish'){fs.writeSync(1,'EXIT_AFTER_FINAL_RENAME_BEFORE_CLEAR\n');process.exit(92);}}});
}
