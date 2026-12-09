// Pure group policy. All identities/eligibility facts must come from
// trusted persisted state and the adapter, never from model-generated fields.
const clean = x =>
  String(x ?? '')
    .normalize('NFKC')
    .trim();
const unique = x => [...new Set(x)];
const rolesForAccounts = (roles, accounts) => unique(roles.filter(r => accounts.includes(r.selfId)).map(r => r.id));
function leadingAlias(text, roles) {
  let rest = clean(text),
    ids = [];
  for (let i = 0; i < roles.length + 1; i++) {
    const matches = [];
    for (const r of roles)
      for (const name of unique([r.name, ...(r.aliases || [])].map(clean).filter(Boolean))) {
        const forms = rest.startsWith('@') ? ['@' + name] : i === 0 ? [name] : [];
        for (const form of forms)
          if (rest === form || (rest.startsWith(form) && /^[\s,:]/.test(rest.slice(form.length))))
            matches.push({id: r.id, length: form.length});
      }
    if (!matches.length) break;
    const length = Math.max(...matches.map(m => m.length));
    ids.push(...matches.filter(m => m.length === length).map(m => m.id));
    rest = rest.slice(length).replace(/^[\s,:]+/, '');
    if (!rest.startsWith('@')) break;
  }
  return {ids: unique(ids), unresolved: rest.startsWith('@')};
}
export function selectResponder({scene, event, roles, now}) {
  const decide = (reason, roleId = null) => ({
    reason,
    roleId,
    sceneId: scene.id,
    sceneVersion: scene.version,
    ingressEpoch: scene.ingressEpoch,
    eventKey: event.key,
  });
  if (
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(scene.version) ||
    new Set(roles.map(r => r.id)).size !== roles.length
  )
    return decide('INVALID_FACTS');
  if (scene.state !== 'active' || scene.paused || !scene.enabled) return decide('SCENE_DISABLED');
  if (event.bindingId !== scene.ingressBindingId || event.ingressEpoch !== scene.ingressEpoch)
    return decide('OBSERVER_ONLY');
  if (event.postType !== 'message' || event.kind !== 'group' || event.groupId !== scene.groupId || !event.key)
    return decide('EVENT_UNVERIFIED');
  if (!event.senderVerified || event.botMarker || scene.controlledAccounts.includes(event.senderId))
    return decide('NON_HUMAN_TRIGGER');
  if (!clean(event.text) && !event.hasImages) return decide('EMPTY_INPUT');
  if (event.atAll || event.multiRequested) return decide('MULTI_NOT_ENABLED');
  const alias = leadingAlias(event.text, roles);
  let targets = [],
    directed = false;
  if (event.explicitRoleId) {
    targets = [event.explicitRoleId];
    directed = true;
  } else if (event.mentions?.length) {
    targets = rolesForAccounts(roles, event.mentions);
    directed = true;
    if (!targets.length) return decide('OTHER_ADDRESSEE');
  } else if (alias.ids.length || alias.unresolved) {
    targets = alias.ids;
    directed = true;
    if (alias.unresolved) return decide('ADDRESSEE_UNRESOLVED');
  } else if (event.reply) {
    directed = true;
    if (!event.reply.verified || event.reply.groupId !== scene.groupId) return decide('REFERENCE_UNVERIFIED');
    targets = event.reply.roleId ? [event.reply.roleId] : [];
  }
  // A shared account needs an explicit role name in the current human text.
  if (
    unique(event.mentions || []).length === 1 &&
    targets.length > 1 &&
    alias.ids.length === 1 &&
    targets.includes(alias.ids[0])
  )
    targets = alias.ids;
  if (directed && targets.length !== 1) return decide(targets.length ? 'ADDRESSEE_AMBIGUOUS' : 'OTHER_ADDRESSEE');
  const ready = r =>
    r.active &&
    r.participating &&
    r.modelConfigured &&
    r.routeWritable &&
    r.budgetEligible &&
    !r.paused &&
    Number.isSafeInteger(r.lastSelectedAt) &&
    r.lastSelectedAt <= now &&
    now - r.lastSelectedAt >= (scene.cooldownMs || 0);
  if (directed) {
    const target = roles.find(r => r.id === targets[0]);
    return target && ready(target) ? decide('DIRECTED', target.id) : decide('TARGET_UNAVAILABLE');
  }
  if (!scene.unaddressed) return decide('UNADDRESSED_DISABLED');
  const candidates = roles.filter(ready);
  if (!candidates.length) return decide('NO_ELIGIBLE_ROLE');
  const text = clean(event.text).toLocaleLowerCase(),
    score = r =>
      (r.topics || [])
        .map(clean)
        .filter(Boolean)
        .filter(t => text.includes(t.toLocaleLowerCase())).length;
  candidates.sort(
    (a, b) =>
      score(b) - score(a) || (a.lastSelectedSequence || 0) - (b.lastSelectedSequence || 0) || a.id.localeCompare(b.id)
  );
  return decide('ORDINARY', candidates[0].id);
}
