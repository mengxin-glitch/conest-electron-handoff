import {homeFigure} from '../companion-figure.js';
import {roomPanel} from '../integration-room.js';
import {renderHomeAway} from '../home-away.js';

export const householdPortraits = {
  mom: './art/home-mom.webp',
  dragon: './art/home-dragon.webp',
  fish: './art/home-fish.webp',
};

export const matchesHomeDraft = (work, draft) =>
  !!work &&
  !!draft &&
  work.id === draft.id &&
  work.version === draft.version &&
  work.latestDraftTaskId === draft.taskId;

export function createFamilyView(appCtx) {
  const {
    $,
    button,
    call,
    choose,
    coreEdition,
    dailyPortraits,
    draw,
    el,
    field,
    friendPage,
    isCoreEdition,
    isDailyCandidate,
    isDailyConvergence,
    isFriend,
    isReview,
    isStandalone,
    markReview,
    notify,
    openEditor,
    portablePets,
    refresh,
    reviewArchive,
    reviewModelButton,
    reviewWritable,
    safe,
    selector,
    showMemorySource,
    state: appState,
    storyExpanded,
    usesHomeLanding,
  } = appCtx;

  const familyUI = {
    mode: null,
    choices: {},
    target: '',
    limits: {},
    drafts: {},
    pages: {},
    sending: false,
    switching: false,
    notesBefore: null,
    notesOpen: true,
    sourceRequest: 0,
    houseRoleId: null,
    houseCollapsed: false,
    windowToolsOpen: false,
  };

  async function openFamilyNote(id = null, removing = false) {
    const request = ++familyUI.sourceRequest;
    const {book, note} = await call('family.note.view', {id});
    if (appState.view !== 'family' || request !== familyUI.sourceRequest) return;
    if (note?.status === 'retracted') {
      await refresh();
      notify('这条记事已经停用。');
      return;
    }
    if (!removing) {
      editFamilyNote(book, note);
      return;
    }
    openEditor(
      '停用这条家里的记事',
      box => {
        box.append(el('p', '', note.content), el('p', 'muted', '确认后，伙伴将停止在以后的回答中引用这条记事。'));
        return {};
      },
      async () => {
        await call('family.note.remove', {id: note.id, expectedVersionId: note.versionId});
      },
      '确认停用'
    );
  }

  function editFamilyNote(book, note = null) {
    const requestId = crypto.randomUUID();
    openEditor(
      note ? '更正家里的记事' : '记下家里的一件事',
      box => {
        box.append(
          el('p', 'wide-note', '这条记事给' + book.names.join('、') + '看。接入模型后，伙伴可以在家庭客厅里回忆它。')
        );
        const content = field(box, '想一起记住的事', note?.content || '', 'textarea');
        content.maxLength = 1600;
        const time = field(box, '事情发生的时间（可留空）', note?.eventTime === '不详' ? '' : note?.eventTime || '');
        time.maxLength = 120;
        box.append(el('p', 'muted', '来源会记为你的手记。请写下你确认要留下的内容，试聊中的合成对白另存于体验记录。'));
        return {content, time};
      },
      async (f, session) => {
        await call('family.note.save', {
          id: note?.id || null,
          expectedVersionId: note?.versionId || null,
          content: f.content.value,
          eventTime: f.time.value,
          binding: book.binding,
          requestId,
        });
        if (session.current()) {
          familyUI.notesBefore = null;
          notify('已写进我们家的记事本。');
        }
      },
      note ? '保存更正，供家里使用' : '记下来，供家里使用'
    );
  }

  async function drawFamilyNotes(content, ctx, restricted) {
    const book = await call('family.notes', {before: familyUI.notesBefore});
    if (!ctx.current()) return;
    const panel = el('details', 'family-notebook');
    panel.open = familyUI.notesOpen;
    panel.ontoggle = () => {
      if (panel.isConnected) familyUI.notesOpen = panel.open;
    };
    panel.append(el('summary', '', '我们家的记事本'));
    panel.append(el('p', 'muted', '你记下的小事，可以慢慢积累成家的故事。无需接模型就能记录，保存时模型用量为零。'));
    const actions = el('div', 'actions');
    if (!restricted) actions.append(button('＋ 记一件事', () => safe(() => openFamilyNote()), 'quiet'));
    if (familyUI.notesBefore)
      actions.append(
        button(
          '回到最新记事',
          () => {
            familyUI.notesBefore = null;
            draw();
          },
          'quiet'
        )
      );
    if (book.nextBefore)
      actions.append(
        button(
          '更早的记事',
          () => {
            familyUI.notesBefore = book.nextBefore;
            draw();
          },
          'quiet'
        )
      );
    panel.append(actions);
    const list = el('div', 'family-notes-list');
    if (!book.notes.length) list.append(el('p', 'muted', '还没有记事。可以先写下小家的名字，或一件想一起记住的小事。'));
    for (const note of book.notes) {
      const card = el('article', 'family-note'),
        status = note.status === 'retracted' ? '已停用' : note.usable ? '可在家庭客厅回忆' : '当前不可回忆，请核对来源';
      card.append(
        el('small', 'muted', '你的手记 · ' + status + ' · 第' + note.version + '版'),
        el('p', '', note.content)
      );
      card.append(
        el(
          'small',
          'muted',
          '记录于 ' +
            new Date(note.created).toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai'}) +
            ' · 事情时间 ' +
            note.eventTime
        )
      );
      const buttons = el('div', 'actions');
      buttons.append(
        button(
          '查看来源',
          () =>
            safe(async () => {
              const request = ++familyUI.sourceRequest,
                current = () => appState.view === 'family' && familyUI.sourceRequest === request;
              const latest = await call('family.note.source', {id: note.id});
              if (!current()) return;
              await showMemorySource({id: latest.note.roleId}, latest.note, latest.source.id, {current}, latest.source);
            }, ctx.current),
          'quiet'
        )
      );
      if (!restricted && note.status === 'active') {
        buttons.append(button('更正', () => safe(() => openFamilyNote(note.id)), 'quiet'));
        buttons.append(button('停用', () => safe(() => openFamilyNote(note.id, true)), 'quiet'));
      }
      card.append(buttons);
      list.append(card);
    }
    panel.append(list);
    content.append(panel);
  }

  function homeBackdrop() {
    const art = el('div', 'home-backdrop');
    art.setAttribute('aria-hidden', 'true');
    art.innerHTML = `<svg viewBox="0 0 1000 330" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="home-wall" x2="0" y2="1"><stop stop-color="#f5ead6"/><stop offset="1" stop-color="#efe0c6"/></linearGradient>
      <linearGradient id="home-window" x2="0" y2="1"><stop stop-color="#b7ced0"/><stop offset="1" stop-color="#f4e5bd"/></linearGradient>
    </defs>
    <path fill="url(#home-wall)" d="M0 0h1000v330H0z"/>
    <path fill="#cfb89b" d="M0 224h1000v106H0z"/>
    <path stroke="#b39a7f" stroke-width="2" opacity=".45" d="M0 254h1000M0 290h1000M100 224l-30 106m230-106-10 106m210-106v106m200-106 10 106m190-106 30 106"/>
    <path stroke="#9e8067" stroke-width="7" d="M0 224h1000"/>
    <rect x="40" y="28" width="138" height="172" rx="6" fill="#bea487"/>
    <rect x="50" y="38" width="118" height="153" rx="3" fill="url(#home-window)"/>
    <path stroke="#fff9e7" stroke-width="6" d="M109 38v154M50 106h118"/>
    <path fill="#8b9f84" d="M44 29h25l-9 174H34zm109 0h25l10 174h-26z"/>
    <rect x="810" y="36" width="146" height="183" rx="5" fill="#b99570"/>
    <path stroke="#f1d5ab" stroke-width="7" d="M818 90h130M818 151h130M818 210h130"/>
    <path fill="#506e64" d="M827 52h14v35h-14zm68 50h14v46h-14zm25 57h14v48h-14z"/>
    <path fill="#a76f58" d="M846 47h12v40h-12zm-15 58h16v43h-16zm33 57h14v45h-14z"/>
    <path fill="#e5c78d" d="M865 54h17v33h-17zm-12 46h12v48h-12zm34 59h13v48h-13z"/>
    <rect x="204" y="24" width="70" height="58" rx="4" fill="#b28e68"/>
    <rect x="211" y="31" width="56" height="44" fill="#fff9e8"/>
    <path stroke="#69866a" stroke-width="3" fill="#9aaf83" d="M239 68V42m0 13q-23-25-18-3 7 7 18 3m0 6q22-28 20-8-7 10-20 8"/>
    <path stroke="#9e8067" stroke-width="3" d="M500 0v34"/>
    <path fill="#cb9e62" d="M466 34h68l14 27h-96z"/><ellipse cx="500" cy="62" rx="44" ry="5" fill="#fff1b9"/>
    <ellipse cx="500" cy="285" rx="300" ry="32" fill="#b58268" opacity=".45"/>
    <ellipse cx="500" cy="282" rx="276" ry="27" fill="#e5c6a4"/>
    <path stroke="#c49274" fill="none" stroke-width="2" d="M250 281c100-30 400-30 500 0-100 29-400 29-500 0z"/>
    <rect x="268" y="142" width="464" height="105" rx="27" fill="#bfa68d"/>
    <rect x="278" y="151" width="444" height="74" rx="20" fill="#e8d7c3"/>
    <path stroke="#d0bca4" stroke-width="2" d="M426 155v64m147-64v64"/>
    <rect x="250" y="192" width="42" height="69" rx="15" fill="#ddc9b2"/>
    <rect x="708" y="192" width="42" height="69" rx="15" fill="#ddc9b2"/>
    <path stroke="#876b55" stroke-width="8" d="M279 250v19m442-19v19"/>
    <ellipse cx="504" cy="282" rx="102" ry="17" fill="#a47a54"/>
    <path stroke="#896547" stroke-width="7" d="m445 286-8 29m131-29 8 29"/>
    <ellipse cx="504" cy="278" rx="102" ry="16" fill="#e8cda6"/>
    <path fill="#82966d" d="M491 263h24l-4 16h-16z"/><path stroke="#5b785f" stroke-width="3" d="M503 265v-23"/>
    <ellipse cx="495" cy="249" rx="10" ry="5" fill="#7b986f" transform="rotate(30 495 249)"/>
    <ellipse cx="511" cy="242" rx="10" ry="5" fill="#779568" transform="rotate(-30 511 242)"/>
    <path fill="#a77155" d="M67 230h39l-6 34H73z"/>
    <path stroke="#50725c" stroke-width="5" fill="none" d="M86 232v-58m0 28-18-12m18 25 21-14"/>
    <ellipse cx="73" cy="181" rx="18" ry="9" fill="#6f9276" transform="rotate(32 73 181)"/>
    <ellipse cx="99" cy="173" rx="18" ry="9" fill="#8ca47b" transform="rotate(-35 99 173)"/>
    <ellipse cx="111" cy="199" rx="16" ry="8" fill="#63886d" transform="rotate(-25 111 199)"/>
    <path fill="#e7d5bf" stroke="#bca58b" stroke-width="3" d="M832 248q0-31 28-31h48q25 0 25 31v44H832z"/>
    <rect x="823" y="259" width="19" height="41" rx="8" fill="#d7bfa5"/><rect x="923" y="259" width="19" height="41" rx="8" fill="#d7bfa5"/>
  </svg>`;
    return art;
  }

  function homeMemberState(data, member, restricted) {
    if (!member.id) return {key: 'unbound', label: '等待选择身份', canSpeak: false};
    if (restricted)
      return {key: 'paused', label: appState.snapshot.runtime?.paused ? '全家已暂停' : '当前仅可查看', canSpeak: false};
    if (data.roomStopped) return {key: 'paused', label: '客厅已暂停', canSpeak: false};
    if (member.paused) return {key: 'paused', label: '已暂停', canSpeak: false};
    if (data.mode === 'model' && !member.ready) return {key: 'unconfigured', label: '等待配置模型', canSpeak: false};
    if (data.busy && data.speakerId === member.id)
      return {key: 'speaking', label: data.mode === 'preview' ? '合成试聊中' : '正在接话', canSpeak: true};
    if ((appState.snapshot.busy || []).some(k => k.startsWith(member.id + '|')))
      return {key: 'busy', label: '正在处理对话', canSpeak: true};
    return {key: 'idle', label: data.mode === 'preview' ? '在客厅 · 可试聊' : '在客厅 · 空闲', canSpeak: true};
  }

  function householdPortrait(key, useWhale = false) {
    const figure = homeFigure(key);
    const source = useWhale ? './integration-pet-art/blue-whale-pet.png' : householdPortraits[key];
    if (useWhale) figure.classList.add('integration-whale-portrait');
    if (!source) return figure;
    const portrait = el('img', 'home-character-art');
    portrait.alt = '';
    portrait.decoding = 'async';
    portrait.onload = () => figure.classList.add('portrait-loaded');
    portrait.onerror = () => portrait.remove();
    portrait.src = source;
    figure.append(portrait);
    return figure;
  }

  async function openCorePrivateRecord(roleId, item, context) {
    if (
      !isCoreEdition() ||
      !context.current() ||
      !appState.snapshot.roles.some(resident => resident.id === roleId) ||
      (item.roleId && item.roleId !== roleId) ||
      item.room !== 'desktop'
    )
      return;
    const navigation = ++appState.navigationGeneration;
    const scope = {roleId, room: 'desktop', conversationId: item.conversationId};
    const result = await call('private.history.around', {...scope, messageId: item.messageId});
    if (!context.current() || navigation !== appState.navigationGeneration) return;
    if (!result?.messages?.some(message => message.id === item.messageId && message.recallState === 'available'))
      throw Error('这条原话的出处已变化，请重新核对。');
    choose(roleId);
    appState.dailyHistoryJump = {...scope, messageId: item.messageId};
    appState.view = 'chat';
    await draw();
  }

  async function openHomePrivate(roleId, resume = null, {focusInput = false, draft = null} = {}) {
    if (appState.view !== 'family') return;
    // A background redraw may replace the clicked button while its check is
    // pending. Only a different navigation or selection supersedes the click.
    const navigation = ++appState.navigationGeneration;
    const current = () => appState.view === 'family' && navigation === appState.navigationGeneration;
    if (resume) {
      const checked = await call('story.homeResume', {expected: resume.token});
      if (!current()) return;
      if (checked?.roleId !== roleId) {
        await draw();
        if (appState.view === 'family' && navigation === appState.navigationGeneration)
          notify('上次的共创停点已变化，小屋已重新核对。');
        return;
      }
    } else if (draft) {
      const {work} = await call('story.view', {roleId});
      if (!current()) return;
      if (!matchesHomeDraft(work, draft)) {
        await draw();
        if (current()) notify('稿件停点已变化，首页已重新核对。');
        return;
      }
    }
    if (!appState.snapshot.roles.some(role => role.id === roleId)) await refresh(false);
    if (!current()) return;
    if (!appState.snapshot.roles.some(role => role.id === roleId)) throw Error('这位伙伴的对话暂不可用。');
    choose(roleId);
    appState.view = 'chat';
    if (focusInput) appState.homeInputIntent = {roleId, selection: appState.selectionGeneration};
    if (resume || draft) {
      storyExpanded.set(JSON.stringify([roleId, 'desktop']), false);
      appState.homeStoryIntent = {roleId, token: resume?.token, draft, selection: appState.selectionGeneration};
    }
    const rendering = draw(),
      expectedRender = appState.renderGeneration;
    $('#page-title').focus();
    await rendering;
    if (
      (resume || draft) &&
      appState.view === 'chat' &&
      appState.selected === roleId &&
      appState.room === 'desktop' &&
      navigation === appState.navigationGeneration &&
      appState.renderGeneration === expectedRender
    )
      $('#content .story-card[data-home-resumed] summary')?.focus();
  }

  const homeSavedDate = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', dateStyle: 'long'});

  function homeResumeDate(savedAt) {
    const date = homeSavedDate.format(savedAt),
      now = Date.now();
    if (date === homeSavedDate.format(now)) return '今天保存';
    if (date === homeSavedDate.format(now - 86400000)) return '昨天保存';
    return date + '保存';
  }

  function drawHomeResume(entry) {
    const panel = el('section', 'home-resume');
    panel.setAttribute('aria-label', '上次的共创');
    const copy = el('div', 'home-resume-copy');
    copy.append(
      el('strong', '', '上次和' + entry.roleName + '共创'),
      el(
        'small',
        'muted',
        homeResumeDate(entry.savedAt) +
          ' · 第 ' +
          entry.draftCount +
          ' 稿' +
          (entry.paused ? ' · 你已暂停' : '') +
          (entry.rolePaused ? ' · 她选择暂缓' : '') +
          (entry.archived ? ' · 原稿查阅' : '')
      )
    );
    const open = button(
      '回到这段共创',
      () => {
        if (open.isConnected)
          void safe(
            () => openHomePrivate(entry.roleId, entry),
            () => appState.view === 'family'
          );
      },
      'primary'
    );
    open.dataset.familyFocus = 'home-story-resume';
    panel.append(copy, open);
    return panel;
  }

  function homeLandingNotice(member) {
    if (appState.snapshot.integration?.archive) return '原档查阅副本 · 可看原私聊和旧稿。';
    if (appState.snapshot.safe?.active) return '安全模式 · 只查看已保存的资料。';
    if (appState.snapshot.withdrawals?.blocked || appState.snapshot.integrity?.externalBlocked)
      return '资料待核对 · 原私聊仍可查看。';
    if (appState.snapshot.runtime?.paused || member.paused) return '当前已暂停发言，仍可查看原私聊。';
    if (appState.snapshot.offline?.profile && !appState.snapshot.offline.active) return '当前离线资料未启用回复。';
    if (!member.ready) return '当前角色未配置模型，仍可查看原私聊。';
    return '';
  }

  async function fillHomeLandingStory(slot, member, notice, ctx) {
    const entry = await call('story.homeResume').catch(() => null);
    if (!ctx.current()) return;
    let count,
      viewOnly,
      resume = null,
      draft = null;
    if (entry?.roleId === member.id && Number.isSafeInteger(entry.draftCount) && entry.draftCount > 0) {
      resume = entry;
      count = entry.draftCount;
      viewOnly = !!(notice || entry.paused || entry.rolePaused || entry.archived);
    } else {
      // The household checkpoint may belong to another companion. Only use
      // this companion's saved draft metadata for their own home screen.
      const plan = await call('story.view', {roleId: member.id}).catch(() => null);
      if (!ctx.current()) return;
      const work = plan?.work,
        latest = plan?.drafts?.find(item => item.taskId === work?.latestDraftTaskId);
      if (
        work?.roleId !== member.id ||
        work.lastChoice === 'abandon' ||
        !latest ||
        !Number.isSafeInteger(latest.number) ||
        latest.number < 1
      )
        return;
      draft = {id: work.id, version: work.version, taskId: latest.taskId};
      count = latest.number;
      viewOnly = !!(
        notice ||
        !plan.usable ||
        !plan.modelReady ||
        work.userPaused ||
        work.systemHold ||
        work.lastChoice === 'pause'
      );
    }
    const open = button(
      viewOnly ? '看看上次写到哪儿' : '接着写',
      () => {
        if (open.isConnected)
          void safe(
            () => openHomePrivate(member.id, resume, {draft}),
            () => appState.view === 'family'
          );
      },
      'home-landing-secondary'
    );
    open.dataset.familyFocus = 'home-story-resume';
    open.dataset.homeLandingStory = '';
    const state = el('small', 'home-landing-checkpoint', '上次停在第 ' + count + ' 稿');
    open.setAttribute('aria-describedby', 'home-landing-checkpoint');
    state.id = 'home-landing-checkpoint';
    slot.replaceChildren(open, state);
    const host = document.querySelector('#content');
    if (slot.isConnected && document.activeElement === document.body && ctx.restoreHomeStopFocus && host.contains(slot))
      open.focus({preventScroll: true});
  }

  async function fillHomeLandingActivity(slot, member, ctx) {
    // Use the same current-version household records as the private chat. Raw
    // activity and simulated away intervals do not become another diary here.
    const days = await call('home.digest', {roleId: member.id, days: 2, perDay: 1}).catch(() => null);
    if (!ctx.current() || !Array.isArray(days)) return;
    for (const day of days) {
      const text = day.items?.[0]?.text?.replace(/\s+/gu, ' ').trim();
      if (!text) continue;
      const characters = [...text];
      const brief = characters.length > 64 ? characters.slice(0, 64).join('') + '…' : text;
      slot.append(el('strong', '', '小屋此刻'), el('span', '', day.label + ' · ' + brief));
      slot.hidden = false;
      return;
    }
  }

  function drawHomeLanding(content, data, ctx, scene) {
    const member =
      data.members.find(item => item.key === 'fish' && item.id) ||
      (isStandalone() ? data.members.find(item => item.id) : null);
    const location = member && scene?.residents?.find(person => person.roleId === member.id)?.location;
    const page = el('section', 'home-room home-landing');
    page.setAttribute('aria-labelledby', 'home-landing-title');
    const stage = el('div', 'home-stage'),
      backdrop = homeBackdrop(),
      art = el('img', 'home-room-art');
    art.alt = '';
    art.onload = () => backdrop.remove();
    art.onerror = () => art.remove();
    art.src = './art/home-doorway.webp';
    stage.append(backdrop, art);
    if (location === '客厅' && (!isStandalone() || member.key === 'fish')) {
      const resident = el('div', 'home-landing-whale');
      resident.setAttribute('aria-hidden', 'true');
      const whale = el('img');
      whale.alt = '';
      whale.decoding = 'async';
      whale.src = './integration-pet-art/blue-whale-pet.png';
      resident.append(whale);
      stage.append(resident);
      void whale.decode().then(
        () => resident.classList.add('is-ready'),
        () => resident.remove()
      );
    }
    const copy = el('div', 'home-hero-copy'),
      title = el('h1', '', '回家啦。');
    title.id = 'home-landing-title';
    const presence = member
      ? location
        ? member.name + '在' + location + '。'
        : member.name + '的位置暂未确认。'
      : '小屋还在等你确认要见的伙伴。';
    copy.append(
      el('span', 'home-hero-kicker', isStandalone() ? '共栖 / 客厅' : '共栖 · 我们的小家'),
      title,
      el('p', 'home-landing-presence', presence)
    );
    if (isStandalone()) title.tabIndex = -1;
    if (member) {
      const notice = homeLandingNotice(member),
        actions = el('div', 'home-landing-actions');
      if (
        isFriend() &&
        !appState.snapshot.recovery?.isolated &&
        !appState.snapshot.withdrawals?.blocked &&
        !appState.snapshot.integrity?.externalBlocked
      ) {
        const latest = el('p', 'home-landing-news');
        latest.hidden = true;
        copy.append(latest);
        void fillHomeLandingActivity(latest, member, ctx).catch(() => {});
      }
      const talk = button(
        notice ? '查看原私聊' : isStandalone() ? '进入私聊' : '跟他说话',
        () => {
          if (talk.isConnected)
            void safe(
              () => openHomePrivate(member.id, null, {focusInput: !notice}),
              () => appState.view === 'family'
            );
        },
        'primary'
      );
      talk.dataset.homeLandingTalk = '';
      talk.dataset.familyFocus = 'home-landing-talk';
      actions.append(talk);
      if (isStandalone() && !notice) {
        void call('history', {roleId: member.id, room: 'desktop'})
          .then(history => {
            if (ctx.current() && history.messages?.some(message => message.source !== 'memory-proposal'))
              talk.textContent = '继续聊天';
          })
          .catch(() => {});
      }
      const slot = el('div', 'home-landing-story');
      actions.append(slot);
      copy.append(actions);
      if (notice) {
        const detail = el('p', 'home-landing-notice', notice);
        detail.id = 'home-landing-notice';
        talk.setAttribute('aria-describedby', detail.id);
        copy.append(detail);
      }
      ctx.restoreHomeStopFocus = document.activeElement?.dataset.familyFocus === 'home-story-resume';
      void fillHomeLandingStory(slot, member, notice, ctx).catch(() => {});
    } else if (isStandalone()) {
      const fallback = button(
        '查看家庭伙伴',
        () => content.querySelector('.home-heading h2')?.focus(),
        'home-landing-secondary'
      );
      fallback.dataset.familyFocus = 'home-landing-members';
      copy.append(fallback);
    }
    stage.append(copy);
    page.append(stage);
    content.append(page);
  }

  function drawReviewOnboarding(house, data) {
    if (
      !reviewWritable() ||
      !data.sceneId ||
      appState.snapshot.integrity?.externalBlocked ||
      appState.snapshot.withdrawals?.blocked
    )
      return;
    const target = data.members.find(m => m.key === 'fish' && m.id) || data.members.find(m => m.id);
    if (!target || data.members.some(m => m.ready)) return;
    const panel = markReview(el('section', 'home-resume review-onboarding'), 'onboarding');
    const copy = el('div', 'home-resume-copy');
    copy.append(
      el('strong', '', '先为' + target.name + '设置模型'),
      el('small', 'muted', '请使用自己的 OpenAI 兼容服务。远程用 HTTPS，本机回环也可用 HTTP。API 密钥受本机保护。')
    );
    const setup = reviewModelButton(target.id, '模型设置', 'desktop', 'primary');
    setup.dataset.familyFocus = 'review-model-open';
    panel.append(copy, setup);
    house.append(panel);
  }

  function buildHomeHeading(landing, data) {
    const heading = el('div', 'home-heading');
    if (landing) {
      const title = el('h2', 'home-caption', '家里的伙伴和房间');
      title.tabIndex = -1;
      heading.append(title);
      if (isStandalone() && !isFriend() && !reviewArchive())
        heading.append(button('共同空间', () => void friendPage('groups'), 'quiet'));
      return heading;
    }
    heading.append(
      el('span', 'home-caption', 'CONEST · 我们的小家'),
      el(
        'span',
        'pill',
        reviewArchive()
          ? '恢复副本 · 隔离查阅'
          : appState.snapshot.integration?.archive
            ? '原家庭资料副本'
            : data.mode === 'preview'
              ? '本地合成体验'
              : '角色模型模式'
      )
    );
    const toggle = button(
      familyUI.houseCollapsed ? '展开小屋' : '收起小屋',
      () => {
        familyUI.houseCollapsed = !familyUI.houseCollapsed;
        draw();
      },
      'quiet'
    );
    toggle.dataset.familyFocus = 'home-toggle';
    toggle.setAttribute('aria-expanded', String(!familyUI.houseCollapsed));
    heading.append(toggle);
    return heading;
  }

  function buildHomeHeroStage(content, data, restricted) {
    const stage = el('div', 'home-stage');
    const backdrop = homeBackdrop();
    const roomArt = el('img', 'home-room-art');
    roomArt.alt = '';
    roomArt.onload = () => backdrop.remove();
    roomArt.onerror = () => roomArt.remove();
    roomArt.src = './art/home-doorway.webp';
    const copy = el('div', 'home-hero-copy');
    copy.append(
      el('span', 'home-hero-kicker', '共栖 · 家庭客厅'),
      el('h2', '', '回家啦。'),
      el('p', '', '你的位子一直留着。')
    );
    if (
      data.sceneId &&
      !restricted &&
      !data.roomStopped &&
      (!isReview() || data.members.some(m => m.ready && !m.paused))
    ) {
      const speak = button(
        '在客厅说句话',
        () => content.querySelector('.family-composer textarea')?.focus(),
        'primary home-jump'
      );
      speak.dataset.familyFocus = 'home-jump';
      copy.append(speak);
    }
    stage.append(backdrop, roomArt, copy);
    return stage;
  }

  function buildHomeMemberSeat(member, data, restricted, scene) {
    const seat = el('div', 'home-seat');
    const state = homeMemberState(data, member, restricted),
      selected = !!member.id && familyUI.houseRoleId === member.id;
    const personClass = 'family-person home-person ' + member.key;
    const actor = isFriend()
      ? el('div', personClass)
      : button(
          '',
          () =>
            safe(async () => {
              appState.navigationGeneration++;
              familyUI.houseRoleId = member.id;
              if (state.canSpeak) familyUI.target = member.key;
              await draw();
              if (appState.view === 'family' && familyUI.houseRoleId === member.id && state.canSpeak)
                document.querySelector('.family-composer textarea')?.focus();
            }),
          personClass
        );
    actor.dataset.roleId = member.id || '';
    actor.dataset.state = state.key;
    if (!isFriend()) {
      actor.disabled = !member.id;
      actor.dataset.familyFocus = 'home-person-' + member.id;
      actor.setAttribute('aria-pressed', String(selected));
      actor.setAttribute(
        'aria-label',
        state.canSpeak
          ? '请' + member.name + '在客厅先说，' + state.label
          : '查看' + member.name + '的客厅状态，' + state.label
      );
    }
    const position = scene?.residents.find(person => person.roleId === member.id)?.location;
    const status = position
      ? position +
        (restricted
          ? ' · 可查阅'
          : state.canSpeak
            ? isReview()
              ? ' · 可接话'
              : ' · 可试聊'
            : isReview()
              ? ' · ' + state.label
              : '')
      : state.label;
    const label = el('span', 'home-person-label');
    label.append(el('strong', '', member.name), el('small', '', status));
    markReview(actor, 'home-member', member.key);
    const figure = householdPortrait(
      member.key,
      scene?.whale === true && !!data.sceneId && member.key === 'fish' && !!member.id
    );
    if (isDailyConvergence() && member.id) {
      figure.classList.add('daily-card-portrait');
      dailyPortraits.mount(figure, {kind: 'role', roleId: member.id});
    }
    actor.append(figure, label);
    seat.append(actor);
    if (isDailyConvergence() && member.id)
      seat.append(dailyPortraits.trigger(member.id, member.name, 'daily-house-avatar-edit'));
    if (member.id && !isFriend() && (!isStandalone() || member.key !== 'fish')) {
      const privateChat = markReview(
        button(
          isStandalone() ? '私聊' : '单独聊聊',
          () => {
            if (privateChat.isConnected)
              void safe(
                () => openHomePrivate(member.id),
                () => appState.view === 'family'
              );
          },
          'home-private'
        ),
        'home-private',
        member.id
      );
      privateChat.setAttribute('aria-label', '和' + member.name + '单独聊聊');
      privateChat.dataset.familyFocus = 'home-private-' + member.id;
      privateChat.dataset.roleId = member.id;
      seat.append(privateChat);
    }
    return seat;
  }

  function appendHomeResumeCards(house, roster, data, restricted, landing, ctx) {
    const recallRole = data.members.find(member => member.key === 'fish' && member.id);
    if (
      appState.snapshot.integration?.recallLab === true &&
      !isDailyCandidate() &&
      !isFriend() &&
      !restricted &&
      recallRole
    ) {
      const panel = el('section', 'home-resume'),
        copy = el('div', 'home-resume-copy');
      copy.append(
        el('strong', '', '记忆召回演练'),
        el('small', 'muted', '用同一句问题比较两种召回，点开回复核对原话。')
      );
      const open = button(
        '开始召回对照',
        () => {
          if (open.isConnected)
            void safe(
              () => openHomePrivate(recallRole.id),
              () => appState.view === 'family'
            );
        },
        'primary'
      );
      open.dataset.recallLabOpen = '';
      open.dataset.familyFocus = 'recall-lab-open';
      panel.append(copy, open);
      house.insertBefore(panel, roster);
    }
    if (
      !landing &&
      appState.snapshot.integration?.coreTurn &&
      (!restricted || isDailyCandidate()) &&
      recallRole?.id === appState.snapshot.integration.coreTurn.roleId
    ) {
      const panel = el('section', 'home-resume'),
        copy = el('div', 'home-resume-copy');
      copy.append(
        el(
          'strong',
          '',
          isDailyCandidate()
            ? '回到' + recallRole.name + '的原私聊'
            : appState.snapshot.integration.coreShare
              ? '本机共享演练'
              : '核心接口演练'
        ),
        el(
          'small',
          'muted',
          isDailyCandidate()
            ? '只使用独立的本机合成资料。聊天、记忆和稿件都会接在同一段对话。'
            : appState.snapshot.integration.coreShare
              ? '小女儿的合成私聊 · 共享默认关闭'
              : '在原私聊发送后，可查看回合编号和保存结果。'
        )
      );
      const open = button(
        isDailyCandidate() ? '去聊天' : '打开回合演练',
        () => {
          if (open.isConnected)
            void safe(
              () => openHomePrivate(recallRole.id),
              () => appState.view === 'family'
            );
        },
        'primary'
      );
      open.dataset.coreTurnOpen = '';
      open.dataset.familyFocus = 'core-turn-open';
      panel.append(copy, open);
      house.insertBefore(panel, roster);
    }
    if (
      !landing &&
      data.sceneId &&
      (isDailyCandidate() ||
        ((!restricted || appState.snapshot.integration?.archive) && !appState.snapshot.offline?.profile))
    ) {
      const restoreFocus = document.activeElement?.dataset.familyFocus === 'home-story-resume';
      void call('story.homeResume')
        .then(entry => {
          if (!entry || !ctx.current()) return;
          const panel = drawHomeResume(entry);
          house.insertBefore(panel, roster);
          if (restoreFocus && house.isConnected && document.activeElement === document.body)
            panel.querySelector('button').focus({preventScroll: true});
        })
        .catch(() => {});
    }
  }

  function appendHomeRoomPanel(house, data, scene) {
    if (!scene) return;
    const canMove = !!data.sceneId && !reviewArchive();
    const panel = markReview(
      roomPanel(
        data,
        scene,
        canMove
          ? async target => {
              await call('integration.move', target);
              if (appState.view === 'family') await draw();
            }
          : undefined
      ),
      'rooms'
    );
    if (isReview()) {
      markReview(panel.querySelector('summary'), 'rooms-toggle');
      for (const item of panel.querySelectorAll('.integration-room__choice'))
        markReview(item, 'room', item.querySelector('.integration-room__choice-name').textContent);
    }
    if (data.sceneId && !reviewArchive() && data.members.some(m => m.key === 'fish' && m.id)) {
      const options = el('div', 'integration-room__options');
      const appearance = button(
        scene.whale ? '换回原来的立绘' : '试用小鲸鱼立绘',
        () =>
          safe(
            async () => {
              await call('integration.appearance', {whale: !scene.whale, revision: scene.revision});
              if (appState.view === 'family') await draw();
            },
            () => appState.view === 'family'
          ),
        'quiet'
      );
      appearance.dataset.familyFocus = 'integration-appearance';
      options.append(appearance, el('small', 'muted', '客厅角色卡与旧三伙伴共用外观'));
      panel.querySelector('.integration-room__body')?.append(options);
    }
    house.append(panel);
  }

  function drawFamilyHome(content, data, restricted, ctx, scene) {
    const landing = usesHomeLanding();
    const house = markReview(
      el('section', 'home-room' + (!landing && familyUI.houseCollapsed ? ' compact' : '')),
      'home'
    );
    house.setAttribute('aria-label', '共栖小屋');
    house.append(buildHomeHeading(landing, data));
    const away = appState.snapshot.integration?.homeAway;
    if (away)
      house.append(
        renderHomeAway({
          call,
          current: ctx.current,
          status: away,
          onChange: () => safe(() => refresh()),
          roleLabel: data.members.find(member => member.key === 'fish')?.name,
        })
      );
    drawReviewOnboarding(house, data);
    if (!landing && !familyUI.houseCollapsed) house.append(buildHomeHeroStage(content, data, restricted));
    const roster = el('div', 'family-roster home-cast');
    roster.setAttribute('aria-label', '客厅里的伙伴');
    for (const member of data.members) roster.append(buildHomeMemberSeat(member, data, restricted, scene));
    house.append(roster);
    appendHomeResumeCards(house, roster, data, restricted, landing, ctx);
    const actions = el('div', 'home-actions'),
      member = familyUI.houseRoleId ? data.members.find(m => m.id === familyUI.houseRoleId) : null;
    const selectedState = member ? homeMemberState(data, member, restricted) : null;
    const hint = selectedState?.canSpeak
      ? '已选为先说的伙伴，发送时生效。'
      : selectedState?.key === 'unconfigured'
        ? '配置模型后可在这里接话，也可查看个人对话。'
        : '可以查看个人对话，恢复后再点名。';
    actions.append(
      el(
        'p',
        'muted',
        member
          ? member.name + ' · ' + hint
          : isStandalone()
            ? '选择立绘，指定在客厅先接话的伙伴。'
            : '点立绘选客厅里先说的人，点「单独聊聊」进入私聊。'
      )
    );
    if (data.busy && !isStandalone()) {
      const stop = button(
        '暂停这轮接话',
        () =>
          safe(async () => {
            await call('family.stop');
            await refresh();
          }),
        'quiet'
      );
      stop.dataset.familyFocus = 'home-stop';
      actions.append(stop);
    }
    if (!isFriend()) house.append(actions);
    appendHomeRoomPanel(house, data, scene);
    content.append(house);
  }

  function drawWindowTools(content, petStatus = null) {
    if (isReview() && !portablePets()) return;
    const tools = markReview(el('details', 'home-window-tools'), 'pets-tools');
    tools.open = familyUI.windowToolsOpen;
    tools.ontoggle = () => {
      if (tools.isConnected) familyUI.windowToolsOpen = tools.open;
    };
    const summary = el(
      'summary',
      '',
      usesHomeLanding() ? '桌宠与工具' : portablePets() ? '桌面伙伴与窗口' : '桌宠与窗口'
    );
    summary.dataset.familyFocus = 'window-tools';
    tools.append(summary);
    const actions = el('div', 'home-actions');
    if (isFriend()) {
      const visible = !!petStatus?.visible;
      const action = visible ? 'pets.close' : 'pets.open';
      const toggle = markReview(
        button(
          visible ? '收起桌面伙伴' : '打开桌面伙伴',
          () =>
            safe(async () => {
              toggle.disabled = true;
              try {
                await call(action);
                if (appState.view === 'family') await draw();
              } finally {
                toggle.disabled = false;
              }
            }),
          'quiet'
        ),
        visible ? 'pets-close' : 'pets-open-in-tools'
      );
      if (!visible) markReview(toggle, 'pets-open');
      toggle.dataset.familyFocus = 'friends-pets-toggle';
      actions.append(toggle);
      tools.append(actions);
      content.append(tools);
      return;
    }
    const choices = portablePets()
      ? [
          ['pets.open', '打开桌面伙伴', 'pets-open-in-tools'],
          ['pets.hideMain', '隐藏小屋，保留桌面伙伴', 'pets-hide-main'],
          ['pets.restore', '找回桌面伙伴', 'pets-restore'],
          ['pets.close', '收起桌面伙伴', 'pets-close'],
        ]
      : [
          ['pets.open', '打开桌面伙伴'],
          ['pets.hideMain', '隐藏小屋，保留桌宠'],
          ['pets.restore', '找回桌面伙伴'],
          ['pets.close', '收起桌宠'],
        ];
    for (const [action, label, part] of choices) {
      const item = button(label, () => safe(() => call(action)), 'quiet');
      if (part) markReview(item, part);
      item.dataset.familyFocus = action;
      actions.append(item);
    }
    if (usesHomeLanding()) {
      const stop = $('#global-stop');
      if (!stop.hidden) {
        const pause = button(stop.textContent, () => stop.click(), 'quiet');
        pause.disabled = stop.disabled;
        pause.dataset.familyFocus = 'home-tools-stop';
        actions.append(pause);
      }
      const mode = el('p', 'home-tool-mode', $('#model-status').textContent);
      if (isFriend()) markReview(mode, 'model-status');
      tools.append(mode);
    }
    actions.append(
      el(
        'small',
        'muted',
        portablePets()
          ? '在桌面窗口选中伙伴，再点「单独聊聊」回原私聊；也可从托盘显示小屋。'
          : '小鲸鱼可拖拽，轻点会回应，双击回原私聊。关闭小屋窗口会全部退出。'
      )
    );
    tools.append(actions);
    content.append(tools);
  }

  function familyViewArgs() {
    const mode = isReview() ? 'model' : familyUI.mode;
    return mode ? {mode, before: familyUI.pages[mode] ?? null} : {};
  }

  function renderFamilyDuplicatePicker(content, data, duplicates, landing) {
    const card = el('section', 'card');
    card.append(el('h3', '', '先认一下同名的伙伴'));
    for (const m of duplicates) {
      const picker = selector(
        card,
        m.name,
        [
          {value: '', label: '选择已有角色'},
          ...m.candidates.map(c => ({value: c.id, label: c.name + ' · ' + c.id.slice(0, 8)})),
        ],
        familyUI.choices[m.key] || ''
      );
      picker.onchange = () => (familyUI.choices[m.key] = picker.value);
    }
    card.append(
      button(
        '布置家庭客厅',
        () =>
          safe(async () => {
            await call('family.setup', {choices: familyUI.choices, mode: data.mode});
            await refresh();
          }),
        'primary'
      )
    );
    content.append(card);
    if (!landing) drawWindowTools(content);
  }

  function appendFamilyToolbar(conversation, data, restricted, demo) {
    const controls = el('div', 'family-toolbar');
    controls.append(el('h2', '', '客厅对话'));
    if (isFriend())
      controls.append(button('共同空间', () => safe(() => friendPage('groups')), 'quiet friend-group-link'));
    if (!isReview()) {
      const modes = el('div', 'actions');
      for (const [id, name] of [
        ['preview', '本地试聊'],
        ['model', '角色模型'],
      ]) {
        const b = button(
          name,
          () =>
            safe(async () => {
              if (familyUI.switching) return;
              familyUI.switching = true;
              try {
                await call('family.mode', {mode: id});
                familyUI.mode = id;
                familyUI.pages[id] = null;
                familyUI.target = '';
                familyUI.houseRoleId = null;
              } finally {
                familyUI.switching = false;
              }
              await refresh();
            }),
          'quiet'
        );
        b.disabled = restricted || data.mode === id || (!!appState.snapshot.integration && id === 'model');
        modes.append(b);
      }
      controls.append(modes);
    }
    controls.append(
      el(
        'p',
        'muted',
        reviewArchive()
          ? '查阅这份副本中保存的客厅发言。'
          : isFriend()
            ? '本机示例无需账号。设为自设模型的伙伴接话时，只向各自配置的模型服务发送本轮内容和获准资料。'
            : demo
              ? '免配置体验使用本机合成回应，模型用量为零。两种模式分别保留聊天。'
              : '每位伙伴用自己的模型。只使用本客厅获准的发言和资料，按实际请求计量。'
      )
    );
    conversation.append(controls);
    if ((!isReview() || !restricted) && !demo && data.rootCap < (familyUI.limits[data.mode] ?? data.limit)) {
      const cap = el('p', 'wide-note', '你已保存的运行预算允许同一话头最多 ' + data.rootCap + ' 次模型请求。');
      cap.append(
        button(
          '查看运行预算',
          () => {
            appState.view = 'runtime';
            draw();
          },
          'quiet'
        )
      );
      conversation.append(cap);
    }
    if (!isFriend() && (!isReview() || !restricted) && !demo && data.members.some(m => !m.ready)) {
      const card = el('section', 'wide-note review-family-model-options');
      card.append(el('p', '', '还没配置模型的伙伴可以留在房间里，配置好后才能用模型回应。'));
      for (const m of data.members.filter(m => !m.ready && m.id)) {
        const label = '配置' + m.name + '的模型';
        card.append(
          isReview()
            ? reviewModelButton(m.id, label)
            : button(
                label,
                () => {
                  choose(m.id);
                  appState.view = 'settings';
                  draw();
                },
                'quiet'
              )
        );
      }
      conversation.append(card);
    }
  }

  function appendFamilyLogAndStatus(conversation, data) {
    const log = el('section', 'family-log');
    log.setAttribute('aria-label', '客厅聊天记录');
    if (!data.posts.length)
      log.append(el('div', 'family-empty', '客厅里还没有人开口。你可以说：“外面下雨了，周末还要不要去散步？”'));
    for (const post of data.posts) {
      const member = data.members.find(m => 'role:' + m.id === post.actor),
        row = el('article', 'family-line ' + (post.kind === 'human' ? 'owner' : member?.key || ''));
      const who = el('div', 'family-speaker');
      if (isDailyConvergence() && member?.id) who.append(dailyPortraits.face(member.id, member.name));
      who.append(el('strong', '', post.kind === 'human' ? '你' : post.actorLabel));
      if (post.replyTo && post.replyTo !== '你') who.append(el('small', 'muted', '接 ' + post.replyTo + ' 的话'));
      row.append(who, el('p', 'family-bubble', post.body));
      log.append(row);
    }
    conversation.append(log);
    log.scrollTop = log.scrollHeight;
    if (data.nextBefore)
      conversation.append(
        button(
          '更早的发言',
          () => {
            familyUI.mode = data.mode;
            familyUI.pages[data.mode] = data.nextBefore;
            draw();
          },
          'quiet'
        )
      );
    if (familyUI.pages[data.mode])
      conversation.append(
        button(
          '回到最新',
          () => {
            familyUI.pages[data.mode] = null;
            draw();
          },
          'quiet'
        )
      );
    const live = el('div', 'family-status');
    live.setAttribute('role', 'status');
    live.append(
      el('span', '', data.busy ? (data.speaker || '伙伴') + '正在接话…' : data.outcome || '大家都在，等你开口。')
    );
    if (data.busy)
      live.append(
        button(
          '先停一下',
          () =>
            safe(async () => {
              await call('family.stop');
              await refresh();
            }),
          'quiet'
        )
      );
    conversation.append(live);
  }

  function appendFamilyComposer(conversation, data, demo) {
    const reviewCanSpeak = !isReview() || (data.mode === 'model' && data.members.some(m => m.ready && !m.paused));
    const composer = el('section', 'family-composer'),
      input = markReview(el('textarea'), 'family-input');
    input.setAttribute('aria-label', '对客厅说点什么');
    input.dataset.mode = data.mode;
    input.placeholder = '说件今天的事，或者直接 @龙娘。';
    input.maxLength = 4000;
    input.value = familyUI.drafts[data.mode] || '';
    input.oninput = () => {
      familyUI.drafts[data.mode] = input.value;
    };
    composer.append(input);
    const bottom = el('div', 'family-options');
    const pick = selector(
      bottom,
      '谁先说',
      [
        {value: '', label: '让伙伴自己接话'},
        ...data.members.map(m => ({
          value: m.key,
          label: m.name + (m.paused ? '（已暂停）' : !demo && !m.ready ? '（待配置）' : ''),
        })),
      ],
      familyUI.target
    );
    for (const option of pick.options) {
      const member = data.members.find(m => m.key === option.value);
      if (member) option.disabled = member.paused || (!demo && !member.ready);
    }
    pick.dataset.familyFocus = 'home-next-speaker';
    pick.onchange = () => {
      familyUI.target = pick.value;
      familyUI.houseRoleId = data.members.find(m => m.key === pick.value)?.id || null;
      void draw();
    };
    const limit = selector(
      bottom,
      '本轮最多',
      [
        {value: '1', label: '1 句'},
        {value: '2', label: '2 句'},
        {value: '3', label: '3 句'},
      ],
      String(familyUI.limits[data.mode] ?? data.limit)
    );
    limit.onchange = () => (familyUI.limits[data.mode] = Number(limit.value));
    const send = async () => {
      const value = input.value.trim();
      if (
        !value ||
        !reviewCanSpeak ||
        familyUI.sending ||
        familyUI.switching ||
        appState.view !== 'family' ||
        (!isReview() && familyUI.mode && familyUI.mode !== data.mode)
      )
        return;
      familyUI.sending = true;
      familyUI.pages[data.mode] = null;
      submit.disabled = true;
      try {
        await call('family.send', {
          content: value,
          mode: data.mode,
          targetKey: pick.value || null,
          limit: Number(limit.value),
          requestId: crypto.randomUUID(),
          expectedModels: demo ? null : Object.fromEntries(data.members.map(m => [m.id, m.configId])),
        });
        if ((familyUI.drafts[data.mode] || '').trim() === value) familyUI.drafts[data.mode] = '';
      } catch (e) {
        notify(e.message, true);
      } finally {
        familyUI.sending = false;
        if (appState.view === 'family') await refresh();
      }
    };
    const submit = markReview(button(data.busy ? '插一句，换我说' : '发送到客厅', send, 'primary'), 'family-send');
    submit.disabled = familyUI.sending || !reviewCanSpeak;
    input.onkeydown = e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
        e.preventDefault();
        void send();
      }
    };
    bottom.append(submit);
    composer.append(bottom);
    conversation.append(composer);
  }

  async function drawFamily(content, ctx) {
    let data = await call('family.view', familyViewArgs());
    if (!ctx.current()) return;
    const restricted =
      reviewArchive() ||
      data.isolated ||
      appState.snapshot.integrity?.externalBlocked ||
      appState.snapshot.withdrawals?.blocked ||
      appState.snapshot.runtime?.paused;
    const duplicates = data.members.filter(m => m.candidates.length > 1);
    if (!data.sceneId && !restricted && !duplicates.length) {
      data = await call('family.setup', {mode: data.mode});
      if (!ctx.current()) return;
    }
    const demo = !isReview() && data.mode === 'preview';
    const [scene, petStatus] = await Promise.all([
      call('integration.view').catch(() => null),
      isFriend() ? call('pets.status').catch(() => null) : null,
    ]);
    if (!ctx.current()) return;
    const landing = usesHomeLanding();
    if (landing) drawHomeLanding(content, data, ctx, scene);
    if (isCoreEdition() && !appState.snapshot.integration?.archive) {
      const resident = data.members.find(item => item.key === 'fish' && item.id) || data.members.find(item => item.id);
      if (resident)
        content.coreEditionRefresh = coreEdition.mountNow(content, {
          roleId: resident.id,
          roleName: resident.name,
          context: ctx,
        });
    }
    if (landing) drawWindowTools(content, petStatus);
    const housePanels = isDailyConvergence() ? el('div', 'daily-house-panels') : content;
    if (housePanels !== content) content.append(housePanels);
    drawFamilyHome(housePanels, data, restricted, ctx, scene);
    for (const m of data.members)
      if (m.otherCandidates?.length)
        content.append(
          el(
            'p',
            'wide-note',
            '当前客厅使用 ' +
              m.name +
              '（' +
              m.id.slice(0, 8) +
              '）。另有同名或别名候选：' +
              m.otherCandidates.map(r => r.name + '（' + r.id.slice(0, 8) + '）').join('、') +
              '。现有绑定和各自记忆均已保留；如需换人，请先核对归属，不会自动合并。'
          )
        );
    if (!data.sceneId && duplicates.length && !restricted) {
      renderFamilyDuplicatePicker(content, data, duplicates, landing);
      return;
    }
    const conversation = el('section', 'home-conversation');
    conversation.setAttribute('aria-label', '客厅对话');
    housePanels.append(conversation);
    appendFamilyToolbar(conversation, data, restricted, demo);
    appendFamilyLogAndStatus(conversation, data);
    if (restricted || data.roomStopped || !data.sceneId) {
      conversation.append(
        el(
          'p',
          'wide-note',
          data.roomStopped
            ? '客厅已关闭或暂停，可在共同空间或运行与预算中恢复。'
            : '当前资料或运行状态限制了发言，可以查看已保存的记录。'
        )
      );
      if (data.sceneId) await drawFamilyNotes(content, ctx, restricted);
      if (ctx.current() && !landing) drawWindowTools(content);
      return;
    }
    appendFamilyComposer(conversation, data, demo);
    await drawFamilyNotes(content, ctx, restricted);
    if (ctx.current() && !landing) drawWindowTools(content);
  }

  return {drawFamily, familyUI, openCorePrivateRecord, openHomePrivate};
}
