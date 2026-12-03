import test from 'node:test';
import assert from 'node:assert/strict';
import { FILE_ALIAS_SLUG_RE as UI_SLUG_RE, aliasAccessLabel, aliasRuleSummary, validateFileAliasDraft } from '../web/files-ui.js';
import { FILE_ALIAS_SLUG_RE as API_SLUG_RE } from '../src/public-file-path.js';

const EXAMPLE = {
  slug: 'hengdian',
  filename_prefix: 'enjoy-ai-2026-hengdian-trip-final-guide-',
  filename_suffix: '.html',
  rewrite_for_cn: true,
  scope: '',
  task_id: '',
};

test('file alias UI slug validation stays in sync with the API allowlist', () => {
  const samples = [
    'hengdian', 'a', '0ok', 'trip_2026-v1', 'a'.repeat(64),
    'a'.repeat(65), 'Hengdian', '-leading', '_leading', 'has.dot', 'a b', 'a/b', '',
  ];
  for (const sample of samples) {
    assert.equal(UI_SLUG_RE.test(sample), API_SLUG_RE.test(sample), `slug sample: ${JSON.stringify(sample)}`);
  }
});

test('validateFileAliasDraft accepts the live hengdian prefix alias and trims fields', () => {
  const accepted = validateFileAliasDraft({ ...EXAMPLE, slug: ' hengdian ', filename_prefix: `  ${EXAMPLE.filename_prefix}  `, scope: ' report ', task_id: ' 42 ' });
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.payload, {
    slug: 'hengdian',
    filename_prefix: EXAMPLE.filename_prefix,
    filename_suffix: '.html',
    rewrite_for_cn: true,
    scope: 'report',
    task_id: 42,
  });
  assert.equal(Object.hasOwn(accepted.payload, 'file_id'), false);

  const noRewrite = validateFileAliasDraft({ ...EXAMPLE, rewrite_for_cn: false });
  assert.equal(noRewrite.ok, true);
  assert.equal(noRewrite.payload.rewrite_for_cn, false);
});

test('validateFileAliasDraft reports Chinese errors before calling the API', () => {
  const cases = [
    [{ ...EXAMPLE, slug: 'Hengdian' }, /slug/],
    [{ ...EXAMPLE, slug: '-leading' }, /slug/],
    [{ ...EXAMPLE, slug: 'a'.repeat(65) }, /slug/],
    [{ ...EXAMPLE, filename_prefix: '' }, /filename_prefix/],
    [{ ...EXAMPLE, filename_prefix: 'x'.repeat(121) }, /filename_prefix/],
    [{ ...EXAMPLE, filename_prefix: 'report/v2-' }, /filename_prefix/],
    [{ ...EXAMPLE, filename_suffix: 'x'.repeat(41) }, /filename_suffix/],
    [{ ...EXAMPLE, filename_suffix: '.html\\' }, /filename_suffix/],
    [{ ...EXAMPLE, scope: 'Report' }, /scope/],
    [{ ...EXAMPLE, scope: 'x'.repeat(41) }, /scope/],
    [{ ...EXAMPLE, task_id: '0' }, /task_id/],
    [{ ...EXAMPLE, task_id: '-3' }, /task_id/],
    [{ ...EXAMPLE, task_id: '1.5' }, /task_id/],
    [{ ...EXAMPLE, task_id: 'abc' }, /task_id/],
  ];
  for (const [draft, pattern] of cases) {
    const result = validateFileAliasDraft(draft);
    assert.equal(result.ok, false, JSON.stringify(draft));
    assert.match(result.error, pattern, JSON.stringify(draft));
  }
});

test('validateFileAliasDraft preserves a file_id pin and allows an empty prefix for it', () => {
  const pinned = validateFileAliasDraft({
    ...EXAMPLE,
    filename_prefix: '',
    filename_suffix: '',
    rewrite_for_cn: false,
  }, { pinnedFileId: 'f_1234567890abcdef12345678' });
  assert.equal(pinned.ok, true);
  assert.deepEqual(pinned.payload, {
    slug: 'hengdian',
    filename_prefix: '',
    filename_suffix: '',
    rewrite_for_cn: false,
    scope: '',
    task_id: null,
    file_id: 'f_1234567890abcdef12345678',
  });
});

test('aliasRuleSummary spells out prefix/suffix, file_id, and optional filters', () => {
  assert.equal(
    aliasRuleSummary(EXAMPLE),
    `前缀 ${EXAMPLE.filename_prefix} + 后缀 .html`
  );
  assert.equal(aliasRuleSummary({ filename_prefix: 'report-' }), '前缀 report-');
  assert.equal(
    aliasRuleSummary({ file_id: 'f_1234567890abcdef12345678', scope: 'report', task_id: 42 }),
    '固定文件 ID：f_1234567890abcdef12345678 · 分类 网页报告 · 任务 #42'
  );
  assert.equal(aliasRuleSummary({ scope: 'custom-scope', task_id: 7 }), '未设置匹配规则 · 分类 custom-scope · 任务 #7');
});

test('validateFileAliasDraft sends passwords verbatim and only when the form asks to change them', () => {
  const withPassword = validateFileAliasDraft({ ...EXAMPLE, password: '  ab-cd  ' });
  assert.equal(withPassword.ok, true);
  assert.equal(withPassword.payload.password, '  ab-cd  ');
  assert.equal(Object.hasOwn(withPassword.payload, 'clear_password'), false);

  const cleared = validateFileAliasDraft({ ...EXAMPLE, clear_password: true });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.payload.clear_password, true);
  assert.equal(Object.hasOwn(cleared.payload, 'password'), false);

  // 编辑时留空 = 不改密码：两个字段都不发送
  const untouched = validateFileAliasDraft({ ...EXAMPLE, password: '' });
  assert.equal(Object.hasOwn(untouched.payload, 'password'), false);
  assert.equal(Object.hasOwn(untouched.payload, 'clear_password'), false);

  for (const [draft, pattern] of [
    [{ ...EXAMPLE, password: 'abc' }, /访问密码至少 4 个字符/],
    [{ ...EXAMPLE, password: 'x'.repeat(257) }, /不能超过 256/],
    [{ ...EXAMPLE, password: 'valid-secret', clear_password: true }, /清除密码/],
  ]) {
    const result = validateFileAliasDraft(draft);
    assert.equal(result.ok, false, JSON.stringify(draft));
    assert.match(result.error, pattern);
  }
});

test('alias password minimum length is 4 characters, and 3 characters are rejected', () => {
  const three = validateFileAliasDraft({ ...EXAMPLE, password: 'abc' });
  assert.equal(three.ok, false);
  assert.equal(three.error, '访问密码至少 4 个字符');
  assert.equal(Object.hasOwn(three, 'payload'), false);

  const four = validateFileAliasDraft({ ...EXAMPLE, password: 'ab12' });
  assert.equal(four.ok, true);
  assert.equal(four.payload.password, 'ab12');

  // 按码点计（与后端一致）：2 个 emoji 拒绝，4 个 emoji 通过
  assert.equal(validateFileAliasDraft({ ...EXAMPLE, password: '😀😀' }).ok, false);
  const astral = validateFileAliasDraft({ ...EXAMPLE, password: '😀😀😀😀' });
  assert.equal(astral.ok, true);
  assert.equal(astral.payload.password, '😀😀😀😀');
});

test('aliasAccessLabel reports the password state shown on every alias card', () => {
  assert.equal(aliasAccessLabel({ has_password: true }), '需访问密码');
  assert.equal(aliasAccessLabel({ has_password: false }), '公开访问');
  assert.equal(aliasAccessLabel({}), '公开访问');
});
