#!/usr/bin/env node
/**
 * a11y 兑现审计：把 spec/a11y-contract.json 的断言逐条对到实现上。
 *
 * 检查口径是「存在性」，不是「正确性」：属性/角色出现在该组件的面板区块或
 * 组件相关代码窗口内即算兑现。这样能抓住「文档写了、代码完全没做」的虚报，
 * 但抓不住「写了却写错」——后者只能靠 smoke-test 的键盘用例。
 *
 * 为什么按代码窗口而不是全文搜索：JS 是单个 IIFE，全文搜索会让 aria-current
 * 在 breadcrumb 的出现替 pagination 蒙混过关。窗口取该组件选择器周围 ±20 行。
 *
 * 用法：node scripts/a11y-audit.mjs
 * 退出码：有 fail 时为 1（CI 用）。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const GALLERY = join(root, '组件库设计规范.html');
const CONTRACT = join(root, 'spec', 'a11y-contract.json');
// 单个组件的初始化函数常见 20~35 行；半径过小会把「函数头命中、属性在尾部」误判成缺失。
// 防蒙混主要靠下面的 panelUntouched 门槛，而不是窗口大小。
const WINDOW_RADIUS = 30;

const contract = JSON.parse(readFileSync(CONTRACT, 'utf8'));
const html = readFileSync(GALLERY, 'utf8');

/** 按 id="panel-x" 切出每个面板的 DOM 片段。 */
function splitPanels(source) {
  const hits = [...source.matchAll(/id="panel-([a-z0-9-]+)"/g)];
  const panels = {};
  hits.forEach((hit, i) => {
    const end = i + 1 < hits.length ? hits[i + 1].index : source.length;
    panels[hit[1]] = source.slice(hit.index, end);
  });
  return panels;
}

/** 取出 [COMPONENTS-JS] 快照区，即组件交互脚本。 */
function extractJs(source) {
  const block = source.match(/^\/\* \[COMPONENTS-JS-START\][^\r\n]*\*\/\r?\n([\s\S]*?)^\/\* \[COMPONENTS-JS-END\] \*\//m);
  if (!block) throw new Error('找不到 [COMPONENTS-JS] 快照区，无法审计');
  return block[1];
}

/** 组件选择器命中处上下各 20 行，合并成该组件的代码上下文。 */
function codeWindow(js, selector, radius = WINDOW_RADIUS) {
  if (!selector) return '';
  // 去掉前导点后按裸类名匹配：JS 里常用 className = 'tooltip-bubble' 或 classList.add('x')，
  // 带点号的选择器在这些写法里一次也命中不了。
  const bare = selector.replace(/^\./, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const probe = new RegExp(`(?<![\\w-])${bare}(?![\\w-])`);
  const lines = js.split('\n');
  const keep = new Set();
  lines.forEach((line, i) => {
    if (!probe.test(line)) return;
    for (let j = Math.max(0, i - radius); j <= Math.min(lines.length - 1, i + radius); j += 1) keep.add(j);
  });
  return [...keep].sort((a, b) => a - b).map((i) => lines[i]).join('\n');
}

const hasAttr = (text, attr) => new RegExp(`${attr.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}(?![\\w-])`).test(text);
/** role 有两种落地写法：标记里的 role="x"，和运行时 setAttribute('role','x')，都要认。 */
const hasRole = (text, role) =>
  new RegExp(`role\\s*=\\s*["']?${role}(?![\\w-])`).test(text) ||
  new RegExp(`setAttribute\\(\\s*['"]role['"]\\s*,\\s*['"]${role}['"]`).test(text);

const panels = splitPanels(html);
const js = extractJs(html);

const failures = [];
const notFound = [];
const tally = { required: 0, passed: 0, advisory: 0, none: 0 };

for (const [id, spec] of Object.entries(contract.components)) {
  if (spec.level === 'none') {
    tally.none += 1;
    continue;
  }
  if (spec.level === 'advisory') tally.advisory += 1;
  else tally.required += 1;

  const panel = panels[id];
  if (panel === undefined) {
    notFound.push(`${id}（契约存在但 HTML 中无 id="panel-${id}"）`);
    continue;
  }

  const scope = `${panel}\n${codeWindow(js, spec.selector)}`;
  // 结构性门槛：面板静态标记里一个 aria/role 都没有，说明该组件的 a11y 尚未开工，
  // 此时不允许 JS 窗口里的同名字样替它兜底（实测 Menu 就靠别处的 aria-current 蒙混过关）。
  const panelUntouched = !/aria-|role\s*=/.test(panel);
  const missingAttrs = (spec.attrs ?? []).filter((attr) => panelUntouched || !hasAttr(scope, attr));
  const missingRoles = (spec.roles ?? []).filter((role) => panelUntouched || !hasRole(scope, role));
  const missing = [...missingAttrs, ...missingRoles.map((r) => `role=${r}`)];

  if (!missing.length) {
    if (spec.level === 'required') tally.passed += 1;
    continue;
  }
  const line = { id, name: spec.name, level: spec.level, missing, selector: spec.selector, reason: spec.reason };
  if (spec.level === 'required') failures.push(line);
  else console.warn(`△ ${id.padEnd(14)} ${spec.name}  建议补：${missing.join(', ')}`);
}

if (notFound.length) {
  console.error(`✗ 契约中有 ${notFound.length} 个组件在 HTML 里找不到面板：`);
  notFound.forEach((n) => console.error(`   - ${n}`));
}

if (failures.length) {
  console.error(`\n✗ a11y 契约未兑现：${failures.length} 个组件（契约要求 ${tally.required}，通过 ${tally.passed}）\n`);
  for (const f of failures) {
    console.error(`  ${f.id.padEnd(14)} ${f.name}`);
    console.error(`    缺：${f.missing.join(', ')}`);
    console.error(`    依据：${f.reason ?? 'design.md §4'}`);
  }
  console.error('\n修复方向：面板补静态属性，交互态由 [COMPONENTS-JS] 对应分支同步。');
  process.exit(1);
}

console.log(
  `✓ a11y 契约全部兑现：${tally.required}/${tally.required} 个 required 组件通过` +
    `（另 ${tally.advisory} 个 advisory 仅提示、${tally.none} 个纯展示组件不要求 ARIA）`,
);
