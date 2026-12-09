import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

// 只读检查：设置页是否真的把「记忆提议」区块渲染出来，
// 以及后端命令是否能把设置写进 SQLite。
export async function verifyProposalSettings({withWindow, until, click, shown, screenshot, goHome, library, checks}) {
  const read = () => {
    const db = new DatabaseSync(path.join(library, 'life.sqlite'), {readOnly: true});
    try {
      return db.prepare("SELECT key,value FROM settings WHERE key LIKE 'memory.proposal%' ORDER BY key").all();
    } finally { db.close(); }
  };

  await withWindow('记忆提议设置', async d => {
    // 设置页在「更多功能」折叠组里，先确保展开再点，随后以页面标识确认已切换。
    await until(() => d.run(() => {
      const nav = document.querySelector('#nav');
      const entry = nav?.querySelector('[data-view="settings"]');
      if (!entry) return false;
      const more = entry.closest('details');
      if (more && !more.open) { more.open = true; return false; }
      entry.click();
      return true;
    }), '打开角色设置页');
    await until(() => d.run(() => document.body.dataset.page === 'settings' && !!document.querySelector('.settings-grid')), '设置页渲染完成');
    await until(() => d.run(() => [...document.querySelectorAll('.card h3')].some(node => node.textContent === '她要自己记什么')), '设置页出现「她要自己记什么」区块');

    // 区块内三个控件齐备
    const controls = await d.run(() => {
      const card = [...document.querySelectorAll('.card')].find(node => node.textContent.includes('她要自己记什么'));
      if (!card) return null;
      return {
        selects: card.querySelectorAll('select').length,
        numbers: card.querySelectorAll('input[type="number"]').length,
        checkboxes: card.querySelectorAll('input[type="checkbox"]').length,
        buttons: [...card.querySelectorAll('button')].map(b => b.textContent.trim()),
      };
    });
    assert(controls, '找不到记忆提议卡片');
    assert(controls.selects >= 1, '缺少提议方式下拉');
    assert(controls.numbers >= 1, '缺少间隔输入');
    assert(controls.checkboxes >= 1, '缺少自动采纳开关');
    assert(controls.buttons.some(t => t.includes('保存记忆提议设置')), '缺少保存按钮');
    await screenshot(d, '记忆提议设置.png');

    // 切到定期提议并勾选自动采纳，然后保存
    await d.run(() => {
      const card = [...document.querySelectorAll('.card')].find(node => node.textContent.includes('她要自己记什么'));
      const select = card.querySelector('select');
      select.value = 'auto';
      select.dispatchEvent(new Event('change', {bubbles: true}));
      const every = card.querySelector('input[type="number"]');
      every.value = '5';
      every.dispatchEvent(new Event('input', {bubbles: true}));
      const box = card.querySelector('input[type="checkbox"]');
      box.checked = true;
      box.dispatchEvent(new Event('change', {bubbles: true}));
    });
    await until(() => d.run(() => {
      const card = [...document.querySelectorAll('.card')].find(node => node.textContent.includes('她要自己记什么'));
      const button = [...card.querySelectorAll('button')].find(b => b.textContent.includes('保存记忆提议设置'));
      if (!button || button.disabled) return false;
      button.click();
      return true;
    }), '点击保存记忆提议设置');

    await until(() => {
      const rows = read();
      return rows.some(r => r.key.startsWith('memory.proposal.v1:')) ? rows : null;
    }, '设置写入 SQLite');

    const rows = read();
    const saved = JSON.parse(rows.find(r => r.key.startsWith('memory.proposal.v1:')).value);
    assert.equal(saved.mode, 'auto');
    assert.equal(saved.everyN, 5);
    assert.equal(saved.autoAccept, true);

    // 重新进入设置页，界面应回读同一份设置
    await goHome(d);
    await until(() => d.run(() => {
      const entry = document.querySelector('#nav [data-view="settings"]');
      if (!entry) return false;
      const more = entry.closest('details');
      if (more && !more.open) { more.open = true; return false; }
      entry.click();
      return true;
    }), '再次打开设置页');
    await until(() => d.run(() => document.body.dataset.page === 'settings'), '设置页已切换');
    await until(() => d.run(() => {
      const card = [...document.querySelectorAll('.card')].find(node => node.textContent.includes('她要自己记什么'));
      return card?.querySelector('select')?.value === 'auto' &&
        card.querySelector('input[type="number"]').value === '5' &&
        card.querySelector('input[type="checkbox"]').checked === true;
    }), '重新打开设置页回读已保存的提议设置');

    checks.push('设置页可以开启「她自己定期提议」、调整间隔与自动采纳，写入后重新打开能读回同一份设置');
  });
}
