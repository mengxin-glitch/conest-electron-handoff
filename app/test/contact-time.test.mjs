import test from 'node:test';
import assert from 'node:assert/strict';
import {preferences,inWindow,localTime,nextLocalDay,quotaPeriod} from '../core/contact-time.mjs';
const p={timeZone:'Asia/Shanghai',start:'10:00',end:'21:00',minIntervalMinutes:240,dailyLimit:1};
const t=Date.parse;
test('start inclusive, end exclusive; overnight remains unambiguous',()=>{
  assert(!inWindow(t('2026-11-07T01:59:59Z'),p));
  assert(inWindow(t('2026-11-07T02:00:00Z'),p));
  assert(!inWindow(t('2026-11-07T13:00:00Z'),p));
  const overnight={...p,start:'22:00',end:'06:00'};
  assert(inWindow(t('2026-11-07T15:00:00Z'),overnight));
  assert(inWindow(t('2026-11-07T20:00:00Z'),overnight));
  assert(!inWindow(t('2026-11-07T22:00:00Z'),overnight));
});
test('day boundary follows timezone and actual DST day length',()=>{
  const spring=t('2026-03-08T05:00:00Z'),autumn=t('2026-11-01T04:00:00Z');
  assert.equal(nextLocalDay(spring,'America/New_York')-spring,23*3600000);
  assert.equal(nextLocalDay(autumn,'America/New_York')-autumn,25*3600000);
  assert.equal(nextLocalDay(t('2026-11-07T02:00:00Z'),'Asia/Shanghai'),t('2026-11-07T16:00:00Z'));
  assert.equal(localTime(t('2026-11-07T16:00:00Z'),'Asia/Shanghai').time,'00:00');
});
test('timezone changes and restart retain an existing quota period',()=>{
  const now=t('2026-11-07T02:00:00Z'),period=quotaPeriod(now,'Asia/Shanghai');
  assert.deepEqual(quotaPeriod(now+3600000,'America/New_York',JSON.parse(JSON.stringify(period))),period);
  assert.throws(()=>quotaPeriod(now-1,'Asia/Shanghai',period),/回退/);
  const next=quotaPeriod(period.end,'America/New_York',period);
  assert(next.end>period.end);assert.equal(next.start,period.end);
});
test('invalid or broadened preference payloads are rejected',()=>{
  assert.deepEqual(preferences(p),p);
  for(const patch of [{timeZone:'invalid/zone'},{timeZone:'CST'},{timeZone:'+08:00'},{start:'24:00'},{end:'10:00'},{dailyLimit:0},{dailyLimit:7},{minIntervalMinutes:0},{enabled:true},{automatic:true}])assert.throws(()=>preferences({...p,...patch}));
});
