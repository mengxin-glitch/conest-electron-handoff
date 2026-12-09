// Local ranking only: callers must validate scope, sources and grants first.
const segmenter = new Intl.Segmenter('zh', {granularity: 'word'});
const normalize = value =>
  String(value ?? '')
    .normalize('NFKC')
    .toLowerCase();
const common = new Set([
  '的',
  '了',
  '是',
  '我',
  '你',
  '我们',
  '什么',
  '怎么',
  '那个',
  '这个',
  '一下',
  '请',
  '还',
  '记得',
  '吗',
  '呢',
  'the',
  'a',
  'an',
  'is',
  'do',
  'you',
  'what',
  'remember',
]);
export function rankMemories(records, query) {
  const terms = [
    ...new Set(
      [...segmenter.segment(normalize(query).slice(0, 10000))]
        .filter(s => s.isWordLike)
        .map(s => s.segment)
        .filter(s => !common.has(s))
    ),
  ].slice(0, 64);
  const docs = records.map(r => ({...r, normalized: normalize(r.memory.content)}));
  const weights = terms.map(term => ({
    term,
    weight: Math.log(1 + docs.length / (1 + docs.filter(d => d.normalized.includes(term)).length)),
  }));
  return docs
    .map(({normalized, ...r}) => ({
      ...r,
      score: weights.reduce((n, t) => n + (normalized.includes(t.term) ? t.weight : 0), 0),
    }))
    .sort(
      (a, b) => b.score - a.score || b.memory.recordedAt - a.memory.recordedAt || a.memory.id.localeCompare(b.memory.id)
    );
}
export function selectMemories(ranked, limit = 12) {
  const personal = ranked.filter(r => r.kind === 'personal'),
    shared = ranked.filter(r => r.kind === 'shared');
  const selected =
    personal.length && shared.length
      ? [...personal.slice(0, limit / 2), ...shared.slice(0, limit / 2)]
      : ranked.slice(0, limit);
  const chosen = new Set(selected);
  for (const candidate of ranked)
    if (selected.length < limit && !chosen.has(candidate)) {
      selected.push(candidate);
      chosen.add(candidate);
    }
  return selected.sort((a, b) => ranked.indexOf(a) - ranked.indexOf(b));
}
