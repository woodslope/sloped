import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const gallery = new URL('../组件库设计规范.html', import.meta.url);
const template = new URL('../examples/list-modal.template.html', import.meta.url);

export function renderSnapshot(html) {
  const source = readFileSync(gallery, 'utf8');
  for (const name of ['DESIGN-TOKENS', 'COMPONENTS-CSS', 'COMPONENTS-JS']) {
    const marker = new RegExp(`^/\\* \\[${name}-START\\][^\\r\\n]*\\*/\\r?\\n([\\s\\S]*?)^/\\* \\[${name}-END\\] \\*/`, 'gm');
    const blocks = [...source.matchAll(marker)];
    const slot = `/* [${name}] */`;
    if (blocks.length !== 1 || html.split(slot).length !== 2) {
      throw new Error(`缺少或重复的快照区／样例占位：${name}`);
    }
    html = html.replace(slot, () => blocks[0][1]);
  }
  return html;
}

export function renderExample() {
  return renderSnapshot(readFileSync(template, 'utf8'));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const output = process.argv[2] || fileURLToPath(new URL('../.temp/list-modal.html', import.meta.url));
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, renderExample());
  console.log(output);
}
