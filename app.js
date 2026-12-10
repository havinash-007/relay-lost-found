import * as google from './firebase-client.js';
import { mountAnimatedGrid } from './motion-components.js';

const $ = id => document.getElementById(id);
const dialog = $('report-dialog');
const form = $('report-form');
const notice = $('notice');
const searchDialog = $('search-dialog');
const searchForm = $('search-form');
const searchStatus = $('search-status');
const results = $('search-results');
const notificationButton = $('enable-notifications');
const statuses = {
  pending: 'Needs verification', verified: 'Ready for pickup',
  recovered: 'Reunited', locked: 'Verification locked', closed: 'Case closed'
};
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;

const MAX_UPLOAD_BYTES = 1_500_000;
const UPLOAD_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const UPLOAD_MAX_SIDE = 1152;
const CAMERA_MAX_SIDE = 960;
const AUTO_CAPTURE_ATTEMPTS = 4;
const AUTO_CAPTURE_INTERVAL_MS = 900;
const MIN_CHECKS = 3;
const MAX_CHECKS = 4;

// Each *Version counter is bumped when its flow is reset, so stale async results can be ignored.
let accountVersion = 0;
let searchVersion = 0;
let activeClaim;
let activeRecognition;

mountAnimatedGrid($('animated-grid'));

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function dictate(input, button, status, append = false) {
  if (!Recognition) {
    status.textContent = 'Voice input is unavailable in this browser. You can type here.';
    input.focus();
    return;
  }
  if (activeRecognition) {
    activeRecognition.stop();
    return;
  }
  const speech = new Recognition();
  activeRecognition = speech;
  const previousLabel = [...button.childNodes];
  const previousAriaLabel = button.getAttribute('aria-label');
  const iconOnly = button.classList.contains('mic-button');
  speech.lang = navigator.language || 'en-IN';
  speech.onstart = () => {
    if (iconOnly) {
      button.setAttribute('aria-label', 'Stop dictation');
      button.classList.add('listening');
    } else {
      button.textContent = 'Stop listening';
    }
    status.textContent = 'Listening…';
  };
  speech.onresult = event => {
    const transcript = event.results[0][0].transcript.trim();
    const value = append && input.value ? input.value + ' ' + transcript : transcript;
    input.value = value.slice(0, input.maxLength);
    status.textContent = 'Voice input added. You can edit it.';
  };
  speech.onerror = () => {
    status.textContent = 'Voice input was unavailable. You can type your words instead.';
  };
  speech.onend = () => {
    activeRecognition = undefined;
    if (iconOnly) {
      button.setAttribute('aria-label', previousAriaLabel || 'Start dictation');
      button.classList.remove('listening');
    } else {
      button.replaceChildren(...previousLabel);
    }
    if (status.textContent === 'Listening…') status.textContent = 'Listening ended.';
  };
  try { speech.start(); }
  catch {
    activeRecognition = undefined;
    status.textContent = 'Could not start voice input. Type your words instead.';
  }
}

async function request(route, payload) {
  const version = accountVersion;
  const token = await google.idToken();
  const headers = new Headers();
  if (token) headers.set('Authorization', 'Bearer ' + token);
  const options = { headers };
  if (payload) {
    headers.set('Content-Type', 'application/json');
    options.method = 'POST';
    options.body = JSON.stringify(payload);
  }
  const response = await fetch(route, options);
  const body = await response.json();
  if (version !== accountVersion) throw new Error('Your account changed. Try again in the current workspace.');
  if (!response.ok && !body.reports) throw new Error(body.error || 'The case desk could not be reached.');
  return body;
}

function itemMark(category) {
  const marks = { Electronics: '◉', Bags: '▤', Keys: '⌁', Accessories: '◇' };
  const mark = element('span', marks[category] || '•', 'item-mark');
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}

function cardHeading(match, report) {
  const heading = element('div', undefined, 'card-head');
  const summary = element('div');
  summary.append(element('h3', report.title));
  const identity = element('div', undefined, 'item-identity');
  identity.append(itemMark(report.category), summary);
  heading.append(identity, element('span', statuses[match.status], 'pill ' + match.status));
  return heading;
}

function evidenceList(match) {
  const evidence = element('ul', undefined, 'evidence');
  evidence.setAttribute('aria-label', 'Match evidence');
  evidence.append(...match.evidence.map(value => element('li', value)));
  return evidence;
}

