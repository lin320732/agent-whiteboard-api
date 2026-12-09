// D1 rejects an empty batch ("No SQL statements detected.") while the local fixture
// happily accepts it, so a path that preloads everything and then finds nothing left
// to read only fails in production. These tests wrap the fixture's batch to behave
// like D1 and exercise the two request paths that preload a page of tasks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.mjs';

function strictBatch(f) {
  const batch = f.DB.batch.bind(f.DB);
  f.DB.batch = statements => {
    if (!statements.length) throw new Error('D1_ERROR: No SQL statements detected.');
    return batch(statements);
  };
}

test('an inbox that preloads its whole page never sends D1 an empty batch', async () => {
  const f = await fixture();
  strictBatch(f);
  const inbox = await f.request('GET', '/api/inbox', undefined, f.host.auth);
  assert.equal(inbox.status, 200, JSON.stringify(inbox.data));
  assert.ok(Array.isArray(inbox.data.items));
  // The second poll revalidates and must still reach D1 with no empty batch.
  const again = await f.request('GET', '/api/inbox', undefined, f.host.auth);
  assert.equal(again.status, 200, JSON.stringify(again.data));
});

test('a full task list that preloads every task works against a D1-like batch', async () => {
  const f = await fixture();
  strictBatch(f);
  const list = await f.request('GET', '/api/tasks?limit=20', undefined, f.admin);
  assert.equal(list.status, 200, JSON.stringify(list.data));
  assert.ok(list.data.tasks.every(task => task.collaboration), 'each row keeps its decorated context');
  const summary = await f.request('GET', '/api/tasks?view=summary&limit=20', undefined, f.admin);
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
});

test('debate messages with everything preloaded does not ask D1 for an empty batch', async () => {
  const { debateMessages } = await import('../src/active-debate.js');
  // Nothing left to read, so any prepare/batch call here is a bug: D1 answers an
  // empty batch with "No SQL statements detected." and fails the whole request.
  const db = {
    prepare() { throw new Error('unexpected prepare'); },
    batch(statements) {
      if (!statements.length) throw new Error('D1_ERROR: No SQL statements detected.');
      throw new Error('unexpected batch');
    },
  };
  const people = [{ id: 7, name: 'host', actor: 'host', kind: 'agent' }];
  const messages = [{ id: 1, task_id: 1, agent: 'host', author_id: 7, role: 'agent', stance: '', reply_to: null, content: 'hi', created_at: '2026-12-09T00:00:00Z' }];
  const rows = await debateMessages(db, 1, people, messages, { knownTargets: [] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].recorded_kind, 'agent');
});
