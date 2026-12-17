import { Relay, relayPath } from './relay'
import { Peer, type DataConnection, type PeerJSOption } from 'peerjs'

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const INVITE_MS = 10 * 60_000
const MAX_FRAME = 32_768
const text = new TextEncoder()
const curve = { name: 'ECDH', namedCurve: 'P-256' }
const PUBLIC_BYTES = 65 // SEC1 uncompressed P-256 point
const HELLO_BYTES = PUBLIC_BYTES + 32 // new random challenge on each transport
const READY = 1, DATA = 2, BYE = 3
type Role = 'host' | 'join'
type Timer = ReturnType<typeof setTimeout>
type Send = (frame: Uint8Array) => Promise<void>
interface Engine {
  attach(send: Send): void
  detach(): void
  receive(frame: Uint8Array): void
}
export type LinkState = 'connecting' | 'waiting' | 'connected' | 'reconnecting' | 'expired' | 'error' | 'closed'

export function generateCode(): string {
  // 16 independent, uniformly sampled base32 symbols = 80 bits.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => ALPHABET[n & 31]).join('')
}

export function normalizeCode(input: string): string {
  const code = input.replace(/[\s-]/g, '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1')
  return code.length === 16 && [...code].every(c => ALPHABET.includes(c)) ? code : ''
}

export function formatCode(code: string): string {
  return code.replace(/(.{4})(?=.)/g, '$1-')
}

function signalOptions(): PeerJSOption {
  const custom = import.meta.env.VITE_SIGNAL_URL
  const server = custom ? new URL(custom) : null
  const secure = !server || server.protocol === 'https:' || server.protocol === 'wss:'
  return {
    ...(server && { host: server.hostname, port: Number(server.port) || (secure ? 443 : 80), path: server.pathname }),
    secure,
    // Direct ICE first. HTTPS fallback is handled after signaling.
    config: { iceServers: server ? [] : [{ urls: 'stun:stun.l.google.com:19302' }] },
  }
}

// PeerServer sees a rendezvous ID, never the invite code. The ID alone grants
// no access. A new in-memory ECDH key pair identifies each end of the link.
async function identity(code: string) {
  const digest = await crypto.subtle.digest('SHA-256', text.encode('dropsend/v1/id/' + code))
  const id = 'ds-' + Array.from(new Uint8Array(digest, 0, 16), n => n.toString(16).padStart(2, '0')).join('')
  const keys = await crypto.subtle.generateKey(curve, false, ['deriveBits'])
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))
  return { id, publicKey, privateKey: keys.privateKey }
}

type Identity = Awaited<ReturnType<typeof identity>>

// Bind the code, both public keys and fresh challenges to two independent
// directional traffic keys. Never resume a counter across RTC connections.
async function trafficKeys(role: Role, code: string, privateKey: CryptoKey, local: Uint8Array, remote: Uint8Array) {
  const other = await crypto.subtle.importKey('raw', remote.slice(0, PUBLIC_BYTES), curve, false, [])
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: other }, privateKey, 256)
  const ikm = new Uint8Array([...new Uint8Array(shared), ...text.encode(code)])
  const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey'])
  const salt = new Uint8Array(role === 'host' ? [...local, ...remote] : [...remote, ...local])
  const derive = (sender: Role) => crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: text.encode('dropsend/v1/' + sender) },
    base, { name: 'AES-GCM', length: 256 }, false, [sender === role ? 'encrypt' : 'decrypt'],
  )
  return { tx: await derive(role), rx: await derive(role === 'host' ? 'join' : 'host') }
}

function counter(sequence: number) {
  if (sequence >= 2 ** 32) throw new Error('Frame limit reached')
  const iv = new Uint8Array(12)
  new DataView(iv.buffer).setUint32(8, sequence)
  return { name: 'AES-GCM', iv }
}

