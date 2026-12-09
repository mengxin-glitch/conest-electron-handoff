const cache = new Map();
function zoneName(value) {
  if (
    typeof value !== 'string' ||
    value.length > 80 ||
    !(value === 'UTC' || /^[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)+$/.test(value))
  )
    throw Error('请选择有效时区。');
  try {
    return new Intl.DateTimeFormat('en', {timeZone: value}).resolvedOptions().timeZone;
  } catch {
    throw Error('请选择有效时区。');
  }
}
function formatter(zone) {
  zone = zoneName(zone);
  if (!cache.has(zone))
    cache.set(
      zone,
      new Intl.DateTimeFormat('en-CA', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        calendar: 'iso8601',
        numberingSystem: 'latn',
      })
    );
  return cache.get(zone);
}
export function localTime(now, zone) {
  if (!Number.isSafeInteger(now) || now < 0 || now > 8640000000000000 - 259200000) throw Error('本机时间无效。');
  const fields = Object.fromEntries(
    formatter(zone)
      .formatToParts(now)
      .map(p => [p.type, p.value])
  );
  return {
    day: fields.year + '-' + fields.month + '-' + fields.day,
    time: fields.hour + ':' + fields.minute,
    minute: Number(fields.hour) * 60 + Number(fields.minute),
  };
}
function clockMinute(value) {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw Error('时间格式须为 HH:mm。');
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}
export function preferences(input) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some(
      k => !['timeZone', 'start', 'end', 'minIntervalMinutes', 'dailyLimit', 'trigger'].includes(k)
    )
  )
    throw Error('联系设置包含未知项目。');
  const zone = zoneName(input.timeZone),
    start = clockMinute(input.start),
    end = clockMinute(input.end);
  if (start === end) throw Error('开始和结束时间不能相同。');
  if (
    !Number.isSafeInteger(input.minIntervalMinutes) ||
    input.minIntervalMinutes < 30 ||
    input.minIntervalMinutes > 10080
  )
    throw Error('联系间隔须为30分钟至7天。');
  if (!Number.isSafeInteger(input.dailyLimit) || input.dailyLimit < 1 || input.dailyLimit > 6)
    throw Error('每天最多一至六次联系机会。');
  if (Object.hasOwn(input, 'trigger') && !['allowed_interval', 'home_activity'].includes(input.trigger))
    throw Error('请选择受支持的问候时机。');
  return {
    timeZone: zone,
    start: input.start,
    end: input.end,
    minIntervalMinutes: input.minIntervalMinutes,
    dailyLimit: input.dailyLimit,
    ...(input.trigger ? {trigger: input.trigger} : {}),
  };
}
export function inWindow(now, policy) {
  const minute = localTime(now, policy.timeZone).minute,
    start = clockMinute(policy.start),
    end = clockMinute(policy.end);
  if (start === end) return false;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}
export function nextLocalDay(now, zone) {
  const day = localTime(now, zone).day;
  let low = now,
    high = now + 21600000;
  while (localTime(high, zone).day === day) {
    high += 21600000;
    if (high - now > 259200000) throw Error('无法确定下一个本地日界。');
  }
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    if (localTime(mid, zone).day === day) low = mid;
    else high = mid;
  }
  return high;
}
export function quotaPeriod(now, zone, previous = null) {
  const current = localTime(now, zone);
  if (previous) {
    if (!Number.isSafeInteger(previous.start) || !Number.isSafeInteger(previous.end) || previous.end <= previous.start)
      throw Error('联系名额周期需要核对。');
    if (now < previous.start) throw Error('本机时间回退，暂不建立新的联系机会。');
    if (now < previous.end) return {...previous};
  }
  return {start: now, end: nextLocalDay(now, zone), day: current.day, timeZone: zoneName(zone)};
}
