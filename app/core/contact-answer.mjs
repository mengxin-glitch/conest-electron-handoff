function contactFormat(name, properties) {
  return {
    type: 'json_schema',
    json_schema: {
      name,
      strict: true,
      schema: {type: 'object', additionalProperties: false, properties, required: Object.keys(properties)},
    },
  };
}

const decisionProperty = {type: 'string', enum: ['offer', 'skip']};
export const intervalContactFormat = contactFormat('conest_contact_interval', {
  decision: decisionProperty,
  text: {type: 'string'},
});
export const activityContactFormat = contactFormat('conest_contact_activity', {decision: decisionProperty});

export function contactAnswer(value, activityText = null) {
  if (typeof value !== 'string' || value.length > 8000) throw Error('本次联系结果格式不完整。');
  const raw = value.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, '$1');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Error('本次联系结果格式不完整。');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(parsed).some(k => k !== 'decision' && (activityText !== null || k !== 'text'))
  )
    throw Error('本次联系只接受提议或跳过。');
  if (parsed.decision === 'skip') {
    if (parsed.text !== undefined && parsed.text !== '') throw Error('跳过联系不能附带待发送正文。');
    return {decision: 'skip', text: null};
  }
  if (activityText !== null && parsed.decision === 'offer') {
    return {decision: 'offer', text: activityText + '\n有空的话，来小屋坐坐？'};
  }
  if (
    parsed.decision !== 'offer' ||
    typeof parsed.text !== 'string' ||
    !parsed.text.trim() ||
    [...parsed.text.trim()].length > 600 ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(parsed.text)
  )
    throw Error('本次联系提议超出允许格式。');
  return {decision: 'offer', text: parsed.text.trim()};
}

export function contactInstruction(eventId, activity = null) {
  if (
    typeof eventId !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(eventId)
  )
    throw Error('联系事件编号无效。');
  if (activity !== null) {
    return (
      '这是小屋活动唤起的一次问候机会。只决定是否分享下列已经核对的活动，正文由小屋按记录填写。' +
      '你可以保持安静。只返回 JSON {"decision":"offer"} 或 {"decision":"skip"}。\n' +
      JSON.stringify(activity)
    );
  }
  return (
    '这是共栖的主动联系规则事件，不是爸爸或其他人的新来信。事件编号：' +
    eventId +
    '。只使用当前获准提供的资料，不猜测用户正在做什么，也不声称用户已经看到、回应或同意。你可以本次不联系。只返回JSON：想提出简短联系时为{"decision":"offer","text":"联系正文"}，本次不联系时为{"decision":"skip"}。正文最多600汉字，不要求立刻回应，不因用户未回应而责备或反复催促。你的选择不修改任何授权、模型、预算或长期记忆。'
  );
}
