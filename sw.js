
const prefix = 'dropsend:' + self.registration.scope + ':'
const cache = prefix + '7d70042d260d799c'
const assets = ["./app.webmanifest","./assets/dm-sans-latin-ext-wght-normal-BOFOeGcA.woff2","./assets/dm-sans-latin-wght-normal-Xz1IZZA0.woff2","./assets/index-C24SsNmQ.css","./assets/index-C7QgZ5UG.js","./assets/jsQR-DTGz5Vjv.js","./assets/zip-native-DHb-JJCV.js","./flight.svg","./icon-192.png","./icon-512.png","./index.html","./mark.svg","./maskable.png"]
self.addEventListener('install', e => e.waitUntil(caches.open(cache).then(c => c.addAll(assets))))
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(keys =>
  Promise.all(keys.filter(k => k.startsWith(prefix) && k !== cache).map(k => caches.delete(k))))))
// Only serve the compiled shell. Never cache signaling, invitations or user files.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url)
  const root = self.registration.scope
  if (e.request.method !== 'GET' || !url.href.startsWith(root)) return
  const path = './' + (url.href.slice(root.length) || 'index.html')
  if (assets.includes(path)) e.respondWith(caches.open(cache).then(async c => await c.match(path) || fetch(e.request)))
})
