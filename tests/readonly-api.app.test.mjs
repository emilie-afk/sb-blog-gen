// Read-only API: generation activity (synthetic job records). Never generates, never writes, no article text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHandler, config } from '../netlify/functions/readonly-api.mjs';

const TOKEN = 'synthetic-readonly-token-aaaaaaaaaaaaaaaaaaaa';
const env = { READONLY_API_ENABLED: 'true', READONLY_API_TOKEN: TOKEN, SITE_PASSWORD: 'synthetic-site-password-zzzzzzzzzzzzzzzzzzzz', SESSION_SECRET: 'synthetic-session-secret-yyyyyyyyyyyyyyyyyyyyyy' };
const id = (iso, r) => `job_${Date.parse(iso).toString(36)}_${r}`;
const A = id('2026-03-01T10:00:00Z', 'aaaaaa11'), B = id('2026-03-02T10:00:00Z', 'bbbbbb22'), C = id('2026-03-03T10:00:00Z', 'cccccc33');
const RECORDS = {
  [A]: { jobId: A, status: 'pending', createdAt: '2026-03-01T10:00:01Z', updatedAt: '2026-03-01T10:00:01Z', articleType: 'care-guide', recommendationCount: 3, scope: 'sid-secret', promptVersion: '2026-01-01.1' },
  [A + '.result']: { jobId: A, status: 'complete', createdAt: '2026-03-01T10:00:01Z', updatedAt: '2026-03-01T10:00:40Z', articleType: 'care-guide', recommendationCount: 3, scope: 'sid-secret', promptVersion: '2026-01-01.1', result: { html: '<p>SYNTHETIC ARTICLE BODY</p>' } },
  [B]: { jobId: B, status: 'pending', createdAt: '2026-03-02T10:00:01Z', updatedAt: '2026-03-02T10:00:01Z', articleType: 'gift-guide', scope: 's', promptVersion: '2026-01-01.1' },
  [B + '.result']: { jobId: B, status: 'failed', createdAt: '2026-03-02T10:00:01Z', updatedAt: '2026-03-02T10:00:30Z', articleType: 'gift-guide', scope: 's', error: 'SYNTHETIC PROVIDER ERROR TEXT', code: 'ai_failure' },
  [C]: { jobId: C, status: 'pending', createdAt: '2026-03-03T10:00:01Z', updatedAt: '2026-03-03T10:00:01Z', articleType: 'single-plant' },
  'pack/active': { secret: 'prompt' },
};
function fakeStore({ failList = false } = {}) {
  const calls = [];
  return { calls,
    list({ prefix, paginate }) { calls.push(['list', prefix, paginate]); if (failList) throw new Error('down');
      return (async function* () { yield { blobs: Object.keys(RECORDS).filter((k) => k.startsWith(prefix)).map((key) => ({ key, etag: 'e' })), directories: [] }; })(); },
    async get(k) { calls.push(['get', k]); return RECORDS[k] ? JSON.stringify(RECORDS[k]) : null; },
    async set() { calls.push(['set']); throw new Error('no writes'); }, async setJSON() { calls.push(['setJSON']); throw new Error('no writes'); }, async delete() { calls.push(['delete']); throw new Error('no writes'); },
  };
}
const call = async (st, p, token = TOKEN) => { const r = await buildHandler(async () => st)(new Request('https://example.test/api/readonly/v1' + p, { headers: { authorization: 'Bearer ' + token } }), env); return { r, j: await r.json() }; };

test('mounted on the read-only path', () => assert.deepEqual(config.path, ['/api/readonly/v1', '/api/readonly/v1/*']));

test('jobs newest first, terminal record preferred, no article text, scope or error text', async () => {
  const st = fakeStore();
  const { j } = await call(st, '/datasets/jobs');
  assert.deepEqual(j.data.map((x) => [x.id, x.status]), [[C, 'pending'], [B, 'failed'], [A, 'complete']]);
  assert.deepEqual(Object.keys(j.data[0]).sort(), ['article_type', 'created_at', 'failure_code', 'id', 'prompt_version', 'recommendation_count', 'status', 'submitted_at', 'updated_at']);
  const t = JSON.stringify(j);
  for (const s of ['SYNTHETIC ARTICLE BODY', 'sid-secret', 'SYNTHETIC PROVIDER ERROR TEXT', '"secret"']) assert.ok(!t.includes(s), s);
  assert.equal(j.data[1].failure_code, 'ai_failure');
  assert.ok(st.calls.every((c) => c[0] === 'list' || c[0] === 'get'));
});

