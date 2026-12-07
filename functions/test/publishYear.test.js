const { test } = require('node:test');
const assert = require('node:assert/strict');

// Replace only the network boundary. The handler, validation and auth execute.
let remote;
const githubPath = require.resolve('../src/githubPublish');
require.cache[githubPath] = { id: githubPath, filename: githubPath, loaded: true, exports: {
  getBranchHead: async () => String(remote.version),
  getFile: async (_token, _path, head) => {
    const events = remote.snapshots.get(head) || [];
    return { content: JSON.stringify({ summary: { year_be: 2569 }, events }) };
  },
  publishYearToGithub: async (_token, payload) => {
    await new Promise((resolve) => setImmediate(resolve));
    if (payload.expectedHead !== String(remote.version) || remote.alwaysConflict) {
      const error = new Error('branch changed');
      error.code = 'GITHUB_CONFLICT';
      throw error;
    }
    remote.events = structuredClone(payload.events);
    remote.version += 1;
    remote.snapshots.set(String(remote.version), structuredClone(remote.events));
    if (remote.loseResponse) {
      remote.loseResponse = false;
      throw new Error('response lost after GitHub accepted commit');
    }
    if (remote.afterPublish) remote.afterPublish();
    return { commitSha: String(remote.version), commits: { data: String(remote.version) } };
  },
} };
const { publishYearHandler } = require('../src/publishYear');

function draft(overrides = {}) {
  return {
    workflow: 'manual_pdf_evidence', status: 'ready_for_review', year: 2569,
    event_name: 'TEF QA', class_name: 'QA-A', discipline: 'Dressage',
    source_file: 'test.pdf', storage_path: 'source', preview_storage_path: 'preview',
    source_page: 2,
    entries: [{
      athlete: 'นักกีฬาทดสอบ ก', rank: 1,
      source_highlight: { page: 2, x: 0.1, y: 0.2, width: 0.5, height: 0.1 },
    }],
    ...overrides,
  };
}
function setup(drafts = { a: draft() }) {
  remote = { version: 0, events: [], snapshots: new Map([['0', []]]) };
  const rows = new Map(Object.entries(drafts));
  let finalWriteFailures = 0;
  let queue = Promise.resolve();
  function apply(id, changes) {
    if (changes.status === 'published' && finalWriteFailures > 0) {
      finalWriteFailures -= 1;
      throw new Error('Firestore unavailable after commit');
    }
    const converted = { ...changes };
    if (converted.publish_lease_until instanceof Date) {
      const value = converted.publish_lease_until.getTime();
      converted.publish_lease_until = { toMillis: () => value };
    }
    rows.set(id, { ...rows.get(id), ...converted });
  }
  function ref(id) {
    return {
      id,
      get: async () => ({ exists: rows.has(id), data: () => rows.get(id) }),
      update: async (changes) => apply(id, changes),
    };
  }
  const db = {
    collection: (collection) => ({
      doc: (id) => collection === 'admin_users'
        ? { get: async () => ({ exists: true, data: () => ({ allowed: true }) }) }
        : ref(id),
    }),
    runTransaction: (callback) => {
      const operation = queue.then(async () => {
        const writes = [];
        const value = await callback({
          get: (reference) => reference.get(),
          update: (reference, changes) => writes.push([reference.id, changes]),
        });
        for (const [id, changes] of writes) apply(id, changes);
        return value;
      });
      queue = operation.catch(() => {});
      return operation;
    },
  };
  const dependencies = {
    db,
    bucket: { file: () => ({ download: async () => [Buffer.from('synthetic evidence')] }) },
    githubTokenSecret: { value: () => 'test-token' },
  };
  return {
    rows, dependencies,
    failFinalWrite: () => { finalWriteFailures = 1; },
    call: (draftId = 'a') => publishYearHandler({ draftId }, { auth: { uid: 'tester' } }, dependencies),
  };
}

test('normal publish preserves evidence page and stable ID; repeat returns same result', async () => {
  const env = setup();
  const first = await env.call();
  const second = await env.call();
  assert.equal(first.itemId, second.itemId);
  assert.equal(remote.events.length, 1);
  assert.equal(remote.version, 1);
  const entry = remote.events[0].classes[0].entries[0];
  assert.equal(entry.source_draft_id, 'a');
  assert.equal(entry.review_status, 'reviewed');
  assert.equal(Number.isNaN(Date.parse(entry.reviewed_at)), false);
  assert.equal(entry.reviewed_by, undefined);
  assert.equal(env.rows.get('a').reviewed_by, 'tester');
  assert.equal(entry.source_page, 2);
  assert.equal(entry.source_highlight.page, 2);
  assert.equal(env.rows.get('a').status, 'published');
});

