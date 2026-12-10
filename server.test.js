import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Run against an isolated data folder in local-matching mode, without Gemini or Firebase.
const dataFolder = mkdtempSync(join(tmpdir(), 'relay-test-'));
process.env.RELAY_DATA = dataFolder;
process.env.RELAY_RATE_LIMIT = '40';
for (const name of ['GEMINI_API_KEY', 'FIREBASE_PROJECT_ID', 'FIREBASE_API_KEY', 'FIREBASE_APP_ID']) delete process.env[name];
const { handler } = await import('./server.js');

let server;
let origin;
let cookie = '';

before(async () => {
  server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});

after(() => {
  server.close();
  rmSync(dataFolder, { recursive: true, force: true });
});

async function call(route, payload) {
  const headers = { cookie };
  const options = { headers };
  if (payload) {
    Object.assign(headers, { 'content-type': 'application/json', origin });
    Object.assign(options, { method: 'POST', body: JSON.stringify(payload) });
  }
  const response = await fetch(origin + route, options);
  cookie = response.headers.get('set-cookie')?.split(';')[0] || cookie;
  return { status: response.status, body: await response.json() };
}

test('serves the app with security headers', async () => {
  const response = await fetch(origin + '/');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(response.headers.get('content-security-policy'), /object-src 'none'/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.match(response.headers.get('permissions-policy'), /camera=\(self\)/);
  assert.equal(response.headers.get('strict-transport-security'), null, 'HSTS is only sent when hosted on HTTPS');
});

test('static files are compressed and revalidated with ETags', async () => {
  const first = await fetch(origin + '/app.js', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-encoding'), 'gzip');
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  assert.match(await first.text(), /mountAnimatedGrid/);

  const etag = first.headers.get('etag');
  const cached = await fetch(origin + '/app.js', { headers: { 'if-none-match': etag } });
  assert.equal(cached.status, 304);

  const image = await fetch(origin + '/relay-logo.png', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(image.headers.get('content-encoding'), null, 'images are already compressed');
  assert.equal(image.headers.get('content-type'), 'image/png');

  const head = await fetch(origin + '/', { method: 'HEAD' });
  assert.equal(head.status, 200);
});

test('API responses are never cached', async () => {
  const response = await fetch(origin + '/api/firebase');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { config: null, push: null });
});

test('a new visitor gets a seeded private desk', async () => {
  const { status, body } = await call('/api/desk');
  assert.equal(status, 200);
  assert.equal(body.engine, 'Local matching');
  assert.ok(cookie.startsWith('relay='));
  assert.ok(body.matches.length >= 1);
  assert.ok(!JSON.stringify(body).includes('digest'));
});

test('search, claim and verify a found item end to end', async () => {
  const description = 'cream canvas tote with green handles';
  const search = await call('/api/search', { description });
  assert.equal(search.status, 200);
  const [candidate] = search.body.candidates;
  assert.equal(candidate.title, 'Canvas tote bag');

  const claim = await call('/api/claim', { id: candidate.id, description });
  assert.equal(claim.status, 200);
  assert.equal(claim.body.questions.length, 3);
  assert.equal(claim.body.pickup, undefined);

  const wrong = await call('/api/match', { id: claim.body.id, action: 'verify', answers: ['mira', 'star', 'red'] });
  assert.equal(wrong.status, 422);
  assert.match(wrong.body.error, /every answer/);

  const right = await call('/api/match', { id: claim.body.id, action: 'verify', answers: ['Mira', 'star', 'purple'] });
  assert.equal(right.status, 200);
  assert.equal(right.body.matches.find(match => match.id === claim.body.id).pickup, 'Student Center reception.');
});

test('rejects bad requests with clear status codes', async () => {
  assert.equal((await call('/api/unknown', {})).status, 404);
  assert.equal((await call('/api/match', { id: 'missing', action: 'verify' })).status, 404);
  assert.equal((await call('/api/search', { description: 'hi' })).status, 400);
  assert.equal((await call('/api/photo', {})).status, 400);
  assert.equal((await call('/api/claim', { id: 'missing', description: 'black sony headphones' })).status, 404);

  const crossSite = await fetch(origin + '/api/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ description: 'black sony headphones' })
  });
  assert.equal(crossSite.status, 403);
});

test('a lost report can be saved to watch for future matches', async () => {
  const report = {
    type: 'lost', category: 'Other', title: 'Green umbrella', location: 'Gym',
    description: 'Green umbrella with a wooden handle', when: new Date().toISOString(), watch: true
  };
  const saved = await call('/api/report', report);
  assert.equal(saved.status, 201);
  assert.ok(saved.body.reports.some(item => item.title === 'Green umbrella'));
  const duplicate = await call('/api/report', report);
  assert.equal(duplicate.status, 200);
});

test('concurrent guesses on one claim are all counted', async () => {
  const description = 'black sony wireless headphones';
  const [candidate] = (await call('/api/search', { description })).body.candidates;
  const claim = await call('/api/claim', { id: candidate.id, description });
  const guess = { id: claim.body.id, action: 'verify', answers: ['wrong', 'wrong', 'wrong'] };
  const responses = await Promise.all([call('/api/match', guess), call('/api/match', guess), call('/api/match', guess)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [422, 422, 422]);

  const desk = await call('/api/desk');
  const match = desk.body.matches.find(item => item.id === claim.body.id);
  assert.equal(match.status, 'locked');
  assert.equal(match.remaining, 0);
});

// Keep this test last: it spends the shared rate-limit budget.
test('AI endpoints are rate limited per client', async () => {
  let response;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    response = await fetch(origin + '/api/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ description: 'black sony headphones' })
    });
    if (response.status === 429) break;
  }
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get('retry-after')) >= 1);
  assert.match((await response.json()).error, /Too many requests/);
});
