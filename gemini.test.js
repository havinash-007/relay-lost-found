import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

// gemini.js reads its configuration at import time, so enable it before importing.
process.env.GEMINI_API_KEY = 'test-key';
process.env.GEMINI_MODEL = 'gemini-2.5-flash';
const { describe, geminiEnabled, semanticSearch, suggestChecks } = await import('./gemini.js');

let photoCounter = 0;
const photo = () => ({ mimeType: 'image/png', data: 'AAAA', hash: 'hash-' + (photoCounter += 1) });

/** Replaces fetch with a stub that answers each call with the next JSON payload (or HTTP status). */
function stubGemini(...answers) {
  const replies = [...answers];
  return mock.method(globalThis, 'fetch', async () => {
    const answer = replies.shift();
    if (typeof answer === 'number') return new Response('{}', { status: answer });
    return Response.json({ candidates: [{ content: { parts: [
      { thought: true, text: 'ignored reasoning' },
      { text: JSON.stringify(answer) }
    ] } }] });
  });
}

afterEach(() => mock.restoreAll());

const found = (id, title, description) => ({ id, type: 'found', title, description, category: 'Bags' });
const state = {
  reports: [
    found('tote', 'Canvas tote bag', 'Cream canvas tote with green handles'),
    found('pack', 'Blue backpack', 'Navy backpack with a laptop sleeve'),
    { ...found('gone', 'Red umbrella', 'Red umbrella'), recovered: true }
  ]
};

test('is enabled when an API key is configured', () => {
  assert.equal(geminiEnabled, true);
});

test('describe trims the model answer, maps unknown categories and caches by photo hash', async () => {
  const fetch = stubGemini({ title: '  Blue bottle ', category: 'Drinkware', description: ' Steel bottle. ' });
  const image = photo();
  const details = await describe(image);
  assert.deepEqual(details, { title: 'Blue bottle', category: 'Other', description: 'Steel bottle.' });
  assert.deepEqual(await describe(image), details);
  assert.equal(fetch.mock.callCount(), 1);

  const [url, request] = fetch.mock.calls[0].arguments;
  assert.match(url, /gemini-2\.5-flash:generateContent$/);
  assert.equal(request.headers['x-goog-api-key'], 'test-key');
  assert.deepEqual(JSON.parse(request.body).generationConfig.thinkingConfig, { thinkingBudget: 0 });
});

test('describe reports no item, and returns null for bad answers or HTTP errors', async () => {
  stubGemini({ detected: false }, { title: '', description: 'x' }, 500);
  assert.deepEqual(await describe(photo()), { detected: false });
  assert.equal(await describe(photo()), null);
  assert.equal(await describe(photo()), null);
  assert.equal(await describe(null), null);
});

test('semantic search keeps confident matches on open reports only, best first', async () => {
  const fetch = stubGemini({ matches: [
    { id: 'pack', score: 70 },
    { id: 'tote', score: 96.4 },
    { id: 'gone', score: 90 },
    { id: 'invented', score: 99 },
    { id: 'tote-low', score: 20 },
    { id: 'pack', score: 'high' }
  ] });
  const matches = await semanticSearch(state, 'cream tote bag with handles');
  assert.deepEqual(matches.map(({ id, score }) => [id, score]), [['tote', 96], ['pack', 70]]);

  const prompt = JSON.parse(fetch.mock.calls[0].arguments[1].body).contents[0].parts[0].text;
  assert.ok(!prompt.includes('Red umbrella'), 'recovered items are never sent to the model');
});

test('semantic search falls back to keyword matching when the model fails', async () => {
  stubGemini({ unexpected: true });
  const matches = await semanticSearch(state, 'cream canvas tote with green handles bag');
  assert.deepEqual(matches.map(match => match.id), ['tote']);
  await assert.rejects(() => semanticSearch(state, 'hi'), /5 to 600 characters/);
  assert.deepEqual(await semanticSearch({ reports: [] }, 'anything at all'), []);
});

test('suggested ownership checks are cleaned and limited to three', async () => {
  stubGemini(
    { title: 'Tote', category: 'Bags', description: 'Cream tote.' },
    { checks: [
      { question: 'What is written on the label?', answer: 'mira' },
      { question: 'What is written on the label?', answer: 'mira' },
      { question: 'Short', answer: 'no' },
      { question: 'What color is the stitching?', answer: 'purple' },
      { question: 'What shape is embroidered inside?', answer: 'star' },
      { question: 'What is clipped to the strap?', answer: 'keyring' }
    ] }
  );
  const checks = await suggestChecks(photo(), 'Found at the library');
  assert.deepEqual(checks.map(check => check.answer), ['mira', 'purple', 'star']);
});

test('suggested checks are empty without a photo or when the model fails', async () => {
  assert.deepEqual(await suggestChecks(null, 'notes'), []);
  stubGemini({ title: 'Tote', category: 'Bags', description: 'Cream tote.' }, 503);
  assert.deepEqual(await suggestChecks(photo(), 'notes'), []);
});
