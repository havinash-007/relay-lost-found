/**
 * Relay case logic: report validation, lost/found matching and private ownership checks.
 * Everything here is pure state manipulation so it can be unit tested without a server.
 *
 * @typedef {{question: string, salt: string, digest: string}} PrivateCheck
 * @typedef {{
 *   id: string, type: 'lost' | 'found', category: string, when: string, title: string,
 *   location: string, description: string, owner?: string, watch?: boolean, recovered?: boolean,
 *   attributes?: string, photoHash?: string, checks?: PrivateCheck[], pickup?: string
 * }} Report
 * @typedef {{
 *   id: string, lost: string, found: string, score: number, evidence: string[],
 *   status: 'pending' | 'verified' | 'recovered' | 'locked' | 'closed', attempts: number, ownershipScore?: number
 * }} Match
 * @typedef {{reports: Report[], matches: Match[]}} Workspace
 */
import { createHash, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

export const categories = ['Electronics', 'Bags', 'Keys', 'Accessories', 'Other'];

/** Maximum wrong ownership attempts before a claim is locked. */
export const MAX_ATTEMPTS = 3;
const HOUR_MS = 3_600_000;
const MAX_SCORE = 99;
const MAX_RESULTS = 5;
const MAX_PHOTO_BYTES = 1_500_000;
const DIGEST_BYTES = 32;

/** Minimum keyword score for a free-text search result to be shown. */
const SEARCH_THRESHOLD = 42;
/** Minimum combined score for an automatic lost/found match. */
const MATCH_THRESHOLD = 58;
/** Text and image similarity needed before a pair is considered at all. */
const TEXT_SIMILARITY_MIN = 0.2;
const IMAGE_SIMILARITY_MIN = 0.35;
const NEARBY_LOCATION_MIN = 0.5;
/** A found report may predate the lost report by a few hours, and may follow it by up to a month. */
const EARLIEST_FOUND_HOURS = -6;
const LATEST_FOUND_HOURS = 24 * 30;
/** Time relevance decays with this time constant, in hours. */
const TIME_DECAY_HOURS = 72;
const WEIGHTS = { base: 10, similarity: 48, location: 20, time: 12, image: 10 };

const LIMITS = {
  description: { min: 5, max: 600 },
  question: { min: 8, max: 140 },
  answer: { min: 2, max: 80 }
};
const CHECK_COUNTS = [3, 4];
const SUGGESTED_CHECKS = 3;

const STOP_WORDS = new Set(['the', 'and', 'with', 'has', 'for', 'near', 'was', 'this', 'from', 'item']);
const CONFIRMED_STATUSES = ['verified', 'recovered'];

/** Lowercases and strips punctuation so answers and keywords compare loosely. */
export const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const keywords = text => new Set(normalize(text).split(' ').filter(word => word.length > 1 && !STOP_WORDS.has(word)));
const collapseSpaces = value => (typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : '');
const isLength = (value, { min, max }) => value.length >= min && value.length <= max;
const isOpenFound = item => item.type === 'found' && !item.recovered;

/**
 * Cosine-style keyword overlap between two texts, from 0 to 1.
 * Either side may be a precomputed keyword set to avoid normalizing the same text repeatedly.
 */
function overlap(left, right) {
  const a = left instanceof Set ? left : keywords(left);
  const b = right instanceof Set ? right : keywords(right);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / Math.sqrt(a.size * b.size);
}

/**
 * Keyword search over unrecovered found reports.
 * @param {Workspace} state
 * @param {string} description
 * @returns {{id: string, title: string, category: string, score: number}[]} best matches first
 * @throws {Error} when the description is too short, too long or has no keywords
 */
export function findCandidates(state, description) {
  const query = typeof description === 'string' ? keywords(description) : new Set();
  if (typeof description !== 'string' || description.trim().length < LIMITS.description.min ||
      description.length > LIMITS.description.max || !query.size) {
    throw new Error('Describe your item in 5 to 600 characters.');
  }
  return state.reports.filter(isOpenFound)
    .map(item => {
      const title = overlap(query, item.title);
      const detail = overlap(query, item.description + ' ' + (item.attributes || ''));
      return {
        id: item.id,
        title: item.title,
        category: item.category,
        score: Math.min(MAX_SCORE, Math.round(100 * Math.max(title, detail)))
      };
    })
    .filter(item => item.score >= SEARCH_THRESHOLD)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_RESULTS);
}

/** @returns {Match} */
function newMatch(lost, found, { score, evidence }) {
  return { id: randomUUID(), lost, found, score, evidence, status: 'pending', attempts: 0 };
}

/**
 * Opens (or reuses) a claim on a found item for a searcher who has not filed a lost report.
 * @returns {Match}
 */
