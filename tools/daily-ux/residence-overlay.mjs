// Renderer-only skin, applied after the tested daily and Lamplight layers.
// It retains the original IPC, data paths, action IDs and conversation binding.
export function residenceLayout({width, height, outerWidth, outerHeight, workWidth, workHeight, fullscreen}) {
  // A maximized 1366×768 machine can use the wide surface. An ordinary large
  // window enters it too, but a narrow or short window always stays compact.
  if (width < 1180 || height < 640) return 'window';
  const fillsWorkArea = workWidth > 0 && workHeight > 0 &&
    Math.abs(outerWidth - workWidth) <= 36 && Math.abs(outerHeight - workHeight) <= 36;
  return fullscreen || fillsWorkArea || width >= 1460 ? 'panorama' : 'window';
}

function once(source, before, after) {
  const index = source.indexOf(before);
  if (index < 0 || source.indexOf(before, index + before.length) !== -1) {
    throw new Error('住在这里：找不到唯一的日用界面锚点：' + before.slice(0, 88));
  }
  return source.slice(0, index) + after + source.slice(index + before.length);
}

export function residenceIndex(source, logo) {
  if (!Buffer.isBuffer(logo) || logo.toString('hex', 0, 8) !== '89504e470d0a1a0a' || logo.length > 1024 * 1024) {
    throw new Error('住在这里：缺少可用的共栖原门牌图标。');
  }
  let html = once(source, '<body>', '<body data-theme="lamplight" data-skin="residence" data-lamplight-layout="window">');
  html = once(html, '<title>共栖 · AI生活工作台</title>', '<title>共栖 · 住在这里</title>');
  html = once(html, '<span class="brand-mark" aria-hidden="true">⌂</span>',
    '<img class="brand-mark residence-emblem" alt="" width="40" height="40" src="data:image/png;base64,' + logo.toString('base64') + '">');
  html = once(html, '<small>AI 生活工作台</small>', '<small>住在这里</small>');
  html = once(html, '<p class="side-caption">各有故事，也能相遇</p>', '<p class="side-caption">一间有伙伴的小屋</p>');
  html = once(html, '<small>应用内小屋 · 0.26.1-beta.1</small>', '<small>角色、对话与记忆</small>');
  html = once(html, '<span class="eyebrow">COHABIT STUDIO</span>', '<span class="eyebrow">共栖小屋</span>');
  html = once(html,
    '<div class="top-actions"><span id="model-status" class="pill">还没有连接模型</span><button id="global-stop" class="stop-button">暂停全部</button><button id="open-pets">桌面伙伴</button><button id="new-role" class="primary">＋ 新建角色</button></div>',
    `<div class="top-actions residence-top-actions">
      <span class="residence-paused" role="status">已暂停</span>
      <button id="open-pets" type="button">桌面伙伴</button>
      <details id="residence-controls" class="residence-controls">
        <summary>小屋设置</summary>
        <div class="residence-control-sheet">
          <span id="model-status" class="pill">还没有连接模型</span>
          <button id="residence-open-model" type="button">模型设置</button>
          <button id="new-role" type="button">新建角色</button>
          <button id="global-stop" class="stop-button" type="button">暂停全部</button>
        </div>
      </details>
    </div>`);
  return html;
}

