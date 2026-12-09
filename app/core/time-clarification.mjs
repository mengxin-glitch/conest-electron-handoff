// Accept only an explicit weekday and, when supplied, the complete daypart.
const time = '(?:周|星期)[一二三四五六日天](?:清晨|早晨|早上|上午|中午|午后|下午|傍晚|晚上|夜里)?';
const shortAnswer = new RegExp('^(?:是)?(' + time + ')(?:的?那次)?[。!]?$', 'u');
const twoOptions = new RegExp(
  '^(?:你是问|你问的是|你指的是|你是指)(' + time + ')(?:还是|或是)(' + time + ')(?:的(?:约定|安排)|那次)?\\?$',
  'u'
);
const initialTime = new RegExp('^(' + time + ')(?:的?那次)?[,、:。]', 'u');
const timeMention = new RegExp(time, 'gu');
const normalize = value =>
  String(value ?? '')
    .normalize('NFKC')
    .trim();
const canonical = value => value.replace(/^星期/, '周').replace(/^周天/, '周日');
const sameProof = (a, b) => !!a && !!b && a.version === b.version && a.fingerprint === b.fingerprint;
const topicQuestion =
  /^(?:关于)?([\p{Script=Han}]{2,20}?)(?:的)?(?:约定|安排)(?:是哪一条|是哪条|是什么|怎么说的|是怎么说的|怎么定的|是怎么定的)\?$/u;
const genericTopic = /^(?:这|那|先前|之前|上次|我们|她们|他们|这个|那个|当时|旧约定|哪)/u;

function plainDesktopTurn(task, message) {
  const input = JSON.parse(task.input_json);
  return (
    task.source === 'desktop' &&
    task.room === 'desktop' &&
    !task.parent_id &&
    !task.event_id &&
    input.messageId === message.id &&
    input.text === message.content &&
    !input.action &&
    Array.isArray(input.images) &&
    input.images.length === 0
  );
}

function precedingTurn(db, scope, taskId, inputId) {
  const current = db
    .prepare(
      "SELECT t.*,o.sequence,i.sequence AS input_sequence,m.content FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id AND o.kind='task' JOIN messages m ON m.id=t.input_id AND m.role_id=t.role_id AND m.room=t.room AND m.source='desktop' AND m.speaker='user' JOIN runtime_order i ON i.message_id=m.id WHERE t.id=? AND m.id=?"
    )
    .get(taskId, inputId);
  if (
    !current ||
    current.input_sequence >= current.sequence ||
    current.role_id !== scope.roleId ||
    current.conversation_id !== scope.conversation.id ||
    current.scene_id !== scope.sceneId ||
    !plainDesktopTurn(current, {id: inputId, content: current.content})
  )
    return null;
  const prior = db
    .prepare(
      'SELECT t.*,o.sequence,o.kind FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id WHERE t.role_id=? AND t.room=? AND o.sequence<? ORDER BY o.sequence DESC LIMIT 1'
    )
    .get(scope.roleId, current.room, current.sequence);
  if (
    !prior ||
    prior.kind !== 'task' ||
    prior.state !== 'completed' ||
    !['completed', 'not_requested'].includes(prior.model_state) ||
    prior.send_state !== 'not_requested' ||
    prior.conversation_id !== current.conversation_id ||
    prior.scene_id !== current.scene_id ||
    prior.route_json !== current.route_json
  )
    return null;
  const [reply, question] = db
    .prepare(
      'SELECT m.*,o.sequence,l.task_id,l.phase,d.context_id AS derived_from FROM messages m JOIN runtime_order o ON o.message_id=m.id LEFT JOIN task_messages l ON l.message_id=m.id LEFT JOIN message_derivations d ON d.message_id=m.id AND d.role_id=m.role_id WHERE m.role_id=? AND m.room=? AND o.sequence<? ORDER BY o.sequence DESC LIMIT 2'
    )
    .all(scope.roleId, current.room, current.input_sequence);
  if (
    !question ||
    question.id !== prior.input_id ||
    question.source !== 'desktop' ||
    question.speaker !== 'user' ||
    question.phase !== 'input' ||
    question.task_id !== prior.id ||
    question.sequence >= prior.sequence ||
    !plainDesktopTurn(prior, question) ||
    reply.source !== 'desktop' ||
    reply.speaker !== 'assistant' ||
    reply.phase !== 'output' ||
    reply.task_id !== prior.id ||
    reply.sequence <= prior.sequence ||
    !prior.context_id ||
    reply.derived_from !== prior.context_id
  )
    return null;
  const outputs = db
    .prepare("SELECT count(*) AS n FROM task_messages WHERE task_id=? AND phase='output'")
    .get(prior.id);
  if (outputs.n !== 1 || !completedClarification(db, prior, scope)) return null;
  return {prior, question, reply};
}