export function startClaim(state, candidate, description, owner) {
  const existing = state.matches.find(match => match.found === candidate.id && match.status !== 'closed' &&
    (!owner || state.reports.some(report => report.id === match.lost && report.owner === owner)));
  if (existing) return existing;
  const lost = readReport({
    type: 'lost',
    category: candidate.category,
    title: candidate.title,
    description,
    location: 'Not provided',
    when: new Date().toISOString()
  });
  if (owner) lost.owner = owner;
  const match = newMatch(lost.id, candidate.id, { score: candidate.score, evidence: ['Similar item details'] });
  state.reports.unshift(lost);
  state.matches.push(match);
  return match;
}

function imageSimilarity(lost, found) {
  if (lost.photoHash && lost.photoHash === found.photoHash) return { image: 1, exact: true };
  const image = Math.max(
    overlap(lost.attributes || '', found.attributes || ''),
    overlap(lost.attributes || '', found.title + ' ' + found.description),
    overlap(found.attributes || '', lost.title + ' ' + lost.description)
  );
  return { image, exact: false };
}

/**
 * Scores how likely a found report is the lost item.
 * @param {Report} lost
 * @param {Report} found
 * @returns {{score: number, evidence: string[]} | null} null when the pair is not plausible
 */
export function rank(lost, found) {
  if (lost.category !== found.category) return null;
  const hours = (Date.parse(found.when) - Date.parse(lost.when)) / HOUR_MS;
  if (hours < EARLIEST_FOUND_HOURS || hours > LATEST_FOUND_HOURS) return null;

  const text = Math.max(overlap(lost.title, found.title), overlap(lost.description, found.description));
  const location = overlap(lost.location, found.location);
  const time = Math.exp(-Math.abs(hours) / TIME_DECAY_HOURS);
  const { image, exact } = imageSimilarity(lost, found);
  if (text < TEXT_SIMILARITY_MIN && image < IMAGE_SIMILARITY_MIN) return null;

  const score = Math.min(MAX_SCORE, Math.round(WEIGHTS.base + WEIGHTS.similarity * Math.max(text, image) +
    WEIGHTS.location * location + WEIGHTS.time * time + WEIGHTS.image * image));
  if (score < MATCH_THRESHOLD) return null;

  const evidence = [];
  if (text >= TEXT_SIMILARITY_MIN) evidence.push('Similar item details');
  if (location >= NEARBY_LOCATION_MIN) evidence.push('Nearby reported locations');
  if (Math.abs(hours) <= 24) evidence.push('Reports within 24 hours');
  if (image >= IMAGE_SIMILARITY_MIN) evidence.push(exact ? 'Identical photo' : 'Similar photo attributes');
  return { score, evidence };
}

/**
 * Salted, slow hash of a normalized ownership answer.
 * Runs on the libuv thread pool so verifying answers never blocks other requests.
 * @returns {Promise<string>} hex digest
 */
