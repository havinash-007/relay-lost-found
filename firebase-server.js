import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const projectId = process.env.FIREBASE_PROJECT_ID;
const apiKey = process.env.FIREBASE_API_KEY;
const appId = process.env.FIREBASE_APP_ID;
const messagingSenderId = process.env.FIREBASE_MESSAGING_SENDER_ID || appId?.match(/^1:(\d+):web:/)?.[1];
const vapidKey = process.env.FIREBASE_VAPID_KEY;

export const firebaseConfig = projectId && apiKey && appId ? {
  projectId,
  apiKey,
  appId,
  authDomain: process.env.FIREBASE_AUTH_DOMAIN || projectId + '.firebaseapp.com',
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET || projectId + '.firebasestorage.app',
  ...(messagingSenderId ? { messagingSenderId } : {})
} : null;

export const authFrameOrigin = firebaseConfig ? 'https://' + firebaseConfig.authDomain : '';
export const pushConfig = firebaseConfig && messagingSenderId && vapidKey ? { vapidKey } : null;
const credentialPaths = [
  process.env.GOOGLE_APPLICATION_CREDENTIALS,
  process.env.APPDATA ? join(process.env.APPDATA, 'gcloud', 'application_default_credentials.json') : undefined,
  join(homedir(), '.config', 'gcloud', 'application_default_credentials.json')
].filter(Boolean);

// Admin SDK calls fail after a long metadata timeout when the host has no credentials at
// all, so check first and answer immediately instead.
function adminCredentialsPresent() {
  return Boolean(process.env.FIRESTORE_EMULATOR_HOST || process.env.K_SERVICE ||
    process.env.GCE_METADATA_HOST || process.env.GOOGLE_CLOUD_PROJECT) ||
    credentialPaths.some(path => existsSync(path));
}

let services;
async function adminServices() {
  if (!services) {
    services = (async () => {
      const { initializeApp } = await import('firebase-admin/app');
      const { getAuth } = await import('firebase-admin/auth');
      const { getFirestore } = await import('firebase-admin/firestore');
      const app = initializeApp({ projectId });
      return { app, auth: getAuth(app), db: getFirestore(app) };
    })().catch(error => {
      console.warn('Relay admin services unavailable.', error?.code || error?.message || 'unknown');
      throw new ServiceUnavailable('Account features are unavailable on this server.');
    });
  }
  return services;
}

/** The caller's Google sign-in is missing, expired or not allowed (HTTP 401). */
export class AuthError extends Error {}
/** Account features are not configured on this host (HTTP 503). */
export class ServiceUnavailable extends Error {}

/** Each account may keep push subscriptions on this many devices. */
const MAX_DEVICES = 5;
/** Firestore `in` queries accept at most 30 values. */
const OWNER_QUERY_BATCH = 30;

/**
 * Resolves a `Bearer <Firebase ID token>` header to the shared campus workspace.
 * @returns {Promise<{id: string, db: object, document: object} | null>} null for anonymous requests
 */
export async function accountWorkspace(authorization) {
  if (!authorization) return null;
  const token = /^Bearer ([A-Za-z0-9._-]{1,8192})$/.exec(authorization)?.[1];
  if (!firebaseConfig || !token) throw new AuthError('Google sign-in is unavailable.');
  if (!adminCredentialsPresent()) throw new ServiceUnavailable('Account features are unavailable on this server.');
  const { auth, db } = await adminServices();
  let account;
  try {
    account = await auth.verifyIdToken(token);
  } catch {
    throw new AuthError('Google sign-in expired. Sign in again to continue.');
  }
  if (account.firebase.sign_in_provider !== 'google.com') {
    throw new AuthError('Sign in with Google to access your account.');
  }
  const id = createHash('sha256').update(account.uid).digest('hex');
  return { id, db, document: db.collection('relayWorkspaces').doc('campus-v1') };
}

/** Registers or removes one device's push token, keeping only the account's most recent devices. */
export async function updatePushSubscription(account, token, action) {
  if (!pushConfig) throw new Error('Match notifications are not configured.');
  if (typeof token !== 'string' || !/^[A-Za-z0-9_:-]{20,4096}$/.test(token) ||
      !['register', 'remove'].includes(action)) throw new Error('Invalid notification subscription.');

  const subscriptions = account.db.collection('relayPushSubscriptions');
  const digest = createHash('sha256').update(token).digest('hex');
  const subscription = subscriptions.doc(digest);
  await account.db.runTransaction(async transaction => {
    const current = await transaction.get(subscription);
    if (action === 'remove') {
      if (current.data()?.owner === account.id) transaction.delete(subscription);
      return;
    }
    const registered = await transaction.get(subscriptions.where('owner', '==', account.id));
    const others = registered.docs.filter(item => item.id !== digest)
      .sort((a, b) => (b.data().updatedAt || 0) - (a.data().updatedAt || 0));
    for (const stale of others.slice(MAX_DEVICES - 1)) transaction.delete(stale.ref);
    transaction.set(subscription, { owner: account.id, token, updatedAt: Date.now() });
  });
}

/** Notifies the given owners' devices of a new match and prunes tokens the browser has revoked. */
export async function sendMatchPushes(account, owners) {
  if (!pushConfig || !account || !owners.length) return;
  const { app } = await adminServices();
  const { getMessaging } = await import('firebase-admin/messaging');
  const subscriptions = account.db.collection('relayPushSubscriptions');
  for (let offset = 0; offset < owners.length; offset += OWNER_QUERY_BATCH) {
    const group = owners.slice(offset, offset + OWNER_QUERY_BATCH);
    const registered = await subscriptions.where('owner', 'in', group).get();
    if (registered.empty) continue;
    const delivery = await getMessaging(app).sendEachForMulticast({
      tokens: registered.docs.map(item => item.data().token),
      data: { type: 'relay-match' },
      webpush: { headers: { TTL: '3600' } }
    });
    await Promise.all(delivery.responses.map(async (result, index) => {
      if (result.error?.code !== 'messaging/registration-token-not-registered') return;
      const used = registered.docs[index];
      await account.db.runTransaction(async transaction => {
        const latest = await transaction.get(used.ref);
        if (latest.updateTime?.isEqual(used.updateTime)) transaction.delete(used.ref);
      });
    }));
  }
}
