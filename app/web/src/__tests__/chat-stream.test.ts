import {afterEach, describe, expect, it, vi} from 'vitest';
import {createPinia, setActivePinia} from 'pinia';
import type {StudioTurnStreamEvent} from '../../../desktop/ipc/studio-api';
import {confirmNumberedReply} from '@/stores/numberedTurn';
import {useChatStore} from '@/stores/chat';
import {useMemoryStore} from '@/stores/memory';
import {useStudioStore} from '@/stores/studio';
import type {ChatMessage} from '@/types/models';

const ok = (value: unknown) => ({ok: true, value});
const availableTurn = (turnId: string) =>
  ok({turnId, state: 'completed', reply: {status: 'available'}, draft: {status: 'none'}});
function defaultChatResponse(action: string) {
  if (action === 'private.draft.get') return ok({text: '', revision: null, editable: true});
  if (action === 'private.draft.put') return ok({revision: 'rev-1'});
  return ok({});
}
const scope = {roleId: 'role-1', room: 'desktop', conversationId: 'conv-1'};
const original: ChatMessage = {
  id: 'msg-1',
  role_id: 'role-1',
  room: 'desktop',
  speaker: 'user',
  content: '保留这条原话',
  created: 1,
  recallState: 'available',
};
const history = {
  messages: [original],
  rooms: [],
  memories: [],
  conversation: {
    id: 'conv-1',
    role_id: 'role-1',
    room: 'desktop',
    channel: 'desktop',
    state: 'active',
    kind: 'private',
    verifiedAudience: true,
  },
};

function setup(invoke: ReturnType<typeof vi.fn>) {
  setActivePinia(createPinia());
  (window as {studio?: unknown}).studio = {invoke};
  const studio = useStudioStore();
  studio.snapshot = {
    ...studio.snapshot,
    roles: [
      {id: 'role-1', name: '小鲸鱼', persona: ''},
      {id: 'role-2', name: '阿龙', persona: ''},
    ],
  };
  studio.selectRole(scope.roleId, scope.room);
  return {studio, chat: useChatStore()};
}