// Use RTC's low-water event instead of repeatedly polling or growing a JS queue.
async function write(channel: RTCDataChannel, buffer: ArrayBuffer) {
  if (channel.readyState !== 'open') throw new Error('Channel closed')
  if (channel.bufferedAmount > 1_048_576) {
    channel.bufferedAmountLowThreshold = 262_144
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timeout)
        channel.removeEventListener('bufferedamountlow', drained)
        channel.removeEventListener('close', stopped)
      }
      const drained = () => { done(); resolve() }
      const stopped = () => { done(); reject(new Error('Channel stalled')) }
      const timeout = setTimeout(stopped, 15_000)
      channel.addEventListener('bufferedamountlow', drained)
      channel.addEventListener('close', stopped)
    })
  }
  channel.send(buffer)
}

/** One DeviceLink survives brief network interruptions. Never reuse across invites. */
export class DeviceLink {
  readonly expiresAt = Date.now() + INVITE_MS
  private readonly role: Role
  private readonly code: string
  private readonly engine: Engine
  private readonly update: (state: LinkState, detail?: string) => void
  private state?: LinkState
  private me?: Identity
  private pinned?: Uint8Array
  private peer?: Peer
  private relay?: Relay
  private connection?: DataConnection
  private goodbye?: () => Promise<void>
  private deadline?: Timer
  private timeout?: Timer
  private retry?: Timer
  private failures = 0
  private stopped = false

  constructor(role: Role, code: string, engine: Engine, update: (state: LinkState, detail?: string) => void) {
    this.code = normalizeCode(code)
    if (!this.code) throw new Error('Enter the 16-character pairing code.')
    this.role = role
    this.engine = engine
    this.update = update
  }

  private change(state: LinkState, message?: string) {
    if (state !== this.state) {
      this.state = state
      this.update(state, message)
    }
  }

  start() {
    if (this.state) return
    this.change('connecting')
    if (this.stopped) return
    if (!globalThis.crypto?.subtle || typeof RTCPeerConnection === 'undefined') {
      this.finish('error', 'Open DropSend over HTTPS in a browser with WebRTC support.')
      return
    }
    this.deadline = this.role === 'host'
      ? setTimeout(() => this.finish('expired', 'This invitation expired. Create a new code.'), this.expiresAt - Date.now())
      : setTimeout(() => this.finish('error', 'Pairing timed out. Check both connections and try a fresh code.'), 40_000)
    identity(this.code).then(me => {
      this.me = me
      this.connect()
    }).catch(() => this.finish('error', 'Could not start an encrypted connection.'))
  }

  close() {
    this.finish('closed')
  }

