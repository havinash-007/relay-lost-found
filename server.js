/**
 * Relay HTTP server: serves the static app and the JSON case-desk API.
 * Anonymous visitors get a private file-backed demo workspace; Google-signed-in users share
 * a Firestore workspace. Runs standalone (`node server.js`) or as a Vercel function (`handler`).
 */
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  advance, canClaim, discover, findCandidates, readPhoto, seed, snapshot, startClaim, upgradeDemo, validate
} from './cases.js';
import { describe, geminiEnabled, semanticSearch, suggestChecks } from './gemini.js';
import {
  accountWorkspace, authFrameOrigin, AuthError, firebaseConfig, pushConfig, ServiceUnavailable, sendMatchPushes,
  updatePushSubscription
} from './firebase-server.js';
import { createRateLimiter } from './rate-limit.js';

// A failed background promise (for example a push delivery) must not take every other visitor down with it.
process.on('unhandledRejection', error => {
  console.warn('Relay request failed outside a handler.', error?.code || error?.message || 'unknown');
});
process.on('uncaughtException', error => {
  console.warn('Relay server error.', error?.code || error?.message || 'unknown');
});

const port = Number(process.env.PORT || 4173);
const hosted = Boolean(process.env.K_SERVICE || process.env.RENDER || process.env.VERCEL);
const folder = process.env.RELAY_DATA || 'data';
mkdirSync(folder, { recursive: true });

/** Slightly above the 1.5 MB photo limit to leave room for base64 and the other JSON fields. */
const MAX_BODY_BYTES = 2_010_000;
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const HSTS_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const NOTES_MAX_LENGTH = 600;
const RATE_WINDOW_MS = 60_000;
/** API calls allowed per client per minute; the AI routes also cost money, so they share a smaller budget. */
const RATE_LIMIT = Number(process.env.RELAY_RATE_LIMIT || 60);
const AI_RATE_LIMIT = Math.max(1, Math.floor(RATE_LIMIT / 2));
const SESSION_COOKIE = /(?:^|;\s*)relay=([a-f0-9-]{36})(?:;|$)/;
const engine = geminiEnabled ? 'Gemini enabled' : 'Local matching';

const staticFiles = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/firebase-client.js': ['firebase-client.js', 'text/javascript'],
  '/firebase-messaging-sw.js': ['firebase-messaging-sw.js', 'text/javascript'],
  '/motion-components.js': ['motion-components.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/relay-logo.png': ['relay-logo.png', 'image/png'],
  '/relay-headphones.jpg': ['relay-headphones.jpg', 'image/jpeg']
};

/**
 * Static files are read, fingerprinted and (for text) gzipped once at startup, so serving them
 * costs no disk reads and browsers can revalidate with a cheap 304.
 */
const staticAssets = new Map(Object.entries(staticFiles).map(([route, [name, mime]]) => {
  const body = readFileSync(new URL('./' + name, import.meta.url));
  const text = mime.startsWith('text/');
  return [route, {
    body,
    gzip: text ? gzipSync(body) : null,
    type: text ? mime + '; charset=utf-8' : mime,
    etag: '"' + createHash('sha256').update(body).digest('base64url').slice(0, 27) + '"'
  }];
}));

const generalLimiter = createRateLimiter({ limit: RATE_LIMIT, windowMs: RATE_WINDOW_MS });
const aiLimiter = createRateLimiter({ limit: AI_RATE_LIMIT, windowMs: RATE_WINDOW_MS });
const AI_ROUTES = new Set(['/api/photo', '/api/checks', '/api/search', '/api/claim']);

/** Error with an explicit HTTP status and a message that is safe to show the user. */
class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function contentSecurityPolicy() {
  let policy = "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; " +
    "base-uri 'none'; form-action 'self'";
  if (!firebaseConfig) return policy;
  const push = pushConfig ? ' https://firebaseinstallations.googleapis.com https://fcmregistrations.googleapis.com' : '';
  policy += "; script-src 'self' https://www.gstatic.com https://apis.google.com; " +
    'frame-src ' + authFrameOrigin + ' https://accounts.google.com; ' +
    "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com " + authFrameOrigin + push;
  return policy;
}

