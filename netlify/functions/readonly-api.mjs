// GET /api/readonly/v1[/...] — read-only API for the management dashboard's server (contract: lib/readonly-api.mjs).
//
// Reports generation ACTIVITY from the job records this app already keeps in its Blobs store "article-jobs"
// (lib/job-store.js): when a job was submitted, its article type, the prompt-pack version it was pinned to and how
// it ended. It never generates, never starts or resumes a job, never reads or changes the prompt pack and writes
// nothing.
//
// Not returned: the generated article (job results are readable only by the session that created them, for an
// hour; whether the management dashboard may read saved articles is an open field-access decision), briefs,
// session scopes and error text.
//
// Bounded reads: job records are never deleted, so the key list only grows. A job id carries its submit time in
// base 36 (job_<8 characters>_...), so the list is read by time prefix (about 25 days; a prefix that fills a list
// page is split into finer prefixes), newest first, and stops as soon as a page of jobs is full. One call makes at
// most MAX_LISTS list requests and lists at most MAX_KEYS keys, and reads at most one page of records; the cursor
// continues from there without skipping or repeating jobs.
import { createRequire } from 'node:module';
import { createReadonlyApi, encodeCursor, unavailable, notFound, invalid, checkAborted } from './lib/readonly-api.mjs';

const require = createRequire(import.meta.url);
const jobStore = require('./lib/job-store.js');
const STORE_NAME = 'article-jobs';
const RESULT_SUFFIX = '.result';
const DIGITS = 8;                // job times are 8 base-36 digits (2020 to 2059)
const TOP = 2;                   // top-level prefix: 2 digits = buckets of 36^6 ms, about 25.2 days
const PAGE = 1000;               // keys per list page: a prefix that fills a page is split into its 36 sub-prefixes
const MAX_LISTS = 20;            // list requests per call
const MAX_KEYS = 5000;           // keys listed per call, enforced before each request (never exceeded)

export const app = {
  id: 'sb-blog-gen', name: 'SB Blog Generator', url: 'https://sb-blog-gen.netlify.app/',
  notes: ['Generation activity only. Generated articles are session-scoped and not returned (open field-access decision).'],
};

async function defaultStore() {
  const { getStore } = await import('@netlify/blobs');
  return getStore(STORE_NAME);
}
const iso = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
const STATUS = new Set(['pending', 'complete', 'failed']);

export function toRecord(jobId, submittedAt, rec) {
  const status = rec ? rec.status : 'not_visible_yet';
  return {
    id: jobId,
    submitted_at: new Date(submittedAt).toISOString(),
    status,
    article_type: rec && typeof rec.articleType === 'string' ? rec.articleType.slice(0, 60) : null,
    recommendation_count: rec && Number.isInteger(rec.recommendationCount) ? rec.recommendationCount : null,
    prompt_version: rec && typeof rec.promptVersion === 'string' ? rec.promptVersion.slice(0, 60) : null,
    failure_code: rec && rec.status === 'failed' && typeof rec.code === 'string' ? rec.code.slice(0, 60) : null,
    created_at: iso(rec?.createdAt), updated_at: iso(rec?.updatedAt),
  };
}

const UNREADABLE = Symbol('unreadable');
async function readJson(store, key) {
  const body = await store.get(key, { type: 'text' });
  if (body == null) return null;
  try { return JSON.parse(body); } catch { return UNREADABLE; }
}
/** A job record this API can report: a plain object for this job with a recognised status. */
const validRecord = (rec, id) => !!rec && typeof rec === 'object' && !Array.isArray(rec) && STATUS.has(rec.status)
  && (rec.jobId === undefined || rec.jobId === id);

const span = (n) => 36 ** (DIGITS - n);
const prefixOf = (start, n) => 'job_' + start.toString(36).padStart(DIGITS, '0').slice(0, n);
const floorTo = (ms, n) => Math.floor(ms / span(n)) * span(n);