  private finish(state: 'error' | 'expired' | 'closed', detail?: string) {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.deadline)
    clearTimeout(this.retry)
    clearTimeout(this.timeout)
    const peer = this.peer
    this.peer = undefined
    this.connection = undefined
    if (this.state === 'connected') this.engine.detach()
    const relay=this.relay
    this.relay=undefined
    if (relay && (!this.goodbye || detail)) relay.close()
    if (this.goodbye && !detail) {
      // Allow a deliberate disconnect to reach the other side. A crashed or
      // suspended tab instead triggers automatic recovery there.
      const timer = setTimeout(() => { relay?.close(); peer?.destroy() }, relay ? 5000 : 1000)
      this.goodbye().then(()=>relay?.finish()).catch(() => {}).finally(() => {
        clearTimeout(timer)
        relay?.close()
        setTimeout(() => peer?.destroy(), 200)
      })
    } else peer?.destroy()
    this.goodbye = undefined
    this.me = undefined
    this.change(state, detail)
  }

  private reconnect() {
    if (this.stopped || this.retry) return
    clearTimeout(this.timeout)
    const peer = this.peer
    this.peer = undefined
    this.connection = undefined
    this.goodbye = undefined
    this.relay?.close()
    this.relay = undefined
    peer?.destroy()
    if (this.state === 'connected') {
      this.engine.detach()
      this.deadline = setTimeout(() => this.finish('error', 'Lost contact with the paired device. Pair again to restart.'), 120_000)
    }
    this.change(this.pinned ? 'reconnecting' : 'connecting')
    // Let the host restore its listener before the joiner retries.
    const delay = Math.min(8000, (this.role === 'host' ? 350 : 800) * 2 ** this.failures++)
    this.retry = setTimeout(() => {
      this.retry = undefined
      this.connect()
    }, delay)
  }

  private connect() {
    if (!this.me || this.stopped) return
    const me = this.me
    const host = this.role === 'host'
    const peer = this.peer = new Peer(host ? me.id : 'ds-guest-' + generateCode(), signalOptions())
    const retry = () => {
      // A disconnected signaling socket need not interrupt a working RTC link.
      if (peer === this.peer && this.state !== 'connected') this.reconnect()
    }
    this.timeout = setTimeout(retry, 12_000)
    peer.on('error', error => {
      if (peer !== this.peer || this.state === 'connected') return
      if (this.connection && error.type==='webrtc') return
      if (error.type === 'browser-incompatible') this.finish('error', 'This browser cannot open a WebRTC connection.')
      else if (error.type === 'peer-unavailable' && !this.pinned && this.failures > 0) {
        this.finish('error', 'Device unavailable. Check the code and keep the invitation open.')
      } else if (!this.pinned && this.failures >= 3) {
        this.finish('error', 'Pairing is unavailable. Check your connection and retry.')
      } else retry()
    })
    peer.on('disconnected', retry)
    peer.on('close', () => { if (peer === this.peer) this.reconnect() })
    peer.on('call', call => call.close())
    peer.on('connection', connection => {
      if (!host || peer !== this.peer || this.connection || connection.serialization !== 'raw' || !connection.reliable) {
        connection.close()
        return
      }
      this.negotiate(connection, me)
    })
    peer.on('open', () => {
      if (peer !== this.peer) return
      clearTimeout(this.timeout)
      if (host) {
        this.failures = 0
        if (!this.pinned) this.change('waiting')
      } else {
        const connection = peer.connect(me.id, { reliable: true, serialization: 'raw', metadata:{fallback:true} })
        if (connection) this.negotiate(connection, me)
      }
    })
  }

  private negotiate(connection: DataConnection, me: Identity) {
    this.connection = connection
    let generation = 0
    const current = () => this.connection === connection
    const drop = () => { if (current()) this.reconnect() }
    const fallback = async () => {
      if (!current() || this.relay || this.state==='connected') return
      if (!connection.metadata?.fallback || !connection.connectionId) return drop()
      const id = ++generation
      clearTimeout(this.timeout)
      this.timeout = setTimeout(drop, 26_000)
      this.change(this.pinned?'reconnecting':'connecting', 'Trying encrypted HTTPS relay…')
      const path = await relayPath(this.code,connection.connectionId)
      if (!current() || id!==generation) return
      const relay=this.relay=new Relay(path,this.role==='host',drop)
      const receive=this.handshake(me,()=>current() && this.relay===relay,drop,
        data=>relay.send(data),'relay')
      relay.start(receive)
    }
    const failed = () => {
      if (!current() || this.relay) return
      if (this.state==='connected' || !connection.metadata?.fallback) drop()
      else if (generation===0) void fallback().catch(drop)
    }
    this.timeout=setTimeout(()=>void fallback().catch(drop),7000)
    connection.on('close',failed)
    connection.on('error',failed)
    connection.on('iceStateChanged', state => {
      if (!current() || this.relay || this.state !== 'connected') return
      clearTimeout(this.timeout)
      if (state === 'disconnected') this.timeout = setTimeout(drop, 4_000)
    })
    let receive: ((buffer:ArrayBuffer)=>Promise<void>) | undefined
    let queuedBytes=0
    let incoming=Promise.resolve()
    const open = () => {
      if (!current() || generation || receive) return
      receive=this.handshake(me,()=>current() && generation===0,failed,
        data=>write(connection.dataChannel,data),'direct')
    }
    connection.on('open',open)
    connection.on('data', data => {
      if (!current() || generation) return
      if (!receive && connection.dataChannel?.readyState==='open') open()
      if (!receive || !(data instanceof ArrayBuffer) || data.byteLength > MAX_FRAME + 17 ||
          (queuedBytes += data.byteLength + 64) > 4 * 1024 * 1024) return drop()
      incoming=incoming.then(()=>receive!(data)).catch(failed).finally(()=>{ queuedBytes-=data.byteLength+64 })
    })
  }

  private handshake(me:Identity,current:()=>boolean,drop:()=>void,writeFrame:(data:ArrayBuffer)=>Promise<void>,route:'direct'|'relay') {
    const hello = crypto.getRandomValues(new Uint8Array(HELLO_BYTES))
    hello.set(me.publicKey)
    void writeFrame(hello.buffer).catch(drop)
    let keys: Awaited<ReturnType<typeof trafficKeys>>
    let remoteKey: Uint8Array
    let tx = 0, rx = 0
    // WebCrypto operations are asynchronous. Serialize in both directions so
    // overlapping offers, ACKs and file chunks can never overtake one another.
    let outgoing = Promise.resolve()

    const send = (kind: number, frame?: Uint8Array) => {
      outgoing = outgoing.then(async () => {
        if (!current() && kind !== BYE) throw new Error('Channel replaced')
        const payload = new Uint8Array(1 + (frame?.length ?? 0))
        payload[0] = kind
        if (frame) payload.set(frame, 1)
        const encrypted = await crypto.subtle.encrypt(counter(tx++), keys.tx, payload)
        await writeFrame(encrypted)
      })
      void outgoing.catch(drop)
      return outgoing
    }
    const read = async (buffer: ArrayBuffer) => {
      if (!current()) return
      if (!keys) {
        if (buffer.byteLength !== HELLO_BYTES) throw new Error('Invalid handshake')
        const remote = new Uint8Array(buffer)
        remoteKey = remote.slice(0, PUBLIC_BYTES)
        if (this.pinned?.some((byte, i) => byte !== remoteKey[i])) throw new Error('Device changed')
        keys = await trafficKeys(this.role, this.code, me.privateKey, hello, remote)
        if (current()) await send(READY)
        return
      }
      const payload = new Uint8Array(await crypto.subtle.decrypt(counter(rx++), keys.rx, buffer))
      if (!current()) return
      if (this.state !== 'connected') {
        if (payload.length !== 1 || payload[0] !== READY) throw new Error('Invalid proof')
        if (!this.pinned && Date.now() >= this.expiresAt) return this.finish('expired', 'This invitation expired.')
        clearTimeout(this.timeout)
        clearTimeout(this.deadline)
        this.pinned = remoteKey
        this.failures = 0
        this.goodbye = () => send(BYE)
        this.engine.attach(frame => send(DATA, frame))
        this.change('connected',route)
      } else if (payload.length === 1 && payload[0] === BYE) {
        this.finish('closed', 'The other device disconnected.')
      } else if (payload.length > 1 && payload[0] === DATA) {
        await this.engine.receive(payload.subarray(1))
      } else throw new Error('Unexpected frame')
    }
    return (data:ArrayBuffer) => read(data).catch(()=>{
      if (!current()) return
      if (this.state==='connected') this.finish('error','Received invalid data. Pair again to restart.')
      // Both endpoints must abandon a broken direct handshake consistently.
      // Fallback creates fresh challenges and requires a new valid proof.
      else if (route==='relay' && !this.pinned && this.role==='join') this.finish('error','Could not verify the invitation.')
      else drop()
    })
  }
}