test('lost GitHub response is reconciled without appending the result twice', async () => {
  const env = setup();
  remote.loseResponse = true;
  await assert.rejects(env.call(), /response lost/);
  const reviewedAt = remote.events[0].classes[0].entries[0].reviewed_at;
  assert.equal(env.rows.get('a').status, 'publishing');
  await env.call();
  assert.equal(remote.events.length, 1);
  assert.equal(remote.events[0].classes[0].entries[0].reviewed_at, reviewedAt);
  assert.equal(env.rows.get('a').status, 'published');
});

test('Firestore final write failure can resume after GitHub success', async () => {
  const env = setup();
  env.failFinalWrite();
  await assert.rejects(env.call(), /Firestore unavailable/);
  await env.call();
  assert.equal(remote.events.length, 1);
});

test('concurrent different drafts rebuild after conflict and both survive', async () => {
  const env = setup({ a: draft(), b: draft() });
  await Promise.all([env.call('a'), env.call('b')]);
  assert.equal(remote.events.length, 2);
  assert.equal(new Set(remote.events.map((event) => event.item_id)).size, 2);
  assert.deepEqual(remote.events.map((event) => event.source_draft_id).sort(), ['a', 'b']);
});

test('concurrent requests for same draft acquire only one lease', async () => {
  const env = setup();
  const outcomes = await Promise.allSettled([env.call(), env.call()]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  assert.equal(remote.events.length, 1);
});

test('legacy result without draft ID is recovered by evidence path', async () => {
  const env = setup();
  const event = { item_id: 7, classes: [{ entries: [{ source_file: 'source_documents/2569/a/test.pdf' }] }] };
  remote.snapshots.set('0', [event]);
  const result = await env.call();
  assert.equal(result.itemId, 7);
  assert.equal(remote.events.length, 1);
});

test('legacy OCR and archived-year drafts fail before any publish', async () => {
  for (const overrides of [{ workflow: 'ocr' }, { year: 2567 }]) {
    const env = setup({ a: draft(overrides) });
    await assert.rejects(env.call(), (error) => error.code === 'failed-precondition');
    assert.equal(remote.version, 0);
  }
});

test('mismatched source page and highlight fail before publish', async () => {
  const env = setup({ a: draft({ source_page: 1 }) });
  await assert.rejects(env.call(), /เลขหน้า/);
  assert.equal(remote.version, 0);
});

test('conflicts stop after bounded attempts and leave an immutable retryable draft', async () => {
  const env = setup();
  remote.alwaysConflict = true;
  await assert.rejects(env.call(), /branch changed/);
  assert.equal(remote.events.length, 0);
  assert.equal(env.rows.get('a').status, 'publishing');
  assert.equal(env.rows.get('a').publish_lease_id, null);
});

test('failed evidence download returns the draft to review without publishing', async () => {
  const env = setup();
  env.dependencies.bucket.file = () => ({ download: async () => { throw new Error('missing file'); } });
  await assert.rejects(env.call(), /missing file/);
  assert.equal(env.rows.get('a').status, 'ready_for_review');
  assert.equal(remote.version, 0);
});

test('authentication is required before reading a draft', async () => {
  const env = setup();
  await assert.rejects(
    publishYearHandler({ draftId: 'a' }, {}, env.dependencies),
    (error) => error.code === 'unauthenticated'
  );
  assert.equal(remote.version, 0);
});

test('an image named like its preview retains distinct evidence paths', async () => {
  const env = setup({ a: draft({ workflow: 'manual_image_evidence', source_file: 'page-2.jpg' }) });
  await env.call();
  const entry = remote.events[0].classes[0].entries[0];
  assert.notEqual(entry.source_image, entry.source_preview_image);
  assert.match(entry.source_image, /original-page-2.jpg$/);
});

test('a delayed invocation cannot clear the lease of a newer invocation', async () => {
  const env = setup();
  remote.afterPublish = () => env.rows.set('a', {
    ...env.rows.get('a'), publish_lease_id: 'new-owner',
    publish_lease_until: { toMillis: () => Date.now() + 240000 },
  });
  await assert.rejects(env.call(), (error) => error.code === 'aborted');
  assert.equal(env.rows.get('a').publish_lease_id, 'new-owner');
  assert.equal(env.rows.get('a').status, 'publishing');
  assert.equal(remote.events.length, 1);
});

test('publishing preserves a numeric zero as the official result', async () => {
  const value = draft();
  value.entries[0].official_value = { display: 0 };
  const env = setup({ a: value });
  await env.call();
  const entry = remote.events[0].classes[0].entries[0];
  assert.equal(entry.official_value.display, 0);
  assert.equal(entry.score_display, 0);
});
