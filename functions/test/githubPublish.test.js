const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { publishYearToGithub, getFile } = require('../src/githubPublish');

const HEAD = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);
const HTML = '<script src="tef_master_data.js"></script> { year: "2569", status: "coming_soon" }';

function githubMock({ moved = false, rejectRef = false, failTree = false } = {}) {
  const requests = [];
  const fetch = async (url, options) => {
    const path = url.split('/tef-results-2567-/')[1];
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ path, method: options.method, body });
    let status = 200;
    let data;
    if (path === 'git/ref/heads/main') data = { object: { sha: moved ? NEW_HEAD : HEAD } };
    else if (path.startsWith('contents/')) data = { sha: 'html', encoding: 'base64', content: Buffer.from(HTML).toString('base64') };
    else if (path === `git/commits/${HEAD}`) data = { tree: { sha: 'base-tree' } };
    else if (path === 'git/blobs') data = { sha: `blob-${requests.length}` };
    else if (path === 'git/trees') {
      status = failTree ? 500 : 200;
      data = { sha: 'new-tree' };
    } else if (path === 'git/commits') data = { sha: NEW_HEAD };
    else if (path === 'git/refs/heads/main') {
      status = rejectRef ? 422 : 200;
      data = { object: { sha: NEW_HEAD } };
    } else throw new Error(`Unexpected API request ${path}`);
    return { ok: status < 400, status, json: async () => data, text: async () => JSON.stringify(data) };
  };
  return { requests, fetch };
}

function publish() {
  return publishYearToGithub('fake-token', {
    year: '2569', expectedHead: HEAD, summary: { total_items: 1, total_entries: 1 },
    events: [], commitMessageSuffix: 'test-draft',
    binaryFiles: [{ path: 'source_documents/2569/test/source.pdf', content: Buffer.from([0, 255, 128, 1]) }],
  });
}

test('release updates the branch once with all evidence, data and HTML in one tree', async (t) => {
  const mock = githubMock();
  t.mock.method(global, 'fetch', mock.fetch);
  const result = await publish();
  const tree = mock.requests.find((request) => request.path === 'git/trees').body;
  assert.equal(tree.base_tree, 'base-tree');
  assert.deepEqual(tree.tree.map((entry) => entry.path), [
    'source_documents/2569/test/source.pdf', 'tef_master_data_2569.json',
    'tef_master_data_2569.js', 'index.html', 'tef_results_webapp.html',
  ]);
  const blobs = mock.requests.filter((request) => request.path === 'git/blobs');
  assert.deepEqual(Buffer.from(blobs[0].body.content, 'base64'), Buffer.from([0, 255, 128, 1]));
  for (const html of mock.requests.filter((request) => request.path.startsWith('contents/'))) {
    assert.match(html.path, new RegExp(`ref=${HEAD}$`));
  }
  const commit = mock.requests.find((request) => request.path === 'git/commits').body;
  assert.deepEqual(commit.parents, [HEAD]);
  assert.equal(commit.tree, 'new-tree');
  assert.deepEqual(mock.requests.filter((request) => request.method === 'PATCH').map((request) => request.body), [{ sha: NEW_HEAD, force: false }]);
  assert.equal(result.commitSha, NEW_HEAD);
  assert.ok(Object.values(result.commits).every((sha) => sha === NEW_HEAD));
});

test('an already changed snapshot is rejected before any Git object write', async (t) => {
  const mock = githubMock({ moved: true });
  t.mock.method(global, 'fetch', mock.fetch);
  await assert.rejects(publish(), { code: 'GITHUB_CONFLICT' });
  assert.equal(mock.requests.length, 1);
});

test('a concurrent non-fast-forward update is returned for caller snapshot retry', async (t) => {
  const mock = githubMock({ rejectRef: true });
  t.mock.method(global, 'fetch', mock.fetch);
  await assert.rejects(publish(), { code: 'GITHUB_CONFLICT' });
  assert.equal(mock.requests.filter((request) => request.method === 'PATCH').length, 1);
});

test('failure creating a tree leaves the public branch untouched', async (t) => {
  const mock = githubMock({ failTree: true });
  t.mock.method(global, 'fetch', mock.fetch);
  await assert.rejects(publish(), /GitHub API/);
  assert.equal(mock.requests.filter((request) => request.method === 'PATCH').length, 0);
});

test('file reads use an immutable ref', async (t) => {
  const mock = githubMock();
  t.mock.method(global, 'fetch', mock.fetch);
  assert.equal((await getFile('fake-token', 'index.html', HEAD)).content, HTML);
  assert.equal(mock.requests[0].path, `contents/index.html?ref=${HEAD}`);
});

test('test and emulator targets fail closed while production defaults keep working', () => {
  function check(extra) {
    const env = { ...process.env };
    for (const key of ['TEF_PUBLISH_ENVIRONMENT', 'TEF_GITHUB_OWNER', 'TEF_GITHUB_REPO', 'TEF_GITHUB_BRANCH',
      'GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'FUNCTIONS_EMULATOR', 'FIRESTORE_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST']) delete env[key];
    return spawnSync(process.execPath, ['-e', "require('./src/schema').assertPublishTarget()"], {
      cwd: require('node:path').resolve(__dirname, '..'), env: { ...env, ...extra },
    }).status;
  }
  assert.equal(check({}), 0);
  assert.equal(check({ GCLOUD_PROJECT: 'tef-result' }), 0);
  assert.notEqual(check({ GCLOUD_PROJECT: 'tef-test' }), 0);
  assert.notEqual(check({ GOOGLE_CLOUD_PROJECT: 'tef-test' }), 0);
  assert.notEqual(check({ GCLOUD_PROJECT: 'tef-test', TEF_PUBLISH_ENVIRONMENT: 'production', TEF_GITHUB_OWNER: 'TEF-All', TEF_GITHUB_REPO: 'tef-results-2567-.git', TEF_GITHUB_BRANCH: 'main' }), 0);
  assert.equal(check({ GCLOUD_PROJECT: 'tef-test', TEF_GITHUB_OWNER: 'TEF-All', TEF_GITHUB_REPO: 'tef-results-2567-', TEF_GITHUB_BRANCH: 'test-results' }), 0);
  assert.notEqual(check({ TEF_PUBLISH_ENVIRONMENT: 'test' }), 0);
  assert.notEqual(check({ FUNCTIONS_EMULATOR: 'true' }), 0);
  assert.notEqual(check({ TEF_PUBLISH_ENVIRONMENT: 'staging', TEF_GITHUB_OWNER: 'tef-all', TEF_GITHUB_REPO: 'tef-results-2567-', TEF_GITHUB_BRANCH: 'main' }), 0);
  assert.equal(check({ TEF_PUBLISH_ENVIRONMENT: 'test', TEF_GITHUB_OWNER: 'TEF-All', TEF_GITHUB_REPO: 'tef-results-2567-', TEF_GITHUB_BRANCH: 'test-results' }), 0);
});

test('larger existing result files are read from their immutable Git blob', async (t) => {
  const paths = [];
  t.mock.method(global, 'fetch', async (url) => {
    paths.push(url);
    const value = url.includes('/contents/')
      ? { sha: HEAD, encoding: 'none', content: '' }
      : { sha: HEAD, encoding: 'base64', content: Buffer.from('large existing dataset').toString('base64') };
    return { ok: true, status: 200, json: async () => value };
  });
  assert.equal((await getFile('fake-token', 'tef_master_data_2569.json', HEAD)).content, 'large existing dataset');
  assert.ok(paths[1].endsWith(`/git/blobs/${HEAD}`));
});
