import test from 'node:test';
import assert from 'node:assert/strict';

// Configure a Firebase project with push enabled; no network calls are made by these tests.
Object.assign(process.env, {
  FIREBASE_PROJECT_ID: 'relay-test',
  FIREBASE_API_KEY: 'test-api-key',
  FIREBASE_APP_ID: '1:1234567890:web:abcdef',
  FIREBASE_VAPID_KEY: 'test-vapid-key'
});
const { authFrameOrigin, firebaseConfig, pushConfig, updatePushSubscription } = await import('./firebase-server.js');

/** Minimal in-memory stand-in for the Firestore calls updatePushSubscription makes. */
function fakeFirestore() {
  const documents = new Map();
  const snapshot = id => ({ id, ref: { id }, data: () => documents.get(id) });
  const collection = {
    doc: id => ({ id }),
    where: (field, operator, value) => ({ field, value })
  };
  const db = {
    documents,
    collection: () => collection,
    runTransaction: async work => work({
      get: async target => (target.field
        ? { docs: [...documents.keys()].filter(id => documents.get(id)[target.field] === target.value).map(snapshot) }
        : snapshot(target.id)),
      set: (ref, value) => documents.set(ref.id, value),
      delete: ref => documents.delete(ref.id)
    })
  };
  return db;
}

const token = number => 'device-token-' + String(number).padStart(8, '0');

test('derives the web config, auth origin and sender id from the app id', () => {
  assert.equal(firebaseConfig.authDomain, 'relay-test.firebaseapp.com');
  assert.equal(firebaseConfig.messagingSenderId, '1234567890');
  assert.equal(authFrameOrigin, 'https://relay-test.firebaseapp.com');
  assert.deepEqual(pushConfig, { vapidKey: 'test-vapid-key' });
});

test('rejects malformed tokens and unknown actions', async () => {
  const account = { id: 'owner', db: fakeFirestore() };
  await assert.rejects(() => updatePushSubscription(account, 'short', 'register'), /Invalid/);
  await assert.rejects(() => updatePushSubscription(account, token(1) + '<script>', 'register'), /Invalid/);
  await assert.rejects(() => updatePushSubscription(account, token(1), 'subscribe'), /Invalid/);
});

test('keeps only the five most recent devices per account', async () => {
  const db = fakeFirestore();
  const account = { id: 'owner', db };
  for (let device = 1; device <= 7; device += 1) {
    await updatePushSubscription(account, token(device), 'register');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  const kept = [...db.documents.values()].map(value => value.token).sort();
  assert.deepEqual(kept, [3, 4, 5, 6, 7].map(token));
});

test('only the owner can remove a subscription', async () => {
  const db = fakeFirestore();
  await updatePushSubscription({ id: 'owner', db }, token(1), 'register');
  await updatePushSubscription({ id: 'stranger', db }, token(1), 'remove');
  assert.equal(db.documents.size, 1);
  await updatePushSubscription({ id: 'owner', db }, token(1), 'remove');
  assert.equal(db.documents.size, 0);
});
