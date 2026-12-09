import {prepareRead} from '../read-statement.mjs';
import {selectMemories} from '../memory-recall.mjs';
import {hybridRecall, isRecallQuestion, personalHabitDetail} from '../recall-hybrid.mjs';
import {timeClarificationCandidate} from '../time-clarification.mjs';
import {HOME_AWAY_ORIGIN, memoryLabel} from '../memory-policy.mjs';
import {HOME_AWAY_UNAVAILABLE} from '../home-away-chat.mjs';
import {invalid, MAX_PROOFS} from './shared.mjs';

const RECALL_LABELS = {
  time: '接续上轮时间澄清',
  home: '小屋活动',
  text: '文字线索匹配',
  concept: '中文概念匹配',
  embedding: '本机向量匹配',
  background: '近期补齐（本轮无匹配）',
};

function resolveHybridChoiceOptions(store, hybrid, attempt) {
  if (hybrid?.choiceEvidence?.length !== 2) return [];
  return (
    attempt(map => {
      for (const candidate of hybrid.choiceEvidence) {
        for (const [key, proof] of candidate.proofs) store._addProof(map, key, proof.version, proof.fingerprint);
      }
      return hybrid.options;
    }) || []
  );
}

function selectEligibleMemories(store, chosen, {annotate, testing, hybrid, attempt}) {
  const memories = [];
  let matched = 0;
  for (const {candidate, method} of chosen) {
    const allowed = attempt(map => {
      for (const [key, proof] of candidate.proofs) store._addProof(map, key, proof.version, proof.fingerprint);
      return candidate.memory;
    });
    if (!allowed) continue;
    if (hybrid ? method !== 'background' : candidate.score > 0) matched++;
    memories.push(
      annotate ? {...allowed, recallReason: RECALL_LABELS[method], ...(testing ? {recallMethod: method} : {})} : allowed
    );
  }
  return {memories, matched};
}

function resolveRecallDecision(hybrid, matched, continued, query) {
  if (hybrid) return hybrid.decision === 'matched' && !matched ? 'clarify' : hybrid.decision;
  if (matched || continued) return 'matched';
  return isRecallQuestion(query) ? 'clarify' : 'background';
}

function resolveRecallReason(hybrid, matched, decision) {
  if (hybrid) return hybrid.decision === 'matched' && !matched ? 'no-match' : hybrid.reason;
  if (decision === 'matched') return 'matched';
  return decision === 'clarify' ? 'no-match' : 'recent';
}

function buildRecallLabSummary(recallLab, hybrid, {matched, continued, query, options, memories}) {
  const decision = resolveRecallDecision(hybrid, matched, continued, query);
  const reason = resolveRecallReason(hybrid, matched, decision);
  return {
    mode: recallLab.mode,
    engine: recallLab.similarity ? 'embedding' : 'concept',
    decision,
    reason,
    options,
    canQuote: hybrid?.canQuote === true && decision === 'matched',
    ...(hybrid?.excerpt && decision === 'matched' && memories.some(memory => memory.content.includes(hybrid.excerpt))
      ? {excerpt: hybrid.excerpt}
      : {}),
  };
}

function resolveHomeActivity(store, {recallLab, candidates, attempt}) {
  const activity = recallLab.homeActivity;
  const homeCandidates = new Map(
    candidates
      .filter(({memory}) => memory.claim.origin === HOME_AWAY_ORIGIN)
      .map(candidate => [candidate.memory.id, candidate])
  );
  const chosen = activity.replies.flatMap(({memoryId, content}) => {
    const candidate = homeCandidates.get(memoryId);
    return candidate?.memory.content === content ? [{candidate, method: 'home'}] : [];
  });
  const {memories, matched} = selectEligibleMemories(store, chosen, {
    annotate: true,
    testing: true,
    hybrid: true,
    attempt,
  });
  const replies = new Map(activity.replies.map(entry => [entry.memoryId, entry.answer]));
  const answer = memories.map(memory => replies.get(memory.id)).join('\n');
  const homeAnswer = answer || activity.unavailable || HOME_AWAY_UNAVAILABLE;
  return {
    memories,
    recall: {
      eligible: candidates.length,
      selected: memories.length,
      matched,
      limited: false,
      homeAnswer: activity.contextual ? homeAnswer : `${activity.acknowledgment ?? ''}${homeAnswer}`,
      lab: {
        mode: recallLab.mode,
        engine: 'concept',
        decision: matched ? 'matched' : 'clarify',
        reason: matched ? 'matched' : 'no-match',
        homeActivity: true,
        homePeriod: activity.period,
      },
    },
  };
}

