const sdk = 'https://www.gstatic.com/firebasejs/13.4.0/';
const workerPath = '/firebase-messaging-sw.js';
let auth;
let vapidKey;

const pushTokenKey = user => 'relay.push.token.' + user.uid;

export function pushAvailable() {
  return Boolean(auth?.currentUser && vapidKey && window.isSecureContext &&
    'serviceWorker' in navigator && 'Notification' in window && 'PushManager' in window);
}

async function syncPushToken(user, token, action) {
  const response = await fetch('/api/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await user.getIdToken() },
    body: JSON.stringify({ token, action })
  });
  if (!response.ok) throw new Error('Relay could not update your notification subscription.');
}

export async function enableMatchNotifications() {
  if (!pushAvailable()) throw new Error('Match notifications are unavailable in this browser.');
  const user = auth.currentUser;
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Allow browser notifications to receive match alerts.');
  const { getMessaging, getToken, isSupported } = await import(sdk + 'firebase-messaging.js');
  if (!await isSupported()) throw new Error('Match notifications are unavailable in this browser.');
  const registration = await navigator.serviceWorker.register(workerPath);
  await navigator.serviceWorker.ready;
  const token = await getToken(getMessaging(auth.app), { vapidKey, serviceWorkerRegistration: registration });
  if (!token || auth.currentUser !== user) throw new Error('Could not enable match notifications for this account.');
  await syncPushToken(user, token, 'register');
  try { localStorage.setItem(pushTokenKey(user), token); }
  catch {}
}

async function releasePushToken(user) {
  let token;
  try { token = localStorage.getItem(pushTokenKey(user)); }
  catch {}
  if (!token) return;
  try {
    await syncPushToken(user, token, 'remove');
  } catch {
    const { deleteToken, getMessaging } = await import(sdk + 'firebase-messaging.js');
    await deleteToken(getMessaging(auth.app));
  } finally {
    try { localStorage.removeItem(pushTokenKey(user)); }
    catch {}
  }
}

export async function idToken() {
  return auth?.currentUser ? auth.currentUser.getIdToken() : '';
}

export async function setupGoogle({ onChange, onError }) {
  const response = await fetch('/api/firebase');
  if (!response.ok) throw new Error('Could not load sign-in settings.');
  const { config, push } = await response.json();
  vapidKey = push?.vapidKey;
  const button = document.getElementById('google-sign-in');
  if (!config) {
    button.hidden = false;
    button.addEventListener('click', () => onError('Google sign-in needs a Firebase project. The local demo is ready to use.'));
    return;
  }
  const [{ initializeApp }, {
    getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut
  }] = await Promise.all([import(sdk + 'firebase-app.js'), import(sdk + 'firebase-auth.js')]);

  auth = getAuth(initializeApp(config));
  if (vapidKey && 'serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', event => {
      if (event.source?.scriptURL === new URL(workerPath, location.href).href &&
          event.data?.type === 'relay-match' && auth.currentUser) {
        window.dispatchEvent(new Event('relay-match-notification'));
      }
    });
  }
  const account = document.getElementById('active-account');
  onAuthStateChanged(auth, user => {
    button.textContent = user ? 'Sign out' : 'Sign in with Google';
    account.textContent = user ? user.displayName || 'Google account' : '';
    button.hidden = false;
    onChange(Boolean(user));
  });
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      if (auth.currentUser) {
        await releasePushToken(auth.currentUser).catch(() => {});
        await signOut(auth);
      } else {
        await signInWithPopup(auth, new GoogleAuthProvider());
      }
    } catch (error) {
      const messages = {
        'auth/popup-closed-by-user': 'Google sign-in was closed.',
        'auth/popup-blocked': 'Allow popups for Relay and try again.',
        'auth/unauthorized-domain': 'Add this hostname to Firebase Authorized domains.',
        'auth/operation-not-allowed': 'Enable the Google provider in Firebase Authentication.'
      };
      onError(messages[error.code] || 'Google sign-in could not finish. Try again.');
    } finally {
      button.disabled = false;
    }
  });
}