function scoreList(match) {
  const scores = element('div', undefined, 'scores');
  scores.append(scoreMeter('Report match', match.score));
  if (match.ownershipScore !== undefined) scores.append(scoreMeter('Ownership score', match.ownershipScore));
  return scores;
}

function answerField(question, index) {
  const label = element('label', (index + 1) + '. ' + question);
  const input = element('input');
  input.required = true;
  input.maxLength = 80;
  input.autocomplete = 'off';
  input.placeholder = 'Your private answer';
  label.append(input);
  const field = element('div', undefined, 'dictation-field');
  const voice = element('button', 'Speak answer ' + (index + 1), 'voice');
  voice.type = 'button';
  voice.addEventListener('click', () => dictate(input, voice, searchStatus));
  field.append(label, voice);
  return { field, input };
}

/** Form where a claimant answers the finder's private ownership questions. */
function claimForm(match) {
  const check = element('form', undefined, 'claim');
  const questions = element('div', undefined, 'questions');
  const fields = match.questions.map(answerField);
  questions.append(...fields.map(({ field }) => field));
  const button = element('button', 'Check ownership', 'primary');
  const actions = element('div', undefined, 'claim-actions');
  actions.append(button, element('small', match.remaining + ' attempts remaining · 100% required'));
  check.append(questions, actions);
  check.addEventListener('submit', event => {
    event.preventDefault();
    updateMatch(match.id, 'verify', button, fields.map(({ input }) => input.value));
  });
  return check;
}

function pickupDetails(match) {
  const button = element('button', 'Confirm item collected', 'primary');
  button.addEventListener('click', () => updateMatch(match.id, 'recover', button));
  return [element('p', match.pickup, 'pickup'), button];
}

function matchCard(match, report) {
  const card = element('article', undefined, 'card');
  card.id = 'case-' + match.id;
  card.append(cardHeading(match, report), evidenceList(match), scoreList(match));
  if (match.status === 'pending') card.append(claimForm(match));
  if (match.status === 'verified') card.append(...pickupDetails(match));
  return card;
}

function scoreMeter(label, value) {
  const group = element('div', undefined, 'score');
  const caption = element('span', label);
  const percentage = element('strong', value + '%');
  const meter = element('progress');
  meter.max = 100;
  meter.value = value;
  meter.setAttribute('aria-label', label);
  group.append(caption, percentage, meter);
  return group;
}

async function updateMatch(id, action, button, answers) {
  button.disabled = true;
  searchStatus.textContent = '';
  try {
    const data = await request('/api/match', { id, action, answers });
    if (activeClaim !== id) return;
    const result = data.matches.find(match => match.id === id);
    const report = data.reports.find(item => item.id === result.found);
    results.replaceChildren(matchCard(result, report));
    if (data.error) searchStatus.textContent = result.ownershipScore + '% ownership score. ' + data.error;
    else if (action === 'verify') searchStatus.textContent = '100% ownership score. Pickup instructions are ready.';
    else searchStatus.textContent = 'Item marked as reunited.';
    const card = $('case-' + id);
    const target = card.querySelector('input, button') || card.querySelector('h3');
    target.tabIndex = 0;
    target.focus({ preventScroll: true });
  } catch (error) {
    if (activeClaim === id) searchStatus.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

/** Draws an image or video frame onto a canvas no larger than maxSide and returns a JPEG data URL. */
function toJpeg(source, width, height, maxSide, quality) {
  const ratio = Math.min(1, maxSide / Math.max(width, height));
  const canvas = element('canvas');
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const context = canvas.getContext('2d');
  // JPEG has no transparency, so flatten transparent PNGs onto white instead of black.
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', quality);
}

function fileData(file) {
  if (!file || !file.size) return Promise.resolve('');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read the selected photo.'));
    reader.readAsDataURL(file);
  });
}

async function loadPhoto(file) {
  if (!file || !file.size) return '';
  if (file.size <= MAX_UPLOAD_BYTES && UPLOAD_TYPES.includes(file.type)) {
    return fileData(file);
  }
  let image;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error('Use a JPEG, PNG, or WebP photo.');
  }
  try {
    return toJpeg(image, image.width, image.height, UPLOAD_MAX_SIDE, 0.8);
  } finally {
    image.close();
  }
}

