// Renderer-only layer for the pinned CoNest daily build. All writes still
// go through the original app's consent, room and message commands.
const groupRenderer = String.raw`
const lamplightGroupReading=new Map(),lamplightGroupPending=new Set(),lamplightGroupNotices=new Map();
const lamplightPortraits={mom:'home-mom.webp',dragon:'home-dragon.webp',fish:'home-fish.webp'};
const lamplightPalette={mom:'pine',dragon:'mauve',fish:'slate'};
const lamplightDate=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'long',day:'numeric',weekday:'short'});
const lamplightTime=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});

function lamplightMenu(label,key,extra='',visible=label){
  const menu=el('details','lamplight-menu '+extra),summary=el('summary','',visible),items=el('div','lamplight-menu-items');
  summary.setAttribute('aria-label',label);
  if(visible!==label)summary.title=label;
  summary.dataset.groupFocus='menu:'+key;
  menu.dataset.groupMenuKey=key;
  menu.append(summary,items);
  return {menu,items};
}
function lamplightTone(actor,seats){
  if(actor==='human:local-owner')return 'me';
  if(lamplightPalette[seats.get(actor)])return lamplightPalette[seats.get(actor)];
  let value=0;for(const ch of (actor||''))value=(Math.imul(value,31)+ch.codePointAt(0))>>>0;
  return ['pine','mauve','tea','slate','sand'][value%5];
}
function lamplightFace(name,seat,tone){
  const face=el('span','lamplight-avatar'),initial=el('span','lamplight-initial',[...String(name).trim()][0]||'·');
  face.dataset.tone=tone;face.setAttribute('aria-hidden','true');face.append(initial);
  if(lamplightPortraits[seat]){
    const art=el('img');art.alt='';art.decoding='async';art.hidden=true;
    art.addEventListener('load',()=>{initial.hidden=true;art.hidden=false;face.classList.add('lamplight-portrait');},{once:true});
    art.addEventListener('error',()=>art.remove(),{once:true});face.append(art);art.src='./art/'+lamplightPortraits[seat];
  }
  return face;
}
function lamplightRoomHero(name,description,status){
  const hero=el('section','lamplight-hero'),copy=el('div','lamplight-hero-copy'),art=el('div','lamplight-hero-art');
  art.setAttribute('aria-hidden','true');
  copy.append(el('span','lamplight-kicker','灯下小屋 / 共同空间'),el('h2','',name),el('p','',description));
  if(status)copy.append(el('small','lamplight-badge',status));
  hero.append(art,copy);return hero;
}
function lamplightGroupPosition(log){
  return {top:log.scrollTop,latest:log.scrollHeight-log.scrollTop-log.clientHeight<=42};
}
async function renderLamplightGroups(content,context,host){
  const previous=host.firstElementChild;
  const previousId=previous?.dataset.groupScope;
  const previousLog=previous?.querySelector('[data-group-history]');
  if(previousId&&previousLog)lamplightGroupReading.set(previousId,lamplightGroupPosition(previousLog));
  if(!previous?.classList.contains('lamplight-group')){
    const loading=el('div','empty lamplight-loading','正在打开共同空间…');
    loading.setAttribute('role','status');host.replaceChildren(loading);
  }
  paintIntegrityWarning(content);paintOfflineWarning(content);paintWithdrawalWarning(content);
  await drawGroups(content,context);
  if(!context.current())return;
  const old=host.firstElementChild,oldId=old?.dataset.groupScope;
  const same=oldId===content.dataset.groupScope;
  const oldInput=old?.querySelector('[data-group-input]'),focused=document.activeElement;
  if(same&&oldInput?.lamplightComposing){oldInput.lamplightRepaint=true;return;}
  const preserve=old?.contains(focused)?focused.dataset.groupFocus:null;
  const caret=same&&oldInput&&focused===oldInput?[oldInput.selectionStart,oldInput.selectionEnd,oldInput.selectionDirection]:null;
  const fromLog=old?.querySelector('[data-group-history]');
  if(oldId&&fromLog)lamplightGroupReading.set(oldId,lamplightGroupPosition(fromLog));
  if(same){
    const open=new Set([...old.querySelectorAll('[data-group-menu-key][open]')].map(menu=>menu.dataset.groupMenuKey));
    for(const menu of content.querySelectorAll('[data-group-menu-key]'))menu.open=open.has(menu.dataset.groupMenuKey)||menu.dataset.groupMenuKey==='shares'&&menu.dataset.pending==='true';
  }
  const input=content.querySelector('[data-group-input]');
  if(input){input.value=groupDrafts.get(context.groupId)||'';content.lamplightUpdateComposer?.();}
  host.replaceChildren(content);
  const log=content.querySelector('[data-group-history]');
  if(log){
    const location=lamplightGroupReading.get(context.groupId);
    log.scrollTop=!location||location.latest?log.scrollHeight:location.top;
    log.addEventListener('scroll',()=>lamplightGroupReading.set(context.groupId,lamplightGroupPosition(log)),{passive:true});
  }
  if(!document.querySelector('dialog[open]')){
    if(caret&&input){input.focus({preventScroll:true});input.setSelectionRange(...caret);}
    else if(preserve&&(same||preserve==='space')){
      [...content.querySelectorAll('[data-group-focus]')].find(item=>item.dataset.groupFocus===preserve)?.focus({preventScroll:true});
    }
  }
}

async function drawGroups(content,context){
  content.classList.add('lamplight-group');
  content.dataset.groupScope=context.groupId||'';
  const groups=snapshot.groups||[],bar=el('div','toolbar lamplight-toolbar');
  const roomMenu=lamplightMenu('空间管理','room','lamplight-room-menu');
  roomMenu.menu.dataset.groupRoomMenu='';
  const create=button('＋ 创建共同空间',()=>editGroup(null),'primary');
  roomMenu.items.append(create);
  if(!groups.length){
    content.append(lamplightRoomHero('留一张桌子给大家','邀请几位伙伴，一起聊聊今天发生的事。','本机共同空间'));
    const empty=el('section','card lamplight-group-empty');
    empty.append(el('h3','','还没有共同空间'),el('p','muted','从一张小桌开始，选几位想邀请的伙伴。'),create);
    content.append(empty);return;
  }
  const sceneId=context.groupId;
  const [data,home,sharing]=await Promise.all([
    call('group.view',{sceneId}),
    call('family.view',{mode:'preview'}).catch(()=>null),
    call('group.share.ownerList',{sceneId}).then(items=>({items})).catch(()=>({items:null})),
  ]);
  if(!context.current())return;
  const selectedSpace=groups.find(item=>item.scene_id===sceneId),closed=data.space.state==='closed';
  const simulated=data.space.channel==='onebot-simulation';
  const preview=home?.sceneId===sceneId;
  const seats=new Map(home?.sceneId?home.members.filter(item=>item.id).map(item=>['role:'+item.id,item.key]):[]);
  const description=simulated?'这里的账号和回执用于离线演练，不连接真实 QQ。':preview?'不用配置模型，先和家里的伙伴坐下来聊几句。':'在同一张桌边聊聊近况。私人记忆仍在各自的房间里。';
  content.append(lamplightRoomHero(data.space.name||selectedSpace?.name||'共同空间',description,closed?'已关闭 · 可读历史':simulated?'离线演练':preview?'本地试聊':'本机共同空间'));
  const picker=el('label','lamplight-room-picker'),spaceSelect=el('select');
  spaceSelect.dataset.groupSpaceSelect='';spaceSelect.dataset.groupFocus='space';spaceSelect.setAttribute('aria-label','共同空间');
  for(const item of groups){const option=el('option','',item.name+(item.state==='closed'?' · 已关闭':''));option.value=item.scene_id;spaceSelect.append(option);}
  spaceSelect.value=sceneId;
  spaceSelect.onchange=()=>{selectedGroup=spaceSelect.value;selectionGeneration++;void draw();};
  picker.append(el('span','','换个空间'),spaceSelect);bar.append(picker);
  if(data.space.channel==='desktop-group'){
    const manage=button('管理成员',()=>{if(context.current())editGroup(selectedSpace);},'quiet');
    const state=button(closed?'重新打开空间':'关闭空间',()=>safe(async()=>{
      await call('group.update',{sceneId,state:closed?'active':'closed'});await refresh(context.current());
    },context.current),'quiet');
    roomMenu.items.append(manage,state);
  }
  bar.append(roomMenu.menu);content.append(bar);
  if(simulated)await drawSimulation(content,context);
  if(!context.current())return;

  const layout=el('div','group-layout lamplight-layout'),main=el('section','card group-conversation'),side=el('aside','group-side lamplight-side');
  main.setAttribute('aria-labelledby','lamplight-chat-heading');
  const head=el('header','lamplight-chat-head'),headCopy=el('div'),heading=el('h3','','围桌聊天');
  heading.id='lamplight-chat-heading';
  headCopy.append(heading,el('small','lamplight-group-caption',data.posts.length?'最近的 '+data.posts.length+' 条记录':'从一句问候开始'));
  const history=el('div','group-history');history.dataset.groupHistory='';history.dataset.groupFocus='history';history.tabIndex=0;
  history.setAttribute('role','region');history.setAttribute('aria-label','共同空间聊天记录');
  const jump=button('↓ 到最新',()=>{history.scrollTop=history.scrollHeight;},'quiet lamplight-jump');
  jump.dataset.groupJump='';jump.dataset.groupFocus='jump';jump.setAttribute('aria-label','跳到最新消息');
  head.append(headCopy,jump);main.append(head);
  const transcript=el('div','lamplight-transcript');
  if(!data.posts.length)transcript.append(el('p','empty','桌边还很安静。说一句，就有人知道你回来了。'));
  let lastDay='';
  for(const post of data.posts){
    const date=new Date(post.created),valid=Number.isFinite(date.getTime()),day=valid?lamplightDate.format(date):'日期不详';
    if(day!==lastDay){transcript.append(el('div','lamplight-date',day));lastDay=day;}
    const kind=post.kind==='human'?'human':'role',tone=lamplightTone(post.actor,seats);
    const item=el('article','group-post lamplight-post '+kind),message=el('div','lamplight-message'),line=el('div','lamplight-message-head');
    item.dataset.groupPost=post.id;item.dataset.tone=tone;
    const inactive=post.status==='retracted'||post.withdrawalRecorded;
    if(inactive)item.dataset.retracted='true';
    const actor=post.actorLabel||'一位伙伴';
    line.append(el('strong','',actor));
    if(valid){const time=el('time','',lamplightTime.format(date));time.dateTime=date.toISOString();time.title=date.toLocaleString('zh-CN');line.append(time);}
    const state=kind==='human'?({queued:'等待前面的对话',running:'正在思考',completed:'本轮已结束',failed:'本轮未完成',cancelled:'本轮已停止',expired:'等待过久，本轮已结束',unknown:'生成结果未确认，未自动重试'}[post.taskState]||groupDecisionLabels[post.decision]||'仅记录'):null;
    const routine=state==='本轮已结束'||state==='仅记录'||state==='已选择一位伙伴'||state==='已交给指定伙伴';
    if(!inactive){
      const actions=lamplightMenu('消息选项','post:'+post.id,'lamplight-message-menu','•••');actions.menu.dataset.groupMessageMenu='';
      if(routine)actions.items.append(el('small','muted',state));
      actions.items.append(button('停止后续引用',()=>safe(async()=>{
        await call('group.post.withdraw',{sceneId,id:post.id});await refresh(context.current());
      },context.current),'quiet'));
      line.append(actions.menu);
    }
    message.append(line,el('p','lamplight-bubble',post.body));
    if(inactive)message.append(el('small','lamplight-state','已停止后续使用 · 保留原记录'));
    if(state&&!routine&&!inactive)message.append(el('small','group-turn-note',state));
    item.append(lamplightFace(actor,seats.get(post.actor),tone),message);transcript.append(item);
  }
  history.append(transcript);main.append(history);
  if(data.space.channel==='desktop-group'&&!closed&&!snapshot.integrity?.externalBlocked&&!snapshot.recovery?.isolated&&!snapshot.withdrawals?.blocked&&!(snapshot.offline?.profile&&!snapshot.offline.active)){
    main.append(lamplightGroupComposer(content,context,data));
  }else{
    const readOnly=el('p','wide-note lamplight-read-only',simulated?'模拟发言从上方的演练入口投递；回执和回复会在这里出现。':'这个空间现在只供查看，原记录仍在这里。');main.append(readOnly);
  }

  const members=el('article','card lamplight-members');
  const active=data.participants.filter(item=>item.participating).length;
  members.append(el('h3','','在这里的伙伴'),el('small','lamplight-members-caption',data.participants.length+' 位伙伴 · '+active+' 位参与对话'));
  for(const member of data.participants){
    const actor='role:'+member.roleId,seat=seats.get(actor),tone=lamplightTone(actor,seats);
    const row=el('div','lamplight-member'),copy=el('div','lamplight-member-copy');row.dataset.tone=tone;
    const ready=snapshot.roles.find(item=>item.id===member.roleId)?.modelConfig?.status==='configured';
    copy.append(el('strong','',member.name),el('small','muted',member.participating?(ready||preview?'参与中':'待设置模型'):'暂不参与'));
    const options=lamplightMenu(member.name+'的选项','member:'+member.roleId,'lamplight-member-menu','•••');options.menu.dataset.groupMemberMenu='';
    options.items.append(button('模型',()=>{choose(member.roleId);view='settings';void draw();$('#page-title').focus();},'quiet'),
      button('设置',()=>safe(()=>editGroupParticipant(sceneId,member,context),context.current),'quiet'),
      button('公开介绍',()=>safe(()=>editGroupIntro(sceneId,member,context),context.current),'quiet'));
    row.append(lamplightFace(member.name,seat,tone),copy,options.menu);members.append(row);
  }
  side.append(members,lamplightGroupShares(sharing.items,context));
  layout.append(main,side);content.append(layout);
}

function lamplightGroupShares(shares,context){
  const shelf=el('details','card group-shares lamplight-shares'),summary=el('summary');
  shelf.dataset.groupShares='';shelf.dataset.groupMenuKey='shares';summary.dataset.groupFocus='shares';
  const pending=shares?.filter(item=>item.state==='pending'&&!item.withdrawalRecorded).length||0;
  shelf.dataset.pending=String(pending>0);shelf.open=pending>0;
  summary.append(el('strong','','由你管理的分享'),el('small','muted',pending?pending+' 条待核对':shares?.length?shares.length+' 条记录':'仅供成员使用的摘要'));
  shelf.append(summary,el('p','muted','只会分享你确认过的摘要。原私聊和附件不会被带到这里。'));
  if(shares===null)shelf.append(el('p','muted','暂时没读到分享记录。其他聊天记录仍可查看。'));
  else if(!shares.length)shelf.append(button('去记忆书架',()=>{navigationGeneration++;view='memory';void draw();$('#page-title').focus();},'quiet'));
  for(const sh of shares||[]){
    const row=el('div','group-share');
    row.append(el('small','muted',sh.withdrawalRecorded?'已撤回':({pending:'待你确认',approved:sh.currentUsable===true?'已批准 · 当前可引用':'已批准 · 当前不可引用',revoked:'已撤回',rejected:'未批准'})[sh.state]),el('p','',sh.proposal.summary));
    if(sh.state==='pending'&&!sh.withdrawalRecorded)row.append(button('核对并批准',()=>approvalEditor(sh.proposal)));
    if(['pending','approved'].includes(sh.state)&&!sh.withdrawalRecorded)row.append(button(sh.state==='pending'?'不分享':'撤回分享',()=>safe(async()=>{
      await call('group.share.revoke',{id:sh.id});await refresh(context.current());
    },context.current),'quiet'));
    shelf.append(row);
  }
  return shelf;
}

function lamplightGroupReceipt(attempt,posts){
  if(!Array.isArray(posts))return 'unknown';
  if(posts.some(p=>p.actor==='human:local-owner'&&p.kind==='human'&&!attempt.known.has(p.id)&&p.body===attempt.text.trim().slice(0,10000)))return 'saved';
  return posts.length<100||posts.some(p=>attempt.known.has(p.id))?'missing':'unknown';
}
function lamplightGroupComposer(content,context,data){
  const id=context.groupId,composer=el('div','group-composer lamplight-composer'),input=el('textarea'),bar=el('div','lamplight-compose-bar');
  const status=el('div','lamplight-send-state');status.setAttribute('role','status');
  input.dataset.groupInput='';input.dataset.groupFocus='composer';input.rows=2;input.maxLength=10000;
  input.setAttribute('aria-label','共同空间聊天内容');input.setAttribute('aria-describedby','lamplight-group-keys');
  input.placeholder='说说今天的事…';input.value=groupDrafts.get(id)||'';
  const targetValue=groupTargets.get(id)||'';
  const target=selector(bar,'这次请谁回应',[{value:'',label:'让伙伴接话'},...data.participants.map(p=>({value:p.roleId,label:p.name})),
    ...(targetValue&&!data.participants.some(p=>p.roleId===targetValue)?[{value:targetValue,label:'原点名对象已离开，请重新选择'}]:[])],targetValue);
  target.onchange=()=>groupTargets.set(id,target.value);target.dataset.groupFocus='responder';
  const keys=el('small','lamplight-keyhint','Enter 发送 · Shift+Enter 换行');keys.id='lamplight-group-keys';
  const current=()=>view==='groups'&&selectedGroup===id;
  const refreshRoom=async()=>{if(current()&&!$('#editor').open)await refresh();};
  const recover=attempt=>{
    const live=current()?$('#content [data-group-input]'):null;
    if(live?.lamplightComposing||groupDrafts.get(id))return;
    groupDrafts.set(id,attempt.text);lamplightGroupNotices.delete(id);
    if(live&&live.isConnected)live.value=attempt.text;
    if(current())notify('这条没有发送，已放回输入框。',true);
  };
  const send=button('发送到共同空间',()=>safe(async()=>{
    if(!current()||!input.isConnected||input.lamplightComposing||lamplightGroupPending.has(id))return;
    const text=input.value;
    if(!text.trim()||lamplightGroupNotices.get(id)?.state==='unknown')return;
    const attempt={text,known:new Set(data.posts.map(item=>item.id)),state:'unknown'};
    lamplightGroupPending.add(id);lamplightGroupNotices.delete(id);groupDrafts.delete(id);input.value='';paint();
    try{
      await call('group.send',{sceneId:id,content:text,targetRoleId:target.value||null});
    }catch(error){
      const newest=await call('group.view',{sceneId:id}).catch(()=>null);
      attempt.state=lamplightGroupReceipt(attempt,newest?.posts);lamplightGroupNotices.set(id,attempt);
      if(attempt.state==='missing')recover(attempt);
      if(current()&&attempt.state!=='missing')notify(attempt.state==='saved'?'来信已经存下，本轮未完成回复。':'这条的结果尚未确认，请先核对记录。',true);
    }finally{
      lamplightGroupPending.delete(id);if(input.isConnected)paint();await refreshRoom();
    }
  },current),'primary');
  send.dataset.groupSend='';send.dataset.groupFocus='send';
  function paint(){
    const notice=lamplightGroupNotices.get(id);
    send.disabled=!!input.lamplightComposing||lamplightGroupPending.has(id)||notice?.state==='unknown'||notice?.state==='missing'||!input.value.trim();
    send.textContent=lamplightGroupPending.has(id)?'这一轮处理中…':'发送到共同空间';
    status.replaceChildren();
    if(notice?.state==='saved')status.append(el('span','','来信已保存，本轮未完成回复。'));
    else if(notice?.state==='unknown')status.append(el('span','','请先核对上条发送结果。'),button('核对上条',()=>safe(async()=>{
      const next=await call('group.view',{sceneId:id});
      if(lamplightGroupNotices.get(id)!==notice)return;
      notice.state=lamplightGroupReceipt(notice,next.posts);
      if(notice.state==='missing')recover(notice);
      await refreshRoom();
    },current),'quiet'));
    else if(notice?.state==='missing')status.append(el('span','','上条草稿未发出，也保留着。'),button('接回上条草稿',()=>{
      if(input.lamplightComposing)return;
      const combined=[input.value,notice.text].filter(Boolean).join('\n\n');
      if(combined.length>input.maxLength){notify('两段合起来太长，请先缩短现在的草稿。',true);return;}
      input.value=combined;groupDrafts.set(id,combined);lamplightGroupNotices.delete(id);paint();input.focus({preventScroll:true});
    },'quiet'));
  }
  input.oninput=()=>{groupDrafts.set(id,input.value);paint();};
  input.addEventListener('compositionstart',()=>{input.lamplightComposing=true;paint();});
  input.addEventListener('compositionend',()=>{
    input.lamplightComposing=false;groupDrafts.set(id,input.value);paint();
    if(input.lamplightRepaint){input.lamplightRepaint=false;void safe(refreshRoom,current);}
  });
  input.onkeydown=event=>{
    if(event.key!=='Enter'||event.shiftKey||event.isComposing||event.keyCode===229||input.lamplightComposing)return;
    event.preventDefault();if(!event.repeat&&!send.disabled)send.click();
  };
  content.lamplightUpdateComposer=paint;
  bar.append(keys,send);composer.append(input,bar,status);paint();return composer;
}
`;

function replaceOnce(source,before,after){
  const index=source.indexOf(before);
  if(index<0||source.indexOf(before,index+before.length)!==-1)throw Error('灯下小屋：日用界面锚点不唯一：'+before.slice(0,70));
  return source.slice(0,index)+after+source.slice(index+before.length);
}

export function transformLamplight(source){
  const originalStart="async function drawGroups(content,context){const groups=snapshot.groups||[],bar=el('div','toolbar');";
  const originalEnd='function editAccount(a)';
  const start=source.indexOf(originalStart),end=source.indexOf(originalEnd,start+1);
  if(start<0||end<0||source.indexOf(originalStart,start+originalStart.length)!==-1||source.indexOf(originalEnd)!==end)
    throw Error('灯下小屋：共同空间的旧视图边界变动。');
  let next=source.slice(0,start)+groupRenderer.replace(/\n/g,source.includes('\r\n')?'\r\n':'\n')+source.slice(end);
  next=replaceOnce(next,"  if(view==='family'){","  if(view==='groups')return renderLamplightGroups(content,context,host);\n  if(view==='family'){");
  next=replaceOnce(next,"  if(view==='groups')return drawGroups(content,context);",'');
  return next;
}
