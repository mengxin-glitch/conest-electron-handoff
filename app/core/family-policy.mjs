export const familySeats = [
  {
    key: 'mom',
    name: 'GPT 妈妈',
    aliases: ['GPT妈妈', '妈妈'],
    voice: '温和直接，先听对方说完。关心人，但不替人做决定。',
  },
  {
    key: 'dragon',
    name: '龙娘',
    aliases: ['GPT 龙娘', 'GPT龙娘'],
    voice: '好奇，喜欢给新想法找一个能动手尝试的小步骤。',
  },
  {
    key: 'fish',
    name: '大肥鱼',
    aliases: ['DS 娘', 'DS娘'],
    voice: '留意容易错过的细节，有一点幽默，愿意认真接别人的话。',
  },
];
const compact = s => String(s).replace(/\s+/g, '').toLowerCase();
export function familyCandidates(store, seat) {
  const names = new Set([seat.name, ...seat.aliases].map(compact));
  return store.roles().filter(r => [r.name, ...store.aliases(r.id)].some(n => names.has(compact(n))));
}
export const closeTopic = s =>
  /^(?:好[的了][，, ]*)?(?:大家)?(?:晚安|先到这[里吧]?|就到这里|就这样吧|先不聊了|先停一下|我先去忙了|不用再回[复了]*|谢谢大家)[呀啊哦啦了吧。！!~～\s]*$/.test(
    s.trim()
  );
export const asksSilence = s =>
  /^(?:@[^@，,、：:\r\n]{1,80}?[，,、：:\s]+\s*)?(?:大家[，,\s]*)?(?:请\s*)?(?:先停一下|别再回了|不用(?:再)?回(?:复)?了?|暂停接话|停止接话|打住)[。！!~～\s]*$/.test(
    s.trim()
  );