/**
 * Jobs with a <= submittedAt < b (and before the cursor), newest first. Listing goes by time prefix, newest first;
 * a prefix whose listing fills a page is split into its 36 sub-prefixes (newest first), so every listing that is
 * kept is complete and at most one page. Budget: at most MAX_LISTS list requests and MAX_KEYS keys per call,
 * checked before each request. Everything from `doneFrom` up to the start point has been fully listed, so the walk
 * resumes there with nothing skipped and nothing repeated. `level` (the prefix depth to resume at) lets the next
 * call start at the depth already found necessary instead of re-listing dense parent prefixes.
 */
async function listJobs(store, { a, b, after, want, signal, budget }) {
  const hi = after ? Math.min(b, after.t + 1) : b;
  const st = { out: [], doneFrom: hi, stopped: false, capped: false, level: after?.n ?? TOP };
  const take = (blobs, found, n) => {
    for (const blob of blobs) {
      const k = blob.key;
      if (k.endsWith(RESULT_SUFFIX)) continue;
      const p = jobStore.parseJobId(k);
      if (!p.valid || p.jobId !== k || p.submittedAt < a || p.submittedAt >= hi) continue;
      if (after && p.submittedAt === after.t && k >= after.id) continue;
      found.push({ id: k, submittedAt: p.submittedAt, n });
    }
  };
  async function visit(start, n) {
    if (start >= hi || start + span(n) <= a) return;
    if (st.out.length > want) { st.stopped = true; return; }
    if (budget.lists >= MAX_LISTS || budget.keys + PAGE > MAX_KEYS) { st.stopped = st.capped = true; st.level = n; return; }
    checkAborted(signal);
    budget.lists++;
    const found = [];
    let dense = false;
    for await (const page of store.list({ prefix: prefixOf(start, n), paginate: true })) {
      budget.keys += page.blobs.length;
      if (page.blobs.length >= PAGE && n < DIGITS) { dense = true; break; }
      take(page.blobs, found, n);
      checkAborted(signal);
      if (budget.keys + PAGE > MAX_KEYS) { st.stopped = st.capped = true; st.level = n; return; } // a further page could pass the cap
    }
    if (dense) {
      for (let c = floorTo(Math.min(start + span(n), hi) - 1, n + 1); c >= start && !st.stopped; c -= span(n + 1)) await visit(c, n + 1);
      if (!st.stopped) st.doneFrom = Math.max(start, a);
      return;
    }
    found.sort((x, y) => y.submittedAt - x.submittedAt || (x.id < y.id ? 1 : -1));
    st.out.push(...found);
    st.doneFrom = Math.max(start, a);
  }
  // Start at the resume depth and climb: finish the siblings inside the parent prefix, then the parent's siblings.
  let level = Math.min(Math.max(st.level, TOP), DIGITS);
  while (!st.stopped && st.doneFrom > a) {
    const pos = st.doneFrom;
    const stop = level > TOP ? Math.max(floorTo(pos - 1, level - 1), a) : a;
    for (let t = floorTo(pos - 1, level); t + span(level) > stop && !st.stopped; t -= span(level)) await visit(t, level);
    if (st.stopped) break;
    st.doneFrom = Math.min(st.doneFrom, stop);
    if (level === TOP) break;
    level -= 1;
  }
  const jobs = st.out.slice(0, want);
  const more = st.out.length > want || (st.stopped && st.doneFrom > a);
  return { jobs, more, capped: st.capped, doneFrom: st.doneFrom, level: st.capped ? st.level : (jobs.length ? jobs[jobs.length - 1].n : TOP) };
}

/** Oldest job time, from the first page of the (ascending) key list: one list request, counted in the budget. */
async function oldestJob(store, budget) {
  budget.lists++;
  for await (const page of store.list({ prefix: 'job_', paginate: true })) {
    budget.keys += page.blobs.length;
    for (const b of page.blobs) { const p = jobStore.parseJobId(b.key); if (p.valid && p.jobId === b.key) return p.submittedAt; }
    return null;
  }
  return null;
}

const record = async (store, j) => {
  let rec;
  try {
    const result = await readJson(store, j.id + RESULT_SUFFIX);
    rec = result !== null ? result : await readJson(store, j.id);
  } catch { throw unavailable('A job record could not be read.'); }
  if (rec === null) return toRecord(j.id, j.submittedAt, null);
  if (rec === UNREADABLE || !validRecord(rec, j.id)) return { ...toRecord(j.id, j.submittedAt, null), status: 'unreadable' };
  return toRecord(j.id, j.submittedAt, rec);
};

