import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gallery, renderExample } from './export-example.mjs';
import { checkCopyQuality } from './copy-quality.mjs';
import { checkPrototypes } from './prototype-test.mjs';

const chromeBin = process.env.CHROME_BIN || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(existsSync);
if (!chromeBin) throw new Error('未找到 Chrome/Chromium，请用 CHROME_BIN 指定可执行文件。');

async function waitFor(check, message) {
  for (let i = 0; i < 80; i++) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(message);
}

const temp = mkdtempSync(join(tmpdir(), 'sloped-smoke-'));
const example = pathToFileURL(join(temp, 'list-modal.html'));
const longListExample = pathToFileURL(join(temp, 'list-modal-long.html'));
const arcoSnapshot = pathToFileURL(join(temp, 'arco-snapshot.html'));
let chrome, ws, stopped;
try {
  const html = renderExample();
  assert.doesNotMatch(html, /gallery-sidebar|\[GALLERY-(?:CSS|JS)|\[DEMO-STYLES/);
  writeFileSync(example, html);
  const lastMember = '<label class="checkbox"><input type="checkbox" name="members" value="zhao">赵宁</label>';
  const extraMembers = Array.from({ length: 28 }, (_, index) => {
    const team = ['平台运维组', '模型评测组', '数据基础设施组', '业务支持组'][index % 4];
    return `<label class="checkbox"><input type="checkbox" name="members" value="trial-${index + 1}">${team} · 成员 ${index + 1}</label>`;
  }).join('');
  assert.ok(html.includes(lastMember) && html.includes('data-members="lin"'));
  const initialMembers = ['lin', ...Array.from({ length: 7 }, (_, index) => `trial-${index + 1}`)].join(' ');
  writeFileSync(longListExample, html.replace(lastMember, lastMember + extraMembers)
    .replace('data-members="lin"', `data-members="${initialMembers}"`));
  assert.doesNotMatch(html, /arco-demo-assets|data-arco-demo-source/);
  assert.doesNotMatch(html, /icon-catalog|https?:\/\/www\.figma\.com/);
  const gallerySource = readFileSync(gallery, 'utf8');
  for (const [, code] of gallerySource.matchAll(/<pre class="code"><code>([\s\S]*?)<\/code><\/pre>/g)) {
    assert.doesNotMatch(code, /\b(?:href\s*=\s*["']#panel-|data-(?:button|link)-state\s*=)/, '结构模板不应引用画廊链接或静态交互态');
  }
  function snippets(panel) {
    const section = gallerySource.split(`id="panel-${panel}">`)[1].split('</section>')[0];
    return [...section.matchAll(/<pre class="code"><code>([\s\S]*?)<\/code><\/pre>/g)]
      .map(([, code]) => code.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'));
  }
  function snippet(panel, marker) {
    const code = snippets(panel).find(code => code.includes(marker));
    assert.ok(code, `未找到 ${panel} 面板的 ${marker} 模板`);
    return code;
  }
  for (const [panel, marker, icon] of [
    ['badge', 'class="badge-wrap"', /<svg\b/],
    ['input', 'class="input-wrap"', /data-arco-icon="search"/],
    ['empty', 'class="empty-state"', /<svg\b/],
    ['list-page', 'data-table-search', /data-arco-icon="search"/],
  ]) {
    const code = snippet(panel, marker);
    assert.match(code, icon, `${panel} 结构模板应使用 SVG 图标`);
    assert.doesNotMatch(code, /[\p{Emoji_Presentation}\uFE0F]/u, `${panel} 结构模板不应包含 Emoji 图标`);
  }
  const dropdownFixture = snippet('dropdown', 'class="dropdown"');
  const modalFixture = snippet('modal', 'data-modal-open="m1"').replace('<div class="modal-body">',
    tag => `${tag}<div class="table-wrap" style="display:flex;justify-content:flex-end">${dropdownFixture}</div>${snippet('tooltip', 'data-tooltip=')}`);
  const fixture = `<div class="color-picker" id="snapshot-color" data-color-picker>
    <input type="color" value="#165dff" aria-label="选择颜色">
    <input data-color-value aria-label="HEX 颜色">
  </div>${snippet('table-advanced', 'task-status-filter')}${snippet('result', 'result warning')}
  <div id="snapshot-edge-menu" style="position:fixed;bottom:12px;right:8px">${dropdownFixture}</div>
  <div id="snapshot-floating-modal">${modalFixture}</div>
  <div id="snapshot-tree">${snippet('treeselect', 'data-tree-value=')}</div>
  <form id="snapshot-loading">
    <label>设置名称 <input class="input" name="name"></label>
    <button class="btn md primary" type="submit" aria-busy="false">保存设置</button>
  </form>`;
  writeFileSync(arcoSnapshot, html.replace('<main class="main biz-page">', '<main class="main biz-page">' + fixture));
  // --no-sandbox / --disable-dev-shm-usage：root 容器与 CI（Docker、GitHub Actions）下必需，
  // 否则 Chrome 直接以 "Running as root without --no-sandbox is not supported" 退出。
  chrome = spawn(chromeBin, ['--headless=new', '--disable-extensions', '--no-first-run',
    '--no-sandbox', '--disable-dev-shm-usage',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${temp}`, 'about:blank'], { stdio: 'ignore' });
  stopped = once(chrome, 'exit');
  stopped.catch(() => {});
  const portFile = join(temp, 'DevToolsActivePort');
  // Chrome 冷启动在 CI 上常超过 4 秒（首次加载字体缓存、磁盘慢），
  // 固定短等待会偶发"启动失败"。这里放宽到 30 秒，且进程提前退出时立刻报真实退出码。
  const port = await (async () => {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (existsSync(portFile)) {
        const m = readFileSync(portFile, 'utf8').match(/^(\d+)\n/);
        if (m) return m[1];
      }
      if (chrome.exitCode !== null) throw new Error(`Chrome 启动失败（进程已退出，exit ${chrome.exitCode}）`);
      await delay(100);
    }
    throw new Error('Chrome 启动失败（30 秒内未产出 DevToolsActivePort）');
  })();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) })).json();
  const page = targets.find(target => target.type === 'page' && target.url === 'about:blank');
  assert.ok(page, '未找到浏览器测试页');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await once(ws, 'open', { signal: AbortSignal.timeout(4000) });
  const pending = new Map(), errors = [];
  let sequence = 0;
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    pending.get(msg.id)?.(msg);
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Chrome 响应超时：${method}`)); }, 4000);
      pending.set(id, ({ error, result }) => {
        clearTimeout(timer);
        pending.delete(id);
        if (error) reject(new Error(error.message)); else resolve(result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  const matchesFocus = selector => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`);
  const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  async function visit(url, selector) {
    const { errorText } = await send('Page.navigate', { url });
    assert.equal(errorText, undefined);
    await waitFor(() => evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete' && !!document.querySelector(${JSON.stringify(selector)})`), `页面未就绪：${url}`);
  }
  async function key(key, shift = false) {
    const keyCode = { Backspace: 8, Tab: 9, Enter: 13, Escape: 27, ' ': 32, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 }[key];
    const down = key === 'Enter' ? 'keyDown' : 'rawKeyDown';
    for (const type of [down, 'keyUp']) {
      const text = type === 'keyDown' ? { text: '\r', unmodifiedText: '\r' } : {};
      await send('Input.dispatchKeyEvent', { type, key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: keyCode, modifiers: shift ? 8 : 0, ...text });
    }
  }
  async function click(selector) {
    const [x, y] = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    await clickAt(x, y);
  }
  async function clickAt(x, y) {
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  }
  const checkFocus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const assign = (selector, value) => evaluate(`(() => { const field = document.querySelector(${JSON.stringify(selector)}); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  const read = (selector, property) => evaluate(`document.querySelector(${JSON.stringify(selector)})[${JSON.stringify(property)}]`);

  await send('Runtime.enable');
  await checkPrototypes({ visit, evaluate, read, assign, viewport, waitFor, key, checkFocus, matchesFocus });
  await checkCopyQuality({ temp, example, snippets, visit, viewport, evaluate, send, key, checkFocus, matchesFocus, assign, read, waitFor });
  await viewport(1440, 900);
  const style = (selector, property) => evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).getPropertyValue(${JSON.stringify(property)})`);
  async function checkTextContrast(selector) {
    const ratio = await evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      const paint = color => { context.fillStyle = color; context.fillRect(0, 0, 1, 1); };
      const light = () => [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(n => n / 255)
        .map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
        .reduce((sum, n, index) => sum + n * [.2126, .7152, .0722][index], 0);
      const backgrounds = [];
      for (let node = element; node; node = node.parentElement) backgrounds.unshift(getComputedStyle(node).backgroundColor);
      paint('#fff');
      backgrounds.forEach(paint);
      const background = light();
      paint(getComputedStyle(element).color);
      const foreground = light();
      return (Math.max(background, foreground) + .05) / (Math.min(background, foreground) + .05);
    })()`);
    assert.ok(ratio >= 4.5, `${selector} 文字对比度 ${ratio.toFixed(2)}，须达到 4.5:1`);
  }
  await visit(`${gallery.href}#panel-overview`, '#panel-overview.active');
  const swatch = '#panel-overview .swatch';
  const swatchValue = await read(swatch + ' .v', 'textContent');
  await evaluate(`window.writes=[]; Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>writes.push(text)}})`);
  await checkFocus(swatch);
  await key('Enter'); await key(' ');
  assert.deepEqual(await evaluate('writes'), [swatchValue, swatchValue]);
  await evaluate(`navigator.clipboard.writeText=async()=>{throw Error('剪贴板不可用')};document.execCommand=()=>false`);
  await key('Enter');
  await waitFor(async () => await read(swatch + ' .v', 'textContent') === '复制失败', '色板不应报告复制成功');
  assert.ok(await matchesFocus(swatch));
  await waitFor(async () => await read(swatch + ' .v', 'textContent') === swatchValue, '色值未恢复');

  await visit(`${gallery.href}#panel-btn`, '#panel-btn.active');
  const copyButton = '#panel-btn .code-copy-btn';
  await evaluate(`Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw Error('权限已关闭')}}});
    document.execCommand=command=>{window.fallbackText=document.activeElement.value;return command==='copy'};
    document.querySelector('${copyButton}').click()`);
  await waitFor(async () => await read(copyButton, 'textContent') === '已复制', '代码复制应尝试兼容方式');
  assert.equal(await evaluate('fallbackText'), await read('#panel-btn .code-wrap code', 'textContent'));
  await evaluate(`document.execCommand=()=>false;document.querySelector('${copyButton}').click()`);
  await waitFor(async () => (await read(copyButton, 'textContent')).includes('复制失败'), '代码复制应报告失败');
  await evaluate('delete navigator.clipboard; delete document.execCommand');
  console.log('通过：色板键盘连按、复制拒绝和原值恢复，代码复制兼容路径及失败提示');
  assert.equal(await style('#panel-btn .btn.md.primary', 'background-color'), 'rgb(22, 93, 255)');
  assert.equal(await style('#panel-btn .btn.lg.primary', 'height'), '36px');
  assert.equal(await style('#panel-btn .btn.md.default', 'background-color'), 'rgb(242, 243, 245)');
  const matrix = '#button-state-matrix';
  const buttonTypes = ['primary', 'default', 'secondary', 'danger', 'outline', 'outline danger', 'dashed', 'link'];
  const states = ['default', 'hover', 'active', 'disabled', 'loading'];
  const preview = (type, state) => `${matrix} [data-button-type="${type}"] [data-button-state="${state}"]`;
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('${matrix} [data-button-type]'), row => [
    row.dataset.buttonType, [...row.querySelectorAll('button[inert]')].map(button => button.dataset.buttonState),
  ])`), buttonTypes.map(type => [type, states]), '每种类型应有五个非交互状态样例');
  await send('DOM.enable');
  await send('CSS.enable');
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  const { root } = await send('DOM.getDocument');
  const nodeFor = async selector => (await send('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId;
  const forceState = (nodeId, ...forcedPseudoClasses) => send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses });
  const buttonStyle = selector => evaluate(`(() => { const s = getComputedStyle(document.querySelector(${JSON.stringify(selector)})); return [s.backgroundColor, s.color, s.borderTopColor, s.boxShadow]; })()`);
  for (const type of buttonTypes) {
    const normal = preview(type, 'default');
    const nodeId = await nodeFor(normal);
    for (const state of ['hover', 'active']) {
      await forceState(nodeId, state);
      await waitFor(async () => JSON.stringify(await buttonStyle(normal)) === JSON.stringify(await buttonStyle(preview(type, state))),
        `${type} ${state} 的静态样例应与真实状态样式一致`);
    }
    await forceState(nodeId);
    assert.notDeepEqual(await buttonStyle(preview(type, 'active')), await buttonStyle(preview(type, 'hover')), `${type} 应有可区分的按下反馈`);
    assert.ok(await read(preview(type, 'disabled'), 'disabled'));
    assert.ok(await evaluate(`getComputedStyle(document.querySelector('${preview(type, 'loading')}'), '::before').width === '14px'`), `${type} 加载态应显示图标`);
  }
  await checkTextContrast(preview('primary', 'hover'));
  const disabled = preview('primary', 'disabled');
  const disabledNode = await nodeFor(disabled);
  await forceState(disabledNode, 'hover');
  assert.equal(await style(disabled, 'background-color'), 'rgb(148, 191, 255)', '禁用按钮不应切换到悬停色');
  await forceState(disabledNode);
  await send('CSS.disable');
  await send('DOM.disable');
  await send('Emulation.setEmulatedMedia', { features: [] });

  const sizeButtons = '#panel-btn .button-shape:first-child';
  const keyboardButton = `${sizeButtons} .btn.md:not(:disabled)`;
  await checkFocus(`${sizeButtons} .btn.sm:not(:disabled)`);
  await key('Tab');
  assert.ok(await matchesFocus(keyboardButton), 'Tab 应能移到真实按钮');
  assert.equal(await style(keyboardButton, 'box-shadow'), 'rgba(22, 93, 255, 0.18) 0px 0px 0px 3px', '真实按钮仍应显示键盘焦点环');

  for (const name of ['plus', 'download']) {
    const icon = `#panel-btn .icon-only [data-arco-icon="${name}"]`;
    assert.equal(await style(icon, 'width'), '16px', '图标按钮应有可见图标');
    assert.match(await style(icon, 'mask-image'), /^url\(/);
  }
  for (const [width, display] of [[1440, 'table'], [1024, 'block'], [390, 'block'], [320, 'block']]) {
    await viewport(width, 900);
    assert.equal(await style(matrix, 'display'), display);
    assert.deepEqual(await evaluate(`(() => {
      const main = document.querySelector('.main');
      const blockButton = document.querySelector('#panel-btn .btn.block');
      const s = getComputedStyle(blockButton);
      const allFit = [...document.querySelectorAll('${matrix} .btn, #panel-btn .button-shape .btn')].every(button => {
        const host = button.parentElement.getBoundingClientRect(), r = button.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.left >= host.left - 1 && r.right <= host.right + 1;
      });
      const hostStyle = getComputedStyle(blockButton.parentElement);
      const hostContentWidth = blockButton.parentElement.clientWidth - parseFloat(hostStyle.paddingLeft) - parseFloat(hostStyle.paddingRight);
      return [allFit, main.scrollWidth === main.clientWidth, blockButton.clientWidth + 2 === hostContentWidth, s.height, s.marginBottom, s.boxShadow];
    })()`), [true, true, true, '32px', '0px', 'none'], `${width}px 时所有按钮应完整可见，通栏按钮不应继承卡片样式`);
  }
  await viewport(1440, 900);
  await evaluate('document.querySelector("#loading-button-demo .btn").scrollIntoView({block: "center"})');
  await click('#loading-button-demo .btn');
  assert.ok(await evaluate('document.querySelector("#loading-button-demo .btn.loading[aria-busy=true][aria-disabled=true]") !== null'));
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#loading-button-demo .btn"), "::before").position'), 'static', '加载图标应随文字排布，不覆盖文案');

  await visit(`${gallery.href}#panel-switch`, '#panel-switch.active');
  const switchMatrix = '.switch-state-matrix';
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('${switchMatrix} tbody tr'), row =>
    Array.from(row.querySelectorAll('button'), button => {
      const wasOn = button.classList.contains('on');
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return [button.offsetWidth, button.offsetHeight, wasOn, button.disabled, button.inert,
        getComputedStyle(button).opacity, button.classList.contains('on') === wasOn];
    }))`), [[44, 22], [36, 20], [52, 28]].map(size => [
    [...size, true, false, true, '1', true], [...size, false, false, true, '1', true],
    [...size, true, true, true, '0.5', true], [...size, false, true, true, '0.5', true],
  ]));
  const liveSwitch = '#panel-switch [role="switch"]';
  const switchState = () => evaluate(`(() => {
    const button = document.querySelector('${liveSwitch}');
    return [button.classList.contains('on'), button.getAttribute('aria-checked')];
  })()`);
  assert.deepEqual(await switchState(), [false, 'false']);
  await click(liveSwitch);
  assert.deepEqual(await switchState(), [true, 'true']);
  await checkFocus(liveSwitch);
  await key(' ');
  assert.deepEqual(await switchState(), [false, 'false']);
  await viewport(320, 900);
  await waitFor(() => evaluate('innerWidth === 320'), '开关对照的窄屏未就绪');
  assert.ok(await evaluate(`document.documentElement.scrollWidth === innerWidth &&
    Array.from(document.querySelectorAll('${switchMatrix} td')).every(cell => cell.scrollWidth === cell.clientWidth)`));
  await viewport(1440, 900);
  console.log('通过：开关三个尺寸的四态对照、320px 窄屏、禁用保留值及鼠标/键盘切换');

  const commonPanel = name => visit(`${gallery.href}#panel-${name}`, `#panel-${name}.active`);
  await commonPanel('btn');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.button-shape:first-child .btn:disabled'), b => b.offsetHeight)`), [24, 32, 36]);
  assert.equal(await evaluate('document.querySelector(".button-shape .btn.icon-only.loading").inert'), true);

  await commonPanel('tag');
  const tagColors = await evaluate(`Array.from(document.querySelectorAll('.tag-appearance-matrix tbody tr'), row => {
    const [soft, solid, bordered] = Array.from(row.querySelectorAll('.tag'), tag => getComputedStyle(tag));
    return [soft.backgroundColor, solid.backgroundColor, bordered.borderTopColor];
  })`);
  assert.equal(new Set(tagColors.map(row => row[1])).size, 8, '实心标签不可丢掉语义色');
  assert.ok(tagColors.every(([soft, solid, border]) => soft !== solid && solid === border));
  const tagChoice = '.tag-choice-samples .variant-sample:first-child button';
  const pressed = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).getAttribute('aria-pressed')`);
  await click(tagChoice);
  assert.equal(await pressed(tagChoice), 'true');
  await checkFocus(tagChoice);
  await key(' ');
  assert.equal(await pressed(tagChoice), 'false');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.tag-choice-samples button:disabled'), b => {
    b.dispatchEvent(new MouseEvent('click', {bubbles:true}));
    return [b.classList.contains('checked'), b.getAttribute('aria-pressed')];
  })`), [[false, 'false'], [true, 'true']]);
  const tagClose = '.tag-close-samples .variant-sample:first-child button';
  await checkFocus(tagClose);
  await key('Enter');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.tag-close-samples button'), b => {
    if (b.disabled) b.dispatchEvent(new MouseEvent('click', {bubbles:true}));
    return b.closest('.tag').hidden;
  })`), [true, false]);

  await commonPanel('badge');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.badge-count-samples .badge-count'), b => [b.textContent, getComputedStyle(b).display !== 'none'])`),
    [['0', false], ['0', true], ['99', true], ['99+', true], ['新', true]]);
  assert.equal(await evaluate(`document.querySelectorAll('#panel-badge .badge-wrap .icon > svg.icon-svg').length`), 10);
  await checkTextContrast('#panel-badge .badge-count:not([hidden])');
  await commonPanel('input');
  const svgMask = /data:image\/svg\+xml/;
  assert.match(await style('#panel-input .prefix', 'mask-image'), svgMask);
  assert.equal(await read('#panel-input .input.lg', 'placeholder'), `大尺寸 ${await style('#panel-input .input.lg', 'height')}`);
  await commonPanel('empty');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#panel-empty .empty-state-icon > svg'), icon =>
    [icon.getBoundingClientRect().width, icon.getBoundingClientRect().height])`), [[40, 40], [40, 40]]);
  await commonPanel('list-page');
  const listSearch = '#panel-list-page [data-table-search]';
  const listEmpty = '#panel-list-page [data-search-empty]';
  assert.match(await style('#panel-list-page .prefix', 'mask-image'), svgMask);
  await assign(listSearch, '没有这个项目');
  assert.equal(await style(listEmpty, 'display'), 'flex');
  assert.match(await style(`${listEmpty} .icon-svg`, 'mask-image'), svgMask);
  assert.equal(await style(`${listEmpty} .icon-svg`, 'width'), '40px');
  await assign(listSearch, '');
  assert.equal(await style(listEmpty, 'display'), 'none');
  console.log('通过：徽标、搜索前缀、空状态及列表无结果使用 SVG，结构模板同步');
  await commonPanel('icon');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.icon-motion-matrix tbody tr'), row =>
    Array.from(row.querySelectorAll('.icon-svg'), icon => [icon.offsetWidth, getComputedStyle(icon).animationName]))`),
    [14, 16, 20, 24].map(size => [[size, 'none'], [size, 'spin-rotate']]));
  await commonPanel('text');
  assert.equal(await style('#panel-text .text-display', 'font-size'), '32px');
  assert.equal(await style('#panel-text .text-tertiary', 'color'), 'rgb(99, 111, 126)');

  await commonPanel('ellipsis');
  const ellipsisStates = () => evaluate(`Array.from(document.querySelectorAll('#panel-ellipsis .ellipsis-expand-btn'), b =>
    [b.classList.contains('show'), b.getAttribute('aria-expanded')])`);
  assert.deepEqual(await ellipsisStates(), [[true, 'false'], [true, 'true'], [false, 'false'], [true, 'false'], [true, 'true'], [false, 'false']]);
  const suffixFold = '.suffix[data-ellipsis-case="collapsed"] .ellipsis-expand-btn';
  assert.equal(await style(suffixFold, 'position'), 'absolute');
  await checkFocus(suffixFold);
  await key('Enter');
  assert.equal(await style(suffixFold, 'position'), 'static', '展开后不遮住正文');
  assert.ok(await matchesFocus(suffixFold), '切换后保留键盘焦点');
  await evaluate(`(() => {
    const exp = document.querySelector('.suffix[data-ellipsis-case="collapsed"]');
    exp.querySelector('p').textContent = '一行字';
    window.dispatchEvent(new Event('resize'));
  })()`);
  await waitFor(async () => (await ellipsisStates())[3].join('/') === 'false/false', '变短后应隐藏按钮并清除展开态');

  await commonPanel('link');
  const liveLink = '#panel-link a.text-link[href="#panel-overview"]';
  const blockedLink = '#panel-link a.text-link[aria-disabled="true"]';
  assert.equal(await evaluate(`document.querySelectorAll('#panel-link :is(.link-state-matrix, [data-link-state], span.text-link, .text-link:is(.success, .warning, .danger))').length`), 0);
  assert.equal(await style(liveLink, 'color'), 'rgb(22, 93, 255)');
  assert.equal(await style(blockedLink, 'color'), 'rgb(169, 174, 184)');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(blockedLink)}).hasAttribute('href')`), false);
  await checkFocus(blockedLink);
  assert.ok(!(await matchesFocus(blockedLink)), '禁用链接不能聚焦');
  assert.deepEqual(await evaluate(`(() => {
    const link = document.querySelector(${JSON.stringify(blockedLink)});
    link.href = '#panel-ov-must-not-navigate';
    const stopped = ['click', 'auxclick'].map(type => !link.dispatchEvent(new MouseEvent(type, {bubbles:true, cancelable:true, button:type === 'click' ? 0 : 1})));
    link.removeAttribute('href');
    return stopped;
  })()`), [true, true]);
  await send('DOM.enable');
  await send('CSS.enable');
  const linkRoot = (await send('DOM.getDocument')).root;
  const liveLinkNode = (await send('DOM.querySelector', { nodeId: linkRoot.nodeId, selector: liveLink })).nodeId;
  for (const [state, color] of [['hover', 'rgb(242, 243, 245)'], ['active', 'rgb(229, 230, 235)']]) {
    await forceState(liveLinkNode, state);
    await waitFor(async () => await style(liveLink, 'background-color') === color, `真实链接应有 ${state} 反馈`);
    assert.equal(await style(liveLink, 'text-decoration-line'), 'underline');
  }
  await forceState(liveLinkNode, 'focus-visible');
  assert.notEqual(await style(liveLink, 'box-shadow'), 'none');
  await forceState(liveLinkNode);
  await send('CSS.disable');
  await send('DOM.disable');
  await checkFocus(liveLink);
  await key('Enter');
  await waitFor(() => evaluate(`location.hash === '#panel-overview' && !!document.querySelector('#panel-overview.active')`), '真实链接应支持键盘导航');

  assert.deepEqual(await evaluate(`(() => {
    const colors = new Map([['进行中', 'blue'], ['已完成', 'green'], ['已暂停', 'gray'], ['有风险', 'orange'], ['异常', 'red']]);
    return [...document.querySelectorAll('.content-panel .tag')].filter(tag => {
      const color = colors.get(tag.textContent.trim());
      return color && !tag.classList.contains(color);
    }).map(tag => [tag.closest('.content-panel').id, tag.textContent]);
  })()`), [], '同名业务状态不应跨页变色');
  await commonPanel('pageheader');
  await checkFocus('#panel-pageheader a[aria-label="返回项目列表"]');
  await key('Enter');
  await waitFor(() => evaluate(`location.hash === '#panel-list-page' && !!document.querySelector('#panel-list-page.active')`), '返回链接应到达项目列表');
  await commonPanel('progress');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#panel-progress [role=progressbar]'), el => {
    const label = document.getElementById(el.getAttribute('aria-labelledby'));
    return [label?.textContent, el.getAttribute('aria-valuenow'), Boolean(label?.getClientRects().length)];
  })`), [['处理中', '60', true], ['已完成', '100', true], ['处理延迟', '80', true], ['处理失败', '35', true],
    ['处理中', '75', true], ['已完成', '100', true], ['处理延迟', '60', true], ['处理失败', '42', true]]);
  await commonPanel('approval');
  await evaluate(`document.querySelector('#panel-approval [data-reject]').click()`);
  assert.equal(await read('#panel-approval .steps-item.danger .steps-label', 'textContent'), '财务审批（驳回）');
  assert.ok(await evaluate(`!document.querySelector('#panel-approval .steps-item:is(.active, [aria-current=step]), #panel-approval [data-approval-complete].done')`));
  assert.equal(await read('#panel-approval .timeline-item.danger .timeline-title', 'textContent'), '财务审批驳回');
  console.log('通过：真实链接交互、状态配色、返回目标、进度提示及审批驳回一致');

  await viewport(320, 900);
  await waitFor(() => evaluate('innerWidth === 320'), '通用组件布局视口未就绪');
  for (const panel of ['btn', 'tag', 'badge', 'switch', 'icon', 'text', 'ellipsis', 'link', 'progress', 'approval']) {
    await commonPanel(panel);
    assert.ok(await evaluate('document.documentElement.scrollWidth === innerWidth'), panel + ' 不应在 320px 产生页面横向滚动');
  }
  assert.ok(await evaluate(`(() => {
    const row = document.querySelector('#panel-approval .steps').parentElement.parentElement;
    return row.scrollWidth <= row.clientWidth + 1;
  })()`), '审批记录不应超出窄屏卡片');
  await commonPanel('colors');
  assert.ok(await evaluate(`[...document.querySelectorAll('#panel-colors .swatch .v')]
    .every(value => value.scrollWidth <= value.clientWidth + 1)`), '窄屏应能读到完整色值');
  await commonPanel('transfer');
  const alignedTransfer = () => evaluate(`(() => {
    const [source, target] = document.querySelectorAll('#panel-transfer .transfer-panel');
    const [a, b] = [source.getBoundingClientRect(), target.getBoundingClientRect()];
    return Math.abs(a.top - b.top) <= 1 && Math.abs(a.bottom - b.bottom) <= 1;
  })()`);
  assert.ok(await alignedTransfer(), '目标列表为空时两栏仍应对齐');
  await click('#panel-transfer .transfer-item input');
  await click('#panel-transfer .transfer-btn[data-op="right"]');
  assert.equal(await read('#panel-transfer .transfer-panel:last-child .transfer-item', 'textContent'), '研发部');
  assert.ok(await alignedTransfer(), '移动项后两栏仍应对齐');

  await commonPanel('cascader');
  const cascader = '#panel-cascader .cascader';
  await click(`${cascader} .cascader-trigger`);
  await click(`${cascader} [data-level="1"] .has-child`);
  await click(`${cascader} [data-level="2"] .has-child[data-parent="广东省"]`);
  assert.ok(await evaluate(`(() => {
    const menu = document.querySelector('${cascader} .cascader-panel');
    const box = menu.getBoundingClientRect();
    return menu.querySelectorAll('.cascader-menu:not([hidden])').length === 3 &&
      box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth === innerWidth;
  })()`), '窄屏三级菜单须完整显示，不撑宽页面');
  await click(`${cascader} [data-level="3"] [data-parent="深圳市"]`);
  assert.equal(await read(`${cascader} .cascader-value`, 'textContent'), '广东省 / 深圳市 / 南山区');
  await viewport(1440, 900);
  await commonPanel('avatar');
  for (const tone of ['success', 'warning', 'danger']) await checkTextContrast(`#panel-avatar .avatar.${tone}`);
  await commonPanel('table');
  await checkTextContrast('#panel-table [data-fg="danger-text"]');
  console.log('通过：窄屏三级选择、穿梭框对齐、审批及色板宽度，按钮和状态文字对比度');
  console.log('通过：通用组件交叉状态、标签禁用和键盘行为、收起状态复位、链接禁用及 320px 布局');

  await visit(`${gallery.href}#panel-select`, '#panel-select.active');
  const invalidSelect = '#panel-select .select.invalid';
  assert.equal(await style(invalidSelect, 'background-color'), 'rgb(255, 236, 232)');
  await evaluate(`document.querySelector(${JSON.stringify(invalidSelect)}).focus()`);
  await waitFor(async () => (await style(invalidSelect, 'background-color')) === 'rgb(255, 255, 255)', '校验失败的选择器聚焦时应切回白底');
  assert.equal(await style(invalidSelect, 'border-top-color'), 'rgb(245, 63, 63)', '聚焦时应保留红色校验边框');
  console.log('通过：按钮 8 × 5 状态、真实键盘焦点、窄屏布局、加载交互、选择器校验样式');

  for (const name of ['modal', 'drawer']) {
    const trigger = `[data-${name}-open="demo-${name}"]`;
    const close = `#demo-${name} .${name}-close`;
    await visit(`${gallery.href}#panel-${name}`, `#panel-${name}.active`);
    await click(trigger);
    assert.ok(await matchesFocus(close), `${name} 打开后应把焦点移入浮层`);
    assert.ok(await evaluate('document.querySelector("#gallery-sidebar").inert'), '打开时应锁住背景');
    await key('Tab', true);
    assert.ok(await matchesFocus(`#demo-${name} .${name}-footer button:last-child`), `${name} 反向 Tab 应循环`);
    await key('Tab');
    assert.ok(await matchesFocus(close), `${name} 正向 Tab 应循环`);
    await delay(300); // 等待弹窗或抽屉完成位移动画后再命中关闭按钮。
    await click(close);
    assert.ok(await matchesFocus(trigger), `${name} 点击关闭后应回到触发器`);
    await click(trigger);
    await clickAt(12, 12);
    assert.ok(await matchesFocus(trigger), `${name} 点击遮罩关闭后应回到触发器`);
    assert.equal(await evaluate('document.documentElement.style.overflow'), '', '关闭后应释放滚动锁');
    if (name === 'modal') {
      const draft = '#demo-modal-note', original = await read(draft, 'defaultValue');
      await assign(draft, '需补充行程单'); await click(trigger); await key('Escape');
      assert.equal(await read(draft, 'value'), '需补充行程单', 'Esc 只关层，不放弃修改');
      await click(trigger); await key('Tab', true); await key('Enter');
      assert.equal(await read(draft, 'value'), original, '明确放弃后应实际还原草稿');
    }
  }
  console.log('通过：桌面 Modal / Drawer 的点击、遮罩、Tab 循环和焦点归还');

  await viewport(390, 844);
  await visit(`${gallery.href}#panel-overview`, '#panel-overview.active');
  await evaluate('document.getElementById("gallery-toggle").focus()');
  await key('Tab');
  assert.ok(await evaluate('!document.querySelector("#gallery-sidebar").contains(document.activeElement)'), '关闭时 Tab 不应进入侧栏');
  await click('#gallery-toggle');
  assert.ok(await matchesFocus('#gallery-sidebar'), '打开时焦点应进入导航，不自动弹出键盘');
  await key('Tab');
  assert.ok(await matchesFocus('#nav-search-input'), 'Tab 应能进入搜索框');
  await key('Escape');
  assert.ok(await matchesFocus('#gallery-toggle'), 'Esc 后应回到菜单按钮');
  assert.equal(await evaluate('document.querySelector("#gallery-toggle").getAttribute("aria-expanded")'), 'false');
  console.log('通过：390px 侧栏的开启、Tab 和 Esc 焦点管理');

  const listState = state => evaluate(`document.getElementById('projects-content').dataset.loadState === ${JSON.stringify(state)}`);
  const visible = id => evaluate(`document.getElementById(${JSON.stringify(id)}).getClientRects().length > 0`);
  const tableHeight = () => evaluate('document.getElementById("projects").getBoundingClientRect().height');
  const fitsWidth = async () => assert.equal(await evaluate('document.documentElement.scrollWidth'), 390, '样例在窄屏不应横向溢出');

  await visit(`${example.href}?scenario=success`, '#projects');
  assert.equal(await style('.page-title', 'font-size'), '24px', '独立样例窄屏的页面标题不与区块标题同级');
  assert.equal(await style('#projects-title', 'font-size'), '20px');
  assert.equal(await style('#projects-error .result-title', 'font-size'), '16px');
  assert.ok(await listState('loading'), '首次加载应展示骨架');
  assert.ok(await visible('projects-skeleton') && !(await visible('projects-rows')));
  assert.equal(await evaluate('document.getElementById("projects-content").getAttribute("aria-busy")'), 'true');
  const loadingHeight = await tableHeight();
  await fitsWidth();
  await waitFor(() => listState('ready'), '直接成功场景未显示项目');
  assert.ok(await visible('projects-rows') && !(await visible('projects-skeleton')));
  assert.equal(await tableHeight(), loadingHeight, '从骨架切到列表时不应改变表格高度');
  await fitsWidth();

  await visit(`${example.href}?scenario=empty`, '#projects');
  await waitFor(() => listState('empty'), '空数据场景未显示空态');
  assert.ok(await visible('projects-empty') && !(await visible('projects-error')) && !(await visible('projects-table')));
  await fitsWidth();

  await visit(example.href, '#projects');
  await waitFor(() => listState('error'), '默认场景未显示加载失败');
  assert.ok(await visible('projects-error') && !(await visible('projects-empty')) && !(await visible('projects-table')));
  await fitsWidth();
  await key('Tab');
  assert.ok(await matchesFocus('#retry-projects'), '键盘应能到达重试按钮');
  await key(' ');
  assert.ok(await listState('retrying') && await visible('retry-spinner'));
  assert.equal(await evaluate('document.getElementById("retry-projects").getAttribute("aria-disabled")'), 'true');
  await key(' ');
  assert.ok(await matchesFocus('#retry-projects'), '重试中应保留当前焦点');
  await fitsWidth();
  await waitFor(() => listState('ready'), '重试后未恢复列表');
  assert.ok(await matchesFocus('#projects-title') && !(await visible('projects-error')), '重试成功后焦点应回到已恢复的区域');
  await key('Tab');
  assert.ok(await matchesFocus('#edit-north'), '重试后应可继续用键盘编辑');
  await fitsWidth();
  console.log('通过：390px 样例的骨架占位、正常／空态／失败、键盘重试及焦点恢复');

  await click('#edit-south');
  assert.ok(await matchesFocus('#close-edit'));
  assert.equal(await read('#project-name', 'value'), '南桥组件集');
  await key('Escape');
  assert.ok(await matchesFocus('#edit-south'), '无修改时直接关闭，焦点应回到实际触发器');

  const editorOpen = () => evaluate('document.getElementById("edit-project").classList.contains("open")');
  const memberChips = () => evaluate(`Array.from(document.querySelectorAll('#member-chips .tag > span'), chip => chip.textContent)`);
  const memberOption = value => `#member-panel input[value=${value}]`;
  async function checkDiscardConfirmation() {
    assert.ok(await editorOpen() && await visible('discard-project-actions') && !(await visible('project-form')));
    assert.ok(await matchesFocus('#keep-editing'), '打开确认后默认聚焦「继续编辑」');
    assert.equal(await evaluate('document.documentElement.style.overflow'), 'hidden');
    await fitsWidth();
  }
  async function checkUnchangedNorthRow() {
    assert.deepEqual(await evaluate(`(() => {
      const row = document.getElementById('edit-north').closest('tr');
      return [row.querySelector('.biz-name').textContent, row.querySelector('.tag').dataset.status];
    })()`), ['北岸演示站', 'active']);
  }

  await click('#edit-north');
  await checkFocus('#project-name');
  await assign('#project-name', '未保存草稿');
  await delay(220);
  await clickAt(12, 12);
  await checkDiscardConfirmation();
  await key('Tab', true);
  assert.ok(await matchesFocus('#discard-project'), '确认界面内反向 Tab 应循环');
  await key('Escape');
  assert.ok(await visible('project-form') && await matchesFocus('#project-name'), '确认界面 Esc 应回到表单，不是丢弃修改');
  assert.equal(await read('#project-name', 'value'), '未保存草稿');

  await click('#close-edit');
  await checkDiscardConfirmation();
  await key('Enter');
  assert.ok(await visible('project-form') && await matchesFocus('#close-edit'));
  await click('#cancel-edit');
  await checkDiscardConfirmation();
  await click('#discard-project');
  assert.ok(!(await editorOpen()) && await matchesFocus('#edit-north'));
  await checkUnchangedNorthRow();

  await click('#edit-south');
  await assign('#project-status', 'active');
  await key('Escape');
  await checkDiscardConfirmation();
  await clickAt(12, 12);
  assert.ok(await visible('project-form'), '确认界面点击遮罩只应返回编辑');
  await assign('#project-status', 'paused');
  await key('Escape');
  assert.ok(!(await editorOpen()) && await matchesFocus('#edit-south'), '值改回原值后关闭不应再提示');
  console.log('通过：编辑弹窗的遮罩、Esc、关闭、取消、继续编辑和确认放弃');

  await viewport(390, 520);
  await click('#edit-north');
  assert.deepEqual(await memberChips(), ['林晓'], '打开时应回显原有成员');
  await checkFocus('#pick-members');
  await delay(220);
  await key('Enter');
  assert.ok(await matchesFocus('#member-search'), '打开成员下拉应聚焦搜索框');
  const memberPanelAnchored = () => evaluate(`(() => {
    const panel = document.getElementById('member-panel');
    const box = panel.getBoundingClientRect(), anchor = document.getElementById('pick-members').getBoundingClientRect();
    const gap = panel.dataset.floatingSide === 'top' ? anchor.top - box.bottom : box.top - anchor.bottom;
    return box.width > 0 && box.left >= 0 && box.right <= 390 && box.top >= 0 && box.bottom <= 520 && Math.abs(gap - 7) < 2;
  })()`);
  await waitFor(memberPanelAnchored, '成员下拉应在窄屏可视区内对齐触发器');
  assert.equal(await evaluate('document.getElementById("member-panel").dataset.floatingSide'), 'top', '下方空间不足时应向上展开');
  await assign('#member-search', '没有此人');
  assert.equal(await read('#member-results', 'textContent'), '无匹配成员');
  assert.deepEqual(await memberChips(), ['林晓'], '搜索过滤不能清除已选项');
  await waitFor(memberPanelAnchored, '搜索结果缩高后应重新贴合触发器');
  await key('ArrowDown');
  await key('Enter');
  assert.ok(await editorOpen() && await matchesFocus('#member-search') && !(await read('#save-project', 'className')).includes('loading'));
  await key('Escape');
  assert.ok(!(await visible('member-panel')) && await editorOpen() && await matchesFocus('#pick-members'));
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', repeat:true, bubbles:true, cancelable:true}))`);
  assert.ok(await editorOpen() && !(await visible('discard-project-actions')), '长按 Esc 不应跨过下拉继续关弹窗');

  await key(' ');
  assert.equal(await read('#member-search', 'value'), '', '重开下拉应清空上一次搜索');
  assert.ok(await read(memberOption('lin'), 'checked'));
  await assign('#member-search', ' 赵 ');
  await key('ArrowDown');
  assert.ok(await matchesFocus(memberOption('zhao')));
  await key(' ');
  assert.ok(await read(memberOption('zhao'), 'checked'));
  assert.deepEqual(await memberChips(), ['林晓', '赵宁']);
  await key('ArrowUp');
  assert.ok(await matchesFocus('#member-search'));
  await assign('#member-search', '陈');
  await key('Enter');
  assert.ok(await matchesFocus(memberOption('chen')), '搜索框 Enter 应进入匹配项，不能提交编辑表单');
  await key('Enter');
  assert.ok(await read(memberOption('chen'), 'checked'));
  await key('Escape');
  assert.ok(await editorOpen() && !(await visible('member-panel')) && !(await visible('discard-project-actions')));
  await key('Tab');
  assert.ok(await matchesFocus('#member-chips button[aria-label="移除 陈一"]'));
  await key('Enter');
  assert.deepEqual(await memberChips(), ['林晓', '赵宁']);
  assert.ok(!await read(memberOption('chen'), 'checked') && await matchesFocus('#pick-members'), '移除标签应同步复选状态并归还焦点');
  await key('Escape');
  await checkDiscardConfirmation();
  await key('Enter');
  assert.ok(await visible('project-form') && await matchesFocus('#pick-members'));
  assert.deepEqual(await memberChips(), ['林晓', '赵宁']);
  await key('Escape');
  await click('#discard-project');
  assert.ok(!(await editorOpen()) && await matchesFocus('#edit-north'));
  assert.equal(await read('#projects-rows tr:first-child .biz-member-summary', 'textContent'), '协作：林晓');
  console.log('通过：窄屏可搜索多选的回显、无结果、位置更新、键盘选取/移除、逐层 Esc 与放弃修改');

  await viewport(390, 844);
  await click('#edit-north');
  assert.equal(await read('#project-name', 'value'), '北岸演示站', '已放弃的草稿不得进入下次编辑');
  assert.deepEqual(await memberChips(), ['林晓'], '放弃后应重新回显已保存的成员');
  await assign('#project-name', '北岸预览站');
  await assign('#project-status', 'paused');
  // 记录真正到达业务表单的提交，以区别组件防重和保存结果。
  await evaluate(`window.editSubmits = 0;
    document.getElementById('project-form').addEventListener('submit', () => window.editSubmits++);`);
  await delay(220);
  await click('#pick-members');
  await click('#member-panel .checkbox:has(input[value=qiao])');
  assert.deepEqual(await memberChips(), ['林晓', '乔然']);
  await key('Escape');
  await click('#save-project');
  assert.ok(await evaluate('document.querySelector("#save-project.loading[aria-busy=true]") !== null'));
  assert.ok(await read('#project-name', 'disabled') && await read('#project-status', 'disabled'));
  assert.ok(await read('#close-edit', 'disabled') && await read('#cancel-edit', 'disabled'));
  assert.ok(await read('#pick-members', 'disabled') && await read('#member-chips button', 'disabled'));
  await key('Enter');
  await evaluate('document.getElementById("project-form").requestSubmit(document.getElementById("save-project"))');
  await clickAt(12, 12);
  await key('Escape');
  assert.ok(await editorOpen() && !(await visible('discard-project-actions')), '保存中不得关闭或进入放弃确认');
  await waitFor(() => visible('project-save-error'), '首次保存后未显示可重试的错误');
  assert.ok(await editorOpen() && await matchesFocus('#save-project'), '保存失败后应保持弹窗和重试焦点');
  assert.ok(!(await read('#project-name', 'disabled')) && !(await read('#project-status', 'disabled')));
  assert.equal(await evaluate('window.editSubmits'), 1);
  assert.equal(await read('#project-name', 'value'), '北岸预览站');
  assert.equal(await read('#project-status', 'value'), 'paused');
  assert.deepEqual(await memberChips(), ['林晓', '乔然'], '保存失败应同时保留成员草稿');
  assert.equal(await read('#save-project', 'textContent'), '重试保存');
  assert.match(await read('#project-save-status', 'textContent'), /保存失败/);
  await checkUnchangedNorthRow();
  await fitsWidth();
  await key('Escape');
  await checkDiscardConfirmation();
  await key('Enter');
  assert.ok(await visible('project-save-error') && await matchesFocus('#save-project'));
  await key('Enter');
  await waitFor(async () => !(await editorOpen()), '重试保存后应关闭弹窗');
  assert.equal(await evaluate('window.editSubmits'), 2);
  assert.equal(await read('.biz-name', 'textContent'), '北岸预览站');
  assert.ok(await evaluate('document.querySelector("#projects-rows .tag.gray[data-status=paused]").textContent === "已暂停"'));
  assert.equal(await read('#projects-rows tr:first-child .biz-member-summary', 'textContent'), '协作：林晓、乔然');
  assert.ok(await matchesFocus('#edit-north'), '重试成功后应关闭并归还焦点');
  assert.match(await read('#projects-status', 'textContent'), /已保存/);
  await click('#edit-north');
  assert.equal(await read('#project-name', 'value'), '北岸预览站');
  assert.equal(await read('#project-status', 'value'), 'paused');
  assert.deepEqual(await memberChips(), ['林晓', '乔然'], '重新打开应回显保存后的成员');
  assert.ok(!(await visible('project-save-error')), '再次打开时不应残留保存错误');
  await key('Escape');
  assert.deepEqual(errors, []);
  console.log('通过：390px 独立样例的保存防重、失败保留草稿、重试回写和焦点归还');

  await viewport(1440, 900);
  await visit(`${example.href}?scenario=success&save=success`, '#projects');
  await waitFor(() => listState('ready'), '桌面直接成功场景未显示项目');
  assert.equal(await read('#projects-rows .tag[data-status="active"]', 'className'), 'tag blue');
  await click('#edit-south');
  await assign('#project-name', '　  ');
  await click('#save-project');
  assert.equal(await evaluate("document.querySelector('#project-name').validity.patternMismatch"), true);
  assert.ok(await editorOpen() && await matchesFocus('#project-name'));
  await assign('#project-name', '  南桥预览站  ');
  await assign('#project-status', 'active');
  await checkFocus('#project-name');
  await key('Enter');
  await waitFor(async () => !(await editorOpen()), '直接保存成功后应关闭弹窗');
  assert.equal(await read('#projects-rows tr:last-child .biz-name', 'textContent'), '南桥预览站');
  assert.equal(await read('#projects-rows tr:last-child .tag', 'className'), 'tag blue');
  assert.ok(await matchesFocus('#edit-south'));
  console.log('通过：桌面样例通过表单 Enter 直接保存并回写目标行');
  await evaluate(`document.querySelector('main').insertAdjacentHTML('beforeend', ${JSON.stringify(snippet('approval', 'data-approval-flow'))})`);
  await evaluate(`document.querySelector('[data-approval-flow] [data-approve]').click()`);
  assert.ok(await evaluate(`!!document.querySelector('[data-approval-flow] [data-approval-complete].done svg') &&
    !document.querySelector('[data-approval-flow] .steps-item:is(.active, [aria-current=step])') &&
    [...document.querySelectorAll('[data-approval-flow] :is([data-approve], [data-reject])')].every(button => button.disabled)`));
  assert.equal(await read('[data-approval-flow] .timeline-item.success .timeline-title', 'textContent'), '财务审批通过');
  console.log('通过：复制审批模板脱离组件库后，通过结果与终点同步完成');

  await visit(`${gallery.href}#panel-overview`, '#panel-overview.active');
  for (const width of [1440, 390]) {
    await viewport(width, 900);
    await waitFor(() => evaluate('innerWidth === ' + width), '文字层级检测的视口未就绪');
    assert.deepEqual(await evaluate(`(() => {
      const items = [...document.querySelectorAll('.nav-item[data-target]')];
      const failed = [];
      const rules = [
        ['.page-title', 'H1', '24px', '700'],
        ['.block-title:not(summary)', 'H2', '20px', '600'],
        ['.block-label', 'H3', '16px', '600'],
        ['.card-title', 'H3', '16px', '600'],
        ['.border-caption', 'FIGCAPTION', '14px', '500'],
        ['.api-block > summary', 'SUMMARY', '14px', '500'],
        ['.hint, .block-title .en, .block-label .en', null, '12px', '400'],
      ];
      for (const item of items) {
        item.click();
        const panel = document.getElementById('panel-' + item.dataset.target);
        if (!panel?.classList.contains('active') || panel.querySelectorAll('.page-title').length !== 1 || !panel.querySelector('h2.block-title')) {
          failed.push([item.dataset.target, '页面标题结构']);
          continue;
        }
        for (const [selector, tag, size, weight] of rules) {
          for (const node of panel.querySelectorAll(selector)) {
            const css = getComputedStyle(node);
            if ((tag && node.tagName !== tag) || css.fontSize !== size || css.fontWeight !== weight ||
                (node.clientWidth > 1 && node.scrollWidth > node.clientWidth + 1)) {
              failed.push([item.dataset.target, selector, node.tagName, css.fontSize, css.fontWeight]);
            }
          }
        }
      }
      return [items.length, failed];
    })()`), [82, []], width + 'px：面板标题、样例标注和折叠 API 层级');
  }
  assert.equal(await style('.gallery-title', 'font-size'), '16px');
  await viewport(1440, 900);
  console.log('通过：82 个面板在桌面和窄屏均可进入，标题、示例与辅助文字层级正确');

  const arco = name => visit(`${gallery.href}#panel-${name}`, `#panel-${name}.active`);
  const capture = async name => {
    if (!process.env.ARCO_SCREENSHOT_DIR) return;
    await delay(240); // 等待弹窗及颜色过渡稳定再截图。
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(process.env.ARCO_SCREENSHOT_DIR, name + '.png'), Buffer.from(data, 'base64'));
  };

  await arco('icon');
  assert.equal(await evaluate('document.querySelectorAll("#icon-catalog button").length'), 16);
  await capture('arco-icon-catalog');
  await assign('#icon-catalog-search', '不存在');
  assert.equal(await read('#icon-catalog-feedback', 'textContent'), '未找到匹配的图标');
  await assign('#icon-catalog-search', '筛选');
  assert.equal(await evaluate('document.querySelector("#icon-catalog button:not([hidden])").dataset.iconCopy'), 'filter');
  await assign('#icon-catalog-search', 'SEARCH');
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#icon-catalog button:not([hidden])")].map(button => button.dataset.iconCopy)'), ['search']);
  assert.match(await style('#icon-catalog [data-arco-icon=search]', 'mask-image'), /data:image\/svg\+xml/);
  await evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText(text) { window.copiedIcon = text; return Promise.resolve(); } } })`);
  await click('#icon-catalog [data-icon-copy=search]');
  assert.match(await evaluate('window.copiedIcon'), /<svg\b[\s\S]*interactive-button\/search[\s\S]*<path[\s\S]*<\/svg>/);
  assert.equal(await read('#icon-catalog-feedback', 'textContent'), '已复制 search SVG');
  await evaluate('delete navigator.clipboard');

  await arco('result');
  assert.equal(await style('#panel-result .result.info .result-icon', 'color'), 'rgb(22, 93, 255)');
  assert.equal(await style('#panel-result .result.warning .result-icon', 'background-color'), 'rgb(255, 247, 232)');
  assert.match(await style('#panel-result .warning .arco-icon', 'mask-image'), /data:image\/svg\+xml/);
  await capture('arco-result-states');
  console.log('通过：16 个离线 SVG 的查找与复制、结果页信息态和警告态');

  await arco('dropdown');
  const menuTrigger = '#panel-dropdown [data-dropdown]';
  const menu = '#panel-dropdown .dropdown-menu';
  const menuItem = n => `${menu} li:nth-child(${n}) .dropdown-item`;
  const expanded = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).getAttribute('aria-expanded')`);
  await checkFocus(menuTrigger);
  await key('ArrowUp');
  assert.ok(await matchesFocus(menuItem(5)), '向上打开应聚焦最后一项');
  assert.equal(await expanded(menuTrigger), 'true');
  await key('Home');
  assert.ok(await matchesFocus(menuItem(1)));
  await key('ArrowDown');
  assert.ok(await matchesFocus(menuItem(2)));
  await key('ArrowDown');
  assert.ok(await matchesFocus(menuItem(5)), '方向键应跳过禁用项和分隔线');
  await key('ArrowDown');
  assert.ok(await matchesFocus(menuItem(1)), '方向键应循环');
  await key('End');
  assert.ok(await matchesFocus(menuItem(5)));
  assert.match(await evaluate(`document.querySelector(${JSON.stringify(menuItem(5))}).dataset.toast`), /^success::已删除/);
  await key('Home');
  await capture('arco-dropdown-keyboard');
  await key('Enter');
  assert.ok(await matchesFocus(menuTrigger));
  assert.equal(await expanded(menuTrigger), 'false');
  assert.ok(await evaluate('[...document.querySelectorAll(".message-item")].some(node => node.textContent.includes("已复制链接"))'));
  await key(' ');
  assert.ok(await matchesFocus(menuItem(1)), 'Space 应打开菜单');
  await key('Tab');
  assert.equal(await expanded(menuTrigger), 'false');
  assert.ok(await matchesFocus('#panel-dropdown summary'), 'Tab 离开菜单后应继续到后续控件');

  await arco('popover');
  const popoverTrigger = '#panel-popover [data-popover]';
  await click(popoverTrigger);
  assert.ok(await matchesFocus('#panel-popover [data-popover-close]'));
  assert.equal(await expanded(popoverTrigger), 'true');
  await key('Escape');
  assert.ok(await matchesFocus(popoverTrigger));
  await click(popoverTrigger);
  await click('#panel-popover .page-title');
  assert.equal(await expanded(popoverTrigger), 'false');
  await click(popoverTrigger);
  await key('Tab');
  assert.ok(await matchesFocus('#panel-popover summary'), '非模态气泡不应锁住 Tab');
  assert.equal(await expanded(popoverTrigger), 'false');

  await arco('popconfirm');
  const confirmTrigger = '#panel-popconfirm [data-popconfirm]';
  await click(confirmTrigger);
  assert.ok(await matchesFocus('#panel-popconfirm [data-popconfirm-cancel]'));
  await key('Enter');
  assert.ok(await matchesFocus(confirmTrigger));
  assert.equal(await expanded(confirmTrigger), 'false');
  assert.equal(await evaluate('[...document.querySelectorAll(".message-item")].some(node => node.textContent.includes("已删除"))'), false);
  await click(confirmTrigger);
  await key('Tab');
  assert.ok(await matchesFocus('#panel-popconfirm .popconfirm-actions .danger'));
  await capture('arco-popconfirm-keyboard');
  await key('Enter');
  assert.ok(await matchesFocus(confirmTrigger));
  assert.ok(await evaluate('[...document.querySelectorAll(".message-item")].some(node => node.textContent.includes("已删除"))'));
  console.log('通过：Dropdown 键盘与禁用项、Popover 关闭行为、Popconfirm 取消优先');

  await arco('treeselect');
  const treeTrigger = '#panel-treeselect .treeselect-trigger';
  const treeNode = value => `#panel-treeselect [data-tree-value=${value}]`;
  const attribute = (selector, name) => evaluate(`document.querySelector(${JSON.stringify(selector)}).getAttribute(${JSON.stringify(name)})`);
  await evaluate(`document.querySelector('#panel-treeselect .treeselect').addEventListener('treeselect-change', event => { window.treeChoices = [...(window.treeChoices || []), event.detail]; });`);
  await checkFocus(treeTrigger);
  await key('Enter');
  assert.ok(await matchesFocus(treeNode('model')));
  assert.equal(await attribute(treeTrigger, 'aria-haspopup'), 'tree');
  assert.equal(await expanded(treeTrigger), 'true');
  await key('ArrowRight');
  assert.ok(await matchesFocus(treeNode('model-a')));
  await key('ArrowDown');
  assert.ok(await matchesFocus(treeNode('model-b')));
  await key('Home');
  await key('ArrowLeft');
  assert.equal(await attribute(treeNode('model'), 'aria-expanded'), 'false');
  await key('End');
  assert.ok(await matchesFocus(treeNode('data')));
  await key('ArrowRight');
  assert.equal(await attribute(treeNode('data'), 'aria-expanded'), 'true');
  await key('ArrowRight');
  assert.ok(await matchesFocus(treeNode('reports')));
  await capture('arco-treeselect-keyboard');
  await key(' ');
  assert.ok(await matchesFocus(treeTrigger));
  assert.equal(await read('#panel-treeselect .treeselect-value', 'textContent'), '报表查询');
  assert.equal(await attribute(treeNode('reports'), 'aria-selected'), 'true');
  assert.deepEqual(await evaluate('window.treeChoices'), [{ value: 'reports', label: '报表查询' }]);
  await key('ArrowDown');
  assert.ok(await matchesFocus(treeNode('reports')), '再次打开应定位当前已选项');
  await key('ArrowLeft');
  assert.ok(await matchesFocus(treeNode('data')));
  await key('ArrowLeft');
  assert.equal(await attribute(treeNode('data'), 'aria-expanded'), 'false');
  await key('Escape');
  assert.ok(await matchesFocus(treeTrigger));
  assert.equal(await evaluate('window.treeChoices.length'), 1, 'Esc 不应改变已选项');
  await key('Enter');
  assert.ok(await matchesFocus(treeNode('reports')));
  await key('Tab');
  assert.ok(await matchesFocus('#panel-treeselect summary'));
  assert.equal(await expanded(treeTrigger), 'false');
  console.log('通过：TreeSelect 键盘展开、移动、选取、取消及 Tab 离开');

  await arco('tooltip');
  const tipTrigger = '#panel-tooltip button[data-tooltip]';
  const tip = '[role=tooltip]';
  async function hover(selector) {
    const [x, y] = await evaluate(`(() => { const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [box.x + box.width / 2, box.y + box.height / 2]; })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 12, y: 12 });
  await checkFocus(tipTrigger);
  assert.equal(await read(tip, 'textContent'), '可在设置中修改此项');
  assert.equal(await attribute(tipTrigger, 'aria-describedby'), 'tooltip-example-help ' + await read(tip, 'id'));
  await capture('arco-tooltip-keyboard');
  await key('Escape');
  assert.ok(await matchesFocus(tipTrigger));
  assert.equal(await attribute(tipTrigger, 'aria-describedby'), 'tooltip-example-help');
  assert.equal(await evaluate('document.querySelector("[role=tooltip]")'), null);
  await key('Tab');
  assert.ok(await matchesFocus('#panel-tooltip .tag[data-tooltip]'));
  assert.equal(await read(tip, 'textContent'), '只有管理员可以更改公开状态');
  await key('Tab');
  assert.equal(await evaluate('document.querySelector("[role=tooltip]")'), null);
  await hover(tipTrigger);
  await waitFor(() => evaluate('document.querySelector("[role=tooltip]")?.textContent === "可在设置中修改此项"'), '鼠标悬停时应打开 Tooltip');
  await hover(tip);
  await delay(180);
  assert.equal(await read(tip, 'textContent'), '可在设置中修改此项');
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 12, y: 12 });
  await waitFor(() => evaluate('!document.querySelector("[role=tooltip]")'), '移出 Tooltip 后应关闭');
  console.log('通过：Tooltip 聚焦、悬停、Esc 和描述关联');

  await arco('table-advanced');
  const filterButton = '#panel-table-advanced [data-column-filter]';
  const filterPopup = '#advanced-status-filter';
  const advancedTable = '#panel-table-advanced table[data-column-filters]';
  const filterOpen = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).matches(':popover-open')`);
  const option = name => `${filterPopup} input[value=${name}]`;
  const visibleRows = () => evaluate(`document.querySelectorAll('${advancedTable} tbody tr:not([data-column-filter-hidden])').length`);
  await click(`${advancedTable} [data-check-all]`);
  assert.equal(await read('#panel-table-advanced .bulk-count', 'textContent'), '4');
  await checkFocus(filterButton);
  await key('Enter');
  await waitFor(() => matchesFocus(option('running')), '打开筛选后焦点未进入浮层');
  await key(' ');
  await key('Tab');
  assert.ok(await matchesFocus(option('done')));
  await key(' ');
  assert.equal(await visibleRows(), 4, '未确认的条件不应影响列表');
  await click(`${filterPopup} [data-column-filter-apply]`);
  assert.equal(await visibleRows(), 3);
  assert.ok(await matchesFocus(filterButton));
  assert.equal(await read('#panel-table-advanced .bulk-count', 'textContent'), '3');
  assert.equal(await read(`${advancedTable} [data-check-all]`, 'checked'), true);
  assert.equal(await read(`${advancedTable} tr[data-column-filter-hidden] input`, 'checked'), false);
  await click(`${advancedTable} th[data-sort=number]`);
  assert.equal(await read(`${advancedTable} tbody tr:first-child td[data-value]`, 'textContent'), '8%');
  assert.equal(await visibleRows(), 3);
  await click(filterButton);
  await waitFor(() => matchesFocus(option('running')), '再次打开筛选后未聚焦');
  assert.equal(await read(option('running'), 'checked'), true);
  await key(' ');
  await key('Escape');
  assert.ok(await matchesFocus(filterButton));
  assert.equal(await visibleRows(), 3);
  await click(filterButton);
  await waitFor(() => matchesFocus(option('running')), '未打开筛选弹层');
  assert.equal(await read(option('running'), 'checked'), true, 'Esc 不应保留未确认的勾选');
  await click('#panel-table-advanced .page-title');
  assert.equal(await filterOpen(filterPopup), false, '点击外部应收起弹层');
  await click(filterButton);
  await waitFor(() => matchesFocus(option('running')), '未打开筛选弹层');
  await click(`${filterPopup} [data-column-filter-reset]`);
  assert.equal(await visibleRows(), 4);
  assert.equal(await read(`${advancedTable} [data-check-all]`, 'indeterminate'), true);
  await click(filterButton);
  await waitFor(() => matchesFocus(option('running')), '未打开筛选弹层');
  await click(option('paused'));
  await click(`${filterPopup} [data-column-filter-apply]`);
  assert.equal(await visibleRows(), 0);
  assert.equal(await read('#advanced-status-count', 'textContent'), '没有匹配的记录');
  assert.equal(await read('#panel-table-advanced .bulk-count', 'textContent'), '0');
  await click(filterButton);
  await waitFor(() => matchesFocus(option('running')), '未打开筛选弹层');
  await key(' ');
  await click(option('paused'));
  await click(`${filterPopup} [data-column-filter-apply]`);
  await click(`${advancedTable} [data-check-all]`);
  await click('#panel-table-advanced [data-bulk-remove]');
  assert.equal(await visibleRows(), 0);
  assert.equal(await evaluate(`document.querySelectorAll('${advancedTable} tbody tr').length`), 2, '批量删除不应删除被筛选隐藏的记录');
  console.log('通过：表头多选、确认和重置、键盘与焦点、空态、排序与可见行批量操作');

  await arco('calendar');
  assert.equal(await evaluate('document.querySelectorAll("#panel-calendar .calendar-day").length'), 42);
  await checkFocus('#panel-calendar [data-date="2026-12-03"]');
  await key('ArrowRight');
  assert.ok(await matchesFocus('#panel-calendar [data-date="2026-12-04"]'));
  await key('Enter');
  assert.equal(await evaluate('document.querySelector("#panel-calendar [data-calendar]").dataset.value'), '2026-12-04');
  await click('#panel-calendar [data-calendar-move="1"]');
  assert.match(await read('#panel-calendar [data-calendar-title]', 'textContent'), /2027 年 1 月/);
  await capture('calendar-preview');

  await arco('carousel');
  await waitFor(() => evaluate('document.querySelector("#panel-carousel img").naturalWidth > 0'), '轮播素材未加载');
  await click('#panel-carousel [data-carousel-next]');
  assert.equal(await evaluate('document.querySelector("#panel-carousel [data-carousel-to][aria-current=true]").dataset.carouselTo'), '1');
  await key('ArrowLeft');
  assert.equal(await evaluate('document.querySelector("#panel-carousel [data-carousel-to][aria-current=true]").dataset.carouselTo'), '0');

  await arco('comment');
  await click('#panel-comment [data-comment-toggle="like"]');
  assert.equal(await read('#panel-comment [data-comment-count]', 'textContent'), '3');
  assert.ok(await evaluate('document.querySelector("#panel-comment [data-comment-toggle=like]").matches("[aria-pressed=true]")'));

  await arco('image');
  await waitFor(() => evaluate('document.querySelector("#panel-image .image-media").naturalWidth > 0'), '图片素材未加载');
  assert.match(await read('#panel-image a[data-image-download]', 'href'), /^data:image\/png;base64,/);
  await click('#panel-image [data-image-preview]');
  assert.ok(await matchesFocus('#arco-image-modal .modal-close'));
  assert.equal(await read('#arco-image-modal .image-enlarged', 'alt'), await read('#panel-image .image-media', 'alt'));
  await capture('image-preview');
  await key('Escape');
  assert.ok(await matchesFocus('#panel-image [data-image-preview]'));
  console.log('通过：日历方向键与跨年、轮播、评论及图片预览');

  await arco('colorpicker');
  await assign('#panel-colorpicker [data-color-value]', '#12');
  assert.ok(await evaluate('document.querySelector("#panel-colorpicker [data-color-value]").matches("[aria-invalid=true]")'));
  await assign('#panel-colorpicker [data-color-value]', '#00b42a');
  assert.equal(await read('#panel-colorpicker input[type=color]', 'value'), '#00b42a');
  await assign('#panel-colorpicker input[type=color]', '#f53f3f');
  assert.equal(await read('#panel-colorpicker [data-color-value]', 'value'), '#F53F3F');

  await arco('inputtag');
  await checkFocus('#panel-inputtag .input-tag-field');
  await send('Input.insertText', { text: '设计' });
  await key('Enter');
  assert.ok(await evaluate('!!document.querySelector("#panel-inputtag [data-tag-value=设计]")'));
  await key('Backspace');
  assert.ok(await evaluate('!document.querySelector("#panel-inputtag [data-tag-value=设计]")'));

  await arco('mention');
  await checkFocus('#panel-mention input');
  await send('Input.insertText', { text: '@许' });
  await key('ArrowDown');
  assert.equal(await evaluate('document.querySelector("#panel-mention input").getAttribute("aria-activedescendant")'), 'arco-mention-xu');
  await key('Enter');
  assert.equal(await read('#panel-mention input', 'value'), '@许白 ');
  await send('Input.insertText', { text: '@' });
  assert.equal(await read('#arco-mention-options', 'hidden'), false);
  await key('Escape');
  assert.equal(await read('#arco-mention-options', 'hidden'), true);
  console.log('通过：颜色选择校验、标签输入增删、提及方向键与 Esc');

  await arco('affix');
  assert.ok(await evaluate(`(() => {
    const box = document.querySelector('#panel-affix .component-scroll-region'); box.scrollTop = 260;
    return Math.abs(box.querySelector('.affix').getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientTop) <= 1;
  })()`), '固钉应留在滚动区顶部');
  await arco('anchor');
  await click('#panel-anchor a[href="#arco-section-data"]');
  await waitFor(() => evaluate('document.getElementById("arco-anchor-scroll").scrollTop > 190 && document.querySelector("#panel-anchor a[aria-current]").hash === "#arco-section-data"'), '锚点未定位到目标');
  assert.ok(await matchesFocus('#arco-section-data'));
  await arco('backtop');
  assert.equal(await read('#panel-backtop .backtop', 'hidden'), true);
  await evaluate('document.getElementById("arco-backtop-scroll").scrollTop=240');
  await waitFor(async () => !(await read('#panel-backtop .backtop', 'hidden')), '返回顶部按钮未显示');
  await click('#panel-backtop .backtop');
  await waitFor(() => evaluate('document.querySelector("#panel-backtop .backtop").hidden && document.getElementById("arco-backtop-scroll").scrollTop === 0'), '返回顶部未完成');
  assert.ok(await matchesFocus('#arco-backtop-scroll'));

  await arco('resizebox');
  const width = () => evaluate('document.querySelector("#panel-resizebox .resizebox").getBoundingClientRect().width');
  const initialWidth = await width();
  await checkFocus('#panel-resizebox [data-resize-axis=x]');
  await key('ArrowRight');
  assert.equal(await width(), initialWidth + 16);
  const [handleX, handleY] = await evaluate(`(() => { const r = document.querySelector('#panel-resizebox [data-resize-axis=x]').getBoundingClientRect(); return [r.x + r.width / 2,r.y + r.height / 2]; })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, x: handleX, y: handleY, clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: handleX + 24, y: handleY });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', x: handleX + 24, y: handleY, clickCount: 1 });
  assert.equal(await width(), initialWidth + 40);
  console.log('通过：固钉、锚点、返回顶部和伸缩框的滚动、键盘、拖拽');

  await viewport(390, 844);
  await arco('layout');
  assert.ok(await evaluate(`(() => { const group = document.querySelector('#panel-layout'); return group.querySelector('.layout-sider').getBoundingClientRect().bottom <= group.querySelector('.layout-content').getBoundingClientRect().top; })()`));
  await arco('inputtag');
  await capture('inputtag-mobile');
  await arco('table-advanced');
  await evaluate(`document.querySelector('${filterButton}').scrollIntoView({ block: 'center', inline: 'center' })`);
  await click(filterButton);
  await waitFor(() => matchesFocus(option('running')), '窄屏筛选弹层未打开');
  assert.ok(await evaluate(`(() => { const r = document.querySelector('${filterPopup}').getBoundingClientRect(); return r.left >= 0 && r.right <= 390 && r.bottom <= 844; })()`), '表头筛选弹层不应被窄屏滚动容器裁切');
  await capture('arco-table-filter-mobile');
  await key('Escape');
  await visit(arcoSnapshot.href, '#snapshot-color');
  await assign('#snapshot-color [data-color-value]', '#4080ff');
  assert.equal(await read('#snapshot-color input[type=color]', 'value'), '#4080ff');
  await click('[popovertarget=task-status-filter]');
  await waitFor(() => matchesFocus('#task-status-filter input[value=running]'), '独立快照的表头筛选未打开');
  await key(' ');
  await click('#task-status-filter [data-column-filter-apply]');
  assert.equal(await read('#task-filter-status', 'textContent'), '显示 1 项');
  assert.equal(await evaluate('!!document.querySelector(".result.warning [data-arco-icon=exclamation-circle-fill]")'), true);
  console.log('通过：390px 布局换行与脱离画廊的新增组件快照');

  const edgeTrigger = '#snapshot-edge-menu [data-dropdown]';
  await click(edgeTrigger);
  assert.ok(await evaluate(`(() => {
    const anchor = document.querySelector('${edgeTrigger}').getBoundingClientRect();
    const popup = document.querySelector('#snapshot-edge-menu .dropdown-menu');
    const box = popup.getBoundingClientRect();
    return popup.dataset.floatingSide === 'top' && box.right <= 390 && box.left >= 0 && box.top >= 0 && box.bottom < anchor.top;
  })()`), '窄屏右下角菜单应向上翻，不应越界');
  await capture('arco-dropdown-mobile-edge');
  await key('Escape');
  assert.ok(await matchesFocus(edgeTrigger));
  await evaluate('document.querySelector("[data-modal-open=m1]").scrollIntoView({block:"center"})');
  await click('[data-modal-open=m1]');
  await delay(250); // 等待 Modal 完成位移动画再命中层内按钮。
  await click('#m1 [data-dropdown]');
  assert.ok(await matchesFocus('#m1 .dropdown-item'));
  assert.ok(await evaluate(`(() => {
    const popup = document.querySelector('#m1 .dropdown-menu');
    const scroller = document.querySelector('#m1 .table-wrap').getBoundingClientRect();
    const item = popup.querySelector('li:last-child button').getBoundingClientRect();
    const y = item.top + item.height / 2;
    return (y > scroller.bottom || y < scroller.top) && popup.contains(document.elementFromPoint(item.left + item.width / 2, y));
  })()`), '对话框滚动容器外的菜单项应仍然可以命中');
  await key('Escape');
  assert.equal(await expanded('#m1 [data-dropdown]'), 'false');
  assert.ok(await evaluate('document.getElementById("m1").classList.contains("open")'));
  assert.ok(await matchesFocus('#m1 [data-dropdown]'));
  await key('Escape');
  assert.ok(await matchesFocus('[data-modal-open=m1]'));
  assert.equal(await evaluate('document.getElementById("m1").classList.contains("open")'), false);
  console.log('通过：390px 右下翻转、独立快照的滚动裁切与 Esc 逐层关闭');

  await click('[data-modal-open=m1]');
  await delay(250);
  await checkFocus('#m1 [data-tooltip]');
  assert.ok(await evaluate(`(() => {
    const tooltip = document.querySelector('[role=tooltip]');
    const box = tooltip.getBoundingClientRect();
    return box.left >= 0 && box.right <= 390 && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === tooltip;
  })()`), '独立快照的 Tooltip 应在 Modal 上方且不越界');
  await key('Escape');
  assert.ok(await matchesFocus('#m1 [data-tooltip]'));
  assert.equal(await evaluate('document.getElementById("m1").classList.contains("open")'), true);
  await key('Escape');
  assert.ok(await matchesFocus('[data-modal-open=m1]'));

  const snapshotTree = '#snapshot-tree .treeselect-trigger';
  await checkFocus(snapshotTree);
  await key('ArrowDown');
  assert.ok(await matchesFocus('#snapshot-tree [data-tree-value=model]'));
  await key('ArrowDown');
  await key('Enter');
  assert.equal(await read('#snapshot-tree .treeselect-value', 'textContent'), '模型 A');
  assert.ok(await matchesFocus(snapshotTree));

  const loadingButton = '#snapshot-loading [type=submit]';
  await evaluate(`(() => {
    const form = document.getElementById('snapshot-loading'), button = form.querySelector('button');
    window.saves = 0; window.activations = 0;
    button.addEventListener('click', () => { window.activations++; });
    form.addEventListener('submit', event => { event.preventDefault(); window.saves++; button.classList.add('loading'); });
    button.scrollIntoView({block:'center'});
  })()`);
  await click(loadingButton);
  assert.ok(await matchesFocus(loadingButton));
  assert.equal(await attribute(loadingButton, 'aria-disabled'), 'true');
  assert.equal(await attribute(loadingButton, 'aria-busy'), 'true');
  await click(loadingButton);
  await key('Enter');
  await key(' ');
  await checkFocus('#snapshot-loading input');
  await key('Enter');
  await evaluate('document.getElementById("snapshot-loading").requestSubmit(document.querySelector("#snapshot-loading button"))');
  assert.deepEqual(await evaluate('[window.saves, window.activations]'), [1, 1]);
  await evaluate('document.querySelector("#snapshot-loading button").classList.remove("loading")');
  assert.equal(await attribute(loadingButton, 'aria-disabled'), null);
  assert.equal(await attribute(loadingButton, 'aria-busy'), 'false', '加载结束后还原调用方原有 ARIA 属性');
  await checkFocus(loadingButton);
  await key('Enter');
  assert.deepEqual(await evaluate('[window.saves, window.activations]'), [2, 2]);
  console.log('通过：独立快照中的 Tooltip 分层、TreeSelect 键盘选择和加载态防重复提交');

  await viewport(390, 520);
  await visit(`${longListExample.href}?scenario=success`, '#projects');
  await waitFor(() => listState('ready'), '长列表样例未加载');
  await click('#edit-north');
  await delay(220);
  await checkFocus('#pick-members');
  await key('Enter');
  assert.ok(await matchesFocus('#member-search'));
  assert.equal(await read('#member-results', 'textContent'), '可选 32 位成员');
  await waitFor(memberPanelAnchored, '多选长列表应在短视口内定位');
  const searchTop = await evaluate('document.getElementById("member-search").getBoundingClientRect().top');
  for (let index = 0; index < 32; index++) await key('ArrowDown');
  assert.ok(await matchesFocus(memberOption('trial-28')), '键盘应能浏览到末项');
  await key(' ');
  assert.ok(await read(memberOption('trial-28'), 'checked'));
  assert.ok(await read('#member-options', 'scrollTop') > 0, '长列表末项应滚入视野');
  assert.equal(await read('#member-panel', 'scrollTop'), 0, '应只滚动候选区');
  assert.ok(await evaluate(`(() => {
    const search = document.getElementById('member-search').getBoundingClientRect();
    const panel = document.getElementById('member-panel').getBoundingClientRect();
    return Math.abs(search.top - ${searchTop}) < 1 && search.top >= panel.top && search.bottom <= panel.bottom;
  })()`), '候选区滚动后搜索框仍应留在原位');
  const selected = await memberChips();
  assert.equal(selected.length, 9);
  await checkFocus('#member-search');
  await assign('#member-search', '没有此人');
  assert.equal(await read('#member-results', 'textContent'), '无匹配成员');
  assert.deepEqual(await memberChips(), selected);
  await waitFor(memberPanelAnchored, '长列表筛选为空后应重新定位');

  const insideVisualViewport = (...ids) => evaluate(`(() => {
    const {offsetLeft, offsetTop, width, height} = visualViewport;
    return ${JSON.stringify(ids)}.every(id => {
      const r = document.getElementById(id).getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left >= offsetLeft - 1 && r.top >= offsetTop - 1 &&
        r.right <= offsetLeft + width + 1 && r.bottom <= offsetTop + height + 1;
    });
  })()`);
  // 模拟键盘使布局视口与可视视口一起缩小；缩放前已在搜索框内输入。
  await viewport(390, 320);
  await waitFor(() => insideVisualViewport('edit-project', 'member-panel', 'member-search'), '320px 短视口应完整容纳正在输入的成员下拉');
  assert.ok(await matchesFocus('#member-search'), '缩小视口不能关闭下拉或移走搜索焦点');
  assert.equal(await read('#member-search', 'value'), '没有此人');
  await assign('#member-search', '平台');
  assert.equal(await read('#member-results', 'textContent'), '找到 7 位成员');
  await waitFor(() => insideVisualViewport('member-panel', 'member-search', 'member-options'), '缩高后仍应留出空间供候选列表滚动');
  await key('ArrowDown');
  assert.ok(await matchesFocus(memberOption('trial-1')));
  await key('ArrowUp');
  assert.ok(await matchesFocus('#member-search'));

  // 单独模拟 VisualViewport 缩高及偏移，保留 844px 的布局视口。
  await viewport(390, 844);
  await evaluate(`(() => {
    const view = window.visualViewport;
    for (const [key, value] of Object.entries({width:366, height:320, offsetLeft:12, offsetTop:36})) {
      Object.defineProperty(view, key, {value, configurable:true});
    }
    view.dispatchEvent(new Event('resize'));
  })()`);
  assert.equal(await evaluate('innerHeight'), 844);
  await waitFor(() => insideVisualViewport('edit-project', 'member-panel', 'member-search', 'member-options'), '仅可视视口缩小时，弹窗和下拉也要重新定位');
  assert.ok(await matchesFocus('#member-search'));
  assert.equal(await read('#member-search', 'value'), '平台');
  assert.deepEqual(await memberChips(), selected);
  await evaluate(`(() => {
    const view = window.visualViewport;
    Object.defineProperty(view, 'offsetTop', {value:82, configurable:true});
    view.dispatchEvent(new Event('scroll'));
  })()`);
  await waitFor(() => insideVisualViewport('edit-project', 'member-panel', 'member-search'), '可视视口偏移时弹窗和下拉应重新定位');
  assert.ok(await matchesFocus('#member-search'));

  await key('Escape');
  assert.ok(await matchesFocus('#pick-members') && await editorOpen());
  assert.ok(await evaluate(`(() => {
    const form = document.getElementById('project-form');
    const rows = new Set([...document.querySelectorAll('#member-chips .tag')].map(chip => chip.offsetTop));
    return rows.size > 1 && form.scrollWidth === form.clientWidth;
  })()`), '多行已选标签不应横向溢出');
  await fitsWidth();

  await checkFocus('#save-project');
  await key('Enter');
  await waitFor(() => visible('project-save-error'), '长表单保存失败未显示反馈');
  assert.ok(await insideVisualViewport('project-save-error', 'save-project'), '失败提示和重试按钮不能被缩小的可视视口遮挡');
  assert.ok(await evaluate(`(() => {
    const error = document.getElementById('project-save-error');
    const banner = error.getBoundingClientRect();
    const retry = document.getElementById('save-project').getBoundingClientRect();
    return banner.top >= 0 && banner.bottom <= retry.top && retry.bottom <= innerHeight &&
      error.contains(document.elementFromPoint(banner.left + banner.width / 2, banner.top + banner.height / 2));
  })()`), '即使表单可滚动，失败提示也应直接可见并紧邻重试按钮');
  assert.deepEqual(await memberChips(), selected);
  assert.equal(await read('#save-project', 'textContent'), '重试保存');
  assert.ok(await matchesFocus('#save-project'));
  await click('#save-project');
  await waitFor(async () => !(await editorOpen()), '长表单重试后未关闭弹窗');
  assert.equal(await evaluate('document.querySelector("#projects-rows tr").dataset.members'), initialMembers + ' trial-28');
  assert.ok(await matchesFocus('#edit-north'));
  console.log('通过：32 个候选、9 个已选；缩高到 320px 或可视视口偏移时，搜索保焦，失败提示和重试仍可见');
  assert.deepEqual(errors, []);
} finally {
  ws?.close();
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    chrome.kill();
    await stopped?.catch(() => {});
  }
  // Chrome 退出后仍可能异步写 user-data-dir，删除偶发 ENOTEMPTY。
  // 清理是尽力而为：删不掉只留下临时目录，不应把已经通过的断言判成失败。
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    /* 临时目录残留无害，交给系统回收。 */
  }
}
