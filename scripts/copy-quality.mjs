import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderSnapshot } from './export-example.mjs';

// 文件只含三个公共快照区和复制出来的结构，不继承业务样例或画廊的 CSS/JS。
function blankPage(temp, name, body) {
  const file = pathToFileURL(join(temp, name + '.html'));
  writeFileSync(file, renderSnapshot(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${name}</title>
<style>/* [DESIGN-TOKENS] */\n/* [COMPONENTS-CSS] */</style><body><main>${body}</main>
<script>/* [COMPONENTS-JS] */</script></body></html>`));
  return file.href;
}

export async function checkCopyQuality({ temp, example, snippets, visit, viewport, evaluate, send, key, checkFocus, matchesFocus, assign, read, waitFor }) {
  const overlays = ['modal', 'drawer'];
  const panels = ['alert', 'spin', 'skeleton', 'result', 'card', ...overlays];
  const parts = Object.fromEntries(panels.map(id => [id, snippets(id)]));
  const copied = blankPage(temp, 'copied-panels', panels.map(id =>
    `<div id="copy-${id}">${parts[id].filter(code => code.trimStart().startsWith('<')).join('\n')}</div>`).join('\n'));
  const approval = blankPage(temp, 'copied-approval', `<h1 class="page-title">差旅报销申请</h1><p>BX-2026-018 · 林晓 · 1,280 元</p>${snippets('approval').find(s => s.includes('data-approval-flow'))}`);
  const fits = async width => assert.ok(await evaluate(`document.documentElement.scrollWidth <= ${width}`), `页面超出 ${width}px`);
  const reachable = async selector => assert.ok(await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)}), r = el.getBoundingClientRect();
    return r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
      el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  })()`), `${selector} 被遮挡或挤出视口`);
  const ax = async () => (await send('Accessibility.getFullAXTree')).nodes.filter(n => !n.ignored);
  const failures = [];
  async function check(label, test) {
    try { await test(); } catch (err) { failures.push(`${label}：${err.message}`); }
  }

  await viewport(390, 844);
  await visit(copied, '#copy-card');
  for (const id of panels) {
    await check(id, async () => {
      const root = '#copy-' + id;
      assert.ok(parts[id].length, '缺少可复制代码块');
      assert.doesNotMatch(parts[id].join('\n'), /✕SVG|对勾SVG|…同构…|描述文案|主操作|\s\.\.\.>/, '结构模板含占位符');
      assert.ok(await evaluate(`!document.querySelector('${root} :is([class^="u-"], [class*=" u-"], [data-bg], [data-fg])')`), '不应依赖画廊样式');
      if (id === 'alert') {
        const before = await evaluate(`document.querySelectorAll('${root} .alert').length`);
        assert.ok(await evaluate(`!!document.querySelector('${root} .alert:not(:has(.alert-close))') &&
          [...document.querySelectorAll('${root} .alert-close')].every(b => b.getAttribute('aria-label')?.trim()) &&
          [...document.querySelectorAll('${root} .alert')].every(a => a.querySelector('.alert-icon :is(svg, [data-arco-icon])')) &&
          [...document.querySelectorAll('${root} :is(svg, [data-arco-icon])')].every(i => i.closest('[aria-hidden=true]'))`), '需有常驻提示、真实装饰图标以及有名称的关闭按钮');
        await key('Tab');
        assert.ok(await matchesFocus(`${root} button.alert-close`), '键盘应能到达关闭按钮');
        await evaluate('window.dismissed = document.activeElement.closest(".alert")');
        await key('Enter');
        assert.ok(await evaluate(`!window.dismissed.isConnected && document.querySelectorAll('${root} .alert').length === ${before - 1}`));
      } else if (id === 'spin') {
        assert.ok(await evaluate(`!!document.querySelector('${root} [role=status] .spin[aria-hidden=true] svg') &&
          !!document.querySelector('${root} button .spin[aria-hidden=true] svg') && !document.querySelector('${root} button [role=status]')`), '独立状态和按钮装饰不能共用播报区');
        const tree = await ax();
        assert.equal(tree.filter(n => n.role.value === 'StaticText' && n.name.value === '正在加载').length, 1);
        assert.ok(tree.some(n => n.role.value === 'button' && n.name.value === '正在保存'));
      } else if (id === 'skeleton') {
        assert.ok(await evaluate(`!!document.querySelector('${root} [aria-busy=true] .skeleton-row[aria-hidden=true] .skeleton-line')`), '忙碌区与装饰占位应分层');
        const ready = parts[id].find(s => s.startsWith('function showProjectSummary('));
        assert.ok(ready, '缺少可复制的业务完成回调');
        await evaluate(`${ready}\nshowProjectSummary(document.querySelector('${root} [aria-busy]'), '北岸演示站已就绪')`);
        assert.ok(await evaluate(`!!document.querySelector('${root} [aria-busy=false]') && !document.querySelector('${root} .skeleton-row').getClientRects().length`));
        assert.ok((await ax()).some(n => n.role.value === 'StaticText' && n.name.value === '北岸演示站已就绪'));
      } else if (id === 'result') {
        for (const tone of ['success', 'danger', 'info', 'warning']) {
          assert.ok(await evaluate(`(() => { const r = document.querySelector('${root} .result.${tone}');
            return !!r?.querySelector('.result-title')?.textContent.trim() && !!r.querySelector('.result-desc')?.textContent.trim() &&
              !!r.querySelector('.result-icon[aria-hidden=true] :is(svg, [data-arco-icon])'); })()`), `缺少完整 ${tone} 态`);
        }
        assert.ok(await evaluate(`!!document.querySelector('${root} .result:not(:has(.result-actions))')`), '无下一步时不应有操作区');
        await checkFocus(`${root} .result.danger summary`); await key('Enter');
        assert.ok(await evaluate(`!!document.querySelector('${root} .result.danger details[open] p')?.getClientRects().length`), '查看失败明细必须实际显示内容');
      } else if (id === 'card') {
        assert.ok(await evaluate(`!!document.querySelector('${root} .card:not(.elevated) .card-title') && !!document.querySelector('${root} .card.elevated .card-body') &&
          !!document.querySelector('${root} .card:not(:has(.card-title)) > .card-body') && [...document.querySelectorAll('${root} .card-title')].every(el => /^H[1-6]$/.test(el.tagName))`), '需有普通、浮起、纯正文卡片及真正的标题');
        assert.ok(await evaluate(`(() => { const h = document.querySelector('${root} .card-title'); h.textContent = 'W'.repeat(60);
          return h.getBoundingClientRect().height > parseFloat(getComputedStyle(h).lineHeight); })()`), '不带空格的长标题应换行');
        await fits(390);
      } else {
        const dialog = `${root} .${id}`;
        assert.ok(await evaluate(`(() => {
          const panel = document.querySelector('${dialog}[role=dialog][aria-modal=true]');
          const title = panel && document.getElementById(panel.getAttribute('aria-labelledby'));
          const close = panel?.querySelector('.${id}-close[data-${id}-close]');
          const icon = close?.querySelector('[data-arco-icon=close][aria-hidden=true]');
          const body = panel?.querySelector('.${id}-body')?.textContent.trim();
          return body && body !== '内容' && title?.textContent.trim() && title.textContent.trim() !== '标题' &&
            panel.contains(title) && close?.getAttribute('aria-label')?.trim() &&
            icon && getComputedStyle(icon).maskImage.includes('data:image/svg+xml');
        })()`), '对话内容和关闭按钮应有名称，关闭图标须来自离线快照且对读屏隐藏');
        assert.ok(await evaluate(`document.querySelector('${root} [data-${id}-open]').type === 'button' &&
          [...document.querySelectorAll('${dialog} [data-${id}-close]')].every(b => b.type === 'button' &&
            !b.hasAttribute('data-toast') && !/保存|提交|删除|确定/.test(b.textContent))`), '只读模板的关闭操作不得提交表单或冒充业务操作');
      }
    });
  }

  async function checkOverlayKeyboard(id, width) {
    const root = '#copy-' + id, panel = `${root} .${id}`, opener = `${root} [data-${id}-open]`;
    const first = `${opener}:not([data-test-alternate])`, second = `${opener}[data-test-alternate]`;
    const close = `${panel} .${id}-close`, footer = `${panel} .${id}-footer button:last-child`;
    await visit(`${copied}?overlay=${id}-${width}`, panel);
    // 复制同一个入口，让两个真实按钮打开同一浮层；不能总把焦点还给第一个匹配项。
    await evaluate(`(() => { const a = document.querySelector('${first}'), b = a.cloneNode(true);
      b.removeAttribute('id'); b.dataset.testAlternate = ''; a.after(b); a.focus(); })()`);
    await key('Tab'); assert.ok(await matchesFocus(second)); await key('Enter');
    assert.ok(await matchesFocus(close), '打开后焦点应进入浮层');
    await waitFor(() => evaluate(`!document.querySelector('${panel}').getAnimations().length`), '入场动画未结束');
    await fits(width); await reachable(close);
    await key('Tab', true); assert.ok(await matchesFocus(footer), '反向 Tab 不应落到背景');
    await reachable(footer); await key('Tab'); assert.ok(await matchesFocus(close), '正向 Tab 不应落到背景');
    await key('Escape'); assert.ok(await matchesFocus(second), 'Esc 应返回实际使用的第二个入口');
    await key('Tab', true); assert.ok(await matchesFocus(first)); await key('Enter');
    await key('Tab', true); assert.ok(await matchesFocus(footer)); await key('Enter');
    assert.ok(await matchesFocus(first), '页脚关闭应归还焦点给这次使用的第一个入口');
    assert.ok(await evaluate(`!document.querySelector('${panel}.open, ${root} .${id}-mask.open, .message-item')`), '关闭只收起浮层，不弹出业务结果');
  }

  for (const width of [1440, 390]) {
    await viewport(width, width === 390 ? 844 : 900);
    for (const id of overlays) await check(`${id}/${width}`, () => checkOverlayKeyboard(id, width));
    await check(`审批/${width}`, async () => {
      await visit(approval, '[data-approval-flow]');
      const reason = width === 390 ? '发票缺少附件：' + 'W'.repeat(80) : '发票缺少行程明细，请补全后再提交。';
      await checkFocus('.approval-comment'); await assign('.approval-comment', reason);
      await key('Tab'); await key('Tab');
      assert.ok(await matchesFocus('[data-reject]')); await reachable('[data-reject]'); await key('Enter');
      assert.equal(await read('.steps-item.danger .steps-label', 'textContent'), '财务审批（驳回）');
      assert.equal(await read('.timeline-item.danger .timeline-title', 'textContent'), '财务审批驳回');
      assert.equal(await read('.timeline-item.danger .timeline-desc', 'textContent'), '审批人：李静 · 意见：' + reason);
      assert.ok(await evaluate(`!document.querySelector('.steps-item.active,[aria-current=step],[data-approval-complete].done') && document.querySelector('[data-approve]').disabled && document.querySelector('[data-reject]').disabled`));
      await fits(width); await reachable('[data-reject]');
    });
    await check(`项目列表/${width}`, async () => {
      await visit(example.href, '#projects');
      await waitFor(() => evaluate('!document.getElementById("projects-error").hidden'), '未进入加载失败态');
      await key('Tab'); assert.ok(await matchesFocus('#retry-projects')); await reachable('#retry-projects'); await key('Enter');
      await waitFor(() => matchesFocus('#projects-title'), '列表重试未恢复');
      const other = await read('#projects-rows tr:last-child', 'outerHTML');
      await key('Tab'); assert.ok(await matchesFocus('#edit-north')); await key('Enter');
      const name = width === 390 ? 'W'.repeat(40) : '北岸资料站';
      await assign('#project-name', name); await assign('#project-status', 'paused');
      await checkFocus('#save-project'); await reachable('#save-project'); await key('Enter');
      await waitFor(() => evaluate('!document.getElementById("project-save-error").hidden'), '未进入保存失败态');
      assert.equal(await read('#project-name', 'value'), name); assert.equal(await read('#project-status', 'value'), 'paused');
      assert.equal(await read('.biz-name', 'textContent'), '北岸演示站'); await fits(width);
      assert.ok(await matchesFocus('#save-project')); await reachable('#save-project'); await key('Enter');
      await waitFor(() => matchesFocus('#edit-north'), '保存后焦点未返回对应记录');
      assert.equal(await read('.biz-name', 'textContent'), name);
      assert.equal(await read('#projects-rows tr:first-child .tag', 'textContent'), '已暂停');
      assert.equal(await read('#projects-rows tr:last-child', 'outerHTML'), other);
      await fits(width); await reachable('#edit-north');
    });
  }
  assert.equal(failures.length, 0, failures.join('\n'));
  console.log(`通过：${panels.length}/${panels.length} 个面板的原样复制模板，含双入口 Modal / Drawer 键盘操作；2/2 条业务流程（1440px、390px）`);
}