export async function digest(answer, salt) {
  const key = await scryptAsync(normalize(answer), salt, DIGEST_BYTES);
  return key.toString('hex');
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

/** @returns {Promise<PrivateCheck>} */
async function privateCheck(question, answer) {
  const salt = randomUUID();
  return { question, salt, digest: await digest(answer, salt) };
}

/** Found reports saved before multi-question support kept a single check at the top level. */
function checksFor(item) {
  return item.checks || [{ question: item.question, salt: item.salt, digest: item.digest }];
}

/** Migrates seeded demo reports from the single-question format to the full set of checks. */
export async function upgradeDemo(state) {
  for (const item of state.reports) {
    const demo = demoChecks[item.title];
    if (item.type !== 'found' || item.checks || !Array.isArray(demo) || item.question !== demo[0][0]) continue;
    if (await digest(demo[0][1], item.salt) !== item.digest) continue;
    const added = await Promise.all(demo.slice(1).map(([question, answer]) => privateCheck(question, answer)));
    item.checks = [checksFor(item)[0], ...added];
    delete item.question;
    delete item.salt;
    delete item.digest;
  }
}

/** @returns {Promise<PrivateCheck[]>} */
function hashChecks(checks) {
  if (!Array.isArray(checks) || !CHECK_COUNTS.includes(checks.length)) {
    throw new Error('Add three or four ownership questions and answers.');
  }
  const questions = new Set();
  const cleaned = checks.map(check => {
    const question = typeof check?.question === 'string' ? check.question.trim() : '';
    const answer = typeof check?.answer === 'string' ? check.answer.trim() : '';
    if (!isLength(question, LIMITS.question) || questions.has(normalize(question))) {
      throw new Error('Use distinct questions between 8 and 140 characters.');
    }
    if (normalize(answer).length < LIMITS.answer.min || answer.length > LIMITS.answer.max) {
      throw new Error('Enter a distinctive answer for each question.');
    }
    questions.add(normalize(question));
    return { question, answer };
  });
  return Promise.all(cleaned.map(({ question, answer }) => privateCheck(question, answer)));
}

/** Validates every report field except the ownership checks. */
function readReport(input) {
  const read = (field, max, min = 1) => {
    const value = typeof input?.[field] === 'string' ? input[field].trim() : '';
    if (!isLength(value, { min, max })) throw new Error('Check the ' + field + ' field.');
    return value;
  };
  const type = read('type', 5);
  const category = read('category', 20);
  const when = read('when', 35);
  if (!['lost', 'found'].includes(type) || !categories.includes(category) || !Number.isFinite(Date.parse(when))) {
    throw new Error('Choose a valid report type, category, and date.');
  }
  const report = {
    id: randomUUID(),
    type,
    category,
    when: new Date(when).toISOString(),
    title: read('title', 80),
    location: read('location', 100),
    description: read('description', LIMITS.description.max)
  };
  if (type === 'found') report.pickup = read('pickup', 180);
  return report;
}

/**
 * Validates untrusted report input and returns a new stored report.
 * Answers to ownership checks are hashed immediately and never stored in plain text.
 * @returns {Promise<Report>}
 * @throws {Error} with a user-facing message when a field is invalid
 */
export async function validate(input) {
  const report = readReport(input);
  if (report.type === 'found') report.checks = await hashChecks(input.checks);
  return report;
}

/** Filters AI-suggested ownership checks down to valid, distinct question/answer pairs. */
export function cleanChecks(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.flatMap(item => {
    const question = collapseSpaces(item?.question);
    const answer = collapseSpaces(item?.answer);
    if (!isLength(question, LIMITS.question) || !isLength(answer, LIMITS.answer) ||
        normalize(answer).length < LIMITS.answer.min) return [];
    const key = normalize(question);
    if (!key || seen.has(key)) return [];
    seen.add(key);
    return [{ question, answer }];
  }).slice(0, SUGGESTED_CHECKS);
}

const PHOTO_PATTERN = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

function hasImageSignature(mimeType, bytes) {
  const header = bytes.subarray(0, 8).toString('hex');
  switch (mimeType) {
    case 'image/jpeg': return header.startsWith('ffd8ff');
    case 'image/png': return header === '89504e470d0a1a0a';
    case 'image/webp': return header.startsWith('52494646') && bytes.subarray(8, 12).toString() === 'WEBP';
    default: return false;
  }
}

/**
 * Parses an optional photo data URL and checks its file signature.
 * @returns {{mimeType: string, data: string, hash: string} | null} null when no photo was sent
 */
export function readPhoto(value) {
  if (value == null || value === '') return null;
  const match = typeof value === 'string' && PHOTO_PATTERN.exec(value);
  if (!match) throw new Error('Upload a JPEG, PNG, or WebP photo.');
  const [, mimeType, data] = match;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_PHOTO_BYTES || !hasImageSignature(mimeType, bytes)) {
    throw new Error('Upload a valid photo under 1.5 MB.');
  }
  return { mimeType, data, hash: createHash('sha256').update(bytes).digest('hex') };
}

/** Records a pending match for every open report of the opposite type that plausibly fits. */
export function discover(state, report) {
  const verified = new Set();
  for (const match of state.matches) {
    if (match.status === 'verified') verified.add(match.lost).add(match.found);
  }
  for (const other of state.reports) {
    if (other.type === report.type || other.recovered || verified.has(other.id)) continue;
    if (report.owner && report.owner === other.owner) continue;
    const [lost, found] = report.type === 'lost' ? [report, other] : [other, report];
    const searchScore = lost.watch && findCandidates({ reports: [found] }, lost.description)[0]?.score;
    const result = rank(lost, found) || (searchScore ? { score: searchScore, evidence: ['Similar item details'] } : null);
    if (result) state.matches.push(newMatch(lost.id, found.id, result));
  }
}

async function verify(state, match, answers, lost, found) {
  const checks = checksFor(found);
  if (!Array.isArray(answers) || answers.length !== checks.length ||
      answers.some(answer => typeof answer !== 'string' || !normalize(answer) || answer.length > LIMITS.answer.max)) {
    throw new Error('Answer every question using up to 80 characters each.');
  }
  const results = await Promise.all(checks.map(async ({ salt, digest: expected }, index) =>
    timingSafeEqual(Buffer.from(await digest(answers[index], salt), 'hex'), Buffer.from(expected, 'hex'))));
  const correct = results.filter(Boolean).length;
  match.ownershipScore = Math.round(100 * correct / checks.length);
  if (correct !== checks.length) {
    match.attempts += 1;
    if (match.attempts >= MAX_ATTEMPTS) match.status = 'locked';
    return false;
  }
  match.status = 'verified';
  for (const other of state.matches) {
    if (other.id !== match.id && (other.lost === lost.id || other.found === found.id)) other.status = 'closed';
  }
  return true;
}

