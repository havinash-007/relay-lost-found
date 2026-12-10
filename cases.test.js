import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, canClaim, cleanChecks, discover, findCandidates, rank, readPhoto, seed, snapshot, startClaim, validate } from './cases.js';

test('matching considers category, time, location, text and photo evidence', async () => {
  const { reports: [lost, found] } = await seed();
  const match = rank(lost, found);
  assert.ok(match.score > 80);
  assert.ok(match.evidence.includes('Nearby reported locations'));
  assert.equal(rank(lost, { ...found, category: 'Keys' }), null);
  assert.equal(rank(lost, { ...found, when: '2000-01-01T00:00:00Z' }), null);
  assert.equal(rank(lost, { ...found, title: 'Charger', description: 'White cable' }), null);
  const image = rank({ ...lost, photoHash: 'same' }, { ...found, photoHash: 'same' });
  assert.ok(image.evidence.includes('Identical photo'));
});

test('incoming reports trigger discovery and verification gates pickup', async () => {
  const state = await seed();
  const [lost, found] = state.reports;
  const incoming = { ...lost, id: 'new-lost' };
  discover(state, incoming);
  state.reports.push(incoming);
  assert.equal(state.matches.length, 2);
  const [match, competing] = state.matches;
  assert.equal(snapshot(state).matches[0].pickup, undefined);
  assert.ok(!JSON.stringify(snapshot(state)).includes(found.checks[0].digest));
  await assert.rejects(() => advance(state, match, 'recover'));
  assert.equal(await advance(state, match, 'verify', ['blue moon', 'wrong', 'AK']), false);
  assert.equal(snapshot(state).matches[0].ownershipScore, 67);
  assert.equal(snapshot(state).matches[0].pickup, undefined);
  assert.equal(await advance(state, match, 'verify', [' BLUE moon! ', 'orange', 'AK']), true);
  assert.equal(competing.status, 'closed');
  assert.equal(snapshot(state).matches[0].pickup, found.pickup);
  assert.equal(await advance(state, match, 'recover'), true);
  assert.equal(lost.recovered, true);
});

test('found reports accept four distinct private checks', async () => {
  const [lost] = (await seed()).reports;
  const checks = [
    { question: 'What is inside the case?', answer: 'ticket' },
    { question: 'What color is the zipper?', answer: 'orange' },
    { question: 'What is written on the lid?', answer: 'AK' },
    { question: 'What shape is the sticker?', answer: 'moon' }
  ];
  const input = { ...lost, type: 'found', pickup: 'Library', checks };
  assert.equal((await validate(input)).checks.length, 4);
  await assert.rejects(() => validate({ ...input, checks: checks.slice(0, 2) }));
  await assert.rejects(() => validate({ ...input, checks: [checks[0], checks[0], checks[1]] }));
});

test('search returns related found reports only and reuses their ownership check', async () => {
  const state = await seed();
  assert.deepEqual(findCandidates(state, 'green umbrella'), []);
  const candidates = findCandidates(state, 'black Sony headphones');
  assert.deepEqual(candidates.map(item => item.title), ['Black Sony headphones']);
  const [bag] = findCandidates(state, 'cream canvas tote with green handles');
  assert.equal(bag.title, 'Canvas tote bag');
  const match = startClaim(state, bag, 'cream canvas tote with green handles');
  assert.equal(startClaim(state, bag, 'canvas tote').id, match.id);
  assert.equal(await advance(state, match, 'verify', ['mira', 'star', 'purple']), true);
  assert.equal(await advance(state, match, 'recover'), true);
  assert.deepEqual(findCandidates(state, 'canvas tote bag'), []);
});

test('invalid reports and uploads are rejected, repeated guesses are locked', async () => {
  const state = await seed();
  const [match] = state.matches;
  await assert.rejects(() => validate({ type: 'lost', category: 'Keys', when: 'nope' }));
  assert.throws(() => readPhoto('data:image/png;base64,PGh0bWw+'));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(await advance(state, match, 'verify', ['wrong', 'wrong', 'wrong']), false);
  }
  assert.equal(match.status, 'locked');
  await assert.rejects(() => advance(state, match, 'verify', ['blue moon', 'orange', 'AK']));
});