function answerHomeAndHabit(store, home, activity, candidates, attempt) {
  if (!activity.additionalQuestion) return null;
  const habit = personalHabitDetail(activity.additionalQuestion, candidates);
  if (!habit) return null;
  const chosen = habit.candidate ? [{candidate: habit.candidate, method: 'text'}] : [];
  const {memories: verified} = selectEligibleMemories(store, chosen, {
    annotate: true,
    testing: true,
    hybrid: true,
    attempt,
  });
  if (habit.candidate && !verified.length) return null;
  const memories = [...home.memories, ...verified];
  const {recall} = home;
  const decision = memories.length ? 'matched' : 'clarify';
  return {
    memories,
    recall: {
      ...recall,
      selected: memories.length,
      matched: memories.length,
      homeAnswer: `${activity.acknowledgment ?? ''}${recall.homeAnswer}${habit.answer}`,
      lab: {...recall.lab, decision, reason: memories.length ? 'matched' : 'no-match', homeHabit: true},
    },
  };
}

function mergeHomeEvidence(home, memories, recall) {
  const {homeAnswer, lab} = home.recall;
  recall.homeContext = homeAnswer;
  recall.lab.homeActivity = lab.homeActivity;
  recall.lab.homePeriod = lab.homePeriod;
  if (home.memories.length) {
    recall.lab.decision = 'matched';
    recall.lab.reason = 'matched';
  }
  return {memories: [...home.memories, ...memories], recall};
}

function chooseMemoryItems(ranked, {continued, hybrid, includeBackground}) {
  if (hybrid) return hybrid.items;
  const ordered = continued ? [continued, ...ranked.filter(candidate => candidate !== continued)] : ranked;
  const items = selectMemories(ordered).map(candidate => ({
    candidate,
    method: candidate === continued ? 'time' : candidate.score > 0 ? 'text' : 'background',
  }));
  // Ordinary private chat only receives memories that actually matched.
  return includeBackground ? items : items.filter(({method}) => method !== 'background');
}

