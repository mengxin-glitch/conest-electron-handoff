const sentences = value => value.match(/[^。！？!?；;\n]+(?:[。！？!?；;\n]|$)/gu) || [];
const clauses = sentence => sentence.split(/[,，]/u);
const mountainside = /山边|山坡|山脚|山腰|山上/u;
const picnic =
  /野餐|(?:山边|山坡|山脚|山腰|山上|公园|草地|河边|户外|郊外)(?:附近|里)?(?:一起)?吃(?:便当|盒饭|午饭|午餐)/u;
const afterPicnic = /(?:回家|回来|返程|回程|野餐|吃完|结束)(?:以后|之后|后|再)|饭后/u;
const picnicCheck =
  /(?:检查|核对|确认|查(?:看)?)(?:一下)?(?:餐盒|饭盒|便当盒|餐具|餐垫|野餐垫|防潮垫|野餐篮|水壶|雨具|天气|路线|山路|场地|出发时间)/u;
const coffee = /咖啡|奶泡/u;
const steamWand = /(?:蒸汽(?:喷[嘴头]|管|棒)|打(?:奶)?泡(?:的)?喷[嘴头]|奶泡喷[嘴头])/u;
const cleanWand = String.raw`(?:冲洗|清洗|清洁|洗净|擦拭|擦净|擦干净|擦干|排气|放气)`;
const steamCare = new RegExp(
  `${cleanWand}(?:一下|这根|那根)?${steamWand.source}(?!的)|${steamWand.source}(?:要|得|先|再|就|及时|马上){0,3}${cleanWand}`,
  'u'
);
const fanDevice = /(?:风扇|电扇|落地扇|台扇|吊扇|循环扇)/u;
const beforeSleep = /睡前|(?:就寝|入睡|上床|睡觉)(?:前|先)/u;
const otherSleepTime = /白天|早上|清晨|上午|中午|午间|下午|午睡|起床|睡醒|(?:入睡|就寝|睡着)后|睡觉时/u;
const fanNegation = /不(?:要|用)?|别/u;
const fanSwitch = String.raw`(?:打开|开启|关闭|关掉|关上|[开关])`;
const fanSetting = String.raw`(?:${fanNegation.source}${fanSwitch}|关掉|关闭|关上|关机|关了|打开|开启|开着|开机|开[一二两三低中高]档|调(?:成|到)|定时\s*[\d一二两三四五六七八九十半])`;
const fanAction = new RegExp(
  `${fanDevice.source}(?:也|要|先|再|就|可以|直接){0,3}(?<afterDevice>${fanSetting})|(?<beforeDevice>(?:${fanNegation.source})?${fanSwitch})(?:这台|那台)?${fanDevice.source}`,
  'u'
);
const fanNegationPrefix = new RegExp(`^(?:${fanNegation.source})`, 'u');

function bedtimeFanClauses(sentence) {
  const matches = [];
  let atBedtime = false;
  for (const clause of clauses(sentence)) {
    if (otherSleepTime.test(clause)) atBedtime = false;
    else if (beforeSleep.test(clause)) atBedtime = true;
    if (atBedtime && fanDevice.test(clause)) matches.push(clause);
  }
  return matches;
}

