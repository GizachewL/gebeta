// Shows Gebeta notifications and brings the game to the front when one is tapped.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({type: 'window', includeUncontrolled: true})
    .then(list => list.length ? list[0].focus() : clients.openWindow('./')));
});