const securityHeaders = {
  'Content-Security-Policy': contentSecurityPolicy(),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=(), payment=(), usb=()',
  // Google sign-in uses a popup that must be able to report back to this window.
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'Cross-Origin-Resource-Policy': 'same-origin',
  ...(hosted ? { 'Strict-Transport-Security': `max-age=${HSTS_MAX_AGE_SECONDS}; includeSubDomains` } : {})
};

/** Behind Cloud Run, Render or Vercel the client address arrives in X-Forwarded-For. */
function clientAddress(req) {
  const forwarded = hosted ? req.headers['x-forwarded-for']?.split(',')[0].trim() : '';
  return forwarded || req.socket.remoteAddress || 'unknown';
}

function enforceRateLimit(req, route) {
  const client = clientAddress(req);
  for (const limiter of AI_ROUTES.has(route) ? [generalLimiter, aiLimiter] : [generalLimiter]) {
    const { allowed, retryAfterSeconds } = limiter(client);
    if (!allowed) {
      throw new HttpError(429, 'Too many requests. Wait a moment and try again.',
        { 'Retry-After': String(retryAfterSeconds) });
    }
  }
}

async function jsonBody(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('Expected JSON.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('Photo exceeds the upload limit.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Invalid request data.');
  }
}

function send(res, code, payload, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(payload));
}

/** Writes atomically so a crash mid-write never leaves a truncated workspace file. */
async function save(path, state) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
  await rename(temporary, path);
}

const workspaceLocks = new Map();

/**
 * Runs `task` after every earlier task for the same key has settled, so concurrent requests from one
 * visitor cannot interleave their read-modify-write of the workspace file (and, say, lose an attempt).
 */
async function serialized(key, task) {
  if (!key) return task();
  const previous = workspaceLocks.get(key) || Promise.resolve();
  const current = previous.then(task, task);
  const tail = current.catch(() => {});
  workspaceLocks.set(key, tail);
  try {
    return await current;
  } finally {
    if (workspaceLocks.get(key) === tail) workspaceLocks.delete(key);
  }
}

