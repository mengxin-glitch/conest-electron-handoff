import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const timelineKey = roleId => 'conest.timeline.v1:' + roleId;

export async function verifyTimeline({withWindow, until, click, shown, screenshot, goHome, homeChat, scoped, library, checks}) {
  const readTimeline = roleId => {
    const db = new DatabaseSync(path.join(library, 'life.sqlite'), {readOnly: true});
    try {
      const row = db.prepare('SELECT value FROM settings WHERE key=?').get(timelineKey(roleId));
      return row ? JSON.parse(row.value) : null;
    } finally { db.close(); }
  };

  await withWindow('时间线', async d => {
    // 启动时应当已经为历史日期补过日结
    const roleId = await d.run(() => window.__timelineRoleId || null).catch(() => null);
    // 从界面取当前角色：进私聊后读 scope
    await click(d, homeChat);
    await until(() => shown(d, 'textarea[data-daily-chat-input]'), '私聊打开');
    const scope = await d.run(() => JSON.parse(document.querySelector('.page-content').dataset.chatScope));
    const currentRole = scope[0];

    const stored = readTimeline(currentRole);
    assert(stored, '启动后应已写入时间线');
    assert(Array.isArray(stored.entries), '时间线应有条目');
    assert(stored.entries.length > 0, '历史日期应被补归档出至少一行');
    assert(stored.schemaVersion === 1, '时间线版本应为 1');
    for (const entry of stored.entries) {
      assert.equal(entry.kind, 'diary');
      assert(/^\d{4}-\d{2}-\d{2}$/.test(entry.date), '条目日期格式');
      assert(entry.text.startsWith('今天'), '日结以「今天」开头');
      assert(entry.text.length <= 160, '日结不超过长度上限');
    }
    const dates = stored.entries.map(e => e.date);
    assert.equal(new Set(dates).size, dates.length, '同一天不应出现两行');

    // 界面上展开时间线
    await click(d, '#nav [data-view="memory"]');
    await until(() => shown(d, '[data-timeline-root]'), '记忆页出现时间线入口');
    await until(() => d.run(() => {
      const panel = document.querySelector('[data-timeline-root]');
      if (!panel) return false;
      panel.open = true;
      panel.dispatchEvent(new Event('toggle'));
      return true;
    }), '展开时间线');
    await until(() => d.run(() => {
      const body = document.querySelector('.timeline-body');
      return !!body && body.textContent.trim().length > 0;
    }), '时间线内容渲染');
    const shownDays = await d.run(() => [...document.querySelectorAll('.timeline-day h4')].map(h => h.textContent));
    assert(shownDays.length > 0, '界面应列出至少一天');
    assert(shownDays.every(day => /^\d{4}-\d{2}-\d{2}$/.test(day)), '界面日期格式');
    await screenshot(d, '时间线.png');

    // 重复补归档不应产生新行
    const before = readTimeline(currentRole).entries.length;
    await until(() => d.run(() => {
      const button = [...document.querySelectorAll('.timeline-body button')].find(b => b.textContent.includes('补归档'));
      if (!button) return false;
      button.click();
      return true;
    }), '点击补归档');
    await new Promise(resolve => setTimeout(resolve, 1200));
    const after = readTimeline(currentRole).entries.length;
    assert.equal(after, before, '重复补归档不应新增');

    checks.push('时间线在记忆页可展开，历史日子已自动补成日结，同一天只有一行，重复补归档不新增');
  });
}
