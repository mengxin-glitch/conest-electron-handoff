import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';
import {createRecallEmbedder} from '../app/core/recall-embedding.mjs';
import {rankMemories,selectMemories} from '../app/core/memory-recall.mjs';
import {hybridRecall} from '../app/core/recall-hybrid.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const dir=path.join(root,'preview','recall-lab');
const facts=[
  ['walk','周日一起散步时带上蓝色保温杯。'],
  ['cat','出门前给猫换水，备用水放门边。'],
  ['lamp','下雨先将窗台的灯挪到柜子里。'],
  ['letter','生日回信里署名「月牙」。'],
  ['plant-mon','周一：给蓝雪花浇水前先摸土，土干了再浇。'],
  ['plant-thu','周四：给蓝雪花浇水前先看天，预报有雨就先等一等。'],
  ['bike','自行车轮胎没气就用修补套件，骑车前检查胎压。'],
  ['battery','备用电池放在玄关收纳盒里。'],
  ['ticket','看展的门票放在书柜第二层。'],
  ['album','上次合照冲洗后装进蓝色相册。'],
  ['picnic','周末计划到山坡野餐，出门前检查餐盒。'],
  ['fan','平常夜里睡觉先把落地扇关掉。'],
  ['coffee','早上用咖啡机打完奶泡，及时冲洗蒸汽管。'],
  ['power','遇到储物间跳闸，先拔掉除湿机。'],
  ...Array.from({length:17},(_,i)=>[`distractor-${i}`,`旧木盒里有一张编号 ${180+i} 的纸签。`]),
];
const cases=[
  ['direct-walk','散步时带哪个保温杯？','walk'],
  ['paraphrase-walk','星期天出去遛弯，之前说好拿哪个装热茶的？','walk'],
  ['direct-lamp','下雨的时候窗台那盏灯挪到哪里？','lamp'],
  ['paraphrase-lamp','外面飘雨，摆在玻璃边照明的东西挪去哪儿来着？','lamp'],
  ['direct-letter','生日回信署名是什么？','letter'],
  ['paraphrase-letter','祝寿那封信结尾我们签的啥？','letter'],
  ['specific-day','周四蓝雪花浇水的约定是什么？','plant-thu'],
  ['paraphrase-bike','单车外胎瘪掉了，上次有说怎么修么？','bike'],
  ['paraphrase-album','先前把洗好的照片收进哪个本子？','album'],
  ['paraphrase-picnic','去山边吃便当，上次说要查什么？','picnic'],
  ['direct-battery','备用电池放哪里了？','battery'],
  ['paraphrase-fan','晚上就寝前那台风扇该怎么办？','fan'],
  ['paraphrase-coffee','咖啡的打泡喷嘴弄完之后要怎样来着？','coffee'],
  ['missing-giver','保温杯是谁送的？',null],
  ['missing-brand','上次说保温杯是什么牌子？',null],
  ['missing-price','那台咖啡机买来多少钱？',null],
  ['wrong-animal','出门前给狗补粮的约定是什么？',null],
  ['no-topic','先前那件事是怎么说的？',null],
  ['ambiguous-time','蓝雪花浇水的约定是什么？',null],
  ['absent-topic','你还记得之前换过哪种门铃吗？',null],
];
const memories=facts.map(([id,content],recordedAt)=>({kind:'personal',memory:{
  id,version:'synthetic-v1',content,recordedAt,claim:{kind:'observation',verification:'observed_statement'},
}}));
const encode=createRecallEmbedder(root);
assert(encode.available,'这份 A/B 需要安装随实验提供的本机向量组件。');
const results=[];
try {
  for(const [id,query,expected] of cases){
    const baseline=selectMemories(rankMemories(memories,query)).find(record=>record.score>0);
    const start=performance.now();
    const scores=await encode.score(query,memories.map(row=>row.memory));
    assert.equal(scores.size,memories.length);
    const match=hybridRecall(memories,query,{similarity:memory=>scores.get(memory.id)});
    const selected=match.items[0];
    results.push({id,query,expected,classic:baseline?.memory.id??null,hybrid:selected?.candidate.memory.id??null,
      decision:match.decision,reason:match.reason,method:selected?.method??null,
      localScoringAndSelectionMs:Number((performance.now()-start).toFixed(2))});
  }
}finally{await encode.close();}
const known=results.filter(row=>row.expected!==null),uncertain=results.filter(row=>row.expected===null);
const metrics={positiveCount:known.length,uncertainCount:uncertain.length,
  classicFirstMatch:known.filter(row=>row.classic===row.expected).length,
  hybridFirstMatch:known.filter(row=>row.hybrid===row.expected).length,
  classicQuestionableMatches:uncertain.filter(row=>row.classic!==null).length,
  hybridQuestionableMatches:uncertain.filter(row=>row.hybrid!==null).length,
  hybridClarifications:uncertain.filter(row=>row.decision==='clarify').length,
  hybridOnlyVectorHits:known.filter(row=>row.hybrid===row.expected&&row.method==='embedding').length};
assert(metrics.hybridFirstMatch>metrics.classicFirstMatch);
assert.equal(metrics.hybridQuestionableMatches,0);
assert(metrics.hybridOnlyVectorHits>0);
assert.equal(results.find(row=>row.id==='ambiguous-time').reason,'ambiguous');
fs.mkdirSync(dir,{recursive:true});
const report={format:'conest-recall-ab-v1',scope:'fixed synthetic retrieval cases; not a general answer-quality benchmark',
  node:process.versions.node,model:'bge-small-zh-v1.5 quantized ONNX',corpusSize:memories.length,metrics,results};
fs.writeFileSync(path.join(dir,'recall-ab.json'),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(metrics,null,2));
for(const row of results.filter(row=>row.expected!==null&&row.hybrid!==row.expected)) console.log(JSON.stringify(row));