export const recallMethods = {
  _collectContextCandidates({
    roleId,
    room,
    scope,
    resolution,
    recallLab,
    excludedMemoryMethods,
    attempt,
    onSuppressed,
  }) {
    const candidates = [];
    const collect = (kind, fn) => {
      const ownProofs = new Map();
      try {
        const memory = fn(ownProofs);
        candidates.push({kind, memory, proofs: ownProofs});
      } catch {
        onSuppressed();
      }
    };
    const collectPersonal = id =>
      collect('personal', map => {
        const allowed = this._memory(id, scope, map, resolution);
        return {
          id,
          content: allowed.content,
          claim: allowed.claim,
          webDerived: allowed.webDerived,
          recordedAt: allowed.created,
          label: memoryLabel(allowed.claim),
          ...(recallLab ? {versionId: allowed.id} : {}),
        };
      });
    const activity = recallLab?.homeActivity;
    const homeMemoryIds = new Set(activity?.replies.map(entry => entry.memoryId));
    if (activity && !activity.contextual) {
      for (const id of homeMemoryIds) collectPersonal(id);
      return {candidates, groupPersona: null};
    }
    // Notebook originals must use the same shared grants as the other family members.
    const notebookEntry = prepareRead(this.db, 'SELECT 1 FROM settings WHERE key=?');
    for (const m of this.listMemories(roleId, room)) {
      if (excludedMemoryMethods.includes(m.claim.creationMethod)) continue;
      if (notebookEntry.get('family.note.' + m.id)) continue;
      if (m.claim.origin === HOME_AWAY_ORIGIN && !homeMemoryIds.has(m.id)) continue;
      collectPersonal(m.id);
    }
    let groupPersona = null;
    if (this.groups?.isGroupChannel(scope.conversation.channel)) {
      const member = prepareRead(
        this.db,
        'SELECT public_source_id FROM group_participants WHERE scene_id=? AND role_id=?'
      ).get(scope.sceneId, roleId);
      if (member?.public_source_id) {
        const allowed = attempt(map => this._source(member.public_source_id, scope, map, resolution));
        if (allowed) groupPersona = allowed.body;
      }
      for (const id of this.groups.shared(scope)) {
        collect('shared', map => {
          const g = this.groups.shareEvidence(id, scope);
          this._addProof(map, 'G:' + id, g.version, g.fingerprint);
          const created = prepareRead(this.db, 'SELECT created FROM share_proposals WHERE id=?').get(id).created;
          return {
            id,
            content: g.view.summary,
            claim: g.view.claim,
            recordedAt: created,
            label: '获准共享摘要 · ' + memoryLabel(g.view.claim),
          };
        });
      }
    }
    return {candidates, groupPersona};
  },
  _surfaceHomeRecent(roleId, candidates, proofs) {
    // 家里最近发生的事：只取已通过来源复核的候选；凭据一并记入上下文，
    // 撤回时这份上下文会一起作废。刚提过的由家庭状态那边的冷却挡掉。
    const homeRecent = [];
    const homeCandidates = [...candidates]
      .filter(c => c.memory.claim.sourceKind === 'home_event' && c.memory.claim.origin !== HOME_AWAY_ORIGIN)
      .sort((a, b) => b.memory.recordedAt - a.memory.recordedAt)
      .map(candidate => {
        const proofKey = [...candidate.proofs.keys()].find(key => key.startsWith('S:'));
        const sourceId = proofKey ? proofKey.slice(2) : null;
        const eventId = sourceId
          ? prepareRead(this.db, 'SELECT ref_id FROM content_sources WHERE id=?').get(sourceId)?.ref_id
          : null;
        return {candidate, eventId};
      })
      .filter(item => !!item.eventId);
    const allowedEventIds = this.homeEventAllowed
      ? new Set(
          this.homeEventAllowed(
            roleId,
            homeCandidates.map(item => item.eventId)
          )
        )
      : null;
    const surfacedEventIds = [];
    for (const {candidate, eventId} of homeCandidates) {
      if (homeRecent.length >= 2) break;
      if (allowedEventIds && !allowedEventIds.has(eventId)) continue;
      if (proofs.size + candidate.proofs.size > MAX_PROOFS - 2) break;
      for (const [key, proof] of candidate.proofs) proofs.set(key, proof);
      homeRecent.push({
        content: candidate.memory.content,
        at: candidate.memory.claim.timeReferenceAt || candidate.memory.recordedAt,
      });
      surfacedEventIds.push(eventId);
    }
    if (surfacedEventIds.length && this.homeEventSurfaced) this.homeEventSurfaced(roleId, surfacedEventIds);
    return homeRecent;
  },
  _findTimeClarification({
    roleId,
    scope,
    taskId,
    inputId,
    query,
    maxHistoryChars,
    candidates,
    ranked,
    resolution,
    attempt,
  }) {
    // Optional continuity must give both history sources and the chosen memory
    // a place in the same proof budget. An unavailable pair leaves ordinary recall intact.
    let continuation;
    try {
      continuation = timeClarificationCandidate({
        db: this.db,
        scope,
        taskId,
        inputId,
        query,
        candidates,
        maxHistoryChars,
        readSource: (messageId, map) => {
          const source = prepareRead(
            this.db,
            "SELECT id FROM content_sources WHERE kind='message' AND ref_id=? AND role_id=? AND conversation_id=?"
          ).get(messageId, roleId, scope.conversation.id);
          if (!source) throw invalid();
          return this._source(source.id, scope, map, resolution);
        },
      });
    } catch {
      continuation = null;
    }
    if (!continuation) return null;
    return attempt(map => {
      for (const proof of [...continuation.proofs.values(), ...continuation.candidate.proofs.values()]) {
        this._addProof(map, proof.source_key, proof.version, proof.fingerprint);
      }
      return ranked.find(candidate => candidate.memory.id === continuation.candidate.memory.id);
    });
  },
  _resolveRecallMemories({
    roleId,
    scope,
    taskId,
    inputId,
    query,
    maxHistoryChars,
    markRecall,
    recallLab,
    candidates,
    ranked,
    resolution,
    attempt,
  }) {
    const annotate =
      markRecall &&
      scope.conversation.room === 'desktop' &&
      scope.conversation.channel === 'desktop' &&
      scope.scene.kind === 'private';
    const activity = annotate ? recallLab?.homeActivity : null;
    const home = activity ? resolveHomeActivity(this, {recallLab, candidates, attempt}) : null;
    if (home && !activity.contextual) return home;
    if (home) {
      const personal = ({memory}) => memory.claim.origin !== HOME_AWAY_ORIGIN;
      candidates = candidates.filter(personal);
      ranked = ranked.filter(personal);
      const combined = recallLab.mode === 'hybrid' && answerHomeAndHabit(this, home, activity, candidates, attempt);
      if (combined) return combined;
    }
    const continued = annotate
      ? this._findTimeClarification({
          roleId,
          scope,
          taskId,
          inputId,
          query,
          maxHistoryChars,
          candidates,
          ranked,
          resolution,
          attempt,
        })
      : null;
    const testing = annotate && recallLab;
    const hybrid =
      testing && recallLab.mode === 'hybrid'
        ? hybridRecall(candidates, query, {
            continued,
            similarity: recallLab.similarity && (candidate => recallLab.similarity(query, candidate)),
          })
        : null;
    const options = resolveHybridChoiceOptions(this, hybrid, attempt);
    const personalDesktop = scope.conversation.channel === 'desktop' && scope.scene.kind === 'private';
    const chosen = chooseMemoryItems(ranked, {continued, hybrid, includeBackground: testing || !personalDesktop});
    const homeCount = home?.memories.length ?? 0;
    const {memories, matched} = selectEligibleMemories(this, chosen.slice(0, 12 - homeCount), {
      annotate,
      testing,
      hybrid,
      attempt,
    });
    const recall = {
      eligible: candidates.length + homeCount,
      selected: memories.length + homeCount,
      matched: matched + homeCount,
      limited: candidates.length > memories.length,
      ...(annotate ? {annotated: true} : {}),
      ...(continued ? {continuedTime: true} : {}),
    };
    if (testing) {
      recall.lab = buildRecallLabSummary(recallLab, hybrid, {matched, continued, query, options, memories});
    }
    return home ? mergeHomeEvidence(home, memories, recall) : {memories, recall};
  },
};