const photoInput = form.elements.photo;
const photoStatus = $('photo-status');
const visionDescription = $('vision-description');
const preview = $('camera-preview');
const captured = $('captured-photo');
const cameraButton = $('open-camera');
const manualCapture = $('take-photo');
const checkFields = $('check-fields');
const addCheck = $('add-check');
const checksStatus = $('checks-status');
const regenerateChecks = $('regenerate-checks');
const reportNext = $('report-next');
const reportDetails = $('report-details');
const foundFields = $('found-fields');
const reportBack = $('report-back');
const reportTitle = $('report-title');
const formError = $('form-error');

let cameraPhoto = '';
let detectedItem;
let cameraStream;
let cameraVersion = 0;
let reportVersion = 0;
let analyzingPhoto = false;
let selectedPhoto;
let photoReading;
/** Step one's validated details; set while the finder is on the ownership-questions step. */
let reportInput;

function photoData() {
  if (cameraPhoto) return Promise.resolve(cameraPhoto);
  const file = photoInput.files[0];
  if (file !== selectedPhoto || !photoReading) {
    selectedPhoto = file;
    photoReading = loadPhoto(file);
  }
  return photoReading;
}

function setPhotoDetails(details) {
  detectedItem = details;
  visionDescription.textContent = details.title + ' · ' + details.description;
  visionDescription.hidden = false;
  photoStatus.textContent = 'Photo analyzed. Tell us where you found the item.';
}

function stopCamera() {
  cameraVersion += 1;
  cameraStream?.getTracks().forEach(track => track.stop());
  cameraStream = undefined;
  preview.srcObject = null;
  preview.hidden = manualCapture.hidden = true;
  cameraButton.disabled = false;
}

function framePhoto() {
  if (!preview.videoWidth) return '';
  return toJpeg(preview, preview.videoWidth, preview.videoHeight, CAMERA_MAX_SIDE, 0.82);
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function keepCameraPhoto(photo) {
  cameraPhoto = photo;
  photoInput.value = '';
  captured.src = photo;
  captured.hidden = false;
  cameraButton.textContent = 'Retake photo';
  stopCamera();
}

async function analyzeCapturedPhoto(photo, isCurrent) {
  analyzingPhoto = true;
  try {
    const details = await request('/api/photo', { photo });
    if (!isCurrent()) return;
    if (details.title) setPhotoDetails(details);
    else photoStatus.textContent = 'No clear item detected. Include what it is and where you found it below.';
  } catch {
    if (isCurrent()) photoStatus.textContent = 'Photo analysis is unavailable. Include what it is and where you found it below.';
  } finally {
    if (isCurrent()) analyzingPhoto = false;
  }
}

/** Samples camera frames until the photo model recognizes an item. Returns true once one is kept. */
async function autoCapture(version) {
  for (let attempt = 0; attempt < AUTO_CAPTURE_ATTEMPTS; attempt += 1) {
    await wait(AUTO_CAPTURE_INTERVAL_MS);
    if (version !== cameraVersion) return false;
    const photo = framePhoto();
    if (!photo) continue;
    const details = await request('/api/photo', { photo });
    if (version !== cameraVersion) return false;
    if (!details.title) continue;
    keepCameraPhoto(photo);
    setPhotoDetails(details);
    form.elements.description.focus();
    return true;
  }
  return false;
}

cameraButton.addEventListener('click', async () => {
  const version = ++cameraVersion;
  cameraButton.disabled = true;
  analyzingPhoto = false;
  detectedItem = undefined;
  visionDescription.hidden = true;
  photoStatus.textContent = 'Opening camera…';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } });
    if (version !== cameraVersion) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    cameraStream = stream;
    preview.srcObject = stream;
    preview.hidden = false;
    captured.hidden = true;
    manualCapture.hidden = false;
    await preview.play();
    photoStatus.textContent = 'Point the camera at the item. Relay will capture it when detected.';
    const kept = await autoCapture(version);
    if (!kept && version === cameraVersion) {
      photoStatus.textContent = 'No clear item detected. Reframe it or take the photo manually.';
    }
  } catch {
    if (version !== cameraVersion) return;
    if (cameraStream) {
      photoStatus.textContent = 'Auto-detection is unavailable. Take the photo manually or choose a file.';
    } else {
      stopCamera();
      photoStatus.textContent = 'Camera unavailable. You can take or choose a photo below.';
    }
  }
});

