/**
 * Shared protection for the public AI Edge Functions.
 *
 * Rate limiting uses Upstash Redis via @upstash/ratelimit (HTTP, Edge-safe).
 * In-memory counters are not used: Edge isolates do not share memory.
 *
 * If Redis env vars are absent, origin and size checks still run, a warning
 * is logged, and the request is allowed through so local/preview without
 * Redis does not crash. Redis errors and timeouts also fail open.
 */

import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';

export const MAX_BODY_BYTES = 32 * 1024;

export const RATE_LIMITS = {
  burst: { requests: 40, window: '10 s' },
  sustained: { requests: 400, window: '10 m' },
  daily: { requests: 2000, window: '1 d' },
};

const DEFAULT_ORIGINS = [
  'https://magic.myreportcomments.com',
  'https://myreportcomments.com',
  'https://www.myreportcomments.com',
  'https://report-comment-generator.vercel.app',
  'https://report-comment-generator-desiganpillay-bots-projects.vercel.app',
  'https://report-comment-generator-git-main-desiganpillay-bots-projects.vercel.app',
  'https://report-comment-generator-git-staging-desiganpillay-bots-projects.vercel.app',
];

const PREVIEW_HOST_RE =
  /^report-comment-generator-[a-z0-9-]+-desiganpillay-bots-projects\.vercel\.app$/i;

let cachedLimiters = null;
let testLimiters = null;
let warnedMissingRedis = false;

export function setRateLimitersForTests(limiters) {
  testLimiters = limiters;
}

export function resetGuardStateForTests() {
  cachedLimiters = null;
  testLimiters = null;
  warnedMissingRedis = false;
}

export function jsonResponse(status, payload, corsHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function env(name) {
  try {
    return process.env[name] || '';
  } catch {
    return '';
  }
}

function hostnameFromEnvUrl(value) {
  if (!value) return '';
  try {
    const withScheme = value.includes('://') ? value : `https://${value}`;
    return new URL(withScheme).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function extraOriginsFromEnv() {
  return env('ALLOWED_ORIGINS')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function allowedExactOrigins() {
  const origins = new Set(DEFAULT_ORIGINS);
  for (const extra of extraOriginsFromEnv()) {
    try {
      origins.add(new URL(extra).origin);
    } catch {
      // Ignore malformed ALLOWED_ORIGINS entries.
    }
  }
  for (const host of [
    hostnameFromEnvUrl(env('VERCEL_URL')),
    hostnameFromEnvUrl(env('VERCEL_BRANCH_URL')),
    hostnameFromEnvUrl(env('VERCEL_PROJECT_PRODUCTION_URL')),
  ]) {
    if (host) origins.add(`https://${host}`);
  }
  return origins;
}

export function isAllowedOrigin(origin) {
  if (!origin || origin === 'null') return false;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1') {
    return url.protocol === 'http:' || url.protocol === 'https:';
  }

  if (url.protocol !== 'https:') return false;
  if (allowedExactOrigins().has(url.origin)) return true;
  if (PREVIEW_HOST_RE.test(host)) return true;
  return false;
}

export function requestOrigin(req) {
  const origin = req.headers.get('origin');
  if (origin) return origin;
  const referer = req.headers.get('referer');
  if (!referer) return '';
  try {
    return new URL(referer).origin;
  } catch {
    return '';
  }
}

export function corsHeadersFor(req) {
  const origin = requestOrigin(req);
  const allowed = isAllowedOrigin(origin);
  return {
    'Access-Control-Allow-Origin': allowed ? origin : DEFAULT_ORIGINS[0],
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

export function clientIp(req) {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.headers.get('x-real-ip') || 'unknown';
}

function redisCredentials() {
  const url = env('UPSTASH_REDIS_REST_URL') || env('KV_REST_API_URL');
  const token = env('UPSTASH_REDIS_REST_TOKEN') || env('KV_REST_API_TOKEN');
  if (!url || !token) return null;
  return { url, token };
}

function buildLimiters() {
  if (testLimiters) return testLimiters;
  if (cachedLimiters) return cachedLimiters;

  const creds = redisCredentials();
  if (!creds) {
    if (!warnedMissingRedis) {
      console.warn(
        'AI rate limiting skipped: set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL and KV_REST_API_TOKEN). Origin and size checks still apply.',
      );
      warnedMissingRedis = true;
    }
    return null;
  }

  const redis = new Redis({ url: creds.url, token: creds.token });
  cachedLimiters = {
    burst: new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(RATE_LIMITS.burst.requests, RATE_LIMITS.burst.window),
      prefix: 'mrc:ai:burst',
      timeout: 2000,
    }),
    sustained: new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(RATE_LIMITS.sustained.requests, RATE_LIMITS.sustained.window),
      prefix: 'mrc:ai:sustained',
      timeout: 2000,
    }),
    daily: new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(RATE_LIMITS.daily.requests, RATE_LIMITS.daily.window),
      prefix: 'mrc:ai:daily',
      timeout: 2000,
    }),
  };
  return cachedLimiters;
}

async function enforceRateLimit(req, corsHeaders) {
  const limiters = buildLimiters();
  if (!limiters) return null;

  const ip = clientIp(req);
  try {
    for (const [name, limiter] of Object.entries(limiters)) {
      const result = await limiter.limit(ip);
      if (result && result.success === false && result.reason !== 'timeout') {
        const retryAfter = result.reset
          ? Math.max(1, Math.ceil((result.reset - Date.now()) / 1000))
          : 60;
        return jsonResponse(
          429,
          {
            error: 'Too many requests. Please wait a moment and try again.',
            retryAfter,
            limit: name,
          },
          { ...corsHeaders, 'Retry-After': String(retryAfter) },
        );
      }
    }
  } catch (err) {
    console.warn('AI rate limiting failed open:', err);
  }
  return null;
}

