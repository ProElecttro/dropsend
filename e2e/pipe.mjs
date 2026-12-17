import { createServer } from 'node:http'

// Pair one streaming POST with one GET, in either order. CI stays on loopback.
const waiting = new Map()
createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  if (req.method === 'OPTIONS' || req.url === '/') return res.end('ok')
  const other = waiting.get(req.url)
  if (!other) {
    waiting.set(req.url, { req, res })
    res.on('close', () => {
      if (waiting.get(req.url)?.res === res) waiting.delete(req.url)
    })
    return
  }
  if (req.method === other.req.method) return res.writeHead(409).end()
  waiting.delete(req.url)
  const [post, get] = req.method === 'POST' ? [{ req, res }, other] : [other, { req, res }]
  get.res.on('finish', () => post.res.end('ok'))
  post.req.on('aborted', () => get.res.destroy())
  post.req.pipe(get.res)
}).listen(9001, '127.0.0.1')