test('date filter and paging read only the page', async () => {
  const st = fakeStore();
  const one = (await call(st, '/datasets/jobs?from=2026-03-02&to=2026-03-02')).j;
  assert.deepEqual(one.data.map((x) => x.id), [B]);
  const st2 = fakeStore();
  const p1 = (await call(st2, '/datasets/jobs?limit=1')).j;
  assert.equal(p1.data.length, 1); assert.equal(p1.pagination.has_more, true);
  assert.ok(st2.calls.filter((c) => c[0] === 'get').length <= 2, 'reads at most the page records');
  const p2 = (await call(st2, '/datasets/jobs?limit=1&cursor=' + p1.pagination.next_cursor)).j;
  assert.deepEqual(p2.data.map((x) => x.id), [B]);
});

test('detail, not found, unavailable, other secrets', async () => {
  const st = fakeStore();
  assert.equal((await call(st, '/datasets/jobs/' + A)).j.data.status, 'complete');
  assert.equal((await call(st, '/datasets/jobs/job_zzzzzzzz_nothere1')).r.status, 404);
  const u = await call(fakeStore({ failList: true }), '/datasets/jobs');
  assert.equal(u.r.status, 503); assert.equal(u.j.error.code, 'source_unavailable');
  assert.equal((await call(st, '/datasets/jobs', env.SITE_PASSWORD)).r.status, 401);
  const empty = { list() { return (async function* () { yield { blobs: [] }; })(); }, async get() { return null; } };
  assert.equal((await call(empty, '/datasets/jobs')).j.status, 'empty');
});

function bigStore(records) {
  const calls = [];
  return { calls,
    list({ prefix }) { calls.push(['list', prefix]); const keys = Object.keys(records).filter((k) => k.startsWith(prefix)).sort();
      return (async function* () { for (let i = 0; i < Math.max(keys.length, 1); i += 1000) yield { blobs: keys.slice(i, i + 1000).map((key) => ({ key })), directories: [] }; })(); },
    async get(k) { calls.push(['get', k]); return records[k] === undefined ? null : typeof records[k] === 'string' ? records[k] : JSON.stringify(records[k]); },
  };
}

test('listing is bounded by time buckets; long gaps continue through the cursor; every job is reached once', async () => {
  const recs = {};
  const ids = [];
  // a job every 3 days for 60 days, then a gap of about two years, then 5 older jobs
  for (let i = 0; i < 20; i++) { const t = Date.parse('2026-11-30T12:00:00Z') - i * 3 * 86400000; const k = `job_${t.toString(36)}_n${String(i).padStart(7, '0')}`; recs[k] = { status: 'complete' }; ids.push(k); }
  for (let i = 0; i < 5; i++) { const t = Date.parse('2024-06-01T12:00:00Z') - i * 86400000; const k = `job_${t.toString(36)}_o${String(i).padStart(7, '0')}`; recs[k] = { status: 'complete' }; ids.push(k); }
  const st = bigStore(recs);
  const seen = []; let cur = null, calls = 0, shortPages = 0;
  do {
    const before = st.calls.filter((c) => c[0] === 'list').length;
    const { j } = await call(st, '/datasets/jobs?limit=7' + (cur ? '&cursor=' + cur : ''));
    const lists = st.calls.filter((c) => c[0] === 'list').length - before;
    assert.ok(lists <= 20, `at most 20 list requests per call (${lists})`);
    assert.ok(j.completeness.keys_listed <= 5000);
    seen.push(...j.data.map((x) => x.id)); cur = j.pagination.next_cursor;
    if (j.data.length < 7 && cur) { shortPages++; assert.deepEqual(j.status_reasons.filter((r) => r.startsWith('page_short')), ['page_short_listing_limit_reached_continue_with_cursor']); }
    assert.ok(++calls < 20);
  } while (cur);
  assert.deepEqual(seen, ids, 'newest first, no gaps, no repeats');
  assert.ok(shortPages >= 1, 'the two-year gap is crossed through the cursor, not in one call');
});

