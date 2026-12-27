import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import generateComment from '../api/generate-comment.js';
import generateSubjectComment from '../api/generate-subject-comment.js';
import {
  MAX_BODY_BYTES,
  resetGuardStateForTests,
  setRateLimitersForTests,
} from '../lib/api-guard.js';

const SITE_ORIGIN = 'https://magic.myreportcomments.com';
const FICTIONAL_COMMENT_BODY = {
  name: 'Amina Example',
  pronouns: 'she',
  tone: 's',
  language: 'en',
  term: 't1',
  grade: '8',
  curriculum: 'CAPS',
  wordTarget: 100,
  overall: 'satisfactory',
  potential: 'sometimes',
  peers: 'adequately',
  behave: 'generally_good',
  acad: 'omit',
  badj: 'omit',
  sport: 'omit',
  excelled: ['Mathematics'],
  effort: ['History'],
};

const FICTIONAL_SUBJECT_BODY = {
  name: 'Jordan Sample',
  pronouns: 'they',
  grade: '9',
  curriculum: 'CAPS',
  tone: 'w',
  language: 'en',
  term: 't2',
  wordTarget: 80,
  subject: 'Natural Sciences',
  mark: '68',
  topics: [{ name: 'Photosynthesis', rating: 'good' }],
  notes: 'Fictional classroom notes for automated tests only.',
};

let anthropicCalls = 0;
const originalFetch = globalThis.fetch;

