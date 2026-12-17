import QRCode from 'qrcode'
import { $, copy, dialog, escapeText, icon, modal, notice, type Icon } from './view'
import { DeviceLink, formatCode, generateCode, normalizeCode, type LinkState } from './link'
import { TransferEngine } from './transfer'
import { endTransfers, hasActive, updateTransfer } from './history'

const PUBLIC = 'https://proelecttro.github.io/dropsend/'
const base = window.DropSendAndroid ? PUBLIC : new URL('./', location.href).href
const label = $('#state')
const detail = $('#pair-detail')
let link: DeviceLink | undefined
let code = ''
let state: LinkState = 'closed'
let role: 'join' | 'host'
let current: TransferEngine
let onChange: () => void
let stopCamera: (()=>void) | undefined
let pairingDialog = false
export function connected() { return state === 'connected' }
export function offer(files:File[]) { return current.offer(files) }

function minutes() {
  const remaining = Math.max(0, Math.ceil(((link?.expiresAt ?? 0)-Date.now())/1000))
  return Math.floor(remaining/60)+':'+String(remaining%60).padStart(2,'0')
}
function refresh() {
  if (state!=='waiting') return
  label.textContent = 'Ready · '+minutes()
  if ($('#countdown')) $('#countdown').textContent = 'Expires in '+minutes()
}

const inviteURL = () => base+'#join='+code
function draw(canvas: HTMLCanvasElement) {
  void QRCode.toCanvas(canvas,inviteURL(),{width:420,margin:3,color:{dark:'#142c25',light:'#ffffff00'}})
    .catch(()=>notice('Use the pairing code instead.'))
}
function panel(image:Icon, heading:string, body:string, controls:string) {
  detail.innerHTML = `<span class="signal">${icon(image)}</span><h3>${heading}</h3>
    <p>${escapeText(body)}</p><div class="actions">${controls}</div>`
}
function render(next: LinkState, reason?:string) {
  state = next
  const waiting = next==='waiting'
  const paired = connected()
  const closed = ['error','expired','closed'].includes(state)
  label.className = waiting || paired ? 'ready' : ''
  label.textContent = ({connecting:'Connecting', waiting:'Ready', connected:'Connected', reconnecting:'Reconnecting',
    error:'Unavailable',expired:'Expired',closed:'Disconnected'})[state]
  $('#pair-title').textContent = paired ? 'Device paired' : 'Pair a device'
  $('#invite').hidden = !waiting
  detail.hidden = waiting
  if (closed || paired) {
    if (pairingDialog) dialog.close()
    if (closed) endTransfers()
  }
  if (waiting) {
    refresh()
    draw($<HTMLCanvasElement>('#qr canvas'))
    $('#code span').textContent = formatCode(code)
    if ($('#my-qr')) showQR()
  } else if (paired) {
    panel('LaptopMinimalCheck','Ready to transfer',reason==='relay'
      ? 'Encrypted HTTPS relay · Keep both devices open. Mobile data usage applies.'
      : 'Direct connection · Keep both devices open while transferring.',
      '<button class="outline" id="disconnect">Disconnect</button>')
    $('#disconnect').onclick = disconnect
  } else if (closed) {
    const title = next==='expired'?'Code expired':next==='error'?'Could not pair':'Session ended'
    panel(next==='expired'?'Timer':'WifiOff',title,reason || 'Create a new code to pair again.',
      '<button id="retry" class="primary">New code</button><button class="outline" id="join-again">Enter code</button>')
    $('#retry').onclick = () => start()
    $('#join-again').onclick = enter
  } else {
    const reconnect = state==='reconnecting'
    panel('LoaderCircle',reconnect?'Restoring connection':'Connecting…',
      reconnect?'Keep both devices open to resume the transfer.':reason || 'Contacting the pairing service…',
      role==='join'||reconnect ? '<button class="outline" id="disconnect">Cancel</button>' :
      '<button class="outline" id="join-again">Enter code</button>')
    if ($('#disconnect')) $('#disconnect').onclick = disconnect
    if ($('#join-again')) $('#join-again').onclick = enter
  }
  onChange()
}

function start(invite?:string) {
  link?.close()
  role = invite ? 'join' : 'host'
  code = invite || generateCode()
  const engine = new TransferEngine(t=>{
    if (engine !== current) return
    updateTransfer(t,engine)
    onChange()
  })
  current = engine
  link = new DeviceLink(role, code, engine, render)
  link.start()
}

function disconnect() {
  if (!hasActive()) return start()
  modal('Disconnect device?', '<p>Active transfers will be cancelled. Completed files stay available until you close this session.</p><button id="confirm" class="primary">Disconnect</button>')
  $('#confirm').onclick = () => { dialog.close(); start() }
}