/**
 * Moves a match forward: `verify` checks ownership answers, `recover` marks the item collected.
 * @returns {Promise<boolean>} false when ownership answers were wrong
 * @throws {Error} when the action is not allowed from the current status
 */
export async function advance(state, match, action, answers) {
  const found = state.reports.find(report => report.id === match.found);
  const lost = state.reports.find(report => report.id === match.lost);
  if (action === 'verify' && match.status === 'pending') return verify(state, match, answers, lost, found);
  if (action === 'recover' && match.status === 'verified') {
    match.status = 'recovered';
    lost.recovered = found.recovered = true;
    return true;
  }
  throw new Error('This case cannot move to that step.');
}

function publicMatch(match, item) {
  const { id, lost, found, score, evidence, status, attempts, ownershipScore } = match;
  const confirmed = CONFIRMED_STATUSES.includes(status);
  return {
    id, lost, found, score, evidence, status,
    remaining: MAX_ATTEMPTS - attempts,
    ownershipScore: ownershipScore ?? (confirmed ? 100 : undefined),
    questions: status === 'pending' ? checksFor(item).map(check => check.question) : undefined,
    pickup: confirmed ? item.pickup : undefined
  };
}

/**
 * Builds the client view of a workspace for one account.
 * Never includes salts, digests or pickup details for unverified claims.
 */
export function snapshot(state, engine, owner) {
  const visibleMatches = state.matches.filter(match => canClaim(state, match, owner));
  const matchedItems = new Set(visibleMatches.map(match => match.found));
  const reports = state.reports
    .filter(report => !owner || report.owner === owner || matchedItems.has(report.id))
    .map(({ id, type, category, when, title, location, recovered }) =>
      ({ id, type, category, when, title, location, recovered }));
  const byId = new Map(state.reports.map(report => [report.id, report]));
  const matches = visibleMatches.map(match => publicMatch(match, byId.get(match.found)));
  return { reports, matches, engine };
}

/** Only the account that filed the lost report may act on a match. Anonymous demos may act on all. */
export function canClaim(state, match, owner) {
  return !owner || state.reports.some(report => report.id === match.lost && report.owner === owner);
}

const hoursAgo = (now, hours) => new Date(now - hours * HOUR_MS).toISOString();

// The demo answers are published in the README, so every demo workspace can share one set of
// hashed checks. Hashing them once keeps a new visitor's first request fast.
let demoHashes;
function hashedDemoChecks() {
  demoHashes ??= Promise.all(Object.entries(demoChecks).map(async ([title, pairs]) =>
    [title, await Promise.all(pairs.map(([question, answer]) => privateCheck(question, answer)))]))
    .then(entries => new Map(entries));
  return demoHashes;
}

/**
 * Creates the demo workspace shown to new anonymous visitors.
 * @returns {Promise<Workspace>}
 */
export async function seed() {
  const now = Date.now();
  const hashed = await hashedDemoChecks();
  const state = { reports: [], matches: [] };
  const samples = [
    {
      type: 'lost',
      title: 'Black Sony headphones',
      location: 'Central Library',
      description: 'Black Sony wireless headphones in a hard shell case.',
      category: 'Electronics',
      when: hoursAgo(now, 2)
    },
    {
      type: 'found',
      title: 'Black Sony headphones',
      location: 'Central Library',
      description: 'Black Sony wireless headphones in a hard shell case.',
      category: 'Electronics',
      when: hoursAgo(now, 1),
      pickup: 'Central Library reception, ground floor. Ask for the lost-and-found desk.'
    },
    {
      type: 'found',
      title: 'Canvas tote bag',
      location: 'Student Center',
      description: 'Cream canvas tote with green handles.',
      category: 'Bags',
      when: hoursAgo(now, 3),
      pickup: 'Student Center reception.'
    },
    {
      type: 'lost',
      title: 'Silver keyring',
      location: 'North Gate',
      description: 'Silver ring with two keys and a black fob.',
      category: 'Keys',
      when: hoursAgo(now, 4)
    }
  ];
  for (const sample of samples) {
    const report = readReport(sample);
    if (report.type === 'found') report.checks = hashed.get(report.title).map(check => ({ ...check }));
    discover(state, report);
    state.reports.push(report);
  }
  return state;
}