function completedClarification(db, prior, scope) {
  const attempts = db
    .prepare(
      "SELECT a.state,a.payload_hash,a.context_id,a.evidence_json,a.ended AS attempt_ended,m.status,m.role_id,m.config_id,m.room,m.source,m.usage_id,m.ended,c.context_id AS recorded_context,c.role_id AS recorded_role FROM task_attempts a LEFT JOIN model_requests m ON m.id=a.request_id LEFT JOIN request_contexts c ON c.request_id=m.id WHERE a.task_id=? AND a.kind='model'"
    )
    .all(prior.id);
  // The checked local question has no model receipt. Its two answer choices
  // still need the same current source proofs below as a legacy model reply.
  if (prior.model_state === 'not_requested') return attempts.length === 0;
  const [attempt] = attempts;
  if (
    attempts.length !== 1 ||
    attempt.state !== 'succeeded' ||
    attempt.status !== 'completed' ||
    attempt.context_id !== prior.context_id ||
    attempt.recorded_context !== prior.context_id ||
    attempt.recorded_role !== scope.roleId ||
    attempt.role_id !== scope.roleId ||
    attempt.config_id !== prior.config_id ||
    attempt.room !== prior.room ||
    attempt.source !== 'desktop' ||
    !attempt.usage_id ||
    !Number.isSafeInteger(attempt.ended) ||
    !Number.isSafeInteger(attempt.attempt_ended) ||
    !/^[a-f0-9]{64}$/.test(attempt.payload_hash)
  )
    return false;
  const evidence = JSON.parse(attempt.evidence_json);
  return evidence?.external === 'response_received' && evidence.local === 'adopted';
}

export function timeClarificationCandidate({
  db,
  scope,
  taskId,
  inputId,
  query,
  candidates,
  readSource,
  maxHistoryChars,
}) {
  const answer = shortAnswer.exec(normalize(query));
  if (!answer || !taskId) return null;
  const previous = precedingTurn(db, scope, taskId, inputId);
  if (!previous) return null;
  const {prior, question, reply} = previous;
  const topic = topicQuestion.exec(normalize(question.content))?.[1];
  const pair = twoOptions.exec(normalize(reply.content));
  if (!topic || genericTopic.test(topic) || !pair) return null;
  const options = pair.slice(1).map(canonical),
    requested = canonical(answer[1]);
  if (options[0].startsWith(options[1]) || options[1].startsWith(options[0]) || !options.includes(requested))
    return null;
  if (question.content.length + reply.content.length > maxHistoryChars) return null;

  // This is a continuation of exactly two agreements, not a search through
  // later changes. A third topical record can revise either option in prose.
  const topical = candidates.filter(
    candidate => candidate.kind === 'personal' && normalize(candidate.memory.content).includes(topic)
  );
  if (topical.length !== 2) return null;
  const optionsByTime = new Map(options.map(option => [option, []]));
  for (const candidate of topical) {
    const content = normalize(candidate.memory.content);
    const matches = [...content.matchAll(timeMention)];
    const leading = initialTime.exec(content);
    const bucket = leading && optionsByTime.get(canonical(leading[1]));
    if (!bucket || matches.length !== 1 || candidate.memory.webDerived) return null;
    bucket.push(candidate);
  }
  if ([...optionsByTime.values()].some(rows => rows.length !== 1)) return null;
  const priorProofs = new Map(
    db
      .prepare('SELECT source_key,version,fingerprint FROM context_sources WHERE context_id=?')
      .all(prior.context_id)
      .map(row => [row.source_key, row])
  );
  for (const [candidate] of optionsByTime.values()) {
    const key = 'M:' + candidate.memory.id;
    if (!sameProof(priorProofs.get(key), candidate.proofs.get(key))) return null;
  }
  const proofs = new Map(),
    user = readSource(question.id, proofs),
    assistant = readSource(reply.id, proofs);
  if (
    user.body !== question.content ||
    assistant.body !== reply.content ||
    user.metadata.speaker !== 'human:local-owner' ||
    assistant.metadata.speaker !== 'role:' + scope.roleId ||
    !proofs.has('D:' + prior.context_id)
  )
    return null;
  const inputProof = JSON.parse(prior.input_json).sourceProof;
  if (
    inputProof?.id !== user.source.id ||
    inputProof.version !== user.source.version ||
    inputProof.hash !== user.source.body_hash
  )
    return null;
  const key = 'S:' + user.source.id;
  if (!sameProof(priorProofs.get(key), proofs.get(key))) return null;
  return {candidate: optionsByTime.get(requested)[0], proofs};
}