function mockAnthropic() {
  anthropicCalls = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('api.anthropic.com')) {
      anthropicCalls += 1;
      return new Response(
        JSON.stringify({ content: [{ text: 'Fictional generated comment for Amina Example.' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return originalFetch(url, options);
  };
}

function makeRequest(path, { method = 'POST', origin = SITE_ORIGIN, body, headers = {}, ip = '203.0.113.10' } = {}) {
  const initHeaders = {
    'x-forwarded-for': ip,
    ...headers,
  };
  if (origin) initHeaders.origin = origin;
  if (body !== undefined && !initHeaders['Content-Type']) {
    initHeaders['Content-Type'] = 'application/json';
  }
  return new Request(`https://magic.myreportcomments.com${path}`, {
    method,
    headers: initHeaders,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function memoryLimiter(max) {
  const counts = new Map();
  return {
    async limit(id) {
      const next = (counts.get(id) || 0) + 1;
      counts.set(id, next);
      return { success: next <= max, reset: Date.now() + 10_000, remaining: Math.max(0, max - next) };
    },
  };
}

function memoryLimiters(max) {
  return { burst: memoryLimiter(max), sustained: memoryLimiter(1000), daily: memoryLimiter(1000) };
}

beforeEach(() => {
  resetGuardStateForTests();
  mockAnthropic();
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
  delete process.env.ALLOWED_ORIGINS;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetGuardStateForTests();
});

describe('AI endpoint protection', () => {
  it('allows a normal same-origin generate-comment request and mocks Anthropic', async () => {
    const res = await generateComment(makeRequest('/api/generate-comment', { body: FICTIONAL_COMMENT_BODY }));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.comment, 'Fictional generated comment for Amina Example.');
    assert.equal(anthropicCalls, 1);
  });

  it('keeps the 10 free comments flow working without login', async () => {
    for (let i = 0; i < 10; i += 1) {
      const res = await generateComment(
        makeRequest('/api/generate-comment', {
          body: { ...FICTIONAL_COMMENT_BODY, name: `Learner Sample ${i + 1}` },
        }),
      );
      assert.equal(res.status, 200, `free comment ${i + 1} should succeed`);
    }
    assert.equal(anthropicCalls, 10);
  });

  it('rejects a missing or foreign Origin/Referer with 403 JSON and does not call Anthropic', async () => {
    const missing = await generateComment(
      makeRequest('/api/generate-comment', { origin: '', body: FICTIONAL_COMMENT_BODY }),
    );
    assert.equal(missing.status, 403);
    assert.equal((await missing.json()).error, 'Origin not allowed.');

    const foreign = await generateComment(
      makeRequest('/api/generate-comment', {
        origin: 'https://evil.example',
        body: FICTIONAL_COMMENT_BODY,
      }),
    );
    assert.equal(foreign.status, 403);
    assert.equal(anthropicCalls, 0);
  });

  it('accepts localhost, the vercel.app host, preview hosts, Referer fallback, and ALLOWED_ORIGINS', async () => {
    const localhost = await generateComment(
      makeRequest('/api/generate-comment', {
        origin: 'http://localhost:3000',
        body: FICTIONAL_COMMENT_BODY,
      }),
    );
    assert.equal(localhost.status, 200);

    const vercelApp = await generateComment(
      makeRequest('/api/generate-comment', {
        origin: 'https://report-comment-generator.vercel.app',
        body: FICTIONAL_COMMENT_BODY,
      }),
    );
    assert.equal(vercelApp.status, 200);

    const preview = await generateComment(
      makeRequest('/api/generate-comment', {
        origin: 'https://report-comment-generator-abc123-desiganpillay-bots-projects.vercel.app',
        body: FICTIONAL_COMMENT_BODY,
      }),
    );
    assert.equal(preview.status, 200);

    const refererOnly = await generateComment(
      makeRequest('/api/generate-comment', {
        origin: '',
        headers: { referer: 'https://myreportcomments.com/wheremagichappens.html' },
        body: FICTIONAL_COMMENT_BODY,
      }),
    );
    assert.equal(refererOnly.status, 200);

    process.env.ALLOWED_ORIGINS = 'https://preview.example.test';
    const extra = await generateComment(
      makeRequest('/api/generate-comment', {
        origin: 'https://preview.example.test',
        body: FICTIONAL_COMMENT_BODY,
      }),
    );
    assert.equal(extra.status, 200);
  });

  it('returns 413 JSON when the body exceeds the size cap', async () => {
    const huge = 'x'.repeat(MAX_BODY_BYTES + 50);
    const res = await generateComment(
      makeRequest('/api/generate-comment', {
        body: JSON.stringify({ ...FICTIONAL_COMMENT_BODY, name: huge }),
      }),
    );
    assert.equal(res.status, 413);
    assert.equal((await res.json()).error, 'Request body is too large.');
    assert.equal(anthropicCalls, 0);
  });

  it('returns 400 JSON when a field exceeds its length cap', async () => {
    const res = await generateComment(
      makeRequest('/api/generate-comment', {
        body: { ...FICTIONAL_COMMENT_BODY, name: 'N'.repeat(81) },
      }),
    );
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /name is too long/);
    assert.equal(anthropicCalls, 0);
  });

  it('returns 429 JSON when the injected per-IP limiter is exhausted', async () => {
    setRateLimitersForTests(memoryLimiters(2));
    const first = await generateComment(makeRequest('/api/generate-comment', { body: FICTIONAL_COMMENT_BODY }));
    const second = await generateComment(makeRequest('/api/generate-comment', { body: FICTIONAL_COMMENT_BODY }));
    const third = await generateComment(makeRequest('/api/generate-comment', { body: FICTIONAL_COMMENT_BODY }));
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
    const payload = await third.json();
    assert.match(payload.error, /Too many requests/);
    assert.equal(anthropicCalls, 2);
  });

  it('does not crash when Redis env vars are absent', async () => {
    const res = await generateSubjectComment(
      makeRequest('/api/generate-subject-comment', { body: FICTIONAL_SUBJECT_BODY }),
    );
    assert.equal(res.status, 200);
    assert.equal(anthropicCalls, 1);
  });

  it('protects generate-subject-comment with the same origin and field checks', async () => {
    const blocked = await generateSubjectComment(
      makeRequest('/api/generate-subject-comment', {
        origin: 'https://not-our-site.example',
        body: FICTIONAL_SUBJECT_BODY,
      }),
    );
    assert.equal(blocked.status, 403);

    const tooLong = await generateSubjectComment(
      makeRequest('/api/generate-subject-comment', {
        body: { ...FICTIONAL_SUBJECT_BODY, notes: 'n'.repeat(2001) },
      }),
    );
    assert.equal(tooLong.status, 400);

    const ok = await generateSubjectComment(
      makeRequest('/api/generate-subject-comment', { body: FICTIONAL_SUBJECT_BODY }),
    );
    assert.equal(ok.status, 200);
    assert.equal(anthropicCalls, 1);
  });
});
