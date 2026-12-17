import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { Server } from 'node:http'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

let fixture: string, uploads: string, origin: string
let server: Server
const requireFixture = createRequire(import.meta.url)

beforeAll(async () => {
  // server.js uses __dirname for storage and starts listening on import. Run a
  // disposable copy beside the installed packages, with its own empty inbox.
  fixture = await mkdtemp(resolve('node_modules', '.dropsend-test-'))
  uploads = join(fixture, 'uploads')
  await mkdir(join(fixture, 'public'))
  await copyFile('public/index.html', join(fixture, 'public', 'index.html'))
  await copyFile('server.js', join(fixture, 'server.cjs'))
  const listen = Server.prototype.listen
  const binding = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (this: Server) {
    server = this
    return Reflect.apply(listen, this, [0, '127.0.0.1'])
  })
  try {
    requireFixture(join(fixture, 'server.cjs'))
  } finally {
    binding.mockRestore()
  }
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test port assigned')
  origin = 'http://127.0.0.1:' + address.port
})

afterAll(async () => {
  if (server?.listening) await new Promise<void>(done => server.close(() => done()))
  if (fixture) await rm(fixture, { recursive: true, force: true })
})

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const pixel = new Blob([png], { type: 'image/png' })
const post = (body: FormData) => fetch(origin + '/dropsend/upload', { method: 'POST', body })

it('serves the legacy inbox, redirect and health check', async () => {
  const health = await fetch(origin + '/health')
  expect(await health.json()).toEqual({ status: 'ok' })
  const home = await fetch(origin + '/')
  expect(home.redirected).toBe(true)
  expect(home.url).toBe(origin + '/dropsend/')
  expect(await home.text()).toEqual(await readFile('public/index.html', 'utf8'))
})

it('stores photos with duplicate original names separately and keeps them off the public path', async () => {
  const form = new FormData()
  form.append('photos', pixel, 'same.png')
  form.append('photos', pixel, 'same.png')
  const response = await post(form)
  expect(response.status).toBe(200)
  const result = await response.json()
  expect(result).toMatchObject({ success: true, count: 2 })
  expect(new Set(result.files).size).toBe(2)
  for (const file of result.files) {
    expect(file).toMatch(/^\d+-\d+\.png$/)
    expect(await readFile(join(uploads, file))).toEqual(png)
    expect((await fetch(origin + '/uploads/' + file)).status).toBe(404)
  }
})

it.each(['empty', 'mixed MIME types', 'wrong field', 'over 100 files'])(
  'rejects %s without leaving partial uploads or removing existing photos', async scenario => {
    const before = await readdir(uploads)
    const form = new FormData()
    if (scenario === 'wrong field') form.append('files', pixel, 'one.png')
    if (scenario === 'mixed MIME types') {
      form.append('photos', pixel, 'first.png')
      form.append('photos', new Blob(['hello'], { type: 'text/plain' }), 'second.txt')
    }
    if (scenario === 'over 100 files') {
      for (let i = 0; i < 101; i++) form.append('photos', pixel, i + '.png')
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await post(form)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ success: false, message: expect.any(String) })
      expect(await readdir(uploads)).toEqual(before)
    } finally {
      log.mockRestore()
    }
  },
)