const topics = {
  walking: ['散步', '遛弯', '溜达', '遛达', '走走', '出去转转', '饭后走一圈', '散散步'],
  thermos: ['保温杯', '保温瓶', '热水瓶', '装热茶', '带热茶', '装热水', '保温壶'],
  plant: ['蓝雪花', '盆栽', '花盆', '那株植物', '小植物', '给花', '种花', '养花'],
  watering: ['浇水', '补水', '给花喝水', '浇一浇', '洒点水'],
  lighting: ['台灯', '桌灯', '那盏灯', '窗台的灯', '照明的东西', '玻璃边照明', '床头灯', '小夜灯'],
  rain: ['下雨', '飘雨', '雨天', '下小雨', '落雨', '雨点', '雨水'],
  birthday: ['生日', '生辰', '祝寿', '寿辰', '庆生'],
  signature: ['署名', '落款', '签名', '签名字', '结尾签', '信末写', '信末留名', '结尾写名字'],
  letter: ['回信', '信件', '那封信', '写信', '纸质信', '信纸'],
  cat: ['给猫', '猫咪', '小猫', '猫粮', '猫碗', '养猫'],
  dog: ['给狗', '小狗', '狗狗', '狗粮', '狗碗', '养狗'],
  postbox: ['邮筒', '邮桶', '寄信箱', '投信箱', '邮政信箱'],
  storage: ['收纳盒', '储物箱', '储藏箱', '收东西的盒子', '杂物盒'],
  supplies: ['备用电池', '备用电源', '替换电池', '备用电芯'],
  shopping: ['买菜', '菜市场', '早市', '趁早去采购'],
  copying: ['复印', '影印', '复印件', '复印一份'],
  key: ['钥匙', '门钥匙', '开锁的东西', '开门那把'],
  photos: ['照片', '相片', '合照', '合影', '相册', '影集', '相簿'],
  bicycleTire: [
    /(?:自行车|单车|脚踏车|山地车)的?(?:[前后]轮)?(?:轮胎|车胎|外胎|内胎|前胎|后胎|胎压|胎(?=没气|漏气|瘪))/u,
  ],
  bedtimeFan: [
    value => fanDevice.test(value) && sentences(value).some(sentence => bedtimeFanClauses(sentence).length > 0),
  ],
  picnic: [picnic],
  mountainsidePicnic: [
    value => mountainside.test(value) && sentences(value).some(line => mountainside.test(line) && picnic.test(line)),
  ],
  coffeeSteam: [
    value => steamWand.test(value) && sentences(value).some(line => coffee.test(line) && steamWand.test(line)),
  ],
};
const hasTopic = (value, aliases) =>
  aliases.some(alias => {
    if (typeof alias === 'string') return value.includes(alias);
    if (typeof alias === 'function') return alias(value);
    return alias.test(value);
  });
const requiredTopics = new Set(['bicycleTire', 'bedtimeFan', 'picnic', 'mountainsidePicnic', 'coffeeSteam']);

const price = /[\d零一二三四五六七八九十百千万]+(?:\.\d+)?\s*(?:元|块钱|块|人民币)/u;
const facets = [
  [
    /谁(?:送|赠|给我的|给的|挑的|买的)|(?:哪位|什么人).{0,5}(?:送|给|买)|送(?:它|这个|那个)的人/u,
    /赠送|送给|是[^，。？?]{1,20}送的|[^，。？?]{1,12}给我的|[^，。？?]{1,12}买的/u,
  ],
  [/多少钱|卖多少|价格|花了多少|什么价/u, price],
  [/什么颜色|哪种颜色|哪款颜色|什么色/u, /[红橙黄绿蓝紫黑白灰银金粉青棕褐米]色/u],
  [/几分糖|多少糖|什么甜度|哪种甜度/u, /(?:[一二三四五六七八九十零两\d]{1,3}分|无|半|微|全)糖|不(?:加|放)糖/u],
  [
    /(?:放|挪|摆|收|搁|移)(?:在|到|去|进)?哪(?:儿|里|边|个地方|一层|个柜)?|搁.{0,4}哪[儿里]/u,
    /(?:放在|放进|收进|装进|挪到|挪去|移到|收到|存到|搁在|摆在|在)[^？?。！？]{1,24}(?:里|边|旁|上|下|间|层|柜|架|窗台|桌|抽屉|包)|(?:收进|装进|放进|夹进)[^？?。！？]{0,24}(?:相册|影集|相簿)/u,
  ],
  [
    /几点|哪个时间点/u,
    /(?:[01]?\d|2[0-3])[:：]\d{2}|[一二三四五六七八九十两\d]{1,3}点(?:半|[一二三四五六七八九十\d]+分)?/u,
  ],
  [/署名|落款|签.{0,3}(?:啥|什么)|信末.{0,3}名字/u, /(?:署名|落款|签名|写作|签的是)[^？?。！？]{2,24}/u],
  [
    /什么牌子|哪个牌子|什么品牌|哪个品牌|什么型号|哪款型号/u,
    /(?:品牌是|牌子是|型号是|牌的|型号[:：])[^？?。！？]{1,24}|[a-zA-Z]+-?\d+[a-zA-Z0-9-]*/u,
  ],
  [
    /几号|哪一天|哪天|周几|星期几/u,
    /(?:周|星期|礼拜)[一二三四五六日天]|[\d一二三四五六七八九十]{1,3}月[\d一二三四五六七八九十]{1,3}(?:日|号)/u,
  ],
  [/什么材质|用什么做的|什么材料|哪种材质/u, /不锈钢|陶瓷|玻璃制|玻璃做的|塑料制|竹制|木制|棉质|亚麻|皮革/u],
  [
    /(?:怎么|如何)(?:修|补胎)|用什么(?:修|补胎)/u,
    /(?:用|拿)[^，,。！？\n]{0,12}(?:修补套件|补胎片|补胎工具)|(?:先|再|就|可以)(?:补胎|换[内外]胎|补气|充气|打气)|(?:更换|换上)[内外]胎/u,
    'bicycleTire',
  ],
  [
    /(?:怎么|如何)(?:办|处理|设置|开|关|调)|(?:要不要|还要|需要|该不该)[开关]|(?:该|要)[开关].{0,4}吗|开还是关|关还是开/u,
    fanAction,
    'bedtimeFan',
  ],
  [/(?:查(?:看)?|检查|确认|核对)(?:一下)?(?:什么|哪些|哪一项)|(?:怎么|如何)准备/u, picnicCheck, 'picnic'],
  [/(?:怎么|如何)(?:办|弄|处理|清洁|清洗|冲洗|维护|保养)|(?:要|该)(?:再)?(?:怎样|做什么)/u, steamCare, 'coffeeSteam'],
];

