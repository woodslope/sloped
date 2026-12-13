#!/usr/bin/env node
/**
 * 从 design.md §4 生成可执行的 a11y 契约（spec/a11y-contract.json）。
 *
 * 为什么需要它：§4 为 69 个组件都写了 a11y 契约，但契约是自然语言，
 * 没有任何脚本能判断实现是否兑现，于是出现「文档写了、代码没做」的虚报。
 * 本脚本把能机器判定的部分抽出来，交给 a11y-audit.mjs 对实现做差集。
 *
 * 提取规则（只认明确写出了属性名的部分）：
 *   - 反引号内的 `aria-*` → 必须存在的属性
 *   - 反引号内的 `role="x"` / `role=x` → 必须存在的角色
 * 自然语言描述（如「焦点进入、Tab 循环」）无法静态断言，标为 advisory 或交给 overrides。
 *
 * 用法：
 *   node scripts/gen-a11y-contract.mjs          重新生成
 *   node scripts/gen-a11y-contract.mjs --check  只校验是否与 design.md 同步（CI 用）
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const MD_PATH = join(root, 'design.md');
const OUT_PATH = join(root, 'spec', 'a11y-contract.json');
const OVERRIDE_PATH = join(root, 'spec', 'a11y-overrides.json');

/** 命中这些词说明组件是无交互语义的纯展示/纯布局，不要求 ARIA。 */
const NONE_HINTS = ['纯布局无语义', '纯容器无语义', '纯样式无语义', '纯展示', '纯视觉', '仅视觉', '无语义'];

const md = readFileSync(MD_PATH, 'utf8');
const mdHash = createHash('sha256').update(md).digest('hex').slice(0, 12);

function section(from, to) {
  const start = md.indexOf(from);
  const end = md.indexOf(to);
  if (start < 0 || end < 0 || end <= start) throw new Error(`design.md 结构变化：找不到 ${from} ~ ${to}`);
  return md.slice(start, end);
}

/** §4.2–§4.7 的组件注册表行，每行一个组件。 */
function registryRows() {
  return section('### 4.2', '## 5. 业务组件')
    .split('\n')
    .filter((line) => line.trimStart().startsWith('|') && line.includes('#panel-'));
}

function pickAttrNames(text) {
  const attrs = new Set();
  const roles = new Set();
  for (const [, code] of text.matchAll(/`([^`]+)`/g)) {
    for (const [name] of code.matchAll(/\baria-[a-z]+/g)) attrs.add(name);
    for (const [, role] of code.matchAll(/\brole\s*=\s*["']?([a-z]+)["']?/g)) roles.add(role);
  }
  return { attrs: [...attrs].sort(), roles: [...roles].sort() };
}

function pickSelector(apiCell) {
  const classes = apiCell.match(/\.[a-z][a-z0-9-]*/g);
  if (classes?.length) return classes[0];
  const data = apiCell.match(/\[data-[a-z-]+/);
  return data ? data[0] : '';
}

function build() {
  const overrides = JSON.parse(readFileSync(OVERRIDE_PATH, 'utf8')).components ?? {};
  const components = {};

  for (const row of registryRows()) {
    const cells = row.split('|').map((c) => c.trim());
    const name = cells[1];
    const api = cells[2] ?? '';
    const panel = row.match(/#panel-([a-z0-9-]+)/)[1];
    const a11y = (row.match(/a11y:\s*(.*)$/)?.[1] ?? '').trim();
    const { attrs, roles } = pickAttrNames(a11y);

    const isSemanticFree = NONE_HINTS.some((hint) => a11y.includes(hint)) && roles.length === 0;
    const level = isSemanticFree ? 'none' : attrs.length || roles.length ? 'required' : 'advisory';

    components[panel] = {
      name,
      selector: pickSelector(api),
      level,
      attrs,
      roles,
      contract: a11y,
      source: 'design.md',
    };
  }

  for (const [id, patch] of Object.entries(overrides)) {
    if (!components[id]) throw new Error(`overrides 指向不存在的组件：${id}`);
    components[id] = { ...components[id], ...patch, source: 'override' };
  }

  const ids = Object.keys(components);
  return JSON.stringify(
    {
      $comment: '由 scripts/gen-a11y-contract.mjs 从 design.md §4 生成，请勿手改；需要补充请改 spec/a11y-overrides.json。',
      sourceHash: mdHash,
      componentCount: ids.length,
      requiredCount: ids.filter((id) => components[id].level === 'required').length,
      components,
    },
    null,
    2,
  ) + '\n';
}

const next = build();

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(OUT_PATH, 'utf8');
  } catch {
    console.error('✗ spec/a11y-contract.json 不存在，请运行：npm run contract');
    process.exit(1);
  }
  if (current !== next) {
    console.error('✗ a11y 契约与 design.md 不同步：design.md 改过 §4，但没有重新生成契约。');
    console.error('  修复：npm run contract && git add spec/a11y-contract.json');
    process.exit(1);
  }
  console.log('✓ a11y 契约与 design.md 同步');
} else {
  writeFileSync(OUT_PATH, next);
  const parsed = JSON.parse(next);
  console.log(`✓ 已生成 spec/a11y-contract.json：${parsed.componentCount} 个组件，其中 ${parsed.requiredCount} 个需断言 ARIA`);
}