function tooLong(value, max) {
  return typeof value === 'string' && value.length > max;
}

function stringField(body, key, max, { required = false } = {}) {
  const value = body[key];
  if (value == null || value === '') {
    return required ? `${key} is required` : null;
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    return `${key} must be a string`;
  }
  if (String(value).length > max) return `${key} is too long`;
  return null;
}

function stringArrayField(body, key, { maxItems, maxItemLen }) {
  const value = body[key];
  if (value == null) return null;
  if (!Array.isArray(value)) return `${key} must be an array`;
  if (value.length > maxItems) return `${key} has too many items`;
  for (const item of value) {
    if (typeof item !== 'string') return `${key} items must be strings`;
    if (item.length > maxItemLen) return `${key} item is too long`;
  }
  return null;
}

export function validateCommentBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'Request body must be a JSON object';
  }
  return (
    stringField(body, 'name', 80, { required: true }) ||
    stringField(body, 'pronouns', 16) ||
    stringField(body, 'grade', 16) ||
    stringField(body, 'curriculum', 40) ||
    stringField(body, 'term', 16) ||
    stringField(body, 'language', 16) ||
    stringField(body, 'tone', 16) ||
    stringField(body, 'overall', 40) ||
    stringField(body, 'potential', 40) ||
    stringField(body, 'peers', 40) ||
    stringField(body, 'behave', 40) ||
    stringField(body, 'acad', 80) ||
    stringField(body, 'badj', 80) ||
    stringField(body, 'sport', 40) ||
    stringArrayField(body, 'excelled', { maxItems: 20, maxItemLen: 80 }) ||
    stringArrayField(body, 'effort', { maxItems: 20, maxItemLen: 80 }) ||
    (body.wordTarget != null &&
    (typeof body.wordTarget !== 'number' || body.wordTarget < 20 || body.wordTarget > 400)
      ? 'wordTarget is out of range'
      : null)
  );
}

export function validateSubjectCommentBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'Request body must be a JSON object';
  }
  const base =
    stringField(body, 'name', 80, { required: true }) ||
    stringField(body, 'subject', 100, { required: true }) ||
    stringField(body, 'pronouns', 16) ||
    stringField(body, 'grade', 16) ||
    stringField(body, 'curriculum', 40) ||
    stringField(body, 'term', 16) ||
    stringField(body, 'language', 16) ||
    stringField(body, 'tone', 16) ||
    stringField(body, 'mark', 8) ||
    stringField(body, 'notes', 2000) ||
    (body.wordTarget != null &&
    (typeof body.wordTarget !== 'number' || body.wordTarget < 20 || body.wordTarget > 400)
      ? 'wordTarget is out of range'
      : null);
  if (base) return base;

  if (body.topics == null) return null;
  if (!Array.isArray(body.topics)) return 'topics must be an array';
  if (body.topics.length > 40) return 'topics has too many items';
  for (const topic of body.topics) {
    if (!topic || typeof topic !== 'object') return 'topics items must be objects';
    if (tooLong(topic.name, 160) || (topic.name != null && typeof topic.name !== 'string')) {
      return 'topic name is invalid';
    }
    if (topic.rating != null && (typeof topic.rating !== 'string' || topic.rating.length > 16)) {
      return 'topic rating is invalid';
    }
  }
  return null;
}

export async function readJsonBody(req, corsHeaders) {
  const declared = Number(req.headers.get('content-length') || '');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return {
      response: jsonResponse(413, { error: 'Request body is too large.' }, corsHeaders),
    };
  }

  let raw;
  try {
    raw = await req.text();
  } catch {
    return { response: jsonResponse(400, { error: 'Invalid JSON' }, corsHeaders) };
  }

  const bytes = new TextEncoder().encode(raw).length;
  if (bytes > MAX_BODY_BYTES) {
    return {
      response: jsonResponse(413, { error: 'Request body is too large.' }, corsHeaders),
    };
  }

  try {
    return { body: JSON.parse(raw) };
  } catch {
    return { response: jsonResponse(400, { error: 'Invalid JSON' }, corsHeaders) };
  }
}

/**
 * Run method, origin, rate-limit, size, and field checks.
 * Returns { response } to send immediately, or { body, corsHeaders } to continue.
 */
export async function guardAiRequest(req, validateBody) {
  const corsHeaders = corsHeadersFor(req);

  if (req.method === 'OPTIONS') {
    if (!isAllowedOrigin(requestOrigin(req))) {
      return { response: jsonResponse(403, { error: 'Origin not allowed.' }, corsHeaders) };
    }
    return { response: new Response(null, { status: 204, headers: corsHeaders }) };
  }

  if (req.method !== 'POST') {
    return { response: jsonResponse(405, { error: 'Method not allowed' }, corsHeaders) };
  }

  if (!isAllowedOrigin(requestOrigin(req))) {
    return { response: jsonResponse(403, { error: 'Origin not allowed.' }, corsHeaders) };
  }

  const limited = await enforceRateLimit(req, corsHeaders);
  if (limited) return { response: limited };

  const parsed = await readJsonBody(req, corsHeaders);
  if (parsed.response) return parsed;

  const invalid = validateBody(parsed.body);
  if (invalid) {
    return { response: jsonResponse(400, { error: invalid }, corsHeaders) };
  }

  return { body: parsed.body, corsHeaders };
}
