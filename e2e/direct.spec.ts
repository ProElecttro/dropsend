import { createServer } from 'node:http'
import { once } from 'node:events'
import { test, expect, type Page } from '@playwright/test'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { unzipSync } from 'fflate'
const hash = (data:Uint8Array)=>createHash('sha256').update(data).digest('hex')
const btn = (page:Page,name:string)=>page.getByRole('button',{name,exact:true})
async function download(page:Page,name:string) {
  const pending = page.waitForEvent('download')
  await btn(page,name).first().click()
  const file = await pending
  return readFile(await file.path())
}
const ready = async (page:Page) => expect(page.locator('#state')).toHaveText(/^Ready/)
const paired = async (page:Page) => expect(page.locator('#state')).toHaveText('Connected')
const mobile = { width:390,height:844 }
async function setup(page:Page) {
  await page.goto('./')
  await ready(page)
  await page.evaluate(()=>document.fonts.ready)
}
async function join(a:Page,b:Page) {
  const code = await a.locator('#code span').innerText()
  await b.setViewportSize(mobile)
  await setup(b)
  await btn(b,'Enter code').click()
  await b.getByLabel('Pairing code').fill(code)
  await btn(b,'Connect').click()
  try {
    await Promise.all([paired(a),paired(b)])
  } catch (error) {
    // Capture both roles without printing the code or invite URL.
    for (const [role,page] of [['host',a],['joiner',b]] as const) {
      console.error(role,await page.locator('#state').innerText(),await page.locator('#pair-detail').innerText())
    }
    throw error
  }
}
test('responsive pairing views, validation, file and text staging',async({page},testInfo)=>{
  await page.setViewportSize({width:1380,height:920})
  await setup(page)
  await page.screenshot({path:testInfo.outputPath('desktop.png')})
  for(const width of [1024,768,390,320]){
    await page.setViewportSize({width,height:844})
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(width)
    if (width===390) await page.screenshot({path:testInfo.outputPath('mobile.png'),fullPage:true})
  }
  await btn(page,'My QR').click()
  await expect(page.locator('#my-qr')).toBeVisible()
  await btn(page,'Close').click()
  await btn(page,'Enter code').click()
  const field=page.getByLabel('Pairing code')
  await field.fill('bad-code')
  await btn(page,'Connect').click()
  await expect(page.locator('#notice')).toContainText('16-character')
  await field.fill(await page.locator('#code span').textContent() || '')
  await btn(page,'Connect').click()
  await expect(page.locator('#notice')).toContainText('other device')
  await btn(page,'Close').click()
  await btn(page,'Send text').click()
  await page.getByLabel('Message').fill('hello')
  await btn(page,'Add to transfer').click()
  await expect(btn(page,'Send file')).toBeDisabled()
  await btn(page,'Remove file 1').click()
  await expect(btn(page,'Choose files')).toBeVisible()
  await btn(page,'How it works').click()
  await expect(page.getByRole('dialog')).toContainText('256 MiB')
})

test('direct WebRTC, manual pairing, reject, bidirectional transfer, ZIP, disconnect',async({page:a,browser})=>{
  const b=await browser.newPage()
  const errors:string[]=[]
  for(const page of [a,b]) page.on('pageerror',e=>errors.push(e.message))
  await setup(a)
  await join(a,b)
  await btn(a,'Send text').click()
  await a.getByLabel('Message').fill('no thank you')
  await btn(a,'Add to transfer').click()
  await btn(a,'Send file').click()
  await btn(b,'Decline').click()
  await expect(a.getByText(/Declined/)).toBeVisible()
  const bytes = randomBytes(1024*1024+33)
  const second = Buffer.from('✓ 📁')
  await b.locator('#files').setInputFiles([bytes,second].map(buffer=>({name:'same.bin',mimeType:'application/octet-stream',buffer})))
  await btn(b,'Send files').click()
  await expect(btn(a,'Save ZIP')).toHaveCount(0)
  await btn(a,'Accept').click()
  const result = unzipSync(await download(a,'Save ZIP'))
  expect(hash(result['same.bin'])).toEqual(hash(bytes))
  expect(hash(result['2-same.bin'])).toEqual(hash(second))
  await btn(a,'Send text').click()
  await a.getByLabel('Message').fill('नमस्ते 🚀\ntransfer')
  await btn(a,'Add to transfer').click()
  await btn(a,'Send file').click()
  await btn(b,'Accept').click()
  expect((await download(b,'Save file')).toString()).toBe('नमस्ते 🚀\ntransfer')
  await btn(b,'Clear finished').click()
  await b.getByRole('dialog').getByRole('button',{name:'Clear finished'}).click()
  await expect(b.locator('#empty')).toBeVisible()
  await btn(b,'Disconnect').click()
  await expect(a.locator('#state')).toHaveText('Disconnected')
  expect(errors).toEqual([])
  await b.close()
})