export function buildHandler(getStore = defaultStore) {
  return createReadonlyApi({
    app,
    otherSecrets: ['SITE_PASSWORD', 'SESSION_SECRET', 'ANTHROPIC_API_KEY', 'NETLIFY_AUTH_TOKEN', 'PROMPT_PACK_PUBLIC_KEY'],
    datasets: {
      jobs: {
        description: 'Article generation jobs (submit time, article type, prompt version, outcome), newest first. No article text.',
        pollMinutes: 60, cacheMs: 2 * 60_000, timezone: 'UTC',
        query: { dates: { maxDays: 366 }, page: { default: 50, max: 100 } },
        list: async ({ query, signal }) => {
          const store = await getStore();
          const c = query.cursor;
          if (c && !(Number.isInteger(c.t) && c.t > 0 && typeof c.id === 'string' && c.id.length <= 80
            && (c.n === undefined || (Number.isInteger(c.n) && c.n >= TOP && c.n <= DIGITS))
            && (c.a === undefined || (Number.isInteger(c.a) && c.a > 0)))) throw invalid('Invalid cursor.');
          let a, b;
          const budget = { lists: 0, keys: 0 };
          try {
            if (query.from) { a = Date.parse(query.from + 'T00:00:00Z'); b = Date.parse(query.to + 'T00:00:00Z') + 86400000; }
            else if (c && c.a) { a = c.a; b = Date.now() + 1; }   // oldest job time carried by the cursor
            else { a = await oldestJob(store, budget); b = Date.now() + 1; if (a === null) a = b; }
          } catch { throw unavailable('Job records could not be listed.'); }
          let r;
          try { r = await listJobs(store, { a, b, after: c, want: query.limit, signal, budget }); }
          catch (e) { if (e && e.code === 'source_timeout') throw e; throw unavailable('Job records could not be listed.'); }
          const data = await Promise.all(r.jobs.map((j) => record(store, j)));
          const last = r.jobs[r.jobs.length - 1];
          // When a cap stopped the walk before a full page, continue from the last bucket reached.
          const keep = query.from ? {} : { a };
          // Full page: continue after the last job returned. Short page: continue below what has been fully listed.
          const cursorAt = !r.more ? null : r.jobs.length === query.limit ? { t: last.submittedAt, id: last.id, n: r.level, ...keep }
            : { t: r.doneFrom - 1, id: '~', n: r.level, ...keep };
          const next = r.more && cursorAt ? encodeCursor(cursorAt) : null;
          const reasons = [];
          if (r.capped && r.jobs.length < query.limit) reasons.push('page_short_listing_limit_reached_continue_with_cursor');
          const bad = data.filter((x) => x.status === 'unreadable').length;
          if (bad) reasons.push('some_job_records_unreadable');
          return { data, pagination: { limit: query.limit, next_cursor: next, has_more: !!next },
            status: reasons.length ? 'partial' : undefined, status_reasons: reasons,
            completeness: { records_unreadable: bad, list_requests: budget.lists, keys_listed: budget.keys, list_requests_limit: MAX_LISTS, keys_listed_limit: MAX_KEYS } };
        },
        idRe: /^job_[0-9a-z]{6,12}_[0-9a-z]{6,40}$/,
        detail: async (_c, id) => {
          const p = jobStore.parseJobId(id);
          if (!p.valid) throw notFound();
          const store = await getStore();
          const r = await record(store, { id, submittedAt: parseInt(id.split('_')[1], 36) });
          if (r.status === 'not_visible_yet') throw notFound();
          return { data: r, data_updated_at: r.updated_at, status: r.status === 'unreadable' ? 'partial' : undefined,
            status_reasons: r.status === 'unreadable' ? ['job_record_unreadable'] : [] };
        },
      },
    },
  });
}

export const readonlyHandler = buildHandler();
export default async (req) => readonlyHandler(req, process.env);
export const config = { path: ['/api/readonly/v1', '/api/readonly/v1/*'] };
