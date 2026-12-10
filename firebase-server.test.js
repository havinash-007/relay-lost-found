import test from 'node:test';
import assert from 'node:assert/strict';

// Without Firebase settings every account feature must fail closed and fast.
for (const name of ['FIREBASE_PROJECT_ID', 'FIREBASE_API_KEY', 'FIREBASE_APP_ID', 'FIREBASE_VAPID_KEY']) delete process.env[name];
const {
  accountWorkspace, AuthError, firebaseConfig, pushConfig, sendMatchPushes, updatePushSubscription
} = await import('./firebase-server.js');

test('exposes no client configuration when Firebase is not set up', () => {
  assert.equal(firebaseConfig, null);
  assert.equal(pushConfig, null);
});

test('anonymous requests have no account workspace', async () => {
  assert.equal(await accountWorkspace(undefined), null);
  assert.equal(await accountWorkspace(''), null);
});

test('bearer tokens are rejected when sign-in is unavailable or malformed', async () => {
  await assert.rejects(() => accountWorkspace('Bearer abc.def.ghi'), AuthError);
  await assert.rejects(() => accountWorkspace('Basic dXNlcjpwYXNz'), AuthError);
  await assert.rejects(() => accountWorkspace('Bearer ' + 'x'.repeat(9000)), AuthError);
});

test('push features are disabled without a VAPID key', async () => {
  await assert.rejects(() => updatePushSubscription({}, 'token', 'register'), /not configured/);
  assert.equal(await sendMatchPushes({}, ['owner']), undefined);
});