function parse(value:string) {
  const text = value.trim()
  if (text.startsWith('dropsend://join/')) return normalizeCode(text.slice('dropsend://join/'.length))
  for (const root of [base, PUBLIC]) {
    if (text.startsWith(root+'#join=')) return normalizeCode(text.slice(root.length + 6))
  }
  return normalizeCode(text)
}

function join(input:string) {
  const value = parse(input)
  if (!value) return notice('Enter a 16-character code or a DropSend invite link.')
  if (connected() || state==='reconnecting') return notice('Disconnect the paired device first.')
  if (role==='host' && value===code) return notice('Enter the code shown on the other device.')
  if (dialog.open) dialog.close()
  start(value)
}

export function showQR() {
  if (state!=='waiting') return notice('Wait for a new pairing code.')
  pairingDialog = true
  modal('My QR code',`<p>Scan this code with the other device. Only share the invitation with someone you trust.</p>
    <div class="qr"><canvas id="my-qr" aria-label="Pairing QR code"></canvas></div>
    <button class="subtle code" id="manual-copy">${formatCode(code)} ${icon('Copy')}</button>
    <p id="countdown"></p>
    <button class="primary" id="mobile-copy">${icon('Link')}Copy link</button>`)
  draw($<HTMLCanvasElement>('#my-qr'))
  $('#manual-copy').onclick = () => copy(formatCode(code))
  $('#mobile-copy').onclick = () => copy(inviteURL())
  refresh()
}

function enter() {
  stopCamera?.()
  pairingDialog = true
  modal('Enter code',`<form><p>Enter the code shown on the other device or paste its invite link.</p>
    <input aria-label="Pairing code" autocomplete="off" spellcheck="false" autocapitalize="characters" autofocus placeholder="XXXX-XXXX-XXXX-XXXX" required maxlength="256">
    <button class="primary">Connect</button>
    <button type="button" id="camera" class="outline">${icon('ScanLine')}Scan QR code</button></form>`)
  const input = $<HTMLInputElement>('dialog input')
  input.focus()
  $('dialog form').onsubmit = event => { event.preventDefault(); join(input.value) }
  $('#camera').onclick = scan
}

async function scan() {
  pairingDialog = true
  modal('Scan QR code',`<p id="camera-note">Point your camera at the QR code on the other device.</p>
    <video muted playsinline autoplay></video><button class="outline" id="manual">Enter code</button>`)
  $('#manual').onclick = enter
  const video = $<HTMLVideoElement>('video')
  let stream: MediaStream | undefined
  let cancelled = false
  stopCamera = () => {
    cancelled = true
    stream?.getTracks().forEach(track=>track.stop())
    video.srcObject = null
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'},audio:false})
    if (cancelled) return stream.getTracks().forEach(track=>track.stop())
    video.srcObject = stream
    const {default:decode} = await import('jsqr')
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d',{willReadFrequently:true})!
    function read() {
      if (cancelled) return
      if (video.videoWidth && video.readyState>=2) {
        const scale = Math.min(1,720/Math.max(video.videoWidth,video.videoHeight))
        canvas.width = video.videoWidth * scale
        canvas.height = video.videoHeight * scale
        context.drawImage(video,0,0,canvas.width,canvas.height)
        const data = context.getImageData(0,0,canvas.width,canvas.height)
        const qr = decode(data.data,data.width,data.height,{inversionAttempts:'dontInvert'})
        if (qr) {
          const other = parse(qr.data)
          if (other && other !== code) return join(other)
          $('#camera-note').textContent = 'Scan a valid DropSend code from another device.'
        }
      }
      window.setTimeout(read,160)
    }
    read()
  } catch {
    if (cancelled) return
    stopCamera()
    video.hidden = true
    $('#camera-note').textContent = 'Camera unavailable. Allow camera access or enter a pairing code.'
  }
}

export function setupPairing(callback:()=>void) {
  onChange = callback
  dialog.addEventListener('close',()=>{ stopCamera?.(); stopCamera=undefined; pairingDialog=false })
  $('#show').onclick = showQR
  $('#scan').onclick = scan
  $('#enter').onclick = enter
  $('#copy').onclick = () => copy(inviteURL())
  $('#code').onclick = () => copy(formatCode(code))
  window.setInterval(refresh,1000)
  function incomingURL() {
    if (!location.hash.startsWith('#join=')) return false
    const input = location.hash.slice(6)
    history.replaceState(null,'',location.pathname)
    if (normalizeCode(input)) { join(input); return true }
    notice('Invalid invitation. Enter a new code.')
    return false
  }
  window.addEventListener('hashchange',incomingURL)
  if (!incomingURL()) start()
  window.DropSendAndroid?.onLink(join)
}
