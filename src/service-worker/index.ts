import type { PushMessage } from '#lib/push-message.js';

// Shows notifications of new finds. It keeps no page or file, so every page still comes from the server.
declare const self: ServiceWorkerGlobalScope;

self.addEventListener('push', event => {
  const { title, body, path, tag } = event.data!.json() as PushMessage;
  event.waitUntil(self.registration.showNotification(title, { body, tag, icon: '/icon-192.png', badge: '/badge-96.png', data: path }));
});

// A page that is open is left as it is, since its user may be typing in it.
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(event.notification.data as string));
});
