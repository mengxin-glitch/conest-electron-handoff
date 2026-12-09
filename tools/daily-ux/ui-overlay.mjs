// Text overlay for the renderer in CohabitStudio 0.26.1-beta.1.
// Keep replacements literal: an unknown renderer should fail at build time.
export function transformApp(source) {
  if (typeof source !== 'string') throw new TypeError('日用界面覆盖需要 ui/app.js 文本');
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const prepared = text => text.replace(/\n/g, newline);
  let result = source;
  function locate(label, anchor) {
    const index = result.indexOf(anchor);
    if (index < 0 || result.indexOf(anchor, index + 1) !== -1) {
      throw new Error('日用界面覆盖：锚点缺失或重复（' + label + '）');
    }
    return index;
  }
  function replace(label, before, after) {
    const anchor = prepared(before);
    const index = locate(label, anchor);
    result = result.slice(0, index) + prepared(after) + result.slice(index + anchor.length);
  }
  function replaceLine(label, prefix, after) {
    const anchor = newline + prefix;
    const index = locate(label, anchor);
    const end = result.indexOf(newline, index + anchor.length);
    if (end < 0) throw new Error('日用界面覆盖：锚点所在行缺少结束符（' + label + '）');
    result = result.slice(0, index + newline.length) + prepared(after) + result.slice(end);
  }

  replace('默认客厅', "view=location.hash==='#family'?'family':'roles'", "view='family'");
  replace('界面状态', 'let homeStoryIntent=null;', `let homeStoryIntent=null;
  let dailyHomeFocus=null;
  const dailyChatRecovery=new Map();
  function dailyChatInput(scope){
    if(view!=='chat'||JSON.stringify([selected,room])!==scope)return null;
    const page=$('#content').firstElementChild;
    return page?.dataset.chatScope===scope?page.querySelector('[data-daily-chat-input]'):null;
  }
  function dailyCheckDelivery(attempt,messages){
    const stored=(attempt.value.trim().slice(0,10000)+(attempt.images.length?'\\n[本轮附图 '+attempt.images.length+' 张]':'')).trim();
    if(messages.some(message=>!attempt.known.has(message.id)&&message.speaker==='user'&&message.source==='desktop'&&message.content===stored))return 'saved';
    return messages.length<60||messages.some(message=>attempt.known.has(message.id))?'missing':'unknown';
  }
  function dailyRestoreChat(scope,attempt){
    chatDrafts.set(scope,attempt.value);
    imageDrafts.set(scope,attempt.images);
    if(attempt.memoryCandidate)memoryChoices.set(scope,attempt.memoryCandidate);
    dailyChatRecovery.delete(scope);
  }
  function dailyDeferChatDraw(input){
    if(!input?.dailyComposing)return false;
    input.dailyRedraw=true;
    return true;
  }
  function dailyFold(label,key){
    const details=el('details','daily-fold'),summary=el('summary','',label);
    details.dataset[key]='';
    details.append(summary);
    return details;
  }`);

  replace('导航分组', `const navigationGroups = [
  ['小家', ['family', 'chat', 'roles', 'memory']],
  ['活动与连接', ['groups', 'study', 'bili', 'contacts', 'accounts']],
  ['管理', ['settings', 'runtime', 'backup', 'events']]
];`, `const navigationGroups = [
  ['小家', ['family', 'chat', 'roles', 'groups', 'memory']],
  ['活动与连接', ['study', 'bili', 'contacts', 'accounts']],
  ['管理', ['settings', 'runtime', 'backup', 'events']]
];
const dailyNavMore=dailyFold('更多功能','dailyNavMore');
$('#nav').append(dailyNavMore);`);
  replace('导航挂载', "  $('#nav').append(group);", "  if(groupLabel==='小家')$('#nav').prepend(group);\n  else dailyNavMore.append(group);");
  replace('导航当前页', "    if (active) entry.setAttribute('aria-current', 'page');", "    if (active) {\n      entry.setAttribute('aria-current', 'page');\n      if(dailyNavMore.contains(entry))dailyNavMore.open=true;\n    }");
  replace('角色选择标签', "function selectRole(box){const bar=el('div','toolbar'),s=el('select');", "function selectRole(box){const bar=el('div','toolbar'),s=el('select');s.setAttribute('aria-label','聊天伙伴');");
  replace('会话选择标签', "function addConversationSelector(bar,data,activeRoom){const select=el('select');", "function addConversationSelector(bar,data,activeRoom){const select=el('select');select.setAttribute('aria-label','会话');");
  replace('重绘前保护组合输入', "async function draw(){if(view!=='family')", "async function draw(){if(view==='chat'&&dailyDeferChatDraw(dailyChatInput(JSON.stringify([selected,room]))))return;if(view!=='family')");
  replace('提交重绘与焦点', `    const old=document.activeElement,input=content.querySelector('.composer textarea'),oldLog=host.querySelector('.messages');
    const caret=input&&old?.matches('.composer textarea')?[old.selectionStart,old.selectionEnd]:null;
    const reading=sameScope&&oldLog?{top:oldLog.scrollTop,bottom:oldLog.scrollHeight-oldLog.scrollTop-oldLog.clientHeight<48}:null;
    if(input)input.value=chatDrafts.get(scope)||'';content.refreshMemoryChoice?.();
    host.replaceChildren(content);const log=content.querySelector('.messages');if(log)log.scrollTop=reading&&!reading.bottom?reading.top:log.scrollHeight;
    if(caret&&!document.querySelector('dialog[open]')){input.focus({preventScroll:true});input.setSelectionRange(...caret);}`, `    const old=document.activeElement,oldInput=dailyChatInput(scope);
    if(dailyDeferChatDraw(oldInput))return;
    const input=content.querySelector('[data-daily-chat-input]'),oldLog=host.querySelector('[data-daily-chat-history]');
    const caret=input&&oldInput&&old===oldInput?[old.selectionStart,old.selectionEnd,old.selectionDirection]:null;
    const reading=sameScope&&oldLog?{top:oldLog.scrollTop,bottom:oldLog.scrollHeight-oldLog.scrollTop-oldLog.clientHeight<48}:null;
    let nextFocus=null;
    if(sameScope){
      if(old===oldLog)nextFocus=content.querySelector('[data-daily-chat-history]');
      for(const selector of ['[data-daily-chat-details]','[data-daily-chat-options]','[data-daily-chat-notes]']){
        const previous=host.querySelector(selector),next=content.querySelector(selector);
        if(!previous||!next)continue;
        next.open=previous.open;
        if(old===previous.firstElementChild)nextFocus=next.firstElementChild;
      }
    }
    if(input){
      input.value=chatDrafts.get(scope)||'';
      content.refreshMemoryChoice?.();
    }
    host.replaceChildren(content);
    const log=content.querySelector('[data-daily-chat-history]');
    if(log)log.scrollTop=reading&&!reading.bottom?reading.top:log.scrollHeight;
    const requested=dailyHomeFocus?.selection===context.selection&&dailyHomeFocus.navigation===navigationGeneration&&old===$('#page-title');
    if(dailyHomeFocus?.selection===context.selection)dailyHomeFocus=null;
    if(!document.querySelector('dialog[open]')){
      if(input&&(caret||requested)){
        input.focus({preventScroll:true});
        if(caret)input.setSelectionRange(...caret);
      }else nextFocus?.focus({preventScroll:true});
    }`);
  replace('大厅私聊聚焦请求', "  choose(roleId);view='chat';\n  if(resume){", "  choose(roleId);view='chat';\n  dailyHomeFocus=resume?null:{selection:selectionGeneration,navigation};\n  if(resume){");
  replace('大厅首屏快捷入口', `    if (data.sceneId && !restricted && !data.roomStopped) {
      const speak = button('在客厅说句话', () => content.querySelector('.family-composer textarea')?.focus(), 'primary home-jump');
      speak.dataset.familyFocus = 'home-jump';
      copy.append(speak);
    }
    stage.append(backdrop, roomArt, copy);
    house.append(stage);
  }`, `    stage.append(backdrop, roomArt, copy);
    house.append(stage);
    addDailyHomeActions(copy);
  } else {
    const shortcuts=el('div','daily-home-compact');
    addDailyHomeActions(shortcuts);
    if(shortcuts.childElementCount)house.append(shortcuts);
  }
  function addDailyHomeActions(parent){
    const actions=el('div','daily-home-actions');
    const fish=data.sceneId?data.members.find(member=>member.key==='fish'&&member.id):null;
    if(fish){
      const privateChat=button('和'+fish.name+'单独聊聊',()=>{
        if(privateChat.isConnected)void safe(()=>openHomePrivate(fish.id),()=>view==='family');
      },'primary home-jump');
      privateChat.dataset.dailyHomeChat='';
      privateChat.dataset.familyFocus='daily-home-chat';
      actions.append(privateChat);
    }
    if(data.sceneId&&!restricted&&!data.roomStopped){
      const speak=button('在客厅说句话',()=>content.querySelector('.family-composer textarea')?.focus(),'home-jump daily-home-talk');
      speak.dataset.familyFocus='home-jump';
      actions.append(speak);
    }
    if(actions.childElementCount)parent.append(actions);
  }`);

  replace('聊天会话详情', 'addConversationSelector(bar,data,activeRoom);sceneControls(content,bar,r,data,context);\n  const layout=', `addConversationSelector(bar,data,activeRoom);
  const details=dailyFold('会话详情','dailyChatDetails'),detailBody=el('div','daily-fold-body');
  sceneControls(detailBody,bar,r,data,context);
  if(detailBody.childElementCount){details.append(detailBody);bar.append(details);}
  const layout=`);
  replace('聊天历史', "messages=el('div','messages');if(!data.messages.length)", `messages=el('div','messages');
  messages.dataset.dailyChatHistory='';
  messages.setAttribute('role','region');
  messages.setAttribute('aria-label','聊天历史');
  messages.tabIndex=0;
  if(!data.messages.length)`);
  replace('发送选项', "input.setAttribute('aria-label','聊天内容');input.value=chatDrafts.get(draftKey)||'';input.oninput=()=>chatDrafts.set(draftKey,input.value);const imageLabel=", `input.setAttribute('aria-label','聊天内容');
    input.dataset.dailyChatInput='';
    input.setAttribute('aria-describedby','daily-chat-shortcuts');
    input.rows=2;
    const options=dailyFold('图片与记忆','dailyChatOptions');
    const optionSummary=options.firstElementChild,optionState=el('small','muted');
    optionSummary.append(optionState);
    const optionBody=el('div','daily-fold-body');
    const imageLabel=`);
  replace('选项状态和草稿监听', "};memoryCheck.onchange=()=>{memoryChoices.set(draftKey,memoryCheck.checked);paintMemoryChoice();};roleChoiceCheck.onchange=()=>{memoryChoices.set(draftKey,roleChoiceCheck.checked?'role-choice':false);paintMemoryChoice();};input.oninput=()=>{chatDrafts.set(draftKey,input.value);paintMemoryChoice();};content.refreshMemoryChoice=paintMemoryChoice;paintMemoryChoice();", `  optionState.textContent=mode?' · 已选记忆':'';
      content.dailyUpdateSend?.();
    };memoryCheck.onchange=()=>{memoryChoices.set(draftKey,memoryCheck.checked);paintMemoryChoice();};roleChoiceCheck.onchange=()=>{memoryChoices.set(draftKey,roleChoiceCheck.checked?'role-choice':false);paintMemoryChoice();};
    input.oninput=()=>{chatDrafts.set(draftKey,input.value);paintMemoryChoice();};
    content.refreshMemoryChoice=()=>{paintImages();};`);
  replaceLine('发送事务', "    const send=button('发送',()=>safe(async()=>{if(sendingRoles.has(draftKey))", String.raw`    const live=()=>dailyChatInput(draftKey);
    const recovery=el('div','daily-chat-recovery');
    recovery.dataset.dailyChatRecovery='';
    recovery.setAttribute('role','status');
    const scopeArgs={roleId:r.id,room:activeRoom};
    const pickup=(attempt,explicit=false)=>{
      const current=live(),newText=chatDrafts.get(draftKey)||'',newImages=roleImages(draftKey);
      if(current?.dailyComposing||!explicit&&(newText||newImages.length||memoryChoices.has(draftKey)))return;
      if(explicit){
        const combined=new Map([...newImages,...attempt.images].map(image=>[image.id,image]));
        attempt={...attempt,value:[newText,attempt.value].filter(Boolean).join('\n\n'),images:[...combined.values()],memoryCandidate:memoryChoices.get(draftKey)||(newText||newImages.length?false:attempt.memoryCandidate)};
      }
      dailyRestoreChat(draftKey,attempt);
      if(current){current.value=attempt.value;current.closest('.page-content')?.refreshMemoryChoice?.();}
    };
    const updateSend=()=>{
      const status=dailyChatRecovery.get(draftKey)?.status;
      send.disabled=sendingRoles.has(draftKey)||input.dailyComposing||status==='unknown'||status==='missing'||(!input.value.trim()&&!roleImages(draftKey).length);
    };
    function paintRecovery(){
      recovery.replaceChildren();
      const attempt=dailyChatRecovery.get(draftKey);
      updateSend();
      if(!attempt)return;
      if(attempt.status==='saved'){
        recovery.append(el('span','','来信已保存在历史中，本轮未完成回复。'));
      }else if(attempt.status==='missing'){
        recovery.append(el('span','','上条未发送的草稿仍在，当前草稿已保留。'),button('取回上条草稿',()=>{
          pickup(attempt,true);paintRecovery();live()?.focus({preventScroll:true});
        },'quiet'));
      }else{
        const check=button('核对发送结果',()=>safe(async()=>{
          check.disabled=true;
          try{
            const history=await call('history',scopeArgs);
            if(dailyChatRecovery.get(draftKey)!==attempt)return;
            attempt.status=dailyCheckDelivery(attempt,history.messages);
            if(attempt.status==='missing')pickup(attempt);
            if(attempt.status==='unknown')notify('历史记录还未确认这条来信，已保留内容。',true);
            await refresh(!!live());
          }finally{
            live()?.closest('.page-content')?.dailyPaintRecovery?.();
          }
        },()=>!!live()),'quiet');
        recovery.append(el('span','','发送结果待核对。上条内容已保留，核对后可以继续发送。'),check);
      }
    }
    const send=button('发送',()=>safe(async()=>{
      if(live()!==input||input.dailyComposing||sendingRoles.has(draftKey))return;
      const previous=dailyChatRecovery.get(draftKey);
      if(previous?.status==='unknown'||previous?.status==='missing'){
        notify(previous.status==='unknown'?'请先核对上条发送结果。':'请先取回上条草稿，再确认发送内容。',true);
        return;
      }
      const value=input.value,images=roleImages(draftKey).slice(0,3);
      if(!value.trim()&&!images.length)return;
      const memoryCandidate=memoryChoices.get(draftKey)||false;
      if(memoryCandidate&&choiceBlock())throw Error(choiceBlock());
      const submitted=new Set(images.map(image=>image.id));
      sendingRoles.add(draftKey);
      send.disabled=true;
      let submittedToApp=false;
      const attempt={value,images,memoryCandidate,known:null,status:'unknown'};
      try{
        const baseline=await call('history',scopeArgs);
        if(live()!==input||input.dailyComposing||input.value!==value||(memoryChoices.get(draftKey)||false)!==memoryCandidate||
          roleImages(draftKey).slice(0,3).map(image=>image.id).join()!==images.map(image=>image.id).join())return;
        attempt.known=new Set(baseline.messages.map(message=>message.id));
        dailyChatRecovery.delete(draftKey);
        memoryChoices.delete(draftKey);
        imageDrafts.set(draftKey,roleImages(draftKey).filter(image=>!submitted.has(image.id)));
        chatDrafts.delete(draftKey);
        input.value='';
        paintImages();paintRecovery();
        const savedState=box.querySelector('.story-save-state');
        if(savedState&&box.querySelector('.story-card')?.dataset.storyActive==='true'){
          savedState.textContent=savedState.textContent.split(' · ')[0]+' · 正在处理本轮，尚未保存新稿';
        }
        submittedToApp=true;
        await call('chat.send',{...scopeArgs,content:value,attachments:images.map(image=>image.id),memoryCandidate});
      }catch(error){
        if(!submittedToApp){
          if(live())notify('发送前读取历史失败，草稿已保留。'+(error?.message?' '+error.message:''),true);
          return;
        }
        try{
          const history=await call('history',scopeArgs);
          attempt.status=dailyCheckDelivery(attempt,history.messages);
        }catch{/* Keep a separate in-memory copy until history can confirm. */}
        dailyChatRecovery.set(draftKey,attempt);
        if(attempt.status==='missing')pickup(attempt);
        if(live()){
          const status=attempt.status==='saved'?'来信已保存在历史中，本轮未完成回复。':attempt.status==='missing'?'发送失败，草稿已保留。':'发送结果待核对，上条内容已保留。';
          notify(status+(error?.message?' '+error.message:''),true);
        }
      }finally{
        sendingRoles.delete(draftKey);
        live()?.closest('.page-content')?.dailyPaintRecovery?.();
      }
      // A failed refresh after acknowledgement must never restore a sent draft.
      await safe(()=>refresh(view==='chat'&&selected===r.id&&room===activeRoom),()=>false);
    },()=>!!live()),'primary');
    send.dataset.dailyChatSend='';
    content.dailyPaintRecovery=paintRecovery;
    content.dailyUpdateSend=updateSend;
    paintRecovery();
    input.addEventListener('compositionstart',()=>{
      input.dailyComposing=true;
      input.dailyComposition=(input.dailyComposition||0)+1;
      updateSend();
    });
    const finishComposition=()=>{
      if(!input.dailyComposing)return;
      const serial=input.dailyComposition=(input.dailyComposition||0)+1;
      setTimeout(()=>{
        if(input.dailyComposition!==serial)return;
        input.dailyComposing=false;
        if(live()!==input)return;
        const attempt=dailyChatRecovery.get(draftKey);
        if(attempt?.status==='missing'){pickup(attempt);paintRecovery();}
        updateSend();
        if(input.dailyRedraw){input.dailyRedraw=false;void draw();}
      },0);
    };
    input.addEventListener('compositionend',finishComposition);
    input.addEventListener('blur',finishComposition);
    input.addEventListener('keydown',event=>{
      if(event.key!=='Enter'||event.defaultPrevented||event.isComposing||event.keyCode===229||input.dailyComposing)return;
      if(event.shiftKey||event.ctrlKey||event.altKey||event.metaKey)return;
      event.preventDefault();
      if(!event.repeat&&!send.disabled)send.click();
    });`);
  replace('发送区布局', 'bottom.append(left,right);composer.append(input,imageLabel,memoryOption,bottom);box.append(composer);', `right.className='daily-chat-send-actions';
    const shortcuts=el('small','muted daily-chat-shortcuts','Enter 发送 · Shift+Enter 换行');
    shortcuts.id='daily-chat-shortcuts';
    optionBody.append(left,memoryOption);options.append(optionBody);
    bottom.append(options,shortcuts,right);
    composer.append(input,imageLabel,bottom,recovery);box.append(composer);`);
  replace('聊天补充说明', 'side.append(usage,memory);layout.append(box,side);content.append(layout);messages.scrollTop=messages.scrollHeight;', `const notes=dailyFold('用量与记忆提示','dailyChatNotes');
  side.append(usage,memory);notes.append(side);bar.append(notes);
  layout.append(box);content.append(layout);`);
  return result;
}
