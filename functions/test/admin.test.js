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
    editDraftEvidence() {}, paintHighlight() {}, setStatus() {}, draftCache: new Map(), renderDraftList() {},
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

function paginationFixture() {
  const elements = {};
  const $ = (id) => elements[id] ?? (elements[id] = { textContent: '' });
  let listener;
  let request;
  const reads = [];
  const context = {
    $, draftListUnsub: null, draftListGeneration: 0, draftCache: new Map(),
    draftPageCursor: null, draftPageHasMore: true, draftListInitialized: false,
    draftListLoading: false, draftOlderRequested: false, DRAFT_PAGE_SIZE: 40,
    db: {}, collection: (_db, value) => value,
    orderBy: (...values) => ({ orderBy: values }), limit: (value) => ({ limit: value }),
    startAfter: (value) => ({ startAfter: value }), query: (...values) => values,
    onSnapshot: (_query, callback) => { listener = callback; return () => {}; },
    getDocs: async (query) => { reads.push(query); return request(); },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function watchDraftList()'), source.indexOf('function openDraft(')), context);
  context.renderDraftList = () => {};
  return {
    context, reads,
    emit(docs) { listener({ docs, size: docs.length }); },
    respond(handler) { request = handler; },
  };
}

function draftSnapshot(id) {
  return { id, data: () => ({ year: '2569', entries: [{ athlete: id }] }) };
}

test('pagination keeps initial cursor when new live records arrive and loads beyond 40 without losing legacy drafts', async () => {
  const fixture = paginationFixture();
  fixture.context.watchDraftList();
  const firstPage = Array.from({ length: 40 }, (_value, index) => draftSnapshot(`initial-${index}`));
  fixture.emit(firstPage);
  fixture.emit([draftSnapshot('new-record'), ...firstPage.slice(0, 39)]);
  const older = Array.from({ length: 40 }, (_value, index) => draftSnapshot(`older-${index}`));
  fixture.respond(async () => ({ docs: older, size: older.length }));
  await fixture.context.loadMoreDrafts();
  assert.equal(fixture.reads[0].find((part) => part.startAfter).startAfter.id, 'initial-39');
  assert.equal(fixture.context.draftCache.size, 81);
  assert.equal(fixture.context.draftCache.get('older-39').status, undefined);
  assert.equal(fixture.context.draftPageCursor.id, 'older-39');
  fixture.respond(async () => ({ docs: [older[39]], size: 1 }));
  await fixture.context.loadMoreDrafts();
  assert.equal(fixture.context.draftCache.size, 81, 'overlap must deduplicate by document ID');
  assert.equal(fixture.context.draftPageHasMore, false);
});

test('pagination failures retain cursor and data so the same page can be retried', async () => {
  const fixture = paginationFixture();
  fixture.context.watchDraftList();
  fixture.emit(Array.from({ length: 40 }, (_value, index) => draftSnapshot(`draft-${index}`)));
  fixture.respond(async () => { throw new Error('offline'); });
  await fixture.context.loadMoreDrafts();
  assert.equal(fixture.context.draftCache.size, 40);
  assert.equal(fixture.context.draftPageCursor.id, 'draft-39');
  assert.equal(fixture.context.draftListLoading, false);
  fixture.respond(async () => ({ docs: [draftSnapshot('next')], size: 1 }));
  await fixture.context.loadMoreDrafts();
  assert.equal(fixture.reads[1].find((part) => part.startAfter).startAfter.id, 'draft-39');
  assert.equal(fixture.context.draftCache.size, 41);
});

test('draft filters retain records without status and match athlete/class text from older pages', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function normalizedValue('), source.indexOf('function updateDuplicateWarning(')), context);
  vm.runInContext(source.slice(source.indexOf('function draftStatusKey('), source.indexOf('function renderDraftList(')), context);
  const missing = { year: 2567, class_name: 'QA A', entries: [{ athlete: 'นักกีฬาทดสอบ ก' }] };
  assert.equal(context.matchesDraftFilters(missing, 'นักกีฬาทดสอบ', '2567', ''), true);
  assert.equal(context.matchesDraftFilters(missing, 'qa a', '', 'missing'), true);
  assert.equal(context.matchesDraftFilters({ ...missing, status: 'uploaded' }, '', '', 'legacy'), true);
  assert.equal(context.matchesDraftFilters(missing, '', '', 'published'), false);
});

test('cancelled draft selection preserves unsaved review values and the current selection', () => {
  const context = {
    currentDraftId: 'a', editorBusy: false, reviewDirty: true, editingDraft: null,
    window: { confirm: () => false }, setStatus() {},
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function openDraft('), source.indexOf('async function renderReview(')), context);
  context.openDraft('b');
  assert.equal(context.currentDraftId, 'a');
  assert.equal(context.reviewDirty, true);
});

test('next-athlete mode retains evidence and event metadata while clearing every personal field and highlight', () => {
  const fields = {};
  const $ = (id) => fields[id] ?? (fields[id] = { value: id, hidden: false, required: true });
  const evidence = { name: 'qa.pdf' };
  const context = {
    $, sourceFile: evidence, pdfDocument: { pageCount: 2 }, entryDirty: true,
    highlightBox: { x: 0.1 }, clearHighlight() { context.highlightBox = null; },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function prepareNextEntry('), source.indexOf('function normalizedValue(')), context);
  $('fYear').value = '2569'; $('fEventName').value = 'TEF QA'; $('fClassName').value = 'QA-A';
  context.prepareNextEntry();
  for (const id of ['fAthlete', 'fRank', 'fBib', 'fHorse', 'fClub', 'fResult']) assert.equal($(id).value, '');
  assert.equal($('fYear').value, '2569');
  assert.equal($('fEventName').value, 'TEF QA');
  assert.equal($('fClassName').value, 'QA-A');
  assert.equal(context.sourceFile, evidence);
  assert.equal(context.pdfDocument.pageCount, 2);
  assert.equal(context.highlightBox, null);
  assert.equal($('fFile').required, false);
});

test('next athlete cannot be submitted without drawing a new highlight', async () => {
  let submit;
  let message;
  const context = {
    $: () => ({ addEventListener: (_event, handler) => { submit = handler; } }),
    currentUser: { uid: 'qa' }, editorBusy: false, evidenceRendering: false,
    sourceFile: { name: 'qa.pdf' }, sourceType: 'pdf', highlightBox: null,
    setStatus: (value) => { message = value; },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf("$('uploadForm').addEventListener('submit'"), source.indexOf('function prepareNextEntry(')), context);
  await submit({ preventDefault() {} });
  assert.match(message, /ลากกรอบ/);
});

test('duplicate warning is limited to loaded drafts and normalizes whitespace while excluding the edited draft', () => {
  const fields = {
    fAthlete: { value: ' นักกีฬาทดสอบ   ก ' }, fYear: { value: '2569' },
    fEventName: { value: 'TEF QA' }, fClassName: { value: 'QA-A' },
    fDiscipline: { value: 'Dressage' }, fHorse: { value: '' }, duplicateWarning: {},
  };
  const duplicate = { year: 2569, event_name: 'tef qa', class_name: 'qa-a', discipline: 'Dressage', entries: [{ athlete: 'นักกีฬาทดสอบ ก' }] };
  const context = { $: (id) => fields[id], draftCache: new Map([['same', duplicate]]), editingDraft: null };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function normalizedValue('), source.indexOf('async function saveDraftEvidence(')), context);
  assert.equal(context.updateDuplicateWarning().length, 1);
  assert.match(fields.duplicateWarning.textContent, /1 ฉบับที่โหลดแล้ว/);
  context.editingDraft = { id: 'same' };
  assert.equal(context.updateDuplicateWarning().length, 0);
});

test('opening the evidence editor preserves a numeric zero official result', async () => {
  const elements = {};
  const $ = (id) => elements[id] ?? (elements[id] = { value: '', scrollIntoView() {} });
  const draft = {
    status: 'ready_for_review', source_file: 'qa.pdf', source_type: 'pdf',
    entries: [{ athlete: 'QA', official_value: { display: 0 }, score_display: 72 }],
  };
  const context = {
    $, editingDraft: null, editorBusy: false, currentDraftId: 'a', entryDirty: false,
    updateEditorControls() {}, saveEdits: async () => {}, db: {}, storage: {},
    doc: () => ({}), getDoc: async () => ({ exists: () => true, data: () => draft }),
    ref: () => ({}), getDownloadURL: async () => 'qa.pdf',
    fetch: async () => ({ ok: true, blob: async () => ({}), headers: { get: () => 'application/pdf' } }),
    File: class {}, openEvidenceFile: async () => {}, setStatus() {},
    resetEditor() { throw new Error('editor failed unexpectedly'); },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function editDraftEvidence('), source.indexOf('async function renderImage(')), context);
  await context.editDraftEvidence('a');
  assert.equal(String($('fResult').value), '0');
});
