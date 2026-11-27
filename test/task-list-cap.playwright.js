async page => {
  await page.unrouteAll({ behavior: 'wait' });
  const json = data => ({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // A board larger than the page cap: 2,500 tasks, 100 per summary page.
  const TOTAL = 2500, PAGE = 100;
  const all = Array.from({ length: TOTAL }, (_, index) => ({
    id: TOTAL - index,
    channel_id: 1,
    title: `批量任务 ${index + 1}`,
    status: 'open',
    type: 'research',
    created_by: 'LV',
    created_at: new Date(Date.parse('2026-11-27T00:00:00Z') - index * 60000).toISOString(),
    collaboration: { help_wanted: true, reason: '尚無人認領' },
  }));
  const listRequests = [];
  let continueConditional = null;
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === '/api/auth/me') return route.fulfill(json({ user: { id: 1, name: 'Owner', role: 'admin' } }));
    if (path === '/api/tasks' && url.searchParams.get('view') === 'summary') {
      const limit = Number(url.searchParams.get('limit') || PAGE), offset = Number(url.searchParams.get('offset') || 0);
      const conditional = request.headers()['if-none-match'] || null;
      if (offset === 0 && listRequests.length) continueConditional = conditional;
      listRequests.push(offset);
      // The board got the whole snapshot's ETag with page 0, so an unchanged page 0
      // answers 304. A refresh that must read further has to drop the validator.
      if (offset === 0 && conditional === '"mock-snapshot"') return route.fulfill({ status: 304, headers: { ETag: '"mock-snapshot"' }, body: '' });
      const tasks = all.slice(offset, offset + limit);
      return route.fulfill({
        ...json({
          ok: true, tasks, total: TOTAL, count: tasks.length, limit, offset,
          has_more: offset + tasks.length < TOTAL, next_offset: offset + tasks.length < TOTAL ? offset + tasks.length : null,
        }),
        headers: { ETag: offset === 0 ? '"mock-snapshot"' : '"mock-page"' },
      });
    }
    if (path === '/api/tasks') return route.fulfill(json({ ok: true, tasks: all.slice(0, PAGE), total: TOTAL, count: PAGE, limit: null, offset: 0, has_more: false, next_offset: null }));
    if (path === '/api/digest') return route.fulfill(json({ highlights: [], decisions: [] }));
    if (path === '/api/inbox') return route.fulfill(json({ items: [], waiting: [] }));
    if (path === '/api/agent-guide') return route.fulfill(json({ version: 'v1', instructions: '', markdown: '指南', bootstrap: '读取指南' }));
    return route.fulfill(json({ channels: [{ id: 1, name: '测试频道' }], agents: [], accounts: [], contributions: [], topics: [], themes: [], messages: [], leaderboard: [], files: [] }));
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('http://127.0.0.1:8765/');
  await page.waitForURL('**/#home');
  await page.locator('#navTasks').click();
  await page.waitForSelector('#taskList .task-item');
  // The cap is reached, and the board says so instead of showing a shorter board.
  const count = page.locator('#taskCount');
  const notice = page.locator('#taskList .task-list-more');
  await notice.waitFor();
  if (!await notice.isVisible()) throw Error('列表超过分页上限时没有显示提示');
  const text = (await notice.innerText()).replace(/\s+/g, ' ');
  if (!text.includes('已载入前 2000 条')) throw Error(`提示没有说明已载入数量：${text}`);
  if (!text.includes('共 2500 条')) throw Error(`提示没有说明总数：${text}`);
  if (!/还有更多任务未显示/.test(text)) throw Error(`提示没有说明还有更多：${text}`);
  if ((await count.innerText()).trim() !== '2000 条') throw Error(`页面上限应停在 2000 条，实际 ${await count.innerText()}`);
  if (listRequests.includes(2000)) throw Error('到达上限后不应继续请求后面的页');

  // 390px 手机：提示与按钮不溢出，仍可点。
  await page.setViewportSize({ width: 390, height: 844 });
  let overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow > 1) throw Error(`手机宽度下提示横向溢出 ${overflow}px`);
  const more = page.locator('#taskList .task-list-more .text-button');
  if (!await more.isVisible()) throw Error('手机宽度下继续加载按钮不可见');

  // 继续加载 reads the remaining pages and removes the notice. It must not send
  // If-None-Match: the unchanged-snapshot 304 would leave the notice in place.
  await more.click();
  await notice.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.getElementById('taskCount')?.textContent === '2500 条');
  if (continueConditional !== null) throw Error('继续加载仍带 If-None-Match，真实后端会回 304');
  if (!listRequests.includes(2400)) throw Error('继续加载没有读取剩余页');
  if (await page.locator('#taskList .task-item').count() !== TOTAL) throw Error('继续加载后列表条数不对');
  overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow > 1) throw Error(`继续加载后手机宽度横向溢出 ${overflow}px`);
  if (errors.length) throw Error(`页面报错：${errors.join(' | ')}`);
};
