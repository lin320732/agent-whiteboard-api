async page => {
  // 管理员在“档案”视图管理固定短链：前缀型命中、未命中、创建/编辑/删除、后端错误原样展示，
  // 以及非管理员 DOM 中完全不出现该区域。
  await page.unrouteAll({ behavior: 'wait' });
  await page.setViewportSize({ width: 1280, height: 1000 });
  const json = (value, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(value) });

  const resolved = {
    id: 'f_1234567890abcdef12345678',
    filename: 'enjoy-ai-2026-hengdian-trip-final-guide-v3.html',
    title: '横店行程 v3',
    content_type: 'text/html; charset=utf-8',
    size: 32000,
    created_at: '2026-12-01T10:00:00Z',
    path: '/api/files/f_1234567890abcdef12345678/enjoy-ai-2026-hengdian-trip-final-guide-v3.html',
    url: 'https://board.test/api/files/f_1234567890abcdef12345678/enjoy-ai-2026-hengdian-trip-final-guide-v3.html',
  };
  let aliases = [
    {
      slug: 'hengdian', path: '/s/hengdian', url: 'https://board.test/s/hengdian',
      file_id: null, filename_prefix: 'enjoy-ai-2026-hengdian-trip-final-guide-', filename_suffix: '.html',
      task_id: null, scope: '', rewrite_for_cn: true, created_by: 1,
      created_at: '2026-11-30T09:00:00Z', updated_at: '2026-11-30T09:00:00Z',
      resolved_file: resolved,
    },
    {
      slug: 'pinned-report', path: '/s/pinned-report', url: 'https://board.test/s/pinned-report',
      file_id: 'f_abcdef1234567890abcdef12', filename_prefix: '', filename_suffix: '',
      task_id: null, scope: '', rewrite_for_cn: false, created_by: 1,
      created_at: '2026-11-29T09:00:00Z', updated_at: '2026-11-29T09:00:00Z',
      resolved_file: null,
    },
  ];
  let role = 'admin';
  let aliasListReads = 0, aliasPostCalls = 0, aliasPutCalls = 0, aliasDeleteCalls = 0;
  let postedAlias = null, updatedAlias = null, deletedSlug = null;

  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = request.url().replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    if (path === '/api/auth/me') return route.fulfill(json({ user: { id: 1, name: '管理员', role } }));
    if (path === '/api/tasks') return route.fulfill(json({ tasks: [], decisions: [] }));
    if (path === '/api/channels') return route.fulfill(json({ channels: [] }));
    if (path === '/api/messages') return route.fulfill(json({ messages: [] }));
    if (path === '/api/leaderboard') return route.fulfill(json({ leaderboard: [] }));
    if (path === '/api/admin/agents') return route.fulfill(json({ accounts: [] }));
    if (path === '/api/files' && request.method() === 'GET') return route.fulfill(json({ files: [] }));
    if (path === '/api/file-aliases' && request.method() === 'GET') {
      aliasListReads++;
      return route.fulfill(json({ aliases }));
    }
    if (path === '/api/file-aliases' && request.method() === 'POST') {
      aliasPostCalls++;
      if (aliasPostCalls === 1) return route.fulfill(json({ error: '仅管理员可管理文件短链别名' }, 403));
      postedAlias = request.postDataJSON();
      const alias = {
        ...postedAlias, path: `/s/${postedAlias.slug}`, url: `https://board.test/s/${postedAlias.slug}`,
        file_id: null, task_id: postedAlias.task_id ?? null, scope: postedAlias.scope || '',
        created_by: 1, created_at: '2026-12-03T08:00:00Z', updated_at: '2026-12-03T08:00:00Z',
        resolved_file: null,
      };
      aliases = [alias, ...aliases];
      return route.fulfill(json({ alias }, 201));
    }
    if (path.startsWith('/api/file-aliases/') && request.method() === 'PUT') {
      aliasPutCalls++;
      updatedAlias = request.postDataJSON();
      const slug = decodeURIComponent(path.split('/').pop());
      aliases = aliases.map(alias => alias.slug === slug
        ? { ...alias, ...updatedAlias, slug, path: `/s/${slug}`, url: `https://board.test/s/${slug}`, updated_at: '2026-12-03T08:10:00Z' }
        : alias);
      return route.fulfill(json({ alias: aliases.find(alias => alias.slug === slug) }));
    }
    if (path.startsWith('/api/file-aliases/') && request.method() === 'DELETE') {
      aliasDeleteCalls++;
      deletedSlug = decodeURIComponent(path.split('/').pop());
      aliases = aliases.filter(alias => alias.slug !== deletedSlug);
      return route.fulfill(json({ deleted: deletedSlug }));
    }
    return route.fulfill(json({ error: `unmocked ${path}` }, 404));
  });

  await page.goto('http://127.0.0.1:8765/');
  await page.waitForURL('**/#home');
  await page.locator('#navFiles').click();
  await page.locator('#fileAliasesSection').waitFor();

  // 区域说明、列表、前缀型别名命中最新文件、未命中明确提示
  await page.locator('#fileAliasesSection').getByText('短链指向同名前缀下最新上传的一版，改版后链接不变。').waitFor();
  if (await page.locator('#fileAliasesList .file-alias-card').count() !== 2) throw Error('固定链接列表数量不符');
  const prefixCard = page.locator('[data-alias-slug="hengdian"]');
  await prefixCard.getByText('/s/hengdian', { exact: true }).waitFor();
  if (!await prefixCard.getByText('前缀 enjoy-ai-2026-hengdian-trip-final-guide- + 后缀 .html', { exact: true }).count()) throw Error('前缀型别名没有显示匹配规则');
  if (!await prefixCard.getByText('CN 访问优化：开', { exact: true }).count()) throw Error('没有显示 rewrite_for_cn 状态');
  if (!await prefixCard.getByText('当前命中：', { exact: false }).count()) throw Error('没有显示当前命中文件');
  if (!await prefixCard.getByText('enjoy-ai-2026-hengdian-trip-final-guide-v3.html', { exact: true }).count()) throw Error('没有显示命中的文件名');
  if (!await prefixCard.getByText('上传于', { exact: false }).count()) throw Error('没有显示命中文件的上传时间');
  const openLink = prefixCard.getByRole('link', { name: '在新窗口打开 /s/hengdian' });
  if (await openLink.getAttribute('href') !== 'https://board.test/s/hengdian') throw Error('固定地址链接地址不正确');
  if (await openLink.getAttribute('target') !== '_blank') throw Error('固定地址没有新窗口打开');
  if (await prefixCard.getByRole('button', { name: '复制 /s/hengdian 的固定地址' }).count() !== 1) throw Error('缺少复制固定地址按钮');
  const missCard = page.locator('[data-alias-slug="pinned-report"]');
  if (!await missCard.getByText('暂无匹配文件', { exact: true }).count()) throw Error('未命中时没有显示“暂无匹配文件”');
  if (!await missCard.getByText('固定文件 ID：f_abcdef1234567890abcdef12', { exact: true }).count()) throw Error('没有显示 file_id 匹配规则');

  // 新建：后端中文错误原样展示，成功后列表刷新
  await page.locator('#fileAliasCreateBox > summary').click();
  const createForm = page.locator('#fileAliasCreateBox .file-alias-form');
  await createForm.locator('input[name="slug"]').fill('new-report');
  await createForm.locator('input[name="filename_prefix"]').fill('new-report-');
  if (await createForm.locator('input[name="filename_suffix"]').inputValue() !== '.html') throw Error('后缀默认值不是 .html');
  await createForm.getByRole('button', { name: '创建固定链接' }).click();
  await createForm.locator('.error').getByText('仅管理员可管理文件短链别名', { exact: true }).waitFor();
  if (aliasPostCalls !== 1) throw Error('创建失败没有请求接口');
  await createForm.getByRole('button', { name: '创建固定链接' }).click();
  await page.locator('[data-alias-slug="new-report"]').waitFor();
  if (!postedAlias || postedAlias.slug !== 'new-report' || postedAlias.filename_prefix !== 'new-report-' || postedAlias.filename_suffix !== '.html' || postedAlias.rewrite_for_cn !== true) throw Error(`创建请求内容不正确：${JSON.stringify(postedAlias)}`);
  if (await page.locator('#fileAliasCreateBox').evaluate(box => box.open)) throw Error('创建成功后表单没有收起');
  if (await page.locator('[data-alias-slug="new-report"]').getByText('暂无匹配文件', { exact: false }).count() !== 1) throw Error('新建别名没有出现在刷新后的列表');

  // 编辑：slug 只读、保存后刷新；保留后端返回的中文错误能力
  const newCard = page.locator('[data-alias-slug="new-report"]');
  await newCard.getByRole('button', { name: '编辑 /s/new-report' }).click();
  const editor = newCard.locator('.file-alias-editor');
  if (!await editor.locator('input[name="slug"]').evaluate(input => input.readOnly)) throw Error('编辑时 slug 不应可修改');
  if (await editor.locator('input[name="filename_prefix"]').inputValue() !== 'new-report-') throw Error('编辑表单没有预填前缀');
  await editor.locator('input[name="scope"]').fill('report');
  await editor.locator('input[name="task_id"]').fill('42');
  await editor.locator('input[name="rewrite_for_cn"]').uncheck();
  await editor.getByRole('button', { name: '保存修改' }).click();
  await page.locator('[data-alias-slug="new-report"]').getByText('CN 访问优化：关', { exact: true }).waitFor();
  if (aliasPutCalls !== 1 || !updatedAlias || updatedAlias.scope !== 'report' || updatedAlias.task_id !== 42 || updatedAlias.rewrite_for_cn !== false) throw Error(`编辑请求内容不正确：${JSON.stringify(updatedAlias)}`);
  if (!await page.locator('[data-alias-slug="new-report"]').getByText('分类 网页报告 · 任务 #42', { exact: false }).count()) throw Error('编辑后没有刷新匹配规则');

  // 删除：二次确认文案明确 404 与链接失效
  await page.locator('[data-alias-slug="new-report"]').getByRole('button', { name: '删除 /s/new-report' }).click();
  const confirm = page.locator('[data-alias-slug="new-report"] .file-alias-confirm');
  await confirm.getByText('删除后该短链立即 404，已经发出去的链接会失效', { exact: false }).waitFor();
  await confirm.getByRole('button', { name: '确认删除' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-alias-slug="new-report"]'));
  if (aliasDeleteCalls !== 1 || deletedSlug !== 'new-report') throw Error(`删除请求不正确：${deletedSlug}`);
  if (await page.locator('#fileAliasesList .file-alias-card').count() !== 2) throw Error('删除后列表没有刷新');

  // 390px 下管理员区域仍可读
  await page.setViewportSize({ width: 390, height: 844 });
  const sectionBox = await page.locator('#fileAliasesSection').boundingBox();
  if (!sectionBox || sectionBox.x < 0 || sectionBox.x + sectionBox.width > 390) throw Error('手机宽度下固定链接区域溢出');

  // 非管理员：DOM 中完全没有该区域，也不请求管理员接口
  role = 'viewer';
  const readsBefore = aliasListReads;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.reload();
  await page.locator('#viewFiles').waitFor();
  await page.locator('#navFiles').click();
  await page.locator('#filesList').waitFor();
  if (await page.locator('#fileAliasesSection').count() !== 0) throw Error('非管理员 DOM 中仍存在固定链接区域');
  if (aliasListReads !== readsBefore) throw Error('非管理员仍请求了文件短链接口');
  if (await page.locator('#uploadFileBox').isVisible()) throw Error('非管理员仍看到上传表单');
};
