const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const vm = require('node:vm');

function createElement() {
  return { value: '', textContent: '', innerHTML: '', style: {}, selectedOptions: [{ textContent: 'ทุกรายการแข่งขัน' }] };
}

function createTable() {
  return {
    innerHTML: '',
    cloneNode() {
      const rows = [...this.innerHTML.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(match => {
        const cells = [...match[1].matchAll(/<td\b[^>]*>[\s\S]*?<\/td>/g)].map(cell => cell[0]);
        return { cells, lastElementChild: { remove() { cells.pop(); } } };
      });
      return {
        querySelectorAll() { return rows; },
        get innerHTML() { return rows.map(row => '<tr>' + row.cells.join('') + '</tr>').join(''); },
      };
    },
  };
}

function createHarness(html, events = []) {
  const nodes = new Map();
  const table = createTable();
  nodes.set('globalSearchTableBody', table);
  const output = { prints: [], blobs: [], alerts: [], evidenceCloses: 0 };
  const context = {
    Blob, console,
    fixture: events,
    alert(message) { output.alerts.push(message); },
    triggerOfficialPrint(markup) { output.prints.push(markup); },
    closeSearchEvidence() { context.run('CURRENT_SEARCH_EVIDENCE = null'); output.evidenceCloses++; },
    openSearchEvidence(index) { context.run(`CURRENT_SEARCH_EVIDENCE = { index: ${index} }`); },
    updateHeaderTitles() {},
    renderEventsUI() { context.document.getElementById('globalSearchEventFilter').value = ''; },
    setMode() {},
    fetch() { throw new Error('Unexpected fetch in test'); },
    URL: {
      createObjectURL(blob) { output.blobs.push(blob); return 'blob:test'; },
      revokeObjectURL() {},
    },
    window: { TEF_YEARS_CONFIG: [
      { year: '2567', status: 'available', dataKey: 'legacy' },
      { year: '2568', status: 'coming_soon', dataKey: '2568' },
      { year: '2569', status: 'available', dataKey: '2569' },
    ] },
    document: {
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, createElement());
        return nodes.get(id);
      },
      querySelector() { return createElement(); },
      createElement() { return { click() {} }; },
    },
  };
  vm.createContext(context);
  context.run = expression => vm.runInContext(expression, context);
  const state = html.slice(html.indexOf('let EVENTS = []'), html.indexOf('async function init()'));
  const search = html.slice(html.indexOf('function normalizeSearchText('), html.indexOf('function validEvidenceBox('));
  const year = html.slice(html.indexOf('async function onYearChange('), html.indexOf('function updateHeaderTitles('));
  context.run(state + '\n' + search + '\n' + year);
  context.run('EVENTS = fixture');
  return { context, output, table, run: context.run, node: id => context.document.getElementById(id) };
}

function eventWith(entries, name = 'รายการสมมติ', discipline = 'Dressage') {
  return { name, classes: [{ class_name: 'QA', discipline, entries }] };
}

