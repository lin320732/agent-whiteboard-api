import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.mjs';

test('a mixed full list imports legacy challenges only for eligible unfinished tasks', async () => {
  const f = await fixture();
  const db = f.DB.sqlite;
  const ids = {};
  for (const status of ['done', 'closed', 'open']) {
    const created = await f.request('POST', '/api/tasks', { title: `历史流程 ${status}` }, f.admin);
    assert.equal(created.status, 201);
    ids[status] = created.data.id;
    db.prepare("INSERT INTO work_issues(task_id,author_id,text,severity,state,created_at) VALUES (?,?,'历史问题','blocking','resolved',?)")
      .run(created.data.id, f.checker.id, '2026-12-01T00:00:00Z');
    db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status, created.data.id);
  }
  const active = await f.request('POST', '/api/tasks', { title: '有旧质疑的活跃任务' }, f.admin);
  assert.equal(active.status, 201);
  db.prepare("INSERT INTO challenges(task_id,agent,reason,created_at) VALUES (?,?,'须保留的历史质疑',?)")
    .run(active.data.id, f.worker.name, '2026-12-01T00:00:00Z');
  const history = () => db.prepare('SELECT * FROM work_issue_flow WHERE task_id IN (?,?,?) ORDER BY issue_id')
    .all(ids.done, ids.closed, ids.open);
  const before = history();
  const listed = await f.request('GET', '/api/tasks?limit=20', undefined, f.admin);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.ok(listed.data.tasks.every(task => task.collaboration));
  assert.deepEqual(history(), before, 'other tasks must retain their historical flow records');
  const imported = db.prepare('SELECT i.*,f.reviewer_id FROM work_issues i JOIN work_issue_flow f ON f.issue_id=i.id WHERE i.task_id=?')
    .all(active.data.id);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].author_id, f.worker.id);
  assert.equal(imported[0].reviewer_id, f.worker.id);
  assert.equal(imported[0].text, '须保留的历史质疑');
  const flow = db.prepare('SELECT * FROM work_issue_flow ORDER BY issue_id').all();
  assert.equal((await f.request('GET', '/api/tasks?limit=20', undefined, f.admin)).status, 200);
  assert.deepEqual(db.prepare('SELECT * FROM work_issue_flow ORDER BY issue_id').all(), flow, 'another list does not duplicate imports');
});
