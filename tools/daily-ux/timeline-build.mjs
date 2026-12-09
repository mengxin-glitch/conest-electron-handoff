// 构建期补丁：把时间线与日结接进 lampLight.5，产出 lampLight.6。
// 与其它补丁同规矩：锚点唯一，否则中断构建。

function patch(source, plan) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  for (const [beforeText, afterText] of plan) {
    const before = beforeText.replace(/\n/g, eol);
    const index = source.indexOf(before);
    if (index < 0 || source.indexOf(before, index + 1) >= 0) {
      throw new Error('时间线补丁锚点缺失或重复：' + beforeText.slice(0, 120));
    }
    source = source.slice(0, index) + afterText.replace(/\n/g, eol) + source.slice(index + before.length);
  }
  return source;
}

/** desktop/commands.mjs：暴露时间线读取与手动补归档。 */
export function timelineCommands(source) {
  return patch(source, [
    [
      "import {assertContactRequest} from '../core/proactive-contact.mjs';",
      `import {assertContactRequest} from '../core/proactive-contact.mjs';
import {readTimeline,groupByDay,catchUp,localParts} from '../core/timeline.mjs';`,
    ],
    [
      "      case'story.view':",
      `      case'timeline.view':{const entries=readTimeline(studio.db,args.roleId);result={days:groupByDay(entries),total:entries.length,today:localParts(studio.db.now()).day};break;}
      case'timeline.catchUp':{const roleId=args.roleId;const today=localParts(studio.db.now()).day;const done=catchUp(studio.db,roleId,{today});studio.update();result={archived:done.filter(item=>item.archived).length,days:done.filter(item=>item.archived).map(item=>item.day)};break;}
      case'story.view':`,
    ],
  ]);
}

/** desktop/main.mjs：启动后为每个角色补归档漏掉的过去日子，失败不影响开窗。 */
export function timelineMain(source) {
  return patch(source, [
    [
      "await window.loadURL(offlineDemo?'cohabit://app/':'cohabit://app/#family');",
      `if(!offlineDemo){try{const today=localParts(Date.now()).day;for(const role of studio.db.roles())catchUp(studio.db,role.id,{today});}catch{/* 补归档失败不应阻止开窗 */}}
 await window.loadURL(offlineDemo?'cohabit://app/':'cohabit://app/#family');`,
    ],
    [
      "import {acquireExecutionLock} from '../core/executor-lock.mjs';",
      `import {acquireExecutionLock} from '../core/executor-lock.mjs';
import {catchUp,localParts} from '../core/timeline.mjs';`,
    ],
  ]);
}

/** ui/app.js：记忆书架上方加「时间线」，按天展示，可手动补归档。 */
export function timelineUI(source) {
  const anchor = "content.append(el('p','muted','性质、来源与可见范围分别记录。撤回会停止后续使用并使相关在途内容失效；已发到QQ的内容不会因此自动收回。本轮不做物理删除或旧备份清理。'));";
  const index = source.indexOf(anchor);
  if (index < 0 || source.indexOf(anchor, index + 1) >= 0) {
    throw new Error('时间线界面锚点缺失或重复。');
  }
  if (source.includes('data-timeline-root')) throw new Error('时间线界面已存在。');
  const block = `await (async()=>{
    const panel=el('details','card timeline-panel');panel.dataset.timelineRoot='';
    const summary=el('summary');summary.append(el('strong','','时间线'),el('small','muted',''));
    panel.append(summary);
    let loaded=false;
    panel.ontoggle=()=>{if(panel.open&&!loaded){loaded=true;void safe(async()=>{
      const data=await call('timeline.view',{roleId:r.id});
      const body=el('div','timeline-body');
      summary.querySelector('small').textContent=data.total?data.total+' 天的记录':'还没有记录';
      if(!data.days.length)body.append(el('p','muted','还没有归档的日子。每天结束后会自动折成一行，也可以手动补。'));
      for(const group of data.days){
        const day=el('section','timeline-day');
        day.append(el('h4','',group.day));
        for(const item of group.items)day.append(el('p','',item.text));
        body.append(day);
      }
      body.append(button('补归档漏掉的日子',()=>safe(async()=>{
        const done=await call('timeline.catchUp',{roleId:r.id});
        if(context.current())notify(done.archived?('已补上 '+done.archived+' 天'):'没有需要补的日子');
        if(context.current())await draw();
      },context.current),'quiet'));
      panel.append(body);
    },context.current);}};
    content.append(panel);
  })();
  ${anchor}`;
  return source.slice(0, index) + block + source.slice(index + anchor.length);
}