for (const filename of ['index.html', 'tef_results_webapp.html']) {
  describe(`${filename} search`, () => {
    const html = readFileSync(path.join(__dirname, '..', '..', filename), 'utf8');

    it('matches repeated spaces, nonbreaking spaces, full-width text and composed Unicode', () => {
      const harness = createHarness(html, [eventWith([{ athlete: 'Élodie   ＴＥＳＴ' }])]);
      harness.node('globalSearchInput').value = '  E\u0301LODIE\t\u00a0test  ';
      assert.equal(harness.run('getGlobalSearchMatches().length'), 1);
    });

    it('matches Thai sara am compatibility forms while preserving original display text', () => {
      const harness = createHarness(html, [eventWith([{ athlete: 'น้ำ   กำ' }])]);
      harness.node('globalSearchInput').value = 'น้ํา กํา';
      harness.run('renderGlobalSearchResults()');
      assert.equal(harness.run('SEARCH_MATCHES.length'), 1);
      assert.ok(harness.table.innerHTML.includes('น้ำ   กำ'));
      assert.equal(harness.run("highlightSearchText('<น้ำ   กำ>', 'น้ํา กํา')"), '&lt;น้ำ   กำ&gt;');
    });

    it('keeps legacy horse, club and bib searches including zero and missing fields', () => {
      const harness = createHarness(html, [eventWith([
        { bib: 0, horse: 'Silver   Moon' }, { athlete: null, club: 'Club   A' }, {},
      ])]);
      for (const [query, field] of [['0', 'bib'], ['silver moon', 'horse'], ['club a', 'club']]) {
        harness.node('globalSearchInput').value = query;
        assert.equal(harness.run('getGlobalSearchMatches().length'), 1);
        assert.ok(harness.run(`getGlobalSearchMatches()[0].entry.${field} != null`));
      }
    });

    it('shows all results beyond 300 through load more without dropping or duplicating indices', () => {
      const entries = Array.from({ length: 651 }, (_, index) => ({ athlete: `นักกีฬาทดสอบ ${index}`, bib: index }));
      const harness = createHarness(html, [eventWith(entries)]);
      harness.run('renderGlobalSearchResults()');
      assert.match(harness.node('globalSearchCountHeader').textContent, /300 จาก 651/);
      assert.equal(harness.node('globalSearchLoadMore').style.display, '');
      harness.run('renderGlobalSearchResults(true)');
      assert.equal(harness.run('SEARCH_MATCHES.length'), 600);
      harness.run('renderGlobalSearchResults(true)');
      assert.equal(harness.run('SEARCH_MATCHES.length'), 651);
      assert.equal(harness.run('new Set(SEARCH_MATCHES.map(match => match.entry_index)).size'), 651);
      assert.equal(harness.node('globalSearchLoadMore').style.display, 'none');
      assert.match(harness.table.innerHTML, /openSearchEvidence\(650\)/);
    });

    it('resets the displayed limit and closes prior evidence when the query changes', () => {
      const harness = createHarness(html, [eventWith(Array.from({ length: 601 }, (_, i) => ({ athlete: `A ${i}` })))]);
      harness.run('renderGlobalSearchResults(); renderGlobalSearchResults(true); CURRENT_SEARCH_EVIDENCE = {old:true}');
      harness.node('globalSearchInput').value = 'missing';
      harness.run('renderGlobalSearchResults()');
      assert.equal(harness.run('SEARCH_MATCHES.length'), 0);
      assert.equal(harness.run('SEARCH_MATCH_LIMIT'), 300);
      assert.equal(harness.run('CURRENT_SEARCH_EVIDENCE'), null);
      assert.equal(harness.node('globalSearchLoadMore').style.display, 'none');
      harness.run('printGlobalSearchResults()');
      assert.equal(harness.output.prints.length, 0);
    });

    it('applies event and discipline filters together and closes previous evidence', () => {
      const harness = createHarness(html, [
        eventWith([{ athlete: 'A' }], 'first', 'Dressage'),
        eventWith([{ athlete: 'B' }], 'second', 'Jumping'),
      ]);
      harness.run('CURRENT_SEARCH_EVIDENCE = {old:true}; GLOBAL_DISCIPLINE = "jumping"');
      harness.node('globalSearchEventFilter').value = '1';
      harness.run('renderGlobalSearchResults()');
      assert.equal(harness.run('SEARCH_MATCHES[0].event_name'), 'second');
      assert.equal(harness.run('CURRENT_SEARCH_EVIDENCE'), null);
      harness.node('globalSearchEventFilter').value = '0';
      harness.run('renderGlobalSearchResults()');
      assert.equal(harness.run('SEARCH_MATCHES.length'), 0);
    });

    it('prints only displayed rows with explicit scope while CSV exports every filtered match', async () => {
      const harness = createHarness(html, [eventWith(Array.from({ length: 651 }, (_, i) => ({ athlete: `A ${i}` })))]);
      harness.run('renderGlobalSearchResults(); printGlobalSearchResults(); exportGlobalSearchResultsCSV()');
      assert.equal((harness.output.prints[0].match(/<tbody>([\s\S]*?)<\/tbody>/)[1].match(/<tr>/g) || []).length, 300);
      assert.match(harness.output.prints[0], /เฉพาะผลที่แสดง 300 จาก 651 รายการ/);
      assert.ok(!harness.output.prints[0].includes('openSearchEvidence'));
      const csv = await harness.output.blobs[0].text();
      assert.equal(csv.trimEnd().split('\n').length, 652);
      harness.run('renderGlobalSearchResults(true); printGlobalSearchResults()');
      assert.match(harness.output.prints[1], /เฉพาะผลที่แสดง 600 จาก 651 รายการ/);
    });

    it('escapes the print query and filter labels and includes the selected year', () => {
      const harness = createHarness(html, [eventWith([{ athlete: '<img src=x>' }])]);
      harness.node('globalSearchInput').value = '<img';
      harness.node('globalSearchEventFilter').selectedOptions[0].textContent = '<event>';
      harness.run('CUR_YEAR = "2569"; renderGlobalSearchResults(); printGlobalSearchResults()');
      const markup = harness.output.prints[0];
      assert.ok(!markup.includes('<img'));
      assert.match(markup, /&lt;img/);
      assert.match(markup, /&lt;event&gt;/);
      assert.match(markup, /ปี 2569/);
    });

    it('uses normalized matching and evidence score consistently in table and CSV', async () => {
      const harness = createHarness(html, [eventWith([
        { athlete: 'Test   Name', official_value: { display: '72.3%' }, r1_score: 'legacy' },
        { athlete: 'Other' },
      ])]);
      harness.node('globalSearchInput').value = 'test name';
      harness.run('renderGlobalSearchResults(); exportGlobalSearchResultsCSV()');
      assert.match(harness.table.innerHTML, /72.3%/);
      const csv = await harness.output.blobs[0].text();
      assert.match(csv, /คะแนนตามหลักฐาน/);
      assert.match(csv, /"72.3%","legacy"/);
      assert.equal(csv.trimEnd().split('\n').length, 2);
    });

    it('clears evidence immediately on year change and blocks old data while fetching', async () => {
      const harness = createHarness(html, [eventWith([{ athlete: 'Old' }])]);
      harness.run('renderGlobalSearchResults(); CURRENT_SEARCH_EVIDENCE = {old:true}');
      harness.node('yearSel').value = '2569';
      let resolveFetch;
      harness.context.fetch = () => new Promise(resolve => { resolveFetch = resolve; });
      const pending = harness.run('onYearChange("2569")');
      assert.equal(harness.run('CURRENT_SEARCH_EVIDENCE'), null);
      assert.equal(harness.run('SEARCH_MATCHES.length'), 0);
      harness.run('printGlobalSearchResults(); exportGlobalSearchResultsCSV()');
      assert.equal(harness.output.prints.length, 0);
      assert.equal(harness.output.blobs.length, 0);
      resolveFetch({ ok: true, json: async () => ({ events: [eventWith([{ athlete: 'New' }])] }) });
      await pending;
      assert.equal(harness.run('SEARCH_MATCHES[0].entry.athlete'), 'New');
    });

    it('preserves the original 2567 data and clears matches for a coming-soon year', async () => {
      const entries = [eventWith([{ athlete: 'Legacy' }])];
      const harness = createHarness(html);
      harness.context.window.TEF_DATA = { events: entries };
      harness.node('yearSel').value = '2567';
      await harness.run('onYearChange("2567")');
      assert.equal(harness.run('EVENTS'), entries);
      assert.equal(harness.run('SEARCH_MATCHES[0].entry.athlete'), 'Legacy');
      harness.node('yearSel').value = '2568';
      await harness.run('onYearChange("2568")');
      assert.equal(harness.run('SEARCH_MATCHES.length'), 0);
      assert.equal(harness.run('CURRENT_SEARCH_EVIDENCE'), null);
    });
  });
}