manualCapture.addEventListener('click', async () => {
  const photo = framePhoto();
  if (!photo) return;
  keepCameraPhoto(photo);
  const version = cameraVersion;
  photoStatus.textContent = 'Checking the photo…';
  await analyzeCapturedPhoto(photo, () => version === cameraVersion);
});

photoInput.addEventListener('change', async () => {
  photoStatus.textContent = '';
  if (!photoInput.files.length) return;
  stopCamera();
  cameraPhoto = '';
  detectedItem = undefined;
  visionDescription.hidden = true;
  captured.hidden = true;
  cameraButton.textContent = 'Open camera';
  const file = photoInput.files[0];
  photoStatus.textContent = 'Reading the photo and looking for item details…';
  try {
    await analyzeCapturedPhoto(await photoData(), () => photoInput.files[0] === file && dialog.open);
  } catch (error) {
    if (photoInput.files[0] === file && dialog.open) photoStatus.textContent = error.message;
  }
});

$('speak-notes').addEventListener('click', event => dictate(form.elements.description, event.currentTarget, $('voice-status'), true));
dialog.addEventListener('close', () => {
  reportVersion += 1;
  activeRecognition?.abort();
  stopCamera();
});

/** Adds one question/answer row, optionally prefilled, and returns its question input. */
function appendCheck(values) {
  const index = checkFields.children.length + 1;
  const row = element('div', undefined, 'check-row');
  const question = element('label', 'Question ' + index);
  const answer = element('label', 'Expected answer ' + index);
  const inputs = {};
  const fields = [[question, 'question', 8, 140], [answer, 'answer', 2, 80]];
  for (const [label, name, min, max] of fields) {
    const input = element('input');
    input.name = name;
    input.required = true;
    input.minLength = min;
    input.maxLength = max;
    input.autocomplete = 'off';
    label.append(input);
    inputs[name] = input;
  }
  if (values) {
    inputs.question.value = values.question;
    inputs.answer.value = values.answer;
  }
  row.append(question, answer);
  checkFields.append(row);
  return inputs.question;
}

function padChecks() {
  while (checkFields.children.length < MIN_CHECKS) appendCheck();
}

async function fillChecks(photo, notes, version) {
  const unavailable = 'AI suggestions are unavailable. Add your own questions.';
  checksStatus.textContent = 'Writing private ownership questions from the photo…';
  try {
    const { checks } = await request('/api/checks', { photo, description: notes });
    if (version !== reportVersion) return;
    checkFields.replaceChildren();
    for (const check of checks) appendCheck(check);
    padChecks();
    checksStatus.textContent = checks.length ? 'The photo model suggested these. Edit anything before posting.' : unavailable;
    regenerateChecks.hidden = !checks.length;
  } catch {
    if (version !== reportVersion) return;
    padChecks();
    checksStatus.textContent = unavailable;
    regenerateChecks.hidden = true;
  }
}

regenerateChecks.addEventListener('click', async () => {
  if (!reportInput) return;
  regenerateChecks.disabled = true;
  try {
    await fillChecks(reportInput.photo, reportInput.description, reportVersion);
  } finally {
    regenerateChecks.disabled = false;
  }
});

addCheck.addEventListener('click', () => {
  if (checkFields.children.length === MAX_CHECKS) {
    checkFields.lastElementChild.remove();
    addCheck.textContent = '＋ Add a fourth question';
    return;
  }
  appendCheck().focus();
  addCheck.textContent = '− Remove fourth question';
});

const UNKNOWN_LOCATION = 'See report description';
const LOCATION_PATTERN = /\b(?:found\s+(?:it\s+)?(?:at|near|by|outside|inside|in)|(?:at|near|by|outside|inside))\s+([^.!?\n,]+)/iu;
const CATEGORY_PATTERNS = [
  ['Electronics', /\b(?:headphones|earbuds|phone|charger|laptop|tablet|camera|cables?)\b/iu],
  ['Bags', /\b(?:bag|backpack|tote|purse|satchel)\b/iu],
  ['Keys', /\b(?:keys?|keyring|fob)\b/iu],
  ['Accessories', /\b(?:watch|glasses|wallet|bracelet|ring|hat|cap)\b/iu]
];

