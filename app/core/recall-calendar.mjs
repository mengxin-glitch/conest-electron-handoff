import {assertedSentences} from './recall-topic-evidence.mjs';

const weekday = '(?:星期|礼拜|周)[一二三四五六日天](?:清早|清晨|早晨|早上|上午|中午|午后|下午|傍晚|晚上|夜里)?';
const timePattern = new RegExp(weekday, 'gu');
const reschedule = new RegExp(
  `(?:从|原定|原本是|本来是)${weekday}[\\s,，、]*(?:改到|改为|移到|提前到|推迟到)(${weekday})`,
  'u'
);
const canonicalTime = value =>
  value
    .replace(/^(?:星期|礼拜)/u, '周')
    .replace('周天', '周日')
    .replace(/清早|清晨|早晨|早上/u, '上午')
    .replace('午后', '下午')
    .replace('夜里', '晚上');

export const recallWeekdays = value => [...new Set((value.match(timePattern) || []).map(canonicalTime))];

export function effectiveRecallWeekdays(value) {
  const rescheduled = reschedule.exec(value)?.[1];
  return rescheduled ? [canonicalTime(rescheduled)] : recallWeekdays(value);
}

const date = String.raw`(?<![\d０-９年])(?:([\d０-９]{4})年)?([\d０-９]{1,2})月([\d０-９]{1,2})[日号](清早|清晨|早晨|早上|上午|中午|午后|下午|傍晚|晚上|晚间|夜里)?`;
const datePattern = new RegExp(date, 'gu');
const moved = new RegExp(`(?:从|原定|原本是|本来是)${date}[\\s,，、]*(?:改到|改为|移到|提前到|推迟到)${date}`, 'u');

const partOfDay = new Map([
  ['清早', '上午'],
  ['清晨', '上午'],
  ['早晨', '上午'],
  ['早上', '上午'],
  ['午后', '下午'],
  ['晚间', '晚上'],
  ['夜里', '晚上'],
]);

function parsedDate([year, month, day, part]) {
  return {
    year: year?.normalize('NFKC'),
    month: Number(month.normalize('NFKC')),
    day: Number(day.normalize('NFKC')),
    part: partOfDay.get(part) ?? part,
  };
}

function sameDate(requested, known) {
  return (
    requested.day === known.day &&
    requested.month === known.month &&
    (!requested.year || requested.year === known.year) &&
    (!requested.part || requested.part === known.part)
  );
}

export function recallCalendarDates(value) {
  const seen = new Map();
  for (const match of value.matchAll(datePattern)) {
    const date = parsedDate(match.slice(1));
    seen.set(JSON.stringify(date), date);
  }
  return [...seen.values()];
}

function matchingParts(line, requested) {
  const changed = moved.exec(line);
  const stamps = [...line.matchAll(datePattern)];
  if (changed && stamps.length === 2) return sameDate(requested, parsedDate(changed.slice(5))) ? [line] : [];
  return stamps.flatMap((stamp, index) => {
    if (!sameDate(requested, parsedDate(stamp.slice(1)))) return [];
    if (stamps.length === 1) return [line];
    const excerpt = line.slice(index === 0 ? 0 : stamp.index, stamps[index + 1]?.index).trim();
    return [excerpt.replace(/[,，、]\s*$/u, '')];
  });
}

export function recallCalendarEvidence(value, requested) {
  return assertedSentences(value).flatMap(line => matchingParts(line.trim(), requested));
}
