// Build-time changes against the already shipped Lamplight avatar edition.
function textPatches(source, plan) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  for (const [beforeText, afterText] of plan) {
    const before = beforeText.replace(/\n/g, eol);
    const index = source.indexOf(before);
    if (index < 0 || source.indexOf(before, index + 1) >= 0) throw new Error('日用接续的程序锚点已变化：' + before.slice(0, 130));
    source = source.slice(0, index) + afterText.replace(/\n/g, eol) + source.slice(index + before.length);
  }
  return source;
}

export function continuityCommands(source) {
  return textPatches(source, [
    ["import {createPortraitService} from './portrait-service.mjs';", `import {createPortraitService} from './portrait-service.mjs';
import {createContinuityService} from './continuity-service.mjs';`],
    ['attachments=new Map(),portraits=createPortraitService({studio,dialog,window});return async(action,args)=>{',
      'attachments=new Map(),portraits=createPortraitService({studio,dialog,window}),continuity=createContinuityService(studio);return async(action,args)=>{'],
    ["case'portraits.discard':result=portraits.discard(args);break;", `case'portraits.discard':result=portraits.discard(args);break;
      case'private.history.page':result=continuity.page(args);break;
      case'private.history.search':result=continuity.search(args);break;
      case'private.history.around':result=continuity.around(args);break;
      case'private.draft.get':result=continuity.getDraft(args);break;
      case'private.draft.put':result=continuity.putDraft(args);break;`],
    ["result=await studio.chat({roleId:args.roleId,room,content:args.content,images,memoryCandidate:args.memoryCandidate});",
      `const acceptDraft=continuity.prepareDraftConsumption(args,room);
        result=await studio.chat({roleId:args.roleId,room,content:args.content,images,memoryCandidate:args.memoryCandidate,acceptDraft});`],
  ]);
}

export function continuityRunner(source) {
  return textPatches(source, [
    ["existingId=null,route=null,returnEnvelope=false,memoryCandidate=false}){this.assertOpen();", "existingId=null,route=null,returnEnvelope=false,memoryCandidate=false,acceptDraft}){this.assertOpen();"],
    ['      if (memoryCandidate) this.studio.memoryCandidates.register(created);\n      return created;',
      `      if (memoryCandidate) this.studio.memoryCandidates.register(created);
      if (source === 'desktop' && !existingId) acceptDraft?.(conversation);
      return created;`],
  ]);
}

export function continuityMain(source) {
  return textPatches(source, [
    ['let window,studio,executionLock,bili,pets,contacts,cleaned=false;', `let window,studio,executionLock,bili,pets,contacts,cleaned=false;
let draftCloseNonce=null,draftCloseTimer=null,closeAfterDrafts=false;
function clearDraftClose(){
  clearTimeout(draftCloseTimer);
  draftCloseTimer=null;
  draftCloseNonce=null;
}
function finishDraftClose(nonce){
  if(nonce!==draftCloseNonce||window.isDestroyed())return;
  clearDraftClose();
  closeAfterDrafts=true;
  setImmediate(()=>app.quit());
}
function mayCloseWithoutDrafts(){
  return closeAfterDrafts||!window||window.isDestroyed()||window.webContents.isCrashed();
}
function requestDraftClose(event){
  if(cleaned)return;
  if(mayCloseWithoutDrafts()){
    shutdown();
    return;
  }
  event.preventDefault();
  if(draftCloseNonce)return;
  const nonce=draftCloseNonce=randomUUID();
  draftCloseTimer=setTimeout(async()=>{
    if(nonce!==draftCloseNonce||window.isDestroyed())return;
    try{
      const {response}=await dialog.showMessageBox(window,{type:'warning',title:'还有草稿待保存',
        message:'暂时没有收到草稿保存的回执。',detail:'回到窗口可以继续查看草稿；现在退出可能丢失最后几次输入。',
        buttons:['返回窗口','现在退出'],defaultId:0,cancelId:0,noLink:true});
      if(nonce!==draftCloseNonce)return;
      if(response===1)finishDraftClose(nonce);else clearDraftClose();
    }catch{if(nonce===draftCloseNonce)clearDraftClose();}
  },2200);
  window.webContents.send('studio:drafts-before-close',nonce);
}`],
    ['function shutdown(){if(cleaned)return;cleaned=true;', 'function shutdown(){if(cleaned)return;cleaned=true;clearDraftClose();'],
    ["app.on('before-quit',shutdown);", "app.on('before-quit',requestDraftClose);"],
    ["window.on('close',()=>{if(!cleaned){shutdown();app.quit();}});", `window.on('close',event=>{
  if(cleaned)return;
  requestDraftClose(event);
  if(cleaned)setImmediate(()=>app.quit());
});`],
    ["dialog.showErrorBox('共栖启动未完成',String(error.message||error));app.quit();",
      "dialog.showErrorBox('共栖启动未完成',String(error.message||error));closeAfterDrafts=true;app.quit();"],
    ["  if(['pets.open','pets.status','pets.restore','pets.hideMain'].includes(action)){", `  if(action==='private.draft.closeReady'){
    if(!draftCloseNonce||args.nonce!==draftCloseNonce||typeof args.ok!=='boolean')return{ok:false,error:'这次草稿保存回执已失效。'};
    if(args.ok)finishDraftClose(args.nonce);else clearDraftClose();
    return{ok:true,value:null};
  }
  if(['pets.open','pets.status','pets.restore','pets.hideMain'].includes(action)){`],
  ]);
}

export function continuityPreload(source) {
  return textPatches(source, [["  onChange:callback=>", `  onDraftClose:callback=>{
    const listener=(_event,nonce)=>callback(nonce);
    ipcRenderer.on('studio:drafts-before-close',listener);
    return()=>ipcRenderer.removeListener('studio:drafts-before-close',listener);
  },
  onChange:callback=>`]]);
}