/** Guesses a title, category and location from free text such as "found a black wallet near the gym". */
function reportDetailsFrom(description, photoItem = undefined) {
  const locationMatch = LOCATION_PATTERN.exec(description);
  const label = (locationMatch ? description.slice(0, locationMatch.index) : description)
    .replace(/^(?:i\s+)?found\s+(?:(?:a|an|the)\s+)?/iu, '').split(/[.!?\n]/u)[0].trim();
  const category = CATEGORY_PATTERNS.find(([, pattern]) => pattern.test(label))?.[0] || 'Other';
  return {
    title: photoItem?.title || (label || description).slice(0, 80),
    category: photoItem?.category || category,
    location: locationMatch?.[1].trim().slice(0, 100) || UNKNOWN_LOCATION
  };
}

/** Returns the report dialog to its first step (photo and notes). */
function showDetailsStep() {
  reportInput = undefined;
  reportDetails.hidden = false;
  foundFields.hidden = foundFields.disabled = true;
  reportTitle.textContent = 'Report a found item';
  reportNext.textContent = 'Continue';
  reportBack.hidden = true;
  formError.textContent = '';
}

function showChecksStep() {
  stopCamera();
  foundFields.hidden = foundFields.disabled = false;
  reportDetails.hidden = true;
  reportBack.hidden = false;
  reportTitle.textContent = 'Make it claimable';
  regenerateChecks.hidden = true;
  checkFields.replaceChildren();
}

$('open-report').addEventListener('click', () => {
  form.reset();
  showDetailsStep();
  cameraPhoto = '';
  detectedItem = undefined;
  analyzingPhoto = false;
  captured.hidden = true;
  visionDescription.hidden = true;
  captured.removeAttribute('src');
  cameraButton.textContent = 'Open camera';
  checkFields.replaceChildren();
  addCheck.textContent = '＋ Add a fourth question';
  checksStatus.textContent = '';
  regenerateChecks.hidden = true;
  photoStatus.textContent = $('voice-status').textContent = '';
  notice.textContent = '';
  dialog.showModal();
  cameraButton.click();
});
document.querySelector('[data-close]').addEventListener('click', () => dialog.close());
reportBack.addEventListener('click', () => {
  showDetailsStep();
  form.elements.description.focus();
});

/** Step one: validate the photo and notes, then ask the photo model for ownership questions. */
async function submitDetails(version) {
  if (analyzingPhoto) throw new Error('Wait for photo analysis to finish.');
  const notes = form.elements.description.value.trim();
  if (notes.length < 5) throw new Error('Tell us where you found the item.');
  const description = [notes, detectedItem?.description].filter(Boolean).join(' ').slice(0, 600);
  const photo = await photoData();
  if (version !== reportVersion) return;
  if (!photo) throw new Error('Take or choose a photo first.');
  const item = reportDetailsFrom(notes, detectedItem);
  if (item.location === UNKNOWN_LOCATION) item.location = notes.slice(0, 100);
  reportInput = { type: 'found', ...item, description, when: new Date().toISOString(), photo };
  showChecksStep();
  await fillChecks(photo, description, version);
  if (version !== reportVersion) return;
  reportNext.textContent = 'Post found item';
  checkFields.querySelector('input')?.focus();
}

/** Step two: post the found report with its ownership questions. */
async function submitFoundReport(version) {
  reportNext.textContent = 'Posting…';
  reportBack.disabled = true;
  const checks = [...checkFields.children].map(row => {
    const [question, answer] = row.querySelectorAll('input');
    return { question: question.value, answer: answer.value };
  });
  await request('/api/report', { ...reportInput, checks, pickup: form.elements.pickup.value });
  if (version !== reportVersion) return;
  dialog.close();
  notice.textContent = 'Found item posted. It can now appear in relevant searches.';
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const version = reportVersion;
  reportNext.disabled = true;
  formError.textContent = '';
  try {
    await (reportInput ? submitFoundReport(version) : submitDetails(version));
  } catch (error) {
    if (version === reportVersion) formError.textContent = error.message;
  } finally {
    reportBack.disabled = false;
    reportNext.disabled = false;
    reportNext.textContent = reportInput ? 'Post found item' : 'Continue';
  }
});

function clearSearch() {
  searchVersion += 1;
  activeClaim = undefined;
  searchStatus.textContent = '';
  results.replaceChildren();
}

function showClaim(match, item) {
  activeClaim = match.id;
  searchStatus.textContent = '';
  results.replaceChildren(matchCard(match, item));
  const heading = results.querySelector('h3');
  heading.tabIndex = -1;
  heading.focus();
}

