const quiet =
  /^(?:(?:我(?:现在|就)?(?:只)?想|想|让我|陪我|我先|先)?(?:安静|静(?:一静|静))(?:一?会儿?|一下)?|陪我坐(?:坐|一?会儿?|一下))(?:就好|就行|吧)?$/u;
const sleep = /^(?:晚安[呀啊哦啦咯]?|(?:我)?(?:先|要|该)?(?:去)?睡(?:觉)?[了啦咯])$/u;
const close =
  /^(?:今天|我们)?就?先?(?:聊到|说到|到)(?:这里|这儿|这)(?:吧|好了)?$|^(?:明天|改天|回头|待会儿)再聊(?:吧|啦)?$/u;
const limit = /^(?:也)?(?:不用|不必|不要|别)(?:给(?:我)?建议|追问|问(?:我)?为什么)$/u;
const listen = /^(?:请)?(?:你)?(?:先听我说(?:完)?|先让我(?:把话)?说完)(?:吧)?$/u;
const quotedSpeech = /“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"|`[^`]*`/gu;
const tired =
  /^(?:我(?:今天|现在|这会儿)?|(?:今天|现在|这会儿)(?:我)?)?(?:真的|有一点|有点儿?|有些|还挺|挺|蛮|很)?(?:累(?:了|的|得慌)?|疲惫|没什么精神)(?:呀|啊|呢)?[。！!]*$/u;
const day = String.raw`(?:今天(?:晚些时候|晚上)?|明天(?:早上|上午|下午|晚上)?|后天(?:早上|上午|下午|晚上)?|明早|明晚)`;
const time = String.raw`(?:[零一二两三四五六七八九十\d]{1,3}点(?:整|半|[\d一二两三四五六七八九十]{1,3}分)?|[0-2]?\d:[0-5]\d)`;
const timedReminder = new RegExp(
  String.raw`^(?:请|你(?:能不能|可以|能))?(?:帮我)?(?<when>${day}(?:${time})?)提醒我(?<subject>[\p{Script=Han}\d]{1,32})(?:[。！!]|吗[？?])?$`,
  'u'
);
const physicalRequest = new RegExp(
  String.raw`^(?:请|(?:你)?(?:能不能|可以|能))?(?:${day})?(?:帮|替)我(?:${day})?(?<action>给[\p{Script=Han}]{1,16}浇(?:[一二两三四五六七八九十半\d]{1,3}(?:勺|杯))?水|(?:去|下楼)?(?:拿|取)快递)(?:吧[。！!]?|吗[？?]?|[。！!？?])?(?<worried>\s*我(?:有点)?怕忘了[。！!]?)?$`,
  'u'
);

function quietClauses(text) {
  if (/[?？]/u.test(text)) return [];
  return text
    .normalize('NFKC')
    .split(/[,.!。！\n]+/u)
    .map(clause => clause.trim())
    .filter(clause => clause && !limit.test(clause));
}

function acknowledgePresence(clauses) {
  return clauses.length && clauses.every(clause => quiet.test(clause)) ? '好，我在。' : null;
}

function acknowledgeListening(text) {
  const unquoted = text.normalize('NFKC').replace(quotedSpeech, '…');
  if (/[“”‘’「」『』"`]/u.test(unquoted)) return null;
  const request = unquoted
    .split(/[。.!;\r\n]+/u)
    .map(quietClauses)
    .findLast(clauses => clauses.length);
  return request?.length === 1 && listen.test(request[0]) ? '好，我在听。' : null;
}

export function quietPresence(text) {
  return acknowledgePresence(quietClauses(text));
}

export function acknowledgeTiredness(text) {
  return tired.test(text.trim()) ? '辛苦了，先歇会儿。' : null;
}

function quietReply(text) {
  const request = quietClauses(text);
  if (!request.length) return null;
  if (request.every(clause => sleep.test(clause) || close.test(clause)))
    return request.some(clause => sleep.test(clause)) ? '晚安。' : '好，回头聊。';
  return acknowledgePresence(request) || acknowledgeListening(text) || acknowledgeTiredness(text);
}

function practicalReply(text) {
  const reminder = timedReminder.exec(text)?.groups;
  if (reminder) return `可以在手机上设个提醒，写「${reminder.when}${reminder.subject}」。`;
  const physical = physicalRequest.exec(text)?.groups;
  if (!physical) return null;
  const action = physical.action.endsWith('快递') ? '取快递' : '浇水';
  return `我没法替你${action}。${physical.worried ? '怕忘的话，可以在手机上设个提醒。' : ''}`;
}

export function localDesktopReply({source, room, storyId, action, family, images, text}) {
  if (source !== 'desktop' || room !== 'desktop' || storyId !== null || action || family || images?.length) return null;
  return quietReply(text) || practicalReply(text.normalize('NFKC').trim());
}
