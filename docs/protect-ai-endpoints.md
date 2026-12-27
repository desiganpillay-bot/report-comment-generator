# Protecting the public AI endpoints

This note is for the site owner. It describes the protection added to
`/api/generate-comment` and `/api/generate-subject-comment`.

`CLAUDE.md` and `STATUS.md` were requested as project guides. Neither file is
in this repository, so the implementation follows the hardening brief and the
existing code.

## What is enforced

Every AI request now goes through a shared guard:

1. **Same-origin check.** `Origin`, or `Referer` if `Origin` is absent, must
   match an allowed site. Failures return `403` JSON.
2. **Per-IP rate limit.** Upstash Redis counters, shared across Edge isolates.
3. **Body and field caps.** Oversized bodies return `413` JSON. Over-long
   fields return `400` JSON.

The comment-generation prompts are unchanged. The existing no-login try-out
flow is unchanged: the tools still do not enforce a 10-comment counter in
code, and the new limits are far above normal classroom use.

## Allowed origins

Built-in:

- `https://magic.myreportcomments.com`
- `https://myreportcomments.com`
- `https://www.myreportcomments.com`
- `https://report-comment-generator.vercel.app`
- this project's Vercel preview hosts (`report-comment-generator-*-desiganpillay-bots-projects.vercel.app`)
- `http://localhost` and `http://127.0.0.1` on any port

Add more with the `ALLOWED_ORIGINS` environment variable (comma-separated
origins). `VERCEL_URL`, `VERCEL_BRANCH_URL`, and
`VERCEL_PROJECT_PRODUCTION_URL` are also accepted automatically.

## Rate limits

Per IP, shared by both AI routes:

| Window | Limit | Why |
| --- | --- | --- |
| 10 seconds | 40 | Subject reports can fire a few requests at once. 40 leaves room for retries and a school NAT. |
| 10 minutes | 400 | A bulk class of ~40 comments, regenerates, and several teachers on one school IP. |
| 1 day | 2000 | Caps slow credit-burning without blocking a report-season day. |

These numbers are deliberately generous. They are meant to stop automated
abuse, not to enforce the advertised 10 free comments.

## Environment variables (names only)

Required for generation (already set in Vercel):

- `ANTHROPIC_API_KEY`

Required for rate limiting:

- `UPSTASH_REDIS_REST_URL`
- `UPSTASH_REDIS_REST_TOKEN`

Also accepted, if the Marketplace injects the older KV names:

- `KV_REST_API_URL`
- `KV_REST_API_TOKEN`

Optional:

- `ALLOWED_ORIGINS`

## Owner setup

1. In Vercel, open the `report-comment-generator` project.
2. Install **Upstash Redis** from the Vercel Marketplace and connect it to
   this project for Production and Preview.
3. Confirm the REST URL and token variable **names** above are present. Do
   not paste secret values into git, tickets, or chat.
4. Redeploy so the functions pick up the new variables.
5. Optional: add a Vercel WAF rate-limit rule on `/api` as a second layer.
   Hobby allows one rate-limit rule. Stage it in log mode first. This PR
   does not publish Firewall changes.

## Behaviour when Redis is not configured

If the Redis variables are missing, the function logs a warning, skips rate
limiting, and still applies the origin and size checks. Local development
and preview deploys therefore keep working. Redis timeouts and errors also
fail open so a Redis outage does not block teachers.

Until Redis is connected, a determined caller who spoofs `Origin` can still
reach Anthropic. Connect Redis before promoting the site publicly.

## Bot checks

Vercel BotID Basic is free and can fit later, but it needs a client script
on both HTML tools and a matching `checkBotId()` call. A mismatch flags
real visitors as bots. Cloudflare Turnstile needs a Cloudflare site. Both
are follow-ups, not part of this change.

## Options considered

- **Existing coverage:** none. The project had no Firewall rules, no Redis,
  and no BotID.
- **Vercel WAF / `@vercel/firewall` `checkRateLimit`:** available on Hobby,
  but Hobby allows only one rate-limit rule, counters are per region, the
  rule lives in the dashboard rather than this PR, and publishing would
  change production Firewall config.
- **In-memory counters:** rejected. Edge isolates do not share memory.
- **Upstash `@upstash/ratelimit`:** chosen. HTTP Redis works on Edge, the
  free tier is enough for this site, and the library is the maintained
  serverless limiter.
