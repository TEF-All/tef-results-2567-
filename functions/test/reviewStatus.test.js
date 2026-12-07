const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const vm = require('node:vm');

function extractFunction(html, name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists in the public page`);
  const next = html.slice(start + 1).search(/\n(?:async )?function /);
  assert.ok(next >= 0, `${name} has a following function boundary`);
  return html.slice(start, start + 1 + next);
}

function createHarness(html, { year = '2569', discipline = 'Dressage', entries } = {}) {
  const classItem = {
    class_name: 'QA-A', discipline,
    entries: entries || [{ athlete: 'นักกีฬาทดสอบ ก', rank: 1, r1_score: 'legacy score',
      score_display: 'legacy display', official_value: { display: '70 โทษ' } }],
  };
  const event = { item_id: 12, name: 'TEF QA', classes: [classItem] };
  const nodes = new Map();
  const downloads = [];
  let printHtml;
  let storageReads = 0;
  const context = {
    CUR_YEAR: year, CUR_EV_IDX: 0, CUR_CLS_IDX: 0, EVENTS: [event], Blob,
    localStorage: { getItem() { storageReads += 1; throw new Error('Public review status must not read local storage'); } },
    triggerOfficialPrint(value) { printHtml = value; },
    getGlobalSearchMatches: () => classItem.entries.map(entry => ({ entry, event_name: event.name, class_name: classItem.class_name })),
    alert(message) { throw new Error(`Unexpected alert: ${message}`); },
    URL: { createObjectURL(blob) { downloads.push(blob); return 'blob:test'; }, revokeObjectURL() {} },
    document: {
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', value: '', className: '', title: '' });
        return nodes.get(id);
      },
      createElement() { return { click() {} }; },
    },
  };
  vm.createContext(context);
  const functions = ['sanitize', 'classReviewStatus', 'updateConfirmationButtonUI',
    'officialResultDisplay', 'classHasManualValues', 'renderClassTableRows',
    'printCurrentClassResults', 'exportCurrentClassCSV', 'exportGlobalSearchResultsCSV'];
  vm.runInContext(functions.map(name => extractFunction(html, name)).join('\n'), context);
  return {
    context, classItem, nodes, downloads,
    get storageReads() { return storageReads; },
    get printHtml() { return printHtml; },
  };
}

for (const filename of ['index.html', 'tef_results_webapp.html']) {
  describe(`${filename} published review status and official values`, () => {
    const html = readFileSync(path.join(__dirname, '..', '..', filename), 'utf8');

    it('derives shared reviewed, partial, manual and unknown status from result metadata', () => {
      const { context } = createHarness(html);
      const status = entries => context.classReviewStatus({ entries });
      assert.equal(status([{ review_status: 'reviewed' }]).label, 'ตรวจแล้วตามข้อมูลที่เผยแพร่');
      const mixed = status([{ review_status: 'reviewed' }, { review_status: 'manually_entered' }]);
      assert.equal(mixed.reviewed, 1);
      assert.equal(mixed.total, 2);
      assert.match(mixed.label, /1 จาก 2/);
      assert.match(status([{ review_status: 'manually_entered' }]).label, /เจ้าหน้าที่กรอก/);
      assert.equal(status([{ needs_review: false }]).label, 'ไม่มีข้อมูลสถานะการตรวจ');
      assert.equal(status([]).label, 'ไม่มีข้อมูลสถานะการตรวจ');
      assert.equal(context.classReviewStatus(undefined).label, 'ไม่มีข้อมูลสถานะการตรวจ');
      assert.equal(status([{ review_status: 'reviewed' }]).latestReviewedAt, null);
      const reviewedAt = '2026-12-07T01:00:00.000Z';
      assert.equal(status([{ review_status: 'reviewed', reviewed_at: reviewedAt }]).latestReviewedAt, Date.parse(reviewedAt));
      assert.equal(status([{ review_status: 'reviewed', reviewed_at: 'invalid' }]).latestReviewedAt, null);
    });

    it('pending overrides a reviewed flag and local browser confirmation is ignored', () => {
      const harness = createHarness(html, { entries: [{ review_status: 'reviewed', needs_review: true }] });
      harness.context.updateConfirmationButtonUI();
      assert.equal(harness.context.classReviewStatus(harness.classItem).reviewed, 0);
      assert.match(harness.nodes.get('btnConfirmClass').textContent, /รอตรวจ 1 จาก 1/);
      assert.equal(harness.storageReads, 0);
    });

    it('official values preserve numeric zero, penalty text and percent text exactly', () => {
      const { context } = createHarness(html);
      for (const display of [0, '0', '70 โทษ', '68.250%', '']) {
        assert.equal(context.officialResultDisplay({ official_value: { display }, score_display: 'fallback' }), display);
      }
      assert.equal(context.officialResultDisplay({ score_display: 0, r1_score: 'fallback' }), 0);
      assert.equal(context.officialResultDisplay({ r1_score: 'legacy' }), 'legacy');
      assert.equal(context.officialResultDisplay({}), '-');
    });

    it('manual Dressage keeps penalty text without adding percent on screen and print', () => {
      const harness = createHarness(html);
      harness.context.renderClassTableRows();
      harness.context.printCurrentClassResults();
      assert.match(harness.nodes.get('classTableHead').innerHTML, /ผลตามหลักฐาน/);
      assert.match(harness.nodes.get('classTableBody').innerHTML, /70 โทษ/);
      assert.doesNotMatch(harness.nodes.get('classTableBody').innerHTML, /70 โทษ%/);
      assert.match(harness.printHtml, /ผลตามหลักฐาน/);
      assert.match(harness.printHtml, /70 โทษ/);
      assert.doesNotMatch(harness.printHtml, /70 โทษ%|Total %/);
    });

    it('manual Endurance does not invent PASS or FINISHED when no official status exists', () => {
      const harness = createHarness(html, { discipline: 'Endurance' });
      harness.context.renderClassTableRows();
      harness.context.printCurrentClassResults();
      assert.doesNotMatch(harness.nodes.get('classTableBody').innerHTML, /PASS|FINISHED/);
      assert.doesNotMatch(harness.printHtml, /PASS|FINISHED/);
    });

    it('manual free text is HTML escaped on screen and in printed results', () => {
      const input = '<img src=x onerror="test"> & official';
      const harness = createHarness(html, { entries: [{ athlete: '<b>QA</b>', rank: 1,
        official_value: { display: input }, jo_score: '<i>note</i>', status: '<script>test</script>' }] });
      harness.context.renderClassTableRows();
      harness.context.printCurrentClassResults();
      for (const rendered of [harness.nodes.get('classTableBody').innerHTML, harness.printHtml]) {
        assert.match(rendered, /&lt;img src=x onerror=&quot;test&quot;&gt; &amp; official/);
        assert.match(rendered, /&lt;b&gt;QA&lt;\/b&gt;/);
        assert.doesNotMatch(rendered, /<img src=x|<script>test|<i>note/);
      }
    });

    it('CSV prefers the official raw display, preserving quotes and zero', async () => {
      const harness = createHarness(html, { entries: [
        { athlete: 'QA', rank: 1, official_value: { display: '70 "โทษ"' }, r1_score: 'legacy score' },
        { athlete: 'QA 2', rank: 2, official_value: { display: 0 }, r1_score: 'legacy score' },
      ] });
      harness.context.exportCurrentClassCSV();
      harness.context.exportGlobalSearchResultsCSV();
      const currentCsv = await harness.downloads[0].text();
      assert.match(currentCsv, /ผลตามหลักฐาน/);
      assert.match(currentCsv, /"70 ""โทษ"""/);
      assert.match(currentCsv, /"0"/);
      assert.doesNotMatch(currentCsv, /legacy score|&quot;/);
      const globalCsv = await harness.downloads[1].text();
      assert.match(globalCsv, /"70 ""โทษ""","legacy score"/);
      assert.match(globalCsv, /"0","legacy score"/);
    });

    it('archived 2567 keeps its legacy score rendering and never mutates the source entries', () => {
      const harness = createHarness(html, { year: '2567', entries: [{ athlete: 'QA', rank: 1,
        official_value: { display: '70 โทษ' }, r1_score: '65.5', score_display: '65.5' }] });
      const before = JSON.stringify(harness.classItem);
      assert.equal(harness.context.classHasManualValues(harness.classItem), false);
      harness.context.renderClassTableRows();
      harness.context.printCurrentClassResults();
      assert.match(harness.nodes.get('classTableBody').innerHTML, /65\.5%/);
      assert.match(harness.nodes.get('classTableHead').innerHTML, /TOTAL \(%\)/);
      assert.match(harness.printHtml, /Total %/);
      assert.equal(JSON.stringify(harness.classItem), before);
    });
  });
}
