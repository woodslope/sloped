import assert from 'node:assert/strict';

// 从发布入口出发，跨页检查实际渲染出的服务，而不是直接调用原型的内部函数。
export async function checkPrototypes({ visit, evaluate, read, assign, viewport, waitFor, key, checkFocus, matchesFocus }) {
  const list = new URL('../原型/1.html', import.meta.url).href;
  const openList = () => visit(list, '#serviceRows .service-name a');
  const press = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const text = selector => read(selector, 'textContent');
  async function follow(selector, dest, ready) {
    const href = await read(selector, 'href');
    assert.ok(new URL(href).pathname.endsWith('/' + dest), `${selector} 指向错误地址：${href}`);
    await press(selector);
    await waitFor(() => evaluate(`location.href === ${JSON.stringify(href)} && document.readyState === 'complete' && !!document.querySelector(${JSON.stringify(ready)})`), `未到达 ${href}`);
  }

  await viewport(1440, 900);
  await openList();
  await evaluate(`const size=document.querySelector('#pageSize'); size.selectedIndex=size.options.length-1; size.dispatchEvent(new Event('change'))`);
  const rows = await evaluate(`Array.from(document.querySelectorAll('#serviceRows tr'), row => {
    const cell=s=>row.querySelector(s).textContent;
    return { link:row.querySelector('.service-name a').href, name:cell('.service-name a'), status:cell('[data-col=status]'),
      replicas:cell('.run-count'), type:cell('[data-col=type]'), version:cell('.ver-link'), node:row.querySelector('.node-name').title };
  })`);
  assert.equal(await text('#totalCount'), `共 ${rows.length} 条`);
  assert.ok(rows.some(r => r.status === '已停止') && rows.some(r => r.status === '部署中'));
  for (const row of rows) {
    // 老的深链只有服务身份；详情即使没有列表传递的状态也不应套用首条数据。
    const url = new URL(row.link);
    for (const key of ['status', 'total', 'version', 'updated']) url.searchParams.delete(key);
    await visit(url.href, '#panel-overview.active');
    const actual = await evaluate(`['[data-service-name]','#serviceStatus','#basicReplicas','#basicType','#basicVersionLink','#deploymentNodes'].map(s=>document.querySelector(s).textContent)`);
    assert.deepEqual(actual, [row.name, row.status, row.replicas, row.type, row.version, row.node], row.name);
    const total = Number(row.replicas.split('/')[1]);
    assert.equal(await text('#instanceTotal'), `共 ${row.status === '已停止' ? 0 : total} 条`);
  }

  await openList();
  await press('.row-check');
  assert.ok(await read('#checkAll', 'indeterminate') && await read('#checkAllBottom', 'indeterminate'));
  await assign('#searchInput', 'qwen25-32b-instruct');
  assert.ok(await read('#batchStop', 'disabled'), '新的筛选条件不能继续批量操作已隐藏的服务');
  await press('#serviceRows [data-action="stop"]');
  await follow('.service-name a', '2.html', '#basicReplicas');
  assert.equal(await text('#basicReplicas'), '0/8');
  assert.equal(await text('#stopService'), '启动');
  await press('#stopService');
  assert.equal(await text('#basicReplicas'), '8/8');
  assert.equal(await text('#instanceTotal'), '共 8 条');
  const update = await read('#updateService', 'href');
  await press('#moreBtn');
  await follow('#cloneService', '0.html', '#btnDeploy');
  assert.equal(await read('#name', 'value'), 'qwen25-32b-instruct-clone');
  assert.match(await text('#modelLabel'), /32B/);
  await visit(update, '#btnUpdate');
  assert.ok(await read('#name', 'disabled') && await read('#node', 'disabled'));
  assert.equal(await read('#name', 'value'), 'qwen25-32b-instruct');
  assert.equal(await read('#node', 'value'), 'sh-cluster-01');

  const missingTemplate = new URL(update);
  missingTemplate.searchParams.set('update', 'deepseek-v3-chat');
  await visit(missingTemplate.href, '#btnUpdate');
  assert.ok(await read('#btnUpdate','disabled'));
  assert.match(await text('#deployError'), /缺少源模型配置/);
  await follow('.crumb a', '1.html', '#serviceRows');
  await follow('a.btn-primary[href]', '0.html', '#btnDeploy');
  await press('#btnDeploy');
  assert.match(await text('#deployError'), /服务名称/);
  assert.doesNotMatch(await text('#toast'), /已提交/);
  await assign('#name', 'demo-service');
  await press('#btnDeploy');
  assert.equal(await text('#deployError'), '');
  assert.match(await text('#toast'), /已提交部署请求/);

  await openList();
  await follow('.quick-actions a[title="日志"]', '2.html', '#panel-logs.active');
  await press('.detail-tab[data-tab="overview"]');
  await press('#basicVersionLink');
  // 抽屉以 translateX(100%) 起步、靠 .open 过渡进视口；未进入视口前 focus() 会被浏览器忽略，
  // 后续 Enter 就会落在抽屉关闭按钮上。等可观察状态，不要靠 sleep 猜时间。
  await waitFor(() => evaluate("document.getElementById('versionDrawer').classList.contains('open')"), '版本抽屉应进入打开状态');
  const configButton = '#versionRows button[onclick^="viewVerConfig"]';
  await checkFocus(configButton); await key('Enter');
  assert.ok(await matchesFocus('#verConfigClose'));
  await key('Tab'); assert.ok(await matchesFocus('#verConfigClose'));
  await key('Escape');
  assert.ok(await matchesFocus(configButton) && !(await read('#versionDrawer', 'hidden')), 'Esc 只关当前层');
  const target = await text('#versionRows tr:nth-child(2) .ver-v');
  await press('#versionRows .rollback-link');
  await press('#verConfirmOk');
  assert.equal(await text('#basicVersionLink'), target);
  await press('#versionClose');
  await waitFor(() => read('#versionDrawer', 'hidden'), '版本抽屉应关闭');
  await press('#basicVersionLink');
  assert.equal(await text('#versionRows .ver-v'), target, '再次查看版本不应撤销回滚');
  console.log(`通过：${rows.length} 条服务的列表与详情一致；启停、克隆、更新、部署校验和版本回滚`);
}