describe('chat streaming & memory candidates store', () => {
  afterEach(() => {
    delete (window as {studio?: unknown}).studio;
    window.localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('checks a completed receipt immediately before considering the pending-turn poll interval', async () => {
    const reply = {status: 'available' as const, messageId: 'reply-1', text: '我在。'};
    const invoke = vi.fn(async (action: string) =>
      action === 'turn.read' ? ok({turnId: 'turn-1', state: 'completed', reply, draft: {status: 'none'}}) : ok({})
    );
    (window as {studio?: unknown}).studio = {invoke};
    await confirmNumberedReply(scope, {turnId: 'turn-1', state: 'completed', submissionId: 'submit-1'});

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('turn.read', {...scope, turnId: 'turn-1'});
  });

  it('keeps polling every 240 milliseconds when the first status still reports an active turn', async () => {
    vi.useFakeTimers();
    const statuses = [
      {turnId: 'turn-1', submissionId: 'submit-1', state: 'running'},
      {turnId: 'turn-1', submissionId: 'submit-1', state: 'completed'},
    ];
    const reply = {status: 'available' as const, messageId: 'reply-1', text: '我在。'};
    const invoke = vi.fn(async (action: string) =>
      action === 'turn.status'
        ? ok(statuses.shift())
        : ok({turnId: 'turn-1', state: 'completed', reply, draft: {status: 'none'}})
    );
    (window as {studio?: unknown}).studio = {invoke};
    const completion = confirmNumberedReply(scope, {
      turnId: 'turn-1',
      state: 'queued',
      submissionId: 'submit-1',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith('turn.status', {...scope, turnId: 'turn-1'});
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(239);
    expect(invoke.mock.calls.filter(([action]) => action === 'turn.status')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await completion;
    expect(invoke.mock.calls.filter(([action]) => action === 'turn.status')).toHaveLength(2);
    expect(invoke).toHaveBeenCalledWith('turn.read', {...scope, turnId: 'turn-1'});
  });

  it('tracks turn:start -> turn:delta -> turn:done for matching scope and clears on turn:error', async () => {
    setActivePinia(createPinia());
    let listener: ((ev: StudioTurnStreamEvent) => void) | null = null;
    const invoke = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        messages: [],
        rooms: [],
        memories: [],
        conversation: null,
      },
    });
    (window as {studio?: unknown}).studio = {
      invoke,
      onChange: () => () => {},
      onNavigate: () => () => {},
      onDraftClose: () => () => {},
      onTurnEvent: (cb: (ev: StudioTurnStreamEvent) => void) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
    };

    const studio = useStudioStore();
    studio.snapshot.roles = [{id: 'role-1', name: '小鲸鱼', persona: ''}];
    studio.selectRole('role-1', 'desktop');

    const chat = useChatStore();
    chat.bindTurnEvents();
    expect(listener).not.toBeNull();

    listener!({type: 'turn:start', turnId: 't-1', roleId: 'role-1', room: 'desktop'});
    expect(chat.streamingText).toBe('');
    expect(chat.isBusy).toBe(true);

    listener!({type: 'turn:delta', turnId: 't-1', text: '晚安，'});
    listener!({type: 'turn:delta', turnId: 't-1', text: '早点休息。'});
    expect(chat.streamingText).toBe('晚安，早点休息。');

    // Different room does not display role-1/desktop stream
    studio.selectRole('role-1', 'local:other');
    expect(chat.streamingText).toBeNull();
    studio.selectRole('role-1', 'desktop');
    expect(chat.streamingText).toBe('晚安，早点休息。');

    // turn:done clears streaming preview and reloads committed DB history
    listener!({
      type: 'turn:done',
      turnId: 't-1',
      message: {id: 'msg-1', roleId: 'role-1', room: 'desktop', content: '晚安，早点休息。'},
    });
    expect(chat.streamingText).toBeNull();
    expect(invoke).toHaveBeenCalledWith('history', {roleId: 'role-1', room: 'desktop'});

    // turn:error immediately drops any partial stream so unverified text never lingers
    listener!({type: 'turn:start', turnId: 't-2', roleId: 'role-1', room: 'desktop'});
    listener!({type: 'turn:delta', turnId: 't-2', text: '说到一半'});
    expect(chat.streamingText).toBe('说到一半');
    listener!({type: 'turn:error', turnId: 't-2', code: 'CONTEXT_INVALIDATED', error: '来源已撤回'});
    expect(chat.streamingText).toBeNull();

    chat.disposeTurnEvents();
    expect(listener).toBeNull();
  });

  it('retains the original message id and rejects a withdrawn or off-scope bookmark', async () => {
    const invoke = vi.fn().mockResolvedValue(ok(history));
    const {studio} = setup(invoke);
    const memory = useMemoryStore();

    await expect(memory.saveFromMessage(original)).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('memory.save', {
      roleId: scope.roleId,
      room: scope.room,
      sourceId: original.id,
      content: original.content,
      kind: 'observation',
    });
    invoke.mockClear();
    await expect(memory.saveFromMessage({...original, recallState: 'unavailable'})).resolves.toBe(false);
    studio.selectRole('role-2', 'desktop');
    await expect(memory.saveFromMessage(original)).resolves.toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps an inspected source through same-conversation snapshots and clears it on a scope change', async () => {
    const source = {id: 'source-1', body: original.content, kind: 'message', status: 'active', version: 1};
    let finishInspection!: (response: ReturnType<typeof ok>) => void;
    const inspection = new Promise<ReturnType<typeof ok>>(resolve => {
      finishInspection = resolve;
    });
    const invoke = vi.fn((action: string) => {
      if (action === 'memory.source') return inspection;
      return Promise.resolve(ok({roles: [{id: scope.roleId, name: '小鲸鱼', persona: '新快照'}]}));
    });
    const {studio} = setup(invoke);
    const memory = useMemoryStore();

    const pending = memory.inspectSource(source.id, scope.room);
    await studio.refresh(true);
    expect(memory.inspecting).toBe(true);
    finishInspection(ok(source));
    await pending;
    await studio.refresh(true);
    expect(memory.inspectedSource).toEqual(source);

    studio.selectRole(scope.roleId, 'local:other');
    expect(memory.inspectedSource).toBeNull();
  });

  it('keeps a new conversation source open when a previous withdrawal finishes', async () => {
    const first = {id: 'source-1', body: '第一段对话的原话', kind: 'message', status: 'active', version: 1};
    const second = {...first, id: 'source-2', body: '第二段对话的原话'};
    let finishWithdrawal!: (response: ReturnType<typeof ok>) => void;
    const withdrawal = new Promise<ReturnType<typeof ok>>(resolve => {
      finishWithdrawal = resolve;
    });
    const invoke = vi.fn(async (action: string, args: {id?: string}) => {
      if (action === 'memory.source') return ok(args.id === first.id ? first : second);
      if (action === 'memory.source.retract') return withdrawal;
      if (action === 'snapshot') return ok({roles: [{id: scope.roleId, name: '小鲸鱼', persona: ''}]});
      return ok(history);
    });
    const {studio} = setup(invoke);
    const memory = useMemoryStore();
    await memory.inspectSource(first.id);
    const pending = memory.retractInspectedSource();
    expect(invoke).toHaveBeenCalledWith('memory.source.retract', {
      roleId: scope.roleId,
      room: scope.room,
      id: first.id,
    });

    studio.selectRole(scope.roleId, 'local:other');
    await memory.inspectSource(second.id);
    finishWithdrawal(ok(true));
    await pending;
    expect(memory.inspectedSource).toEqual(second);
    expect(invoke).not.toHaveBeenCalledWith('history', {roleId: scope.roleId, room: 'local:other'});
  });

  it('withdraws the inspected source in its own room while keeping the current private topic', async () => {
    const source = {id: 'source-main-chat', body: original.content, kind: 'message', status: 'active', version: 1};
    const invoke = vi.fn(async (action: string) => {
      if (action === 'memory.source') return ok(source);
      if (action === 'memory.source.retract') return ok(true);
      return ok({roles: [{id: scope.roleId, name: '小鲸鱼', persona: ''}]});
    });
    const {studio} = setup(invoke);
    const memory = useMemoryStore();
    studio.selectRole(scope.roleId, 'local:walk');

    await memory.inspectSource(source.id, scope.room);
    expect(memory.inspectedSource).toEqual(source);
    expect(await memory.retractInspectedSource()).toEqual({roleId: scope.roleId, room: scope.room});
    expect(invoke).toHaveBeenCalledWith('memory.source.retract', {
      roleId: scope.roleId,
      room: scope.room,
      id: source.id,
    });
    expect(memory.inspectedSource).toBeNull();
    expect(studio.selectedRoom).toBe('local:walk');
  });

  it('reviews the pending proposal using the version and hash returned by the desktop host', async () => {
    const proposal = {
      id: 'proposal-1',
      roleId: scope.roleId,
      content: original.content,
      status: 'pending',
      usable: true,
      version: 1,
      reviewHash: 'checked-hash',
    };
    let reviewed = false;
    const invoke = vi.fn(async (action: string) => {
      if (action === 'history') return ok(history);
      if (action === 'memory.candidates') {
        return ok([
          reviewed ? {...proposal, status: 'accepted', version: 2} : proposal,
          {...proposal, id: 'settled', status: 'rejected'},
        ]);
      }
      if (action === 'memory.candidate.review') reviewed = true;
      return ok({});
    });
    const {chat} = setup(invoke);
    await chat.loadHistory();
    expect(chat.candidates).toEqual([proposal]);

    await chat.reviewCandidate(proposal.id, 'accepted');
    expect(invoke).toHaveBeenCalledWith('memory.candidate.review', {
      roleId: scope.roleId,
      room: scope.room,
      id: proposal.id,
      expectedVersion: proposal.version,
      reviewHash: proposal.reviewHash,
      decision: 'accepted',
    });
    expect(chat.candidates).toEqual([]);
  });

  it('blocks adoption when the host can no longer verify the proposal', async () => {
    const proposal = {
      id: 'proposal-1',
      roleId: scope.roleId,
      content: original.content,
      status: 'pending',
      usable: false,
      version: 1,
      reviewHash: 'previous-hash',
    };
    const invoke = vi.fn(async (action: string) => {
      if (action === 'history') return ok(history);
      if (action === 'memory.candidates') return ok([proposal]);
      return ok({});
    });
    const {chat} = setup(invoke);
    await chat.loadHistory();
    expect(chat.candidates).toEqual([proposal]);
    await chat.reviewCandidate(proposal.id, 'accepted');
    expect(invoke).not.toHaveBeenCalledWith('memory.candidate.review', expect.anything());
    await chat.reviewCandidate(proposal.id, 'rejected');
    expect(invoke).toHaveBeenCalledWith(
      'memory.candidate.review',
      expect.objectContaining({
        id: proposal.id,
        reviewHash: proposal.reviewHash,
        decision: 'rejected',
      })
    );
  });

  it('keeps drafts and late candidate results scoped to the selected conversation', async () => {
    let finishFirstCandidates!: (value: unknown) => void;
    const firstCandidates = new Promise(resolve => {
      finishFirstCandidates = resolve;
    });
    const invoke = vi.fn((action: string, args: {roleId: string; room: string}) => {
      if (action === 'history') {
        return Promise.resolve(ok(args.roleId === scope.roleId ? history : {...history, messages: []}));
      }
      return args.roleId === scope.roleId
        ? firstCandidates
        : Promise.resolve(ok([{id: 'other', roleId: 'role-2', status: 'pending'}]));
    });
    const {studio, chat} = setup(invoke);
    const firstLoad = chat.loadHistory();
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('memory.candidates', {
        roleId: scope.roleId,
        room: scope.room,
      })
    );
    chat.draft = '给小鲸鱼的草稿';
    studio.selectRole('role-2', 'desktop');
    expect(chat.draft).toBe('');
    expect(chat.messages).toEqual([]);
    chat.draft = '给阿龙的草稿';
    await chat.loadHistory();
    finishFirstCandidates(ok([{id: 'old', roleId: scope.roleId, status: 'pending'}]));
    await firstLoad;
    expect(chat.candidates.map(item => item.id)).toEqual(['other']);
    studio.selectRole(scope.roleId, 'local:other');
    expect(chat.draft).toBe('');
    studio.selectRole(scope.roleId, scope.room);
    expect(chat.draft).toBe('给小鲸鱼的草稿');
  });

  it.each([
    {name: 'original trial', integration: {review: true, originalTrial: scope}},
    {name: 'standalone', integration: {review: true, standalone: true}},
  ])('retries a lost $name acceptance with the same submission id', async ({integration}) => {
    let submissionId: string | undefined;
    let tries = 0;
    const invoke = vi.fn(async (action: string, args: {submissionId?: string}) => {
      if (action === 'history') return ok(history);
      if (action === 'snapshot') return ok(studio.snapshot);
      if (action === 'private.draft.get') return ok({text: '', revision: null, editable: true});
      if (action === 'private.draft.put') return ok({revision: 'rev-1'});
      if (action === 'turn.submit') {
        if (++tries === 1) {
          submissionId = args.submissionId;
          throw new Error('回执丢失');
        }
        expect(args.submissionId).toBe(submissionId);
        return ok({turnId: 't-1', submissionId, state: 'completed', reused: true});
      }
      if (action === 'turn.status') return ok(null);
      if (action === 'turn.read') return availableTurn('t-1');
      return ok({});
    });
    const {studio, chat} = setup(invoke);
    studio.snapshot.integration = integration;
    await chat.loadHistory();
    chat.draft = '继续私聊';

    await expect(chat.sendMessage()).resolves.toBe(false);
    expect(chat.draft).toBe('继续私聊');
    expect(chat.turnNotice).toContain('受理结果待核对，草稿已保留');
    expect(invoke).toHaveBeenCalledWith('turn.status', {...scope, submissionId});
    await expect(chat.sendMessage()).resolves.toBe(true);
    expect(chat.draft).toBe('');
    expect(chat.turnNotice).toBe('');
    expect(submissionId).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith('turn.read', {...scope, turnId: 't-1'});
    expect(invoke).not.toHaveBeenCalledWith('chat.send', expect.anything());
    expect(invoke).toHaveBeenCalledWith('private.draft.put', {...scope, text: '继续私聊'});
  });

  it('preserves the draft when the host rejects a submission id bound to different text', async () => {
    const receipts: string[] = [];
    const invoke = vi.fn(async (action: string, args: {submissionId?: string}) => {
      if (action === 'history') return ok(history);
      if (action === 'snapshot') return ok(studio.snapshot);
      if (action === 'turn.submit') {
        receipts.push(args.submissionId!);
        if (receipts.length === 1) {
          return {ok: false, code: 'SUBMISSION_CONFLICT', error: '该提交编号已绑定另一段正文。'};
        }
        return ok({turnId: 'new-turn', state: 'completed', submissionId: args.submissionId});
      }
      if (action === 'turn.status') {
        return ok({turnId: 'old-turn', state: 'completed', submissionId: args.submissionId});
      }
      if (action === 'turn.read') return availableTurn('new-turn');
      return defaultChatResponse(action);
    });
    const {studio, chat} = setup(invoke);
    studio.snapshot.integration = {review: true, standalone: true};
    await chat.loadHistory();
    chat.draft = '这是本次输入的正文';

    await expect(chat.sendMessage()).resolves.toBe(false);
    expect(chat.draft).toBe('这是本次输入的正文');
    expect(chat.turnNotice).toBe('本次消息未受理，草稿已保留。该提交编号已绑定另一段正文。');
    expect(invoke).not.toHaveBeenCalledWith('turn.status', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('turn.read', expect.anything());
    expect(receipts).toHaveLength(1);

    await expect(chat.sendMessage()).resolves.toBe(true);
    expect(chat.draft).toBe('');
    expect(receipts[1]).not.toBe(receipts[0]);
    expect(invoke).toHaveBeenCalledWith('turn.read', {...scope, turnId: 'new-turn'});
  });

  it.each(['lost', 'incomplete'])('recovers an accepted turn by its id when the receipt is %s', async interruption => {
    let submissionId: string | undefined;
    const invoke = vi.fn(async (action: string, args: {submissionId?: string}) => {
      if (action === 'history') return ok(history);
      if (action === 'snapshot') return ok(studio.snapshot);
      if (action === 'turn.submit') {
        submissionId = args.submissionId;
        if (interruption === 'lost') throw new Error('桌面桥接回执中断');
        return ok({state: 'completed'});
      }
      if (action === 'turn.status') {
        expect(args.submissionId).toBe(submissionId);
        return ok({turnId: 'accepted-turn', state: 'completed', submissionId});
      }
      if (action === 'turn.read') return availableTurn('accepted-turn');
      return defaultChatResponse(action);
    });
    const {studio, chat} = setup(invoke);
    studio.snapshot.integration = {review: true, standalone: true};
    await chat.loadHistory();
    chat.draft = '已经受理的私聊';

    await expect(chat.sendMessage()).resolves.toBe(true);
    expect(chat.draft).toBe('');
    expect(invoke.mock.calls.filter(([action]) => action === 'turn.submit')).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith('turn.read', {...scope, turnId: 'accepted-turn'});
  });

  it.each(['text', 'image', 'candidate'] as const)(
    'checks a saved %s message by its original receipt after reopening the renderer',
    async mode => {
      let submissionId: string | undefined;
      let reopened = false;
      const text = '只在聊天历史里的回执测试';
      const invoke = vi.fn(async (action: string, args: {submissionId?: string}) => {
        if (action === 'history') {
          return ok(
            reopened ? {...history, messages: [original, {...original, id: 'accepted-input', content: text}]} : history
          );
        }
        if (action === 'snapshot') return ok(useStudioStore().snapshot);
        if (action === 'image.choose') return ok([{id: 'image-1', name: '合成图片.png'}]);
        if (action === 'turn.submit' || action === 'chat.send') {
          submissionId = args.submissionId;
          throw new Error('正文已保存但提交回执丢失');
        }
        if (action === 'turn.status') {
          if (!reopened) throw new Error('窗口关闭前无法核对');
          return ok({turnId: 'accepted-turn', submissionId, state: 'unknown'});
        }
        return defaultChatResponse(action);
      });
      const first = setup(invoke);
      first.studio.snapshot.integration = {review: true, standalone: true};
      await first.chat.loadHistory();
      first.chat.draft = text;
      if (mode === 'image') await first.chat.chooseAttachment();
      if (mode === 'candidate') first.chat.requestMemoryCandidate = true;
      await expect(first.chat.sendMessage()).resolves.toBe(false);
      expect(submissionId).toBeTruthy();
      expect(Object.values(window.localStorage).some(value => String(value).includes(text))).toBe(false);

      reopened = true;
      const second = setup(invoke);
      second.studio.snapshot.integration = {review: true, standalone: true};
      await second.chat.loadHistory();
      expect(second.chat.turnNotice).toContain('已核对');
      expect(second.chat.turnNotice).toContain('回复结果待核对');
      expect(second.chat.draft).toBe('');
      expect(second.chat.messages.filter(message => message.content === text)).toHaveLength(1);
      expect(invoke).toHaveBeenCalledWith('turn.status', {...scope, submissionId});
      expect(invoke.mock.calls.filter(([action]) => action === 'turn.submit')).toHaveLength(1);
    }
  );

  it('keeps the previous number for a manual send when reopening finds no committed receipt', async () => {
    let submissionId: string | undefined;
    let tries = 0;
    const invoke = vi.fn(async (action: string, args: {submissionId?: string}) => {
      if (action === 'history') return ok(history);
      if (action === 'snapshot') return ok(useStudioStore().snapshot);
      if (action === 'turn.submit') {
        if (++tries === 1) {
          submissionId = args.submissionId;
          throw new Error('关闭窗口前未确认受理');
        }
        expect(args.submissionId).toBe(submissionId);
        return ok({turnId: 'accepted-turn', submissionId, state: 'completed'});
      }
      if (action === 'turn.status') return ok(null);
      if (action === 'turn.read') return availableTurn('accepted-turn');
      return defaultChatResponse(action);
    });
    const first = setup(invoke);
    first.studio.snapshot.integration = {review: true, standalone: true};
    await first.chat.loadHistory();
    first.chat.draft = '需要手动继续的合成消息';
    await expect(first.chat.sendMessage()).resolves.toBe(false);

    const second = setup(invoke);
    second.studio.snapshot.integration = {review: true, standalone: true};
    await second.chat.loadHistory();
    expect(second.chat.turnNotice).toContain('暂未查到上一条消息的保存回执');
    expect(tries).toBe(1);
    second.chat.draft = '需要手动继续的合成消息';
    await expect(second.chat.sendMessage()).resolves.toBe(true);
    expect(tries).toBe(2);
  });

  it.each(['reselect', 'discard'] as const)(
    'restores the newest standalone draft and lets the user %s the expired image after reopening',
    async attachmentChoice => {
      const integration = {review: true, standalone: true};
      const originalText = '合成原稿随图片发送';
      const latestText = '退出前改过的草稿';
      let savedText = '';
      let selectedImages = 0;
      let reopened = false;
      const attempts: {submissionId?: string; text?: string; attachments?: string[]}[] = [];
      const invoke = vi.fn(async (action: string, args: (typeof attempts)[number]) => {
        if (action === 'history') return ok(history);
        if (action === 'snapshot') return ok(useStudioStore().snapshot);
        if (action === 'private.draft.get') return ok({text: savedText, revision: 'rev-draft', editable: true});
        if (action === 'private.draft.put') {
          savedText = args.text ?? '';
          return ok({text: savedText, revision: 'rev-draft', editable: true});
        }
        if (action === 'image.choose') return ok([{id: `image-${++selectedImages}`, name: '合成图片.png'}]);
        if (action === 'turn.status') return ok(null);
        if (action === 'turn.submit') {
          attempts.push(args);
          if (!reopened) throw new Error('受理前连接中断');
          return ok({turnId: 'valid-turn', submissionId: args.submissionId, state: 'completed'});
        }
        if (action === 'turn.read') return availableTurn('valid-turn');
        return ok({});
      });

      const first = setup(invoke);
      first.studio.snapshot.integration = integration;
      await first.chat.loadHistory();
      first.chat.draft = originalText;
      await first.chat.chooseAttachment();
      await expect(first.chat.sendMessage()).resolves.toBe(false);
      expect(savedText).toBe(originalText);
      first.chat.draft = latestText;
      await first.chat.replyToDraftClose('close-before-acceptance');
      expect(savedText).toBe(latestText);
      expect(Object.values(window.localStorage).join('')).not.toMatch(/合成原稿|退出前改过|image-1/u);

      reopened = true;
      const second = setup(invoke);
      second.studio.snapshot.integration = integration;
      await second.chat.loadHistory();
      expect(second.chat.draft).toBe(latestText);
      expect(second.chat.attachments).toEqual([]);
      expect(second.chat.turnNotice).toContain('重新选择');
      await expect(second.chat.sendMessage()).resolves.toBe(false);
      expect(attempts).toHaveLength(1);
      expect(second.chat.draft).toBe(latestText);

      if (attachmentChoice === 'reselect') await second.chat.chooseAttachment();
      else second.chat.discardExpiredAttachments();
      await expect(second.chat.sendMessage()).resolves.toBe(true);
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toMatchObject({
        submissionId: attempts[0]?.submissionId,
        text: latestText,
      });
      expect(attempts[1]?.attachments).toEqual(attachmentChoice === 'reselect' ? ['image-2'] : undefined);
    }
  );

  it('keeps the original receipt while an accepted reply is running and restores its state on reopen', async () => {
    const integration = {review: true, standalone: true};
    const sent = '已受理且正在生成的原话';
    const unsent = '关闭应用前另一段私聊的草稿';
    const savedMessage = {...original, id: 'msg-accepted', content: sent};
    let submissionId: string | undefined;
    let turnState = 'running';
    let savedDraft = '';
    const invoke = vi.fn(async (action: string, args: {roleId?: string; submissionId?: string; text?: string}) => {
      if (action === 'history') {
        if (args.roleId === 'role-2') {
          return ok({
            ...history,
            messages: [],
            conversation: {...history.conversation, id: 'conv-2', role_id: 'role-2'},
          });
        }
        const messages = submissionId ? [savedMessage] : history.messages;
        return ok({...history, messages});
      }
      if (action === 'snapshot') return ok(useStudioStore().snapshot);
      if (action === 'private.draft.get' && args.roleId === 'role-2') return ok({text: savedDraft});
      if (action === 'private.draft.put' && args.roleId === 'role-2') {
        savedDraft = args.text ?? '';
        return ok({revision: 'rev-2'});
      }
      if (action === 'turn.submit') submissionId = args.submissionId;
      if (action === 'turn.submit' || action === 'turn.status') {
        return ok({turnId: 'accepted-turn', submissionId, state: turnState});
      }
      if (action === 'turn.read') {
        return ok({turnId: 'accepted-turn', state: turnState, reply: {status: 'none'}});
      }
      return defaultChatResponse(action);
    });

    const first = setup(invoke);
    first.studio.snapshot.integration = integration;
    first.studio.selectRole('role-2');
    await first.chat.loadHistory();
    first.chat.draft = unsent;
    first.studio.selectRole(scope.roleId);
    await first.chat.loadHistory();
    first.chat.draft = sent;
    const sending = first.chat.sendMessage();
    try {
      await vi.waitFor(() => expect(first.chat.draft).toBe(''));
      await vi.waitFor(() => expect(first.chat.messages).toEqual([savedMessage]));
      expect(first.chat.isBusy).toBe(true);
      await first.chat.replyToDraftClose('close-during-reply');
      expect(invoke).toHaveBeenCalledWith('private.draft.closeReady', {nonce: 'close-during-reply', ok: true});
      expect(Object.values(window.localStorage)).toContain(submissionId);
      expect(Object.values(window.localStorage).join('')).not.toMatch(/已受理且正在生成|关闭应用前另一段/u);

      const second = setup(invoke);
      second.studio.snapshot.integration = integration;
      await second.chat.loadHistory();
      expect(second.chat.turnNotice).toContain('本轮仍在处理');
      expect(Object.values(window.localStorage)).toContain(submissionId);

      turnState = 'unknown';
      const third = setup(invoke);
      third.studio.snapshot.integration = integration;
      await third.chat.loadHistory();
      expect(third.chat.turnNotice).toContain('已核对，消息已保存，回复结果待核对');
      expect(third.chat.messages.map(message => message.content)).toEqual([sent]);
      expect(third.chat.draft).toBe('');
      expect(Object.values(window.localStorage)).not.toContain(submissionId);
      expect(invoke).toHaveBeenCalledWith('turn.status', {...scope, submissionId});
      expect(invoke.mock.calls.filter(([action]) => action === 'turn.submit')).toHaveLength(1);

      third.studio.selectRole('role-2');
      await third.chat.loadHistory();
      expect(third.chat.draft).toBe(unsent);
      expect(third.chat.turnNotice).toBe('');
    } finally {
      turnState = 'unknown';
      await sending;
    }
  });

  it.each([
    {state: 'failed', notice: '本轮未完成回复', keepsReceipt: false},
    {state: 'unknown', notice: '回复结果待核对', keepsReceipt: false},
    {state: 'queued', notice: '暂时无法核对回复', keepsReceipt: true},
    {state: 'completed', notice: '暂时无法核对回复', keepsReceipt: true},
  ])(
    'shows a conversation-scoped notice after accepting a $state turn without a readable reply',
    async ({state, notice, keepsReceipt}) => {
      const turnId = 'accepted-turn';
      const invoke = vi.fn(async (action: string, args: {submissionId?: string}) => {
        if (action === 'history') return ok(history);
        if (action === 'snapshot') return ok(studio.snapshot);
        if (action === 'turn.submit') return ok({turnId, state, submissionId: args.submissionId});
        if (action === 'turn.status' || (action === 'turn.read' && state === 'completed')) {
          throw new Error('桌面回执读取失败');
        }
        if (action === 'turn.read') return ok({turnId, state, reply: {status: 'none'}});
        return defaultChatResponse(action);
      });
      const {studio, chat} = setup(invoke);
      studio.snapshot.integration = {review: true, standalone: true};
      await chat.loadHistory();
      chat.draft = '已保存的一条消息';

      await expect(chat.sendMessage()).resolves.toBe(false);
      expect(chat.draft).toBe('');
      expect(chat.turnNotice).toContain('消息已保存');
      expect(chat.turnNotice).toContain(notice);
      await expect(chat.sendMessage()).resolves.toBe(false);
      const submissions = invoke.mock.calls.filter(([action]) => action === 'turn.submit');
      expect(submissions).toHaveLength(1);
      expect(Object.values(window.localStorage).includes(submissions[0]?.[1].submissionId)).toBe(keepsReceipt);

      studio.selectRole('role-2', 'desktop');
      expect(chat.turnNotice).toBe('');
      studio.selectRole(scope.roleId, scope.room);
      expect(chat.turnNotice).toContain(notice);
    }
  );

  it.each(['image', 'candidate'] as const)(
    'keeps an unconfirmed numbered submission from being resent through the %s path',
    async option => {
      let acceptedId: string | undefined;
      const invoke = vi.fn(async (action: string, args: {submissionId?: string}) => {
        if (action === 'history') return ok(history);
        if (action === 'snapshot') return ok(studio.snapshot);
        if (action === 'image.choose') return ok([{id: 'image-1', name: '合成图片.png'}]);
        if (action === 'turn.submit') {
          if (!acceptedId) {
            acceptedId = args.submissionId;
            throw new Error('受理后回执中断');
          }
          expect(args.submissionId).toBe(acceptedId);
          return ok({turnId: 'accepted-turn', submissionId: acceptedId, state: 'completed', reused: true});
        }
        if (action === 'turn.status') return ok(null);
        if (action === 'turn.read') return availableTurn('accepted-turn');
        return defaultChatResponse(action);
      });
      const {studio, chat} = setup(invoke);
      studio.snapshot.integration = {review: true, standalone: true};
      await chat.loadHistory();
      const text = '这一段已经在原编号下受理';
      chat.draft = text;

      await expect(chat.sendMessage()).resolves.toBe(false);
      expect(acceptedId).toBeTruthy();
      if (option === 'image') await chat.chooseAttachment();
      else chat.requestMemoryCandidate = true;
      await expect(chat.sendMessage()).resolves.toBe(false);
      expect(invoke).not.toHaveBeenCalledWith('chat.send', expect.anything());
      expect(chat.draft).toBe(text);
      expect(chat.attachments.map(item => item.id)).toEqual(option === 'image' ? ['image-1'] : []);
      expect(chat.requestMemoryCandidate).toBe(option === 'candidate');
      expect(chat.turnNotice).toContain('受理结果待核对');

      if (option === 'image') chat.removeAttachment('image-1');
      else chat.requestMemoryCandidate = false;
      await expect(chat.sendMessage()).resolves.toBe(true);
      const attempts = invoke.mock.calls.filter(([action]) => action === 'turn.submit');
      expect(attempts.map(([, args]) => args.submissionId)).toEqual([acceptedId, acceptedId]);
      expect(chat.draft).toBe('');
    }
  );

  it('allows changing send options after the host confirms that the first attempt was rejected', async () => {
    let firstId: string | undefined;
    const invoke = vi.fn(async (action: string, args: {submissionId?: string; memoryCandidate?: boolean}) => {
      if (action === 'history') return ok(history);
      if (action === 'snapshot') return ok(studio.snapshot);
      if (action === 'turn.submit') {
        if (!args.memoryCandidate) {
          firstId = args.submissionId;
          return {ok: false, code: 'TURN_SUBMIT_FAILED', error: '回合未能受理。'};
        }
        expect(args.submissionId).not.toBe(firstId);
        return ok({turnId: 'new-turn', submissionId: args.submissionId, state: 'completed'});
      }
      if (action === 'turn.read') return availableTurn('new-turn');
      return defaultChatResponse(action);
    });
    const {studio, chat} = setup(invoke);
    studio.snapshot.integration = {review: true, standalone: true};
    await chat.loadHistory();
    chat.draft = '回合提交已明确拒绝';
    await expect(chat.sendMessage()).resolves.toBe(false);
    expect(chat.draft).toBe('回合提交已明确拒绝');

    chat.requestMemoryCandidate = true;
    await expect(chat.sendMessage()).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      'turn.submit',
      expect.objectContaining({text: '回合提交已明确拒绝', memoryCandidate: true})
    );
  });

  it('sends a story from its own input without consuming the private draft', async () => {
    const invoke = vi.fn(async (action: string, args: {submissionId?: string}) => {
      if (action === 'history') return ok(history);
      if (action === 'snapshot') return ok(studio.snapshot);
      if (action === 'turn.submit') {
        return ok({turnId: 'complete-turn', submissionId: args.submissionId, state: 'completed'});
      }
      if (action === 'turn.read') return availableTurn('complete-turn');
      return defaultChatResponse(action);
    });
    const {studio, chat} = setup(invoke);
    studio.snapshot.integration = {review: true, standalone: true};
    await chat.loadHistory();
    chat.draft = '还没发出去的私聊';
    await expect(chat.sendMessage({id: 'work-1', text: '下一幕下雨了。'})).resolves.toBe(true);
    expect(chat.draft).toBe('还没发出去的私聊');
    expect(invoke).toHaveBeenCalledWith('turn.submit', {
      ...scope,
      submissionId: expect.any(String),
      storyId: 'work-1',
      text: '下一幕下雨了。',
    });
    await expect(chat.sendMessage()).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      'turn.submit',
      expect.objectContaining({text: '还没发出去的私聊', storyId: null, draftRevision: 'rev-1'})
    );
    expect(chat.draft).toBe('');
  });

  it.each(['image', 'candidate'] as const)(
    'clears the already saved draft after the model disconnects on the %s path',
    async mode => {
      const invoke = vi.fn(async (action: string, args: {submissionId?: string}) => {
        if (action === 'history') return ok(history);
        if (action === 'snapshot') return ok(studio.snapshot);
        if (action === 'image.choose') return ok([{id: 'image-1', name: '合成图片.png'}]);
        if (action === 'turn.submit') {
          return ok({turnId: 'accepted-turn', submissionId: args.submissionId, state: 'unknown'});
        }
        if (action === 'turn.read') return ok({turnId: 'accepted-turn', state: 'unknown', reply: {status: 'none'}});
        return defaultChatResponse(action);
      });
      const {studio, chat} = setup(invoke);
      studio.snapshot.integration = {review: true, standalone: true};
      await chat.loadHistory();
      chat.draft = '发送后模型断线的合成消息';
      if (mode === 'image') await chat.chooseAttachment();
      else chat.requestMemoryCandidate = true;

      await expect(chat.sendMessage()).resolves.toBe(false);
      expect(chat.draft).toBe('');
      expect(chat.attachments).toEqual([]);
      expect(chat.turnNotice).toContain('消息已保存，回复结果待核对');
      await expect(chat.sendMessage()).resolves.toBe(false);
      expect(invoke.mock.calls.filter(([action]) => action === 'turn.submit')).toHaveLength(1);
    }
  );

  it('keeps the input if the desktop fails to confirm receipt of an image', async () => {
    const invoke = vi.fn(async (action: string) => {
      if (action === 'history')
        return ok({...history, conversation: {...history.conversation, verifiedAudience: false}});
      if (action === 'snapshot') return ok(studio.snapshot);
      if (action === 'image.choose') return ok([{id: 'image-1', name: '合成图片.png'}]);
      if (action === 'chat.send') return {ok: false};
      return ok({});
    });
    const {studio, chat} = setup(invoke);
    studio.snapshot.integration = {review: true, standalone: true};
    await chat.loadHistory();
    chat.draft = '桌面回执中断的合成消息';
    await chat.chooseAttachment();

    await expect(chat.sendMessage()).resolves.toBe(false);
    expect(chat.draft).toBe('桌面回执中断的合成消息');
    expect(chat.attachments.map(item => item.id)).toEqual(['image-1']);
    expect(chat.turnNotice).toContain('保存状态待核对，草稿已保留');
    expect(invoke.mock.calls.filter(([action]) => action === 'chat.send')).toHaveLength(1);
  });

  it.each(['fiction', 'unverified'] as const)('keeps %s messages on their existing send path', async mode => {
    const conversation = {
      ...history.conversation,
      kind: mode === 'fiction' ? 'fiction' : 'private',
      worldId: mode === 'fiction' ? 'world-1' : null,
      verifiedAudience: mode !== 'unverified',
    };
    const invoke = vi.fn(async (action: string) => {
      if (action === 'history') return ok({...history, conversation});
      if (action === 'snapshot') return ok(studio.snapshot);
      if (action === 'chat.send') return ok({accepted: true, replyState: 'completed'});
      return ok({});
    });
    const {studio, chat} = setup(invoke);
    studio.snapshot.integration = {review: true, standalone: true};
    await chat.loadHistory();
    chat.draft = '待核对的消息';
    await expect(chat.sendMessage()).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('chat.send', {
      roleId: scope.roleId,
      room: scope.room,
      content: '待核对的消息',
      storyId: null,
      attachments: undefined,
      memoryCandidate: undefined,
      withReceipt: true,
    });
    expect(invoke).not.toHaveBeenCalledWith('turn.submit', expect.anything());
  });

  it('waits for the verified conversation before sending from the standalone host', async () => {
    const invoke = vi.fn().mockResolvedValue(ok({}));
    const {studio, chat} = setup(invoke);
    studio.snapshot.integration = {review: true, standalone: true};
    chat.draft = '会话载入后再发送';
    await expect(chat.sendMessage()).resolves.toBe(false);
    expect(chat.draft).toBe('会话载入后再发送');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('autosaves the latest unsent text in each verified private topic before any close event', async () => {
    vi.useFakeTimers();
    const stored = new Map<string, string>();
    const invoke = vi.fn(async (action: string, args: {room: string; conversationId: string; text?: string}) => {
      if (action === 'history') {
        return ok({...history, conversation: {...history.conversation, id: args.room, room: args.room}});
      }
      if (action === 'private.draft.get') return ok({text: stored.get(args.conversationId) ?? '', editable: true});
      if (action === 'private.draft.put') {
        stored.set(args.conversationId, args.text ?? '');
        return ok({text: args.text, revision: args.text ? 'saved-draft' : null, editable: true});
      }
      return ok({});
    });
    const first = setup(invoke);
    first.studio.snapshot.integration = {review: true, standalone: true};
    await first.chat.loadHistory();
    first.chat.draft = '草稿的旧内容';
    first.chat.draft = '主私聊的最新草稿';
    expect(first.chat.draftStatus).toBe('草稿待保存');
    first.studio.selectRole(scope.roleId, 'local:other');
    await first.chat.loadHistory();
    first.chat.draft = '另一个主题的原草稿';
    await vi.advanceTimersByTimeAsync(600);
    expect([...stored]).toEqual([
      ['desktop', '主私聊的最新草稿'],
      ['local:other', '另一个主题的原草稿'],
    ]);
    expect(invoke.mock.calls.filter(([action]) => action === 'private.draft.put')).toHaveLength(2);
    expect(first.chat.draftStatus).toBe('草稿已保存');
    expect(
      invoke.mock.calls.some(([action]) => action === 'turn.submit' || action === 'private.draft.closeReady')
    ).toBe(false);
    expect(Object.values(window.localStorage).join('')).not.toContain('最新草稿');

    const reopened = setup(invoke);
    reopened.studio.snapshot.integration = {review: true, standalone: true};
    await reopened.chat.loadHistory();
    expect(reopened.chat.draft).toBe('主私聊的最新草稿');
    reopened.chat.draft = '';
    await vi.advanceTimersByTimeAsync(600);
    expect(stored.get('desktop')).toBe('');
    expect(stored.get('local:other')).toBe('另一个主题的原草稿');
  });

  it('orders a late autosave before the numbered send and never writes back the accepted text', async () => {
    vi.useFakeTimers();
    const old = '较早的一段草稿';
    const sent = '现在发送更新后的原话';
    let finishOld!: () => void;
    const waitForOld = new Promise<void>(resolve => {
      finishOld = resolve;
    });
    let storedText = '';
    let revision: string | null = null;
    let writes = 0;
    const invoke = vi.fn(
      async (action: string, args: {text?: string; submissionId?: string; draftRevision?: string}) => {
        if (action === 'history') return ok(history);
        if (action === 'snapshot') return ok(useStudioStore().snapshot);
        if (action === 'private.draft.get') return ok({text: storedText, revision, editable: true});
        if (action === 'private.draft.put') {
          if (args.text === old) await waitForOld;
          storedText = args.text ?? '';
          revision = `draft-${++writes}`;
          return ok({text: storedText, revision, editable: true});
        }
        if (action === 'turn.submit') {
          expect(args.draftRevision).toBe(revision);
          expect(args.text).toBe(storedText);
          storedText = '';
          revision = null;
          return ok({turnId: 'ordered-turn', submissionId: args.submissionId, state: 'completed'});
        }
        if (action === 'turn.read') return availableTurn('ordered-turn');
        return ok(null);
      }
    );
    const {studio, chat} = setup(invoke);
    studio.snapshot.integration = {review: true, standalone: true};
    await chat.loadHistory();
    chat.draft = old;
    await vi.advanceTimersByTimeAsync(600);
    expect(invoke).toHaveBeenCalledWith('private.draft.put', {...scope, text: old});
    chat.draft = sent;
    const sending = chat.sendMessage();
    try {
      await vi.advanceTimersByTimeAsync(600);
      expect(invoke.mock.calls.filter(([action]) => action === 'private.draft.put')).toHaveLength(1);
      expect(invoke.mock.calls.some(([action]) => action === 'turn.submit')).toBe(false);
    } finally {
      finishOld();
      await expect(sending).resolves.toBe(true);
    }
    await vi.advanceTimersByTimeAsync(600);
    expect(chat.draft).toBe('');
    expect(storedText).toBe('');
    expect(invoke.mock.calls.filter(([action]) => action === 'private.draft.put').map(([, args]) => args.text)).toEqual(
      [old, sent]
    );
  });

  it('saves the bound private draft on close even when another role is selected', async () => {
    const invoke = vi.fn(async (action: string) => {
      if (action === 'history') return ok(history);
      if (action === 'private.draft.get') return ok({text: '上次退出前的草稿', revision: 'rev-1'});
      if (action === 'private.draft.put') return ok({revision: 'rev-2'});
      return ok(null);
    });
    const {studio, chat} = setup(invoke);
    studio.snapshot.integration = {originalTrial: scope};
    await chat.loadHistory();
    expect(chat.draft).toBe('上次退出前的草稿');
    chat.draft = '改了一下上一条';
    studio.selectRole('role-2', 'desktop');
    await chat.replyToDraftClose('close-1');
    expect(invoke).toHaveBeenCalledWith('private.draft.put', {...scope, text: '改了一下上一条'});
    expect(invoke).toHaveBeenCalledWith('private.draft.closeReady', {nonce: 'close-1', ok: true});
  });
});