export function requestedDetails(query) {
  return facets
    .filter(([question, , concept]) => question.test(query.value) && (!concept || query.concepts.includes(concept)))
    .map(([, evidence]) => evidence);
}

export function sharesRequiredTopic(query, doc) {
  if (query.some(topic => requiredTopics.has(topic) && !doc.includes(topic))) return false;
  return query.length !== 1 || query[0] !== 'photos' || doc.includes('photos');
}

export function assertedSentences(body) {
  return sentences(body).filter(
    line =>
      !/[?？]/u.test(line) &&
      !/不知道|不清楚|待定|没记|没有记录|可能|似乎|猜|谁送|哪位|多少钱|什么颜色|放(?:在)?哪|挪到哪|挪去哪|几点|什么时间/u.test(
        line
      )
  );
}

function supportingClauses(pattern, assertions, concepts) {
  if (pattern === price && concepts.includes('bicycleTire'))
    return assertions.flatMap(clauses).filter(clause => hasTopic(clause, topics.bicycleTire));
  if (pattern === fanAction) return assertions.flatMap(bedtimeFanClauses);
  if (pattern === picnicCheck) {
    const topic = concepts.includes('mountainsidePicnic') ? 'mountainsidePicnic' : 'picnic';
    return assertions
      .filter(sentence => hasTopic(sentence, topics[topic]))
      .flatMap(clauses)
      .filter(clause => !afterPicnic.test(clause));
  }
  if (pattern === steamCare)
    return assertions.filter(sentence => hasTopic(sentence, topics.coffeeSteam)).flatMap(clauses);
  return assertions;
}

export function detailsSupported(required, body, concepts) {
  if (!required.length) return true;
  const assertions = assertedSentences(body);
  return required.every(pattern => supportingClauses(pattern, assertions, concepts).some(line => pattern.test(line)));
}

function fanPower(clause) {
  const match = fanAction.exec(clause)?.groups;
  const phrase = match?.afterDevice ?? match?.beforeDevice;
  if (!phrase) return null;
  const action = phrase.replace(fanNegationPrefix, '');
  if (/^(?:打开|开)/u.test(action)) return action === phrase ? 'on' : 'off';
  if (action.startsWith('关')) return action === phrase ? 'off' : 'on';
  return null;
}

function conflictingFanPower(relevant) {
  const powers = new Set();
  for (const {doc} of relevant) {
    for (const clause of assertedSentences(doc.value).flatMap(bedtimeFanClauses)) {
      const power = fanPower(clause);
      if (power) powers.add(power);
    }
  }
  return powers.size > 1;
}

export function hasRecallTopic(value) {
  return Object.values(topics).some(aliases => hasTopic(value, aliases));
}

export function matchingRecallTopics(value) {
  return Object.entries(topics)
    .filter(([, aliases]) => hasTopic(value, aliases))
    .map(([name]) => name);
}

export function needsTopicMatch(concepts) {
  return concepts.some(topic => requiredTopics.has(topic));
}

export function hasConflictingDetails(relevant, needed) {
  return needed.includes(fanAction) && conflictingFanPower(relevant);
}