test('scan the visible QR code with synthetic camera input',async({page:a,browser})=>{
  await setup(a)
  // Read the visible pixels, so a cropped/scaled CSS box cannot pass.
  const screenshot=await a.locator('#qr').screenshot()
  const pixels='data:image/png;base64,'+screenshot.toString('base64')
  const b=await browser.newPage({viewport:mobile})
  await b.addInitScript((url)=>{
    navigator.mediaDevices.getUserMedia = async () => {
      const image=new Image()
      image.src=url
      await image.decode()
      const canvas=document.createElement('canvas')
      canvas.width=canvas.height=512
      const g=canvas.getContext('2d')!
      setInterval(()=>{
        g.fillStyle='white'
        g.fillRect(0,0,512,512)
        g.drawImage(image,157,157)
      },60)
      return canvas.captureStream(15)
    }
  },pixels)
  await setup(b)
  await btn(b,'Scan QR').click()
  await Promise.all([paired(a),paired(b)])
  expect(b.url()).not.toContain('#')
  await b.close()
})

test('invite link, pause, transport loss, recovery and byte-exact save',async({page:a,browser})=>{
  await a.addInitScript(()=>{
    const original=RTCPeerConnection.prototype.createDataChannel
    RTCPeerConnection.prototype.createDataChannel=function(...args) {
      const channel=original.apply(this,args)
      window.addEventListener('test-outage',()=>channel.close(),{once:true})
      return channel
    }
  })
  const b=await browser.newPage({viewport:mobile})
  await setup(b)
  const code=(await b.locator('#code span').textContent())!.replaceAll('-','')
  await a.goto('./#join='+code)
  await Promise.all([paired(a),paired(b)])
  expect(a.url()).not.toContain(code)
  const buffer=randomBytes(12*1024*1024+123)
  await a.locator('#files').setInputFiles({name:'data.bin',mimeType:'application/octet-stream',buffer})
  await btn(a,'Send file').click()
  await btn(b,'Accept').click()
  await expect(a.getByRole('progressbar')).not.toHaveAttribute('value','0')
  await btn(a,'Pause').click()
  await expect(b.getByText(/Paused by other/)).toBeVisible()
  await a.evaluate(()=>window.dispatchEvent(new Event('test-outage')))
  await expect(a.locator('#state')).toHaveText('Reconnecting')
  await Promise.all([paired(a),paired(b)])
  await btn(a,'Resume').click()
  expect(hash(await download(b,'Save file'))).toEqual(hash(buffer))
  await b.close()
})


test('camera denial, manual fallback and cancelling pending requests', async({page:a,browser})=>{
  const b=await browser.newPage({viewport:mobile})
  await setup(a)
  await setup(b)
  await btn(b,'Scan QR').click()
  await expect(b.locator('#camera-note')).toContainText('Camera unavailable')
  await b.getByRole('dialog').getByRole('button',{name:'Enter code'}).click()
  await b.getByLabel('Pairing code').fill(await a.locator('#code span').innerText())
  await btn(b,'Connect').click()
  await paired(a)
  await a.locator('#files').setInputFiles({name:'empty.txt',mimeType:'text/plain',buffer:Buffer.alloc(0)})
  await btn(a,'Send file').click()
  await expect(btn(b,'Accept')).toBeVisible()
  await btn(a,'Cancel').click()
  await expect(b.getByText(/Cancelled/)).toBeVisible()
  await expect(btn(b,'Save file')).toHaveCount(0)
  await b.close()
})

test('offline launch caches only static files',async({page,context,baseURL,browserName})=>{
  await setup(page)
  await page.evaluate(async()=>{ await navigator.serviceWorker.ready })
  await page.reload()
  await ready(page)
  await context.setOffline(true)
  await expect(page.locator('#offline')).toBeVisible()
  const cold=await context.newPage()
  if (browserName === 'webkit') {
    // Playwright's WebKit blocks offline navigation before service worker
    // dispatch. Serve the same bytes from a disposable origin and kill it.
    await context.setOffline(false)
    const root = new URL(baseURL!)
    const server = createServer(async (req,res)=>{
      try {
        const url = new URL(req.url!,root)
        if (!url.href.startsWith(root.href)) { res.writeHead(404).end(); return }
        const remote = await page.request.get(url.href)
        res.writeHead(remote.status(),{'Content-Type':remote.headers()['content-type'], 'Cache-Control':'no-store'})
        res.end(await remote.body())
      } catch { res.writeHead(502).end() }
    })
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const address=server.address()
    if (!address || typeof address==='string') throw new Error('No loopback port')
    const local='http://127.0.0.1:'+address.port+root.pathname
    try {
      await page.goto(local)
      await page.evaluate(async()=>{await navigator.serviceWorker.ready})
    } finally {
      server.close()
      server.closeAllConnections()
    }
    await cold.goto(local)
  } else {
    await cold.goto('./')
    await expect(cold.locator('#offline')).toBeVisible()
  }
  await btn(cold,'Send text').click()
  await expect(cold.getByLabel('Message')).toBeVisible()
  const cached=await cold.evaluate(async()=>{
    const keys=await caches.keys()
    return (await (await caches.open(keys[0])).keys()).map(req=>req.url)
  })
  expect(cached).toContain(cold.url()+'index.html')
  expect(cached.every(url=>url.startsWith(cold.url()) && !url.includes('#'))).toBeTruthy()
  await context.setOffline(false)
})