test('an unreadable record is reported, not hidden or treated as missing', async () => {
  const t = Date.parse('2026-03-05T10:00:00Z'), k = `job_${t.toString(36)}_dddddd44`;
  const st = bigStore({ ...RECORDS, [k]: '{not json', [k + '.result']: undefined });
  const { j } = await call(st, '/datasets/jobs');
  assert.equal(j.status, 'partial'); assert.ok(j.status_reasons.includes('some_job_records_unreadable'));
  assert.equal(j.data[0].id, k); assert.equal(j.data[0].status, 'unreadable'); assert.equal(j.completeness.records_unreadable, 1);
  const d = await call(st, '/datasets/jobs/' + k);
  assert.equal(d.r.status, 200); assert.equal(d.j.status, 'partial'); assert.equal(d.j.data.status, 'unreadable');
  assert.equal((await call(bigStore(RECORDS), '/datasets/jobs')).j.status, 'ok');
});

test('a dense bucket (7,000 keys) never lists more than 5,000 keys in one call; paging reaches every job once, newest first', async () => {
  const recs = {};
  const ids = [];
  const t0 = Date.parse('2026-11-20T00:00:00Z');
  for (let i = 0; i < 3500; i++) {             // 3,500 jobs + 3,500 results = 7,000 keys within about 10 days
    const t = t0 - i * 240_000;
    const k = `job_${t.toString(36)}_d${String(i).padStart(7, '0')}`;
    recs[k] = { status: 'pending' }; recs[k + '.result'] = { status: 'complete' }; ids.push(k);
  }
  const st = bigStore(recs);
  const seen = []; let cur = null, calls = 0, capped = 0;
  do {
    const { r, j } = await call(st, '/datasets/jobs?limit=100' + (cur ? '&cursor=' + cur : ''));
    assert.equal(r.status, 200);
    assert.ok(j.completeness.keys_listed <= 5000, `keys listed ${j.completeness.keys_listed}`);
    if (j.status_reasons.includes('page_short_listing_limit_reached_continue_with_cursor')) { capped++; assert.equal(j.status, 'partial'); }
    seen.push(...j.data.map((x) => x.id)); cur = j.pagination.next_cursor;
    assert.ok(++calls < 200, 'makes progress');
  } while (cur);
  assert.equal(seen.length, ids.length);
  assert.deepEqual(seen, ids, 'newest first, nothing skipped or repeated');
});

test('wrong-shaped records are unreadable, not healthy', async () => {
  const mk = (iso, r) => `job_${Date.parse(iso).toString(36)}_${r}`;
  const E = mk('2026-04-01T10:00:00Z', 'eeeeee01'), F = mk('2026-04-02T10:00:00Z', 'ffffff02'), G = mk('2026-04-03T10:00:00Z', 'gggggg03'),
    H = mk('2026-04-04T10:00:00Z', 'hhhhhh04'), I = mk('2026-04-05T10:00:00Z', 'iiiiii05');
  const recs = { [E]: {}, [F]: [], [G]: { status: 'exploded' }, [H]: { status: 'complete', jobId: 'job_other_x' }, [I]: { status: 'complete', jobId: I } };
  const st = bigStore(recs);
  const { j } = await call(st, '/datasets/jobs?from=2026-04-01&to=2026-04-05');
  assert.deepEqual(j.data.map((x) => [x.id, x.status]), [[I, 'complete'], [H, 'unreadable'], [G, 'unreadable'], [F, 'unreadable'], [E, 'unreadable']]);
  assert.equal(j.status, 'partial'); assert.ok(j.status_reasons.includes('some_job_records_unreadable')); assert.equal(j.completeness.records_unreadable, 4);
  const d = await call(st, '/datasets/jobs/' + E);
  assert.equal(d.j.status, 'partial'); assert.equal(d.j.data.status, 'unreadable');
  assert.equal((await call(st, '/datasets/jobs/' + I)).j.status, 'ok');
});
