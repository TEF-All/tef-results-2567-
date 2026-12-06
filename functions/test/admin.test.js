const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const source = fs.readFileSync(path.resolve(__dirname, '../../admin/app.js'), 'utf8');
const reviewFunctions = source.slice(source.indexOf('function captureReviewEdits()'));

function reviewFixture() {
  const elements = {};
  const $ = (id) => elements[id] ?? (elements[id] = {
    value: '', dataset: {}, appendChild() {}, querySelectorAll: () => [],
  });
  $('rAthlete').value = 'นักกีฬาทดสอบ ก';
  $('rEventName').value = 'TEF QA';
  $('rClassName').value = 'QA-A';
  $('rDiscipline').value = 'Dressage';
  $('rRank').value = '1';
  const writes = [];
  const calls = [];
  let resolveRead;
  let reads = 0;
  const draft = { status: 'ready_for_review', entries: [{ athlete: 'saved name' }] };
  const context = {
    $, currentDraftId: 'a', reviewEditVersion: 1, reviewDirty: true,
    editingDraft: null, editorBusy: false, publishingDrafts: new Set(), db: {},
    doc: (_db, _collection, id) => id, serverTimestamp: () => 123,
    getDoc: async () => {
      reads++;
      if (reads === 1) return new Promise((resolve) => { resolveRead = resolve; });
      return { exists: () => true, data: () => draft };
    },
    updateDoc: async (id, data) => { writes.push({ id, data }); },
    publishYearFn: async (data) => {
      calls.push(data);
      return { data: { environment: 'staging', year: 2569, itemId: 1 } };
    },
    setStatus() {}, renderReview: async () => {}, updateEditorControls() {},
    document: { createElement: () => ({}) }, encodeURIComponent,
  };
  vm.createContext(context);
  vm.runInContext(reviewFunctions, context);
  return { context, $, writes, calls, resolveRead: () => resolveRead({ exists: () => true, data: () => draft }) };
}

test('saving draft A keeps captured values when the user switches to draft B during read', async () => {
  const fixture = reviewFixture();
  const saving = fixture.context.saveEdits('a');
  fixture.context.currentDraftId = 'b';
  fixture.$('rAthlete').value = 'นักกีฬาทดสอบ ข';
  fixture.resolveRead();
  await saving;
  assert.equal(fixture.writes[0].id, 'a');
  assert.equal(fixture.writes[0].data.entries[0].athlete, 'นักกีฬาทดสอบ ก');
});

test('switching drafts during initial publish read cancels the old publish', async () => {
  const fixture = reviewFixture();
  const publishing = fixture.context.confirmImport('a');
  fixture.context.currentDraftId = 'b';
  fixture.$('rAthlete').value = 'นักกีฬาทดสอบ ข';
  fixture.resolveRead();
  await publishing;
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.writes.length, 0);
});

async function evidenceFixture(mode) {
  const fields = {
    fSourcePage: '2', fYear: '2569', fDiscipline: 'Dressage', fEventName: 'TEF QA',
    fClassName: 'QA-A', fEventDate: '2026-12-06', fResult: '68%', fRank: '1',
    fBib: '', fAthlete: 'นักกีฬาทดสอบ ก', fHorse: '', fClub: '',
  };
  const original = {
    status: 'ready_for_review', preview_storage_path: 'uploads/a/page-1.jpg',
    entries: [{ athlete: 'นักกีฬาทดสอบ ก', existing_field: 'preserved' }],
  };
  let updated;
  let resetCount = 0;
  let transactions = 0;
  const context = {
    $: (id) => ({ value: fields[id] }), editingDraft: { id: 'a', draft: original },
    highlightBox: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
    sourceFile: { name: 'source.pdf' }, editorBusy: false, storage: {}, db: {},
    crypto: { randomUUID: () => 'version2' }, doc: (_db, _collection, id) => id,
    ref: (_storage, value) => value, canvasToJpeg: async () => ({}),
    uploadBytes: async () => { if (mode === 'uploadFailure') throw new Error('network'); },
    runTransaction: async (_db, handler) => {
      transactions++;
      await handler({
        get: async () => ({ exists: () => true, data: () => ({
          ...original, ...(mode === 'conflict' ? { status: 'publishing' } : {}),
        }) }),
        update: (id, data) => { updated = { id, data }; },
      });
    },
    serverTimestamp: () => 1, updateEditorControls() {},
    resetEditor() { resetCount++; }, openDraft(id) { assert.equal(id, 'a'); },
    setStatus() {}, reviewDirty: true,
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function saveDraftEvidence()'), source.indexOf('function watchDraftList()')), context);
  await context.saveDraftEvidence();
  return { updated, resetCount, transactions };
}

test('evidence edits atomically update the same draft with versioned preview and matching page/frame', async () => {
  const { updated, resetCount } = await evidenceFixture('success');
  assert.equal(updated.id, 'a');
  assert.equal(updated.data.preview_storage_path, 'uploads/a/page-2-version2.jpg');
  assert.equal(updated.data.source_page, 2);
  assert.equal(updated.data.entries[0].source_highlight.page, 2);
  assert.equal(updated.data.highlight_box.x, 0.1);
  assert.equal(updated.data.entries[0].existing_field, 'preserved');
  assert.equal(resetCount, 1);
});

for (const mode of ['uploadFailure', 'conflict']) {
  test(`evidence ${mode} retains saved draft and closes editor`, async () => {
    const result = await evidenceFixture(mode);
    assert.equal(result.updated, undefined);
    assert.equal(result.resetCount, 1);
    if (mode === 'uploadFailure') assert.equal(result.transactions, 0);
  });
}

test('snapshots preserve dirty review fields and discard a late image from another draft', async () => {
  const elements = {};
  const $ = (id) => elements[id] ?? (elements[id] = { value: '', dataset: {}, querySelectorAll: () => [] });
  const resolvers = [];
  const context = {
    $, currentDraftId: 'a', reviewRenderSequence: 0, reviewDirty: true,
    reviewFieldsDraftId: 'a', publishingDrafts: new Set(), editingDraft: null,
    editorBusy: false, storage: {}, ref: (_storage, value) => value,
    getDownloadURL: () => new Promise((resolve) => { resolvers.push(resolve); }),
    statusLabel: (status) => status, saveEdits() {}, confirmImport() {},
    editDraftEvidence() {}, paintHighlight() {}, setStatus() {},
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function renderReview('), source.indexOf('function captureReviewEdits()')), context);
  const draft = {
    workflow: 'manual_pdf_evidence', status: 'ready_for_review', year: '2569',
    entries: [{ athlete: 'saved A' }], preview_storage_path: 'a',
  };
  $('rAthlete').value = 'unsaved A';
  const renderingA = context.renderReview('a', draft);
  assert.equal($('rAthlete').value, 'unsaved A');
  context.currentDraftId = 'b';
  context.reviewDirty = false;
  const renderingB = context.renderReview('b', { ...draft, entries: [{ athlete: 'saved B' }], preview_storage_path: 'b' });
  resolvers[1]('image-B');
  await renderingB;
  resolvers[0]('image-A');
  await renderingA;
  assert.equal($('reviewImage').src, 'image-B');
  assert.equal($('rAthlete').value, 'saved B');
});
