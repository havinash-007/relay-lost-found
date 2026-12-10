import { createHash, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';

export const categories = ['Electronics', 'Bags', 'Keys', 'Accessories', 'Other'];
export const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const stop = new Set(['the', 'and', 'with', 'has', 'for', 'near', 'was', 'this', 'from', 'item']);
const words = text => new Set(normalize(text).split(' ').filter(word => word.length > 1 && !stop.has(word)));
function overlap(left, right) {
  const a = words(left), b = words(right);
  if (!a.size || !b.size) return 0;
  return [...a].filter(word => b.has(word)).length / Math.sqrt(a.size * b.size);
}

export function findCandidates(state, description) {
  if (typeof description !== 'string' || description.trim().length < 5 || description.length > 600 || !words(description).size) {
    throw new Error('Describe your item in 5 to 600 characters.');
  }
  return state.reports.filter(item => item.type === 'found' && !item.recovered).map(item => {
    const title = overlap(description, item.title);
    const detail = overlap(description, item.description + ' ' + (item.attributes || ''));
    return { id: item.id, title: item.title, category: item.category,
      score: Math.min(99, Math.round(100 * Math.max(title, detail))) };
  }).filter(item => item.score >= 42).sort((a, b) => b.score - a.score).slice(0, 5);
}

export function startClaim(state, candidate, description, owner) {
  const existing = state.matches.find(match => match.found === candidate.id && match.status !== 'closed' &&
    (!owner || state.reports.some(report => report.id === match.lost && report.owner === owner)));
  if (existing) return existing;
  const lost = validate({
    type: 'lost', category: candidate.category, title: candidate.title,
    description, location: 'Not provided', when: new Date().toISOString()
  });
  if (owner) lost.owner = owner;
  const match = { id: randomUUID(), lost: lost.id, found: candidate.id, score: candidate.score,
    evidence: ['Similar item details'], status: 'pending', attempts: 0 };
  state.reports.unshift(lost);
  state.matches.push(match);
  return match;
}

export function rank(lost, found) {
  if (lost.category !== found.category) return null;
  const hours = (Date.parse(found.when) - Date.parse(lost.when)) / 3600000;
  if (hours < -6 || hours > 24 * 30) return null;
  const text = Math.max(overlap(lost.title, found.title), overlap(lost.description, found.description));
  const location = overlap(lost.location, found.location);
  const time = Math.exp(-Math.abs(hours) / 72);
  const exact = Boolean(lost.photoHash && lost.photoHash === found.photoHash);
  const image = exact ? 1 : Math.max(
    overlap(lost.attributes || '', found.attributes || ''),
    overlap(lost.attributes || '', found.title + ' ' + found.description),
    overlap(found.attributes || '', lost.title + ' ' + lost.description)
  );
  if (text < 0.2 && image < 0.35) return null;
  const score = Math.min(99, Math.round(10 + 48 * Math.max(text, image) + 20 * location + 12 * time + 10 * image));
  if (score < 58) return null;
  const evidence = [
    ...(text >= 0.2 ? ['Similar item details'] : []),
    ...(location >= 0.5 ? ['Nearby reported locations'] : []),
    ...(Math.abs(hours) <= 24 ? ['Reports within 24 hours'] : []),
    ...(image >= 0.35 ? [exact ? 'Identical photo' : 'Similar photo attributes'] : [])
  ];
  return { score, evidence };
}

export function digest(answer, salt) {
  return scryptSync(normalize(answer), salt, 32).toString('hex');
}

const demoChecks = {
  'Black Sony headphones': [
    ['What sticker is inside the headphone case?', 'blue moon'],
    ['What color is the zipper pull?', 'orange'],
    ['What initials are written inside the lid?', 'AK']
  ],
  'Canvas tote bag': [
    ['What is written on the inside label?', 'mira'],
    ['What shape is embroidered inside the pocket?', 'star'],
    ['What color is the stitching on the inside pocket?', 'purple']
  ]
};

function privateCheck(question, answer) {
  const salt = randomUUID();
  return { question, salt, digest: digest(answer, salt) };
}

function checksFor(item) {
  return item.checks || [{ question: item.question, salt: item.salt, digest: item.digest }];
}

export function upgradeDemo(state) {
  for (const item of state.reports) {
    const demo = demoChecks[item.title];
    if (item.type !== 'found' || item.checks || !Array.isArray(demo) || item.question !== demo[0][0]) continue;
    if (digest(demo[0][1], item.salt) !== item.digest) continue;
    item.checks = [checksFor(item)[0], ...demo.slice(1).map(([question, answer]) => privateCheck(question, answer))];
    delete item.question;
    delete item.salt;
    delete item.digest;
  }
}

export function validate(input) {
  const read = (field, max, min = 1) => {
    const value = typeof input?.[field] === 'string' ? input[field].trim() : '';
    if (value.length < min || value.length > max) throw new Error('Check the ' + field + ' field.');
    return value;
  };
  const type = read('type', 5);
  const category = read('category', 20);
  const when = read('when', 35);
  if (!['lost', 'found'].includes(type) || !categories.includes(category) || !Number.isFinite(Date.parse(when))) {
    throw new Error('Choose a valid report type, category, and date.');
  }
  const report = {
    id: randomUUID(), type, category, when: new Date(when).toISOString(),
    title: read('title', 80), location: read('location', 100), description: read('description', 600)
  };
  if (type === 'found') {
    if (!Array.isArray(input.checks) || ![3, 4].includes(input.checks.length)) {
      throw new Error('Add three or four ownership questions and answers.');
    }
    const questions = new Set();
    report.checks = input.checks.map(check => {
      const question = typeof check?.question === 'string' ? check.question.trim() : '';
      const answer = typeof check?.answer === 'string' ? check.answer.trim() : '';
      if (question.length < 8 || question.length > 140 || questions.has(normalize(question))) {
        throw new Error('Use distinct questions between 8 and 140 characters.');
      }
      if (normalize(answer).length < 2 || answer.length > 80) throw new Error('Enter a distinctive answer for each question.');
      questions.add(normalize(question));
      return privateCheck(question, answer);
    });
    report.pickup = read('pickup', 180);
  }
  return report;
}

export function cleanChecks(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.flatMap(item => {
    const question = typeof item?.question === 'string' ? item.question.trim().replace(/\s+/gu, ' ') : '';
    const answer = typeof item?.answer === 'string' ? item.answer.trim().replace(/\s+/gu, ' ') : '';
    if (question.length < 8 || question.length > 140 || answer.length < 2 || answer.length > 80 ||
        normalize(answer).length < 2) return [];
    const key = normalize(question);
    if (!key || seen.has(key)) return [];
    seen.add(key);
    return [{ question, answer }];
  }).slice(0, 3);
}

export function readPhoto(value) {
  if (value == null || value === '') return null;
  const match = typeof value === 'string' && /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw new Error('Upload a JPEG, PNG, or WebP photo.');
  const [, mimeType, data] = match;
  const bytes = Buffer.from(data, 'base64');
  const sig = bytes.subarray(0, 8).toString('hex');
  const signatures = { 'image/jpeg': sig.startsWith('ffd8ff'), 'image/png': sig === '89504e470d0a1a0a',
    'image/webp': sig.startsWith('52494646') && bytes.subarray(8, 12).toString() === 'WEBP' };
  if (bytes.length > 1_500_000 || !signatures[mimeType]) throw new Error('Upload a valid photo under 1.5 MB.');
  return { mimeType, data, hash: createHash('sha256').update(bytes).digest('hex') };
}

export function discover(state, report) {
  for (const other of state.reports) {
    if (other.type === report.type || other.recovered) continue;
    if (report.owner && report.owner === other.owner) continue;
    if (state.matches.some(match => match.status === 'verified' && (match.lost === other.id || match.found === other.id))) continue;
    const [lost, found] = report.type === 'lost' ? [report, other] : [other, report];
    const searchScore = lost.watch && findCandidates({ reports: [found] }, lost.description)[0]?.score;
    const result = rank(lost, found) || (searchScore ? { score: searchScore, evidence: ['Similar item details'] } : null);
    if (!result) continue;
    state.matches.push({ id: randomUUID(), lost: lost.id, found: found.id, ...result, status: 'pending', attempts: 0 });
  }
}

export function advance(state, match, action, answers) {
  const found = state.reports.find(report => report.id === match.found);
  const lost = state.reports.find(report => report.id === match.lost);
  if (action === 'verify' && match.status === 'pending') {
    const checks = checksFor(found);
    if (!Array.isArray(answers) || answers.length !== checks.length ||
        answers.some(answer => typeof answer !== 'string' || !normalize(answer) || answer.length > 80)) {
      throw new Error('Answer every question using up to 80 characters each.');
    }
    const correct = checks.filter(({ salt, digest: expected }, index) =>
      timingSafeEqual(Buffer.from(digest(answers[index], salt), 'hex'), Buffer.from(expected, 'hex'))
    ).length;
    match.ownershipScore = Math.round(100 * correct / checks.length);
    if (correct === checks.length) {
      match.status = 'verified';
      for (const other of state.matches) {
        if (other.id !== match.id && (other.lost === lost.id || other.found === found.id)) other.status = 'closed';
      }
    } else {
      match.attempts += 1;
      if (match.attempts >= 3) match.status = 'locked';
      return false;
    }
  } else if (action === 'recover' && match.status === 'verified') {
    match.status = 'recovered';
    lost.recovered = found.recovered = true;
  } else {
    throw new Error('This case cannot move to that step.');
  }
  return true;
}

export function snapshot(state, engine, owner) {
  const visibleMatches = state.matches.filter(match => canClaim(state, match, owner));
  const matchedItems = new Set(visibleMatches.map(match => match.found));
  const reports = state.reports.filter(report => !owner || report.owner === owner || matchedItems.has(report.id))
    .map(({ id, type, category, when, title, location, recovered }) =>
    ({ id, type, category, when, title, location, recovered }));
  const byId = new Map(state.reports.map(report => [report.id, report]));
  const matches = visibleMatches.map(({ id, lost, found, score, evidence, status, attempts, ownershipScore }) => {
    const item = byId.get(found);
    return {
      id, lost, found, score, evidence, status, remaining: 3 - attempts,
      ownershipScore: ownershipScore ?? (['verified', 'recovered'].includes(status) ? 100 : undefined),
      questions: status === 'pending' ? checksFor(item).map(check => check.question) : undefined,
      pickup: ['verified', 'recovered'].includes(status) ? item.pickup : undefined
    };
  });
  return { reports, matches, engine };
}

export function canClaim(state, match, owner) {
  return !owner || state.reports.some(report => report.id === match.lost && report.owner === owner);
}

export function seed() {
  const now = Date.now();
  const state = { reports: [], matches: [], seen: 0 };
  const samples = [
    { type: 'lost', title: 'Black Sony headphones', location: 'Central Library', description: 'Black Sony wireless headphones in a hard shell case.', category: 'Electronics', when: new Date(now - 7200000).toISOString() },
    { type: 'found', title: 'Black Sony headphones', location: 'Central Library', description: 'Black Sony wireless headphones in a hard shell case.', category: 'Electronics', when: new Date(now - 3600000).toISOString(), pickup: 'Central Library reception, ground floor. Ask for the lost-and-found desk.' },
    { type: 'found', title: 'Canvas tote bag', location: 'Student Center', description: 'Cream canvas tote with green handles.', category: 'Bags', when: new Date(now - 10800000).toISOString(), pickup: 'Student Center reception.' },
    { type: 'lost', title: 'Silver keyring', location: 'North Gate', description: 'Silver ring with two keys and a black fob.', category: 'Keys', when: new Date(now - 14400000).toISOString() }
  ];
  for (const sample of samples) {
    if (sample.type === 'found') sample.checks = demoChecks[sample.title].map(([question, answer]) => ({ question, answer }));
    const report = validate(sample);
    discover(state, report);
    state.reports.push(report);
  }
  return state;
}