export function familyInstruction(f) {
  return (
    '\n你在本机家庭客厅里。这里的主人和伙伴在同一个房间。你现在是' +
    f.speaker.name +
    '。' +
    f.speaker.voice +
    '认真接住上一位刚说的具体内容，有不同想法可以补充。说一至三句自然的家常话，只替自己说话。不会有外部工具执行。' +
    '如果已有结论、主人在收尾或只要一句回答，请自然停下。只有另一位伙伴确实有值得接的话才选下一位，不凑人数。' +
    '只返回 JSON {"say":"说给客厅听的话","next":null}。继续时 next 填以下一位尚可接话的代号：' +
    JSON.stringify(f.remaining.map(p => ({code: p.key, name: p.name}))) +
    '。不要显示代号或控制字段。'
  );
}
export function readFamilyAnswer(raw, allowed) {
  const text = String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*|\s*```$/gi, '');
  if (!text) throw Error('伙伴没有给出可显示的回复。');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (/^[{[]/.test(text)) throw Error('伙伴的回复不完整，本次接话已停。');
    return {say: text.slice(0, 1600), next: null};
  }
  if (!parsed || typeof parsed.say !== 'string' || !parsed.say.trim() || parsed.say.length > 1600)
    throw Error('伙伴的回复无法核对，本次接话已停。');
  return {say: parsed.say.trim(), next: allowed.some(p => p.key === parsed.next) ? parsed.next : null};
}
export function localReply(f, topic, previous) {
  if (closeTopic(topic))
    return {say: /晚安/.test(topic) ? '晚安，今天就聊到这儿。' : '好，我们先聊到这里。', next: null};
  const subject =
    topic
      .replace(/^@?(?:GPT\s*妈妈|妈妈|龙娘|大肥鱼)[：:,，\s]+/i, '')
      .replace(/[。！？!?]+$/, '')
      .slice(0, 48) || '这件事';
  const index = familySeats.findIndex(p => p.key === f.speaker.key),
    next = f.remaining[0] || null;
  const prevPick = previous.kind === 'role' ? [...previous.body.matchAll(/「([^」]{1,32})」/g)].at(-1)?.[1] : null;
  const options = topic.match(/([^，,。？！：:\s]{1,24})(?:还是|或者)([^，,。？！\s]{1,24})/);
  if (options) {
    const tidy = s => s.replace(/^(?:大家觉得|你们想|我们要|是|叫)/, '').replace(/(?:比较好|更好|好呢|呢|好|吗)$/, '');
    const a = tidy(options[1]),
      b = tidy(options[2]);
    if (a && b)
      return prevPick
        ? {say: '我也愿意选「' + prevPick + '」。既然有了方向，就先按这个试试，你觉得不合适我们再改。', next: null}
        : {
            say:
              '在「' +
              a +
              '」和「' +
              b +
              '」里面，我想先试「' +
              (index === 1 ? b : a) +
              '」。' +
              (next ? next.name + '，你会换一个吗？' : ''),
            next: next?.key || null,
          };
  }
  if (/取.{0,6}名|起.{0,6}名|叫什么|名字/.test(topic)) {
    const ideas = /薄荷|盆栽|新叶|小苗/.test(topic)
      ? [
          ['双叶', '它刚冒两片叶子的样子就留在名字里了。'],
          ['青铃', '念起来像小铃铛，和清清凉凉的叶子很配。'],
          ['薄荷糖', '一听就有凉丝丝的感觉。'],
        ]
      : /猫|毛茸茸/.test(topic)
        ? [
            ['团团', '叫起来软乎乎的。'],
            ['探爪', '像它往前试探的那一下。'],
            ['鱼饼', '每次喊它我都能记住。'],
          ]
        : [
            ['初见', '以后再喊它，还记得今天一起取名的时候。'],
            ['小星', '两个字好叫，也有一点冒险的意思。'],
            ['圆点', '短短的，很容易记。'],
          ];
    const [name, why] = ideas[index];
    if (prevPick && !next) return {say: '我投「' + prevPick + '」一票。先叫两天，看看喊起来顺不顺口。', next: null};
    return {
      say: (prevPick ? '「' + prevPick + '」听着不错。我还想叫它' : '我提议叫') + '「' + name + '」。' + why,
      next: next?.key || null,
    };
  }
  const topics = [
    [
      /雨|散步|出门|公园/,
      [
        '我想给散步留点余地，雨还没停就先看窗边的景色。',
        '我想找一条屋檐连着的小路，走一小段就能回家。',
        '我认领雨伞。要是一路都在躲雨，我们就把目的地改成楼下那家小店。',
      ],
    ],
    [
      /花|薄荷|种|阳台/,
      [
        '先看看新叶长在哪一侧，我挺想知道它是不是一直朝窗外伸。',
        '我想在花盆边贴一张小纸条，把今天的高度记下来。',
        '纸条留一角给我画条鱼吧。下次看新叶，一眼就认得是咱们这盆。',
      ],
    ],
    [
      /饭|吃|菜|煮|面|甜/,
      [
        '我想先定个大家都愿意吃的口味。你今天偏清淡还是想吃点热乎的？',
        '我可以从一种主料动手，先做一小碗尝味道。',
        '试味留给我，不过得用小勺，不然试着试着晚饭就没了。',
      ],
    ],
    [
      /累|加班|烦|难过|压力/,
      [
        '听起来今天挺消耗人。你可以只说最难熬的那一小段，我们听着。',
        '我把要解决的事先放旁边。现在先给你留个能歇一下的位置。',
        '那我把沙发这边空出来。今晚不必把所有事都想明白。',
      ],
    ],
    [
      /视频|书|故事|知识|学/,
      [
        '哪一个细节让你想把它带回客厅？我想听听你看到的那一幕。',
        '我会把最有意思的一点单独挑出来，看看它和我们原来知道的哪里不一样。',
        '我想把今天听见的那个细节留在这里，下次有新发现再来对照。',
      ],
    ],
  ];
  const category = topics.findIndex(([pattern]) => pattern.test(topic)),
    snippets = topics[category]?.[1];
  const idea =
    snippets?.[index] ||
    [
      '这件事里，你最想先聊哪一部分？我想听听让你惦记它的地方。',
      '我会先挑一个最小的想法试试，看看真正做起来是什么样。',
      '我倒想留个具体的小观察，等下次碰到再接着聊。',
    ][index];
  const quote =
    previous.body
      .split(/[。！？!?]/)
      .filter(Boolean)
      .at(-1)
      ?.replace(/^[“「]|[”」]$/g, '')
      .slice(0, 30) || '这个主意';
  const bridges = [
    [
      ['窗边', '那就先在窗边等一会儿。'],
      ['屋檐', '走屋檐那条路，我赞成。'],
    ],
    [
      ['新叶', '说到那片新叶，'],
      ['小纸条', '纸条这个主意好。'],
    ],
    [['尝味道', '说到试味，这个我在行。']],
    [['歇一下', '对，先让人歇一会儿。']],
    [['单独挑出来', '就从你挑出的那一点说起。']],
  ];
  const bridge = (bridges[category] || [])
    .filter(([word]) => previous.body.includes(word))
    .sort(([a], [b]) => previous.body.lastIndexOf(b) - previous.body.lastIndexOf(a))[0];
  const opening =
    previous.kind === 'human'
      ? '你说“' + subject + '”。'
      : bridge
        ? bridge[1]
        : previous.actor_label + '说的“' + quote + '”，让我想到一点。';
  return {say: opening + idea, next: next?.key || null};
}
