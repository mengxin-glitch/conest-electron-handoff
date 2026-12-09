import test from 'node:test';
import assert from 'node:assert/strict';
import {siteUrl,videoPage,browserPartition,allowBiliRequest,recordPlayback,biliOwner} from '../core/bili-view.mjs';
test('navigation accepts only exact HTTPS Bilibili sites and never records the login URL or its parameters',()=>{
  assert.ok(siteUrl('https://passport.bilibili.com/login'));
  for(const url of ['javascript:alert(1)','http://www.bilibili.com','https://x.bilibili.com.evil.test/','https://u:p@www.bilibili.com','https://www.bilibili.com:8443','file:///C:/'])assert.equal(siteUrl(url),null);
  assert.deepEqual(videoPage('https://www.bilibili.com/video/BV1ab411c7de/?p=2&token=SENSITIVE'),{bvid:'BV1ab411c7de',part:2,url:'https://www.bilibili.com/video/BV1ab411c7de/?p=2'});
  for(const url of ['https://passport.bilibili.com/login?code=SENSITIVE','https://www.bilibili.com/video/BVx/','https://www.bilibili.com/video/BV1ab411c7de/?p=1&p=2'])assert.equal(videoPage(url),null);
});
test('Bilibili account partitions are stable by library and immutable role identity',()=>{
  const a=browserPartition('sample-profile','library-a','role-a');
  assert.equal(a,browserPartition('sample-profile','library-a','role-a'));
  for(const values of [['other-profile','library-a','role-a'],['sample-profile','library-b','role-a'],['sample-profile','library-a','role-b']])assert.notEqual(a,browserPartition(...values));
  assert.match(a,/^persist:cohabit-bili-[a-f0-9]{64}$/);
});
test('watch transport blocks site writes and sockets and cannot navigate to arbitrary resources',()=>{
  const testRequest=(url,method,resourceType,mode='watch')=>allowBiliRequest({url,method,resourceType},mode);
  for(const kind of ['reply/add','dm/post'])for(const method of ['POST','PATCH','PUT','DELETE'])assert.equal(testRequest('https://api.bilibili.com/x/v2/'+kind,method,'xhr'),false);
  assert.equal(testRequest('https://api.bilibili.com/x/v2/reply/add?fake=1','GET','xhr'),false);
  for(const route of ['/x/v2/reply/%61dd','/x/v2/dm/%70ost','/x/v2/dm/%2570ost','/x//v2/dm/post','/x/v2/dm/post;id=x','/%78/v2/dm/post','/x/v2/reply/add/more'])assert.equal(testRequest('https://api.bilibili.com'+route,'GET','xhr'),false);
  assert.equal(testRequest('https://passport.bilibili.com/login','GET','mainFrame'),false);
  assert.equal(testRequest('https://passport.bilibili.com/login','POST','xhr','owner'),true);
  assert.equal(testRequest('https://example.invalid/a','GET','image'),false);
  assert.equal(testRequest('wss://api.bilibili.com/a','GET','webSocket'),false);
  assert.equal(testRequest('https://media.bilivideo.com/segment','GET','media'),true);
  assert.equal(testRequest('https://media.bilivideo.com/segment','GET','mainFrame'),false);
  assert.equal(testRequest('https://www.bilibili.com/','GET','mainFrame','closed'),false);
});
test('closed, offline and isolated profiles cannot open remote views; numeric playback evidence is bounded and role-scoped',()=>{
  for(const [closed,offline,isolated] of [[true,false,false],[false,true,false],[false,false,true]])assert.throws(()=>biliOwner({closed,db:{setting:()=>offline,recoveryStatus:()=>({isolated})}},'role'));
  const saved=new Map(),store={runtime:{now:()=>100},setting:(k,f)=>saved.get(k)||f,setSetting:(k,v)=>saved.set(k,v)};
  const page=videoPage('https://www.bilibili.com/video/BV1ab411c7de');
  const sample={ok:true,from:2,to:4,frames:40,elapsed:2000};
  for(const invalid of [{ok:false},{frames:0},{to:200},{from:NaN},{elapsed:10}])assert.throws(()=>recordPlayback(store,'a',page,{...sample,...invalid}));
  recordPlayback(store,'a',page,{...sample,title:'UNTRUSTED',cookie:'SECRET'});
  assert.equal(saved.has('bili.playback.b'),false);assert.doesNotMatch(JSON.stringify([...saved]),/SECRET|UNTRUSTED/);
});
