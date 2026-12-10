self.addEventListener('push', event => {
  let type;
  try { type = event.data?.json().data?.type; }
  catch { return; }
  if (type !== 'relay-match') return;

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const focused = windows.filter(client => client.focused && new URL(client.url).origin === self.location.origin);
    if (focused.length) {
      for (const client of focused) client.postMessage({ type: 'relay-match' });
      return;
    }
    await self.registration.showNotification('Relay', {
      body: 'A possible match is waiting in your inbox.',
      tag: 'relay-match'
    });
  })());
});

self.addEventListener('notificationclick', event => {
  if (event.notification.tag !== 'relay-match') return;
  event.notification.close();
  event.waitUntil((async () => {
    const inbox = new URL('/', self.location.origin);
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const relay = windows.find(client => new URL(client.url).origin === inbox.origin &&
      new URL(client.url).pathname === inbox.pathname);
    if (relay) {
      await relay.focus();
      relay.postMessage({ type: 'relay-match' });
    } else {
      await self.clients.openWindow(inbox.href);
    }
  })());
});