test('photo-model ownership suggestions are cleaned, bounded and deduplicated', async () => {
  const cleaned = cleanChecks([
    { question: '  What color is the zipper   pull? ', answer: ' orange ' },
    { question: 'What color is the zipper pull?', answer: 'orange' },
    { question: 'Short?', answer: 'x' },
    { question: 'What initials are written inside the lid?', answer: 'AK' },
    { question: 'What material is the outer case?', answer: 'hard plastic' },
    { question: 'What sticker is on the case?', answer: 'moon' }
  ]);
  assert.deepEqual(cleaned, [
    { question: 'What color is the zipper pull?', answer: 'orange' },
    { question: 'What initials are written inside the lid?', answer: 'AK' },
    { question: 'What material is the outer case?', answer: 'hard plastic' }
  ]);
  assert.deepEqual(cleanChecks(null), []);
  assert.deepEqual(cleanChecks('nope'), []);
  await assert.rejects(() => validate({ type: 'found', category: 'Keys', when: new Date().toISOString(),
    title: 'Keys', location: 'Gate', description: 'Two keys',
    pickup: 'Desk', checks: [{ question: 'ok question here?', answer: 'a' }] }));
});

test('a saved lost report matches a later found report across accounts', async () => {
  const [lost, found] = (await seed()).reports;
  const watched = { ...lost, category: 'Other', owner: 'claimant', watch: true };
  const posted = { ...found, owner: 'finder' };
  const state = { reports: [], matches: [] };
  discover(state, watched);
  state.reports.push(watched);
  assert.deepEqual(snapshot(state, 'Local', watched.owner).matches, []);

  discover(state, { ...posted, owner: watched.owner });
  assert.equal(state.matches.length, 0);
  discover(state, posted);
  state.reports.push(posted);
  assert.equal(state.matches.length, 1);

  const [match] = state.matches;
  assert.equal(match.lost, watched.id);
  assert.equal(match.found, posted.id);
  assert.equal(canClaim(state, match, watched.owner), true);
  for (const owner of [posted.owner, 'bystander']) {
    assert.equal(canClaim(state, match, owner), false);
    assert.deepEqual(snapshot(state, 'Local', owner).matches, []);
  }
  assert.deepEqual(snapshot(state, 'Local', 'bystander').reports, []);
  assert.deepEqual(snapshot(state, 'Local', posted.owner).reports.map(report => report.id), [posted.id]);

  const claimantDesk = snapshot(state, 'Local', watched.owner);
  assert.equal(claimantDesk.matches[0].questions.length, 3);
  assert.equal(claimantDesk.matches[0].pickup, undefined);
  const serialized = JSON.stringify(claimantDesk);
  for (const check of posted.checks) {
    assert.ok(!serialized.includes(check.digest));
    assert.ok(!serialized.includes(check.salt));
  }
  for (const answer of ['blue moon', 'orange', 'AK']) assert.ok(!serialized.includes(JSON.stringify(answer)));

  assert.equal(await advance(state, match, 'verify', ['blue moon', 'orange', 'AK']), true);
  assert.equal(snapshot(state, 'Local', watched.owner).matches[0].pickup, posted.pickup);
  assert.deepEqual(snapshot(state, 'Local', posted.owner).matches, []);
});

test('separate claimants never share verification attempts', async () => {
  const [, seedFound] = (await seed()).reports;
  const found = { ...seedFound, owner: 'finder' };
  const state = { reports: [found], matches: [] };
  const [candidate] = findCandidates(state, found.title);
  const first = startClaim(state, candidate, found.title, 'first-claimant');
  const second = startClaim(state, candidate, found.title, 'second-claimant');

  assert.notEqual(first.id, second.id);
  assert.equal(startClaim(state, candidate, found.title, 'first-claimant').id, first.id);
  assert.equal(await advance(state, first, 'verify', ['wrong', 'wrong', 'wrong']), false);
  assert.equal(snapshot(state, 'Local', 'first-claimant').matches[0].remaining, 2);
  assert.equal(snapshot(state, 'Local', 'second-claimant').matches[0].remaining, 3);
});