$('match-inbox').addEventListener('click', async () => {
  clearSearch();
  const version = searchVersion;
  try {
    const desk = await request('/api/desk');
    if (version !== searchVersion) return;
    const matches = desk.matches.filter(match => ['pending', 'verified'].includes(match.status));
    searchStatus.textContent = matches.length ? matches.length + ' available match' +
      (matches.length === 1 ? '.' : 'es.') : 'No new matches.';
    for (const match of matches) {
      const item = desk.reports.find(report => report.id === match.found);
      const button = element('button', 'Open match: ' + item.title, 'secondary');
      button.addEventListener('click', () => showClaim(match, item));
      results.append(button);
    }
  } catch (error) {
    if (version === searchVersion) searchStatus.textContent = error.message;
  }
});

$('open-search').addEventListener('click', () => {
  clearSearch();
  searchForm.reset();
  searchDialog.showModal();
  $('speak-search').focus();
});
$('close-search').addEventListener('click', () => searchDialog.close());
searchDialog.addEventListener('close', () => {
  clearSearch();
  activeRecognition?.abort();
});
$('speak-search').addEventListener('click', event =>
  dictate(searchForm.elements.description, event.currentTarget, searchStatus));

/**
 * Disables `button` while `task` runs and shows any error in the search status,
 * unless the search was reset in the meantime.
 */
async function searchAction(button, version, task) {
  button.disabled = true;
  try {
    await task();
  } catch (error) {
    if (version === searchVersion) searchStatus.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

function watchButton(description, version) {
  const save = element('button', 'Save report and watch for matches', 'secondary');
  save.addEventListener('click', () => searchAction(save, version, async () => {
    await request('/api/report', {
      type: 'lost', ...reportDetailsFrom(description), description,
      when: new Date().toISOString(), watch: true
    });
    if (version !== searchVersion) return;
    results.replaceChildren();
    searchStatus.textContent = 'Saved. New matches will appear in Match inbox.';
  }));
  return save;
}

function candidateRow(candidate, description, version) {
  const row = element('article', undefined, 'search-result');
  const name = element('div');
  name.append(element('h3', candidate.title), element('small', candidate.score + '% report match'));
  const claim = element('button', 'Check ownership', 'secondary');
  claim.type = 'button';
  claim.addEventListener('click', () => searchAction(claim, version, async () => {
    const match = await request('/api/claim', { id: candidate.id, description });
    if (version === searchVersion) showClaim(match, candidate);
  }));
  row.append(name, claim);
  return row;
}

function resultCount(count) {
  if (!count) return 'No relevant matches found. Try adding the brand, color, or a distinctive detail.';
  return count === 1 ? '1 possible match.' : count + ' possible matches.';
}

searchForm.addEventListener('submit', async event => {
  event.preventDefault();
  clearSearch();
  const version = searchVersion;
  const description = searchForm.elements.description.value;
  const button = event.submitter || searchForm.querySelector('[type="submit"]');
  button.disabled = true;
  results.setAttribute('aria-busy', 'true');
  searchStatus.textContent = 'Looking for matches…';
  try {
    const { candidates } = await request('/api/search', { description });
    if (version !== searchVersion) return;
    searchStatus.textContent = resultCount(candidates.length);
    if (!candidates.length) results.append(watchButton(description, version));
    results.append(...candidates.map(candidate => candidateRow(candidate, description, version)));
  } catch (error) {
    if (version === searchVersion) searchStatus.textContent = error.message;
  } finally {
    button.disabled = false;
    results.removeAttribute('aria-busy');
  }
});

google.setupGoogle({
  onChange: () => {
    accountVersion += 1;
    if (dialog.open) dialog.close();
    clearSearch();
    notificationButton.hidden = !google.pushAvailable?.();
  },
  onError: message => { searchStatus.textContent = message; }
}).catch(() => {
  searchStatus.textContent = 'Google sign-in could not load. Search is available in the local demo.';
});

notificationButton.addEventListener('click', async () => {
  notificationButton.disabled = true;
  try {
    await google.enableMatchNotifications();
    searchStatus.textContent = 'Match notifications enabled on this device.';
  } catch (error) {
    searchStatus.textContent = error.message;
  } finally {
    notificationButton.disabled = false;
  }
});

window.addEventListener('relay-match-notification', () => {
  const message = 'You have a new match. Open Match inbox to check it.';
  if (searchDialog.open && !activeClaim) searchStatus.textContent = message;
  else notice.textContent = message;
});
