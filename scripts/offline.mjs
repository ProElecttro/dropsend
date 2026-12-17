import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const dir = process.argv[2] || 'dist'
const files = readdirSync(dir, { recursive:true, withFileTypes:true })
  .filter(f=>f.isFile() && f.name !== 'sw.js')
  .map(f=>f.parentPath.slice(dir.length) + '/' + f.name).sort()
const hash = createHash('sha256')
for (const name of files) hash.update(name).update(readFileSync(dir+name))
const assets = files.map(f=>'.'+f)
writeFileSync(dir+'/sw.js', `
const prefix = 'dropsend:' + self.registration.scope + ':'
const cache = prefix + '${hash.digest('hex').slice(0,16)}'
const assets = ${JSON.stringify(assets)}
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
`)