export function transformResidence(source, drawing) {
  if (typeof drawing !== 'string' || !drawing.startsWith('<svg ') || drawing.length > 48000 || /<script|\bon\w+=|\b(?:href|style)=/iu.test(drawing)) {
    throw new Error('住在这里：窗边线稿须是本机的静态 SVG。');
  }
  const drawingUrl = 'data:image/svg+xml,' + encodeURIComponent(drawing);
  const nl = source.includes('\r\n') ? '\r\n' : '\n';
  const apply = (text, before, after) => once(text, before.replace(/\n/g,nl), after.replace(/\n/g,nl));
  let next = apply(source, "['family','⌂','家庭客厅']", "['family','⌂','客厅']");
  next = apply(next, "['chat','☷','单独聊天']", "['chat','☷','私聊']");
  next = apply(next, "['roles','◉','伙伴们']", "['roles','◉','伙伴']");
  next = apply(next, "function updateModelStatus(){const config", "function updateModelStatus(){document.body.dataset.residencePaused=String(!!snapshot.runtime?.paused);const config");

  next = apply(next,
    "  heading.append(el('span','home-caption','CONEST · 我们的小家'),el('span','pill',data.mode==='preview'?'本地合成体验':'角色模型模式'));",
    "  heading.append(el('span','home-caption','门口'),el('span','residence-home-state',data.sceneId?'你的客厅':'小屋还在布置'));");
  next = apply(next, `    const stage = el('div', 'home-stage');
    const backdrop = homeBackdrop();
    const roomArt = el('img', 'home-room-art');
    roomArt.alt = '';
    roomArt.onload = () => backdrop.remove();
    roomArt.onerror = () => roomArt.remove();
    roomArt.src = './art/home-doorway.webp';
    const copy = el('div', 'home-hero-copy');
    copy.append(el('span', 'home-hero-kicker', '共栖 · 家庭客厅'), el('h2', '', '回家啦。'),
      el('p', '', '你的位子一直留着。'));
    stage.append(backdrop, roomArt, copy);`, `    const stage=el('section','home-stage residence-entrance'),copy=el('div','home-hero-copy');
    const picture=residenceDrawing('residence-home-drawing');
    const date=new Date(),day=el('time','residence-date',new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric'}).format(date)+' · '+new Intl.DateTimeFormat('zh-CN',{weekday:'long'}).format(date));
    day.dateTime=[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
    copy.append(day,el('h2','','回家了。'),el('p','','想单独说说话，还是去客厅坐一会儿？'));
    stage.append(copy,picture);`);
  next = apply(next, "const privateChat=button('和'+fish.name+'单独聊聊'", "const privateChat=button('和'+fish.name+'聊聊'");
  next = apply(next, "const speak=button('在客厅说句话'", "const speak=button('到客厅说话'");
  next = apply(next, "  const roster = el('div', 'family-roster home-cast');",
    "  const rosterHead=el('div','residence-roster-head');rosterHead.append(el('h3','','屋里的伙伴'),el('small','',data.members.filter(member=>member.id).length+' 位'));house.append(rosterHead);\n  const roster = el('div', 'family-roster home-cast');");
  next = apply(next, "'点立绘选客厅里先说的人，点「单独聊聊」进入私聊。'", "'点伙伴的名字，可以请这位先在客厅说话。'");
  next = apply(next, "'免配置体验使用本机合成回应，模型用量为零。两种模式分别保留聊天。'", "'这是本机试聊，和正式的客厅对话分开保存。'");
  next = apply(next, "'你记下的小事，可以慢慢积累成家的故事。无需接模型就能记录，保存时模型用量为零。'", "'留一两件想记住的小事，下次回来还能翻到。'");
  next = apply(next,
    "  art.setAttribute('aria-hidden','true');\n  copy.append(el('span','lamplight-kicker','灯下小屋 / 共同空间'),el('h2','',name),el('p','',description));",
    "  art.setAttribute('aria-hidden','true');art.append(residenceDrawing('residence-room-drawing'));\n  copy.append(el('span','lamplight-kicker','共同空间'),el('h2','',name),el('p','',description));");
  next = apply(next, "  if(status)copy.append(el('small','lamplight-badge',status));", "  if(status)copy.append(el('small','lamplight-badge',status));\n  copy.append(el('small','lamplight-panorama-tag','展开布局'));");

  const startup = `
${residenceLayout.toString()}
const residenceRoomUrl=${JSON.stringify(drawingUrl)};
function residenceDrawing(className){
  const picture=el('img',className);picture.alt='';picture.decoding='async';picture.draggable=false;
  picture.src=residenceRoomUrl;return picture;
}
function residenceSyncLayout(){
  const next=residenceLayout({width:innerWidth,height:innerHeight,outerWidth,outerHeight,
    workWidth:screen.availWidth,workHeight:screen.availHeight,fullscreen:!!document.fullscreenElement});
  if(document.body.dataset.lamplightLayout===next)return;
  const atEnd=[...document.querySelectorAll('[data-group-history], [data-daily-chat-history], .family-log')]
    .filter(log=>log.scrollHeight-log.clientHeight-log.scrollTop<36);
  document.body.dataset.lamplightLayout=next;
  for(const log of atEnd)log.scrollTop=log.scrollHeight;
}
let residenceFrame=0;
const residenceQueueLayout=()=>{
  if(!residenceFrame)residenceFrame=requestAnimationFrame(()=>{residenceFrame=0;residenceSyncLayout();});
};
residenceSyncLayout();
window.addEventListener('resize',residenceQueueLayout,{passive:true});
document.addEventListener('fullscreenchange',residenceQueueLayout);
const residenceControls=$('#residence-controls');
$('#residence-open-model').onclick=()=>{
  residenceControls.open=false;navigationGeneration++;view='settings';void draw();$('#page-title').focus();
};
for(const id of ['global-stop','new-role'])$('#'+id).addEventListener('click',()=>{residenceControls.open=false;},true);
document.addEventListener('pointerdown',event=>{
  if(residenceControls.open&&!residenceControls.contains(event.target))residenceControls.open=false;
});
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&residenceControls.open&&!document.querySelector('dialog[open]')){
    residenceControls.open=false;residenceControls.firstElementChild.focus();
  }
});
`;
  return apply(next,'\nawait safe(()=>refresh());',startup+'\nawait safe(()=>refresh());');
}