/** Loads the anonymous visitor's file workspace, creating a seeded one (and its cookie) if needed. */
async function localWorkspace(res, session) {
  if (session) {
    const path = join(folder, session + '.json');
    try {
      const state = JSON.parse(await readFile(path, 'utf8'));
      await upgradeDemo(state);
      return { path, state };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const id = randomUUID();
  const path = join(folder, id + '.json');
  const state = await seed();
  await save(path, state);
  const secure = hosted ? '; Secure' : '';
  res.setHeader('Set-Cookie', `relay=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure}`);
  return { path, state };
}

/**
 * Runs `change` against the caller's workspace and persists it when the result sets `write`.
 * Signed-in accounts use a Firestore transaction; anonymous visitors use their local file.
 */
async function withWorkspace({ req, res, account }, change) {
  if (account) {
    const { db, document } = account;
    return db.runTransaction(async transaction => {
      const existing = await transaction.get(document);
      const state = existing.exists ? JSON.parse(existing.data().state) : { reports: [], matches: [] };
      const result = await change(state);
      if (result.write) transaction.set(document, { state: JSON.stringify(state) });
      return result;
    });
  }
  const session = SESSION_COOKIE.exec(req.headers.cookie || '')?.[1];
  return serialized(session, async () => {
    const { path, state } = await localWorkspace(res, session);
    const result = await change(state);
    if (result.write) await save(path, state);
    return result;
  });
}

const deskView = (state, account) => snapshot(state, engine, account?.id);

/** Throws the same validation error a search would if the description has no usable keywords. */
const assertSearchable = description => findCandidates({ reports: [] }, description);

async function getDesk(context) {
  const result = await withWorkspace(context, state => ({ data: deskView(state, context.account) }));
  send(context.res, 200, result.data);
}

async function postPush({ res, input, account }) {
  if (!account) throw new AuthError('Sign in with Google to enable match notifications.');
  await updatePushSubscription(account, input?.token, input?.action);
  send(res, 200, { ok: true });
}

/** Searches reports filed by other accounts, so finders never see their own items. */
async function searchOthers(context) {
  const { account, input } = context;
  const searchState = await withWorkspace(context, state => ({
    data: { reports: state.reports.filter(report => !account || report.owner !== account.id) }
  }));
  return semanticSearch(searchState.data, input?.description);
}

async function postSearch(context) {
  const candidates = await searchOthers(context);
  send(context.res, 200, { candidates: candidates.map(({ id, title, score }) => ({ id, title, score })) });
}

function isClaimable(state, candidate, account) {
  const open = state.reports.some(report => report.id === candidate.id && !report.recovered);
  const verifiedByOther = state.matches.some(match => match.found === candidate.id && match.status === 'verified' &&
    !canClaim(state, match, account?.id));
  return open && !verifiedByOther;
}

async function postClaim(context) {
  const { account, input } = context;
  const candidates = await searchOthers(context);
  const result = await withWorkspace(context, state => {
    const candidate = candidates.find(item => item.id === input?.id && isClaimable(state, item, account));
    if (!candidate) throw new HttpError(404, 'This result is no longer available.');
    const match = startClaim(state, candidate, input.description.trim(), account?.id);
    const view = deskView(state, account);
    return { write: true, data: view.matches.find(item => item.id === match.id) };
  });
  send(context.res, 200, result.data);
}

async function postChecks({ res, input }) {
  const photo = readPhoto(input?.photo);
  const notes = typeof input?.description === 'string' ? input.description.slice(0, NOTES_MAX_LENGTH) : '';
  send(res, 200, { checks: await suggestChecks(photo, notes) });
}

async function postPhoto({ res, input }) {
  const photo = readPhoto(input?.photo);
  if (!photo) throw new Error('Choose a photo first.');
  const details = await describe(photo);
  if (!details) {
    throw new HttpError(503, geminiEnabled
      ? 'Photo analysis is unavailable. You can enter the details below.'
      : 'Add a GEMINI_API_KEY to enable photo autofill. You can enter the details below.');
  }
  send(res, 200, details);
}

const isDuplicateWatch = (state, report) => state.reports.some(item => item.watch && !item.recovered &&
  item.owner === report.owner && item.description.toLowerCase() === report.description.toLowerCase());

async function postReport(context) {
  const { account, input } = context;
  const report = await validate(input);
  if (account) report.owner = account.id;
  if (report.type === 'lost' && input.watch === true) {
    assertSearchable(report.description);
    report.watch = true;
  }
  const photo = readPhoto(input?.photo);
  const details = await describe(photo);
  report.attributes = details?.title ? details.title + ' ' + details.description : '';
  report.photoHash = photo?.hash;
  let photoStatus = '';
  if (report.attributes) photoStatus = 'Photo analyzed.';
  else if (photo) photoStatus = 'Saved a fingerprint for identical-photo matching.';

  const result = await withWorkspace(context, state => {
    if (report.watch && isDuplicateWatch(state, report)) {
      return { code: 200, data: { ...deskView(state, account), photoStatus }, owners: [] };
    }
    const previousCount = state.matches.length;
    discover(state, report);
    state.reports.unshift(report);
    const newLostIds = new Set(state.matches.slice(previousCount).map(match => match.lost));
    const owners = [...new Set(state.reports
      .filter(item => item.owner && newLostIds.has(item.id))
      .map(item => item.owner))];
    return { write: true, code: 201, data: { ...deskView(state, account), photoStatus }, owners };
  });
  try {
    await sendMatchPushes(account, result.owners);
  } catch (error) {
    console.warn('Relay match push delivery failed.', error.code || 'unknown');
  }
  send(context.res, result.code, result.data);
}

async function postMatch(context) {
  const { account, input } = context;
  const result = await withWorkspace(context, async state => {
    const match = state.matches.find(candidate => candidate.id === input?.id);
    if (!match || !canClaim(state, match, account?.id)) throw new HttpError(404, 'Case not found.');
    const accepted = await advance(state, match, input.action, input.answers);
    let error;
    if (!accepted) {
      error = match.status === 'locked'
        ? 'Three attempts used. Verification is locked.'
        : 'Pickup stays locked until every answer matches.';
    }
    return { write: true, code: accepted ? 200 : 422, data: { ...deskView(state, account), error } };
  });
  send(context.res, result.code, result.data);
}

const getRoutes = {
  '/api/firebase': ({ res }) => send(res, 200, { config: firebaseConfig, push: pushConfig }),
  '/api/desk': getDesk
};

const postRoutes = {
  '/api/report': postReport,
  '/api/match': postMatch,
  '/api/photo': postPhoto,
  '/api/checks': postChecks,
  '/api/search': postSearch,
  '/api/claim': postClaim,
  '/api/push': postPush
};

function serveStatic(req, res, route) {
  const asset = staticAssets.get(route);
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('ETag', asset.etag);
  if (req.headers['if-none-match'] === asset.etag) {
    res.writeHead(304);
    res.end();
    return;
  }
  const gzip = asset.gzip && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, {
    'Content-Type': asset.type,
    ...(asset.gzip ? { Vary: 'Accept-Encoding' } : {}),
    ...(gzip ? { 'Content-Encoding': 'gzip' } : {})
  });
  res.end(gzip ? asset.gzip : asset.body);
}

async function routeApi(req, res, route) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET' && Object.hasOwn(getRoutes, route)) {
    const needsAccount = route === '/api/desk';
    const account = needsAccount ? await accountWorkspace(req.headers.authorization) : null;
    return getRoutes[route]({ req, res, account });
  }
  if (req.method !== 'POST' || !Object.hasOwn(postRoutes, route)) {
    throw new HttpError(404, 'Page not found.');
  }
  const expectedOrigin = (hosted ? 'https://' : 'http://') + req.headers.host;
  if (req.headers.origin && req.headers.origin !== expectedOrigin) {
    throw new HttpError(403, 'This request must come from the case desk.');
  }
  enforceRateLimit(req, route);
  const input = await jsonBody(req);
  const account = await accountWorkspace(req.headers.authorization);
  return postRoutes[route]({ req, res, input, account });
}

function sendError(res, error) {
  if (error instanceof HttpError) return send(res, error.status, { error: error.message }, error.headers);
  if (error instanceof AuthError) return send(res, 401, { error: error.message });
  if (error instanceof ServiceUnavailable) return send(res, 503, { error: error.message });
  // Validation errors are plain Errors with user-facing messages; system errors carry a code.
  const serverFault = Boolean(error.code);
  if (serverFault) console.warn('Relay request failed.', error.code);
  return send(res, serverFault ? 500 : 400, { error: serverFault ? 'Could not save this request.' : error.message });
}

/** Request handler shared by the standalone server and the Vercel function. */
export async function handler(req, res) {
  for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value);
  const route = req.url.split('?')[0];
  if ((req.method === 'GET' || req.method === 'HEAD') && staticAssets.has(route)) {
    serveStatic(req, res, route);
    return;
  }
  try {
    await routeApi(req, res, route);
  } catch (error) {
    sendError(res, error);
  }
}

const isMainModule = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule && !process.env.VERCEL) {
  createServer(handler).listen(port, hosted ? '0.0.0.0' : '127.0.0.1', () => console.log('Relay listening on port ' + port));
}
