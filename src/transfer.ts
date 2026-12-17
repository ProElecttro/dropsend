import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'

export const MAX_FILES = 1000
const PAGE = 100

export type Direction = 'send' | 'receive'
export type TransferStatus = 'offered' | 'transferring' | 'paused' | 'completed' | 'declined' | 'cancelled' | 'failed'
export interface TransferFile {
  name: string
  size: number
  sha256?: string
  file?: File
}
export interface Transfer {
  id: string
  direction: Direction
  status: TransferStatus
  files: TransferFile[]
  bytes: number
  total: number
  rate: number
  pausedByMe: boolean
  pausedByPeer: boolean
  error?: string
}

// Reliable, ordered channel. Control frames are UTF-8 JSON. Binary frames have
// a tag, 16-byte batch ID, file index and big-endian offset. Preserve the
// original layout for small transfers and widen both fields for large batches.
const FRAME = 32768
const HEADER = 22
const WIDE_HEADER = 27
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
type Send = (frame: Uint8Array) => Promise<void>
type Link = { send: Send; queue: Promise<void> }
type Stop = 'cancelled' | 'declined' | 'failed'
type Hash = ReturnType<typeof sha256.create>

interface Batch extends Transfer {
  header: number
  index: number
  offset: number
  hash: Hash
  // On reconnect the receiver can be anywhere between the last acknowledged
  // byte and the last sent byte. Keep hash states for just this sliding window.
  checkpoints: Map<number, Hash>
  sent: number
  acknowledged: number
  chunks: ArrayBuffer[]
  parts: Blob[]
  synced: boolean
  pumping?: Link
  timestamp: number
  measured: number
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid transfer frame')
}

function safeName(raw: string): string {
  let clean = raw.slice(0, 512).normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}<>:"/\\|?*]/gu, '_')
    .replace(/^[.\s]+|[.\s]+$/gu, '')
  if (Object.hasOwn(Object.prototype, clean) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean))
    clean = '_' + clean
  let name = ''
  let length = 0
  for (const ch of clean) {
    length += encoder.encode(ch).length
    if (length > 180) break
    name += ch
  }
  return name.replace(/[.\s]+$/u, '') || 'file'
}

function manifest(input: unknown): TransferFile[] {
  if (!Array.isArray(input) || !input.length || input.length > MAX_FILES)
    throw new Error(`Choose between 1 and ${MAX_FILES} files.`)
  let total = 0
  return input.map(item => {
    check(typeof item?.name === 'string' && Number.isSafeInteger(item.size) && item.size >= 0)
    total += item.size
    check(Number.isSafeInteger(total))
    return { name: safeName(item.name), size: item.size }
  })
}

function createBatch(id: string, direction: Direction, files: TransferFile[]): Batch {
  return {
    id, direction, files, status: 'offered', bytes: 0, total: files.reduce((sum, f) => sum + f.size, 0),
    pausedByMe: false, pausedByPeer: false, rate: 0, measured: 0, timestamp: performance.now(),
    header: files.length > 256 || files.some(f => f.size > 0xffffffff) ? WIDE_HEADER : HEADER,
    index: 0, offset: 0, sent: 0, acknowledged: 0, hash: sha256.create(), checkpoints: new Map(),
    parts: [], chunks: [], synced: false,
  }
}

function active(batch: Batch) {
  return batch.status === 'offered' || batch.status === 'transferring' || batch.status === 'paused'
}

/** One engine per authenticated peer. Keep both engines alive across link loss. */
export class TransferEngine {
  private outgoing?: Batch
  private incoming?: Batch
  private link?: Link
  private pages?: {id:string; files:TransferFile[]}

  constructor(private readonly update: (transfer: Transfer) => void) {}

  attach(send: Send) {
    this.detach()
    this.link = { send, queue: Promise.resolve() }
    const batch = this.outgoing
    if (!batch) return
    if (active(batch)) this.advertise(batch)
    else if (batch.status === 'cancelled' || batch.status === 'failed')
      this.control(batch, 'stop', { reason: batch.status })
  }

  detach() {
    this.pages = undefined
    this.link = undefined
    for (const batch of [this.outgoing, this.incoming]) {
      if (!batch || !active(batch)) continue
      batch.synced = false
      this.publish(batch)
    }
  }

  offer(files: readonly File[]): string {
    if (!this.link) throw new Error('Connect a device before sending.')
    if (this.outgoing && active(this.outgoing)) throw new Error('Finish the current transfer first.')
    const id = bytesToHex(crypto.getRandomValues(new Uint8Array(16)))
    const batch = createBatch(id, 'send', manifest(files))
    batch.files.forEach((f, i) => { f.file = files[i] })
    this.outgoing = batch
    this.advertise(batch)
    this.publish(batch)
    return id
  }

  accept(id: string) {
    const b = this.incoming
    if (b?.id !== id || b.status !== 'offered') return
    b.status = b.pausedByPeer ? 'paused' : 'transferring'
    if (b.synced) this.ready(b)
    this.publish(b)
  }

  decline(id: string) {
    const b = this.incoming
    if (b?.id === id && b.status === 'offered') this.stop(b, 'declined')
  }

  cancel(id: string) {
    const b = this.find(id)
    if (b && active(b)) this.stop(b, 'cancelled')
  }

  pause(id: string) { this.setPause(id, true) }
  resume(id: string) { this.setPause(id, false) }

  private setPause(id: string, paused: boolean) {
    const b = this.find(id)
    if (!b || !active(b) || b.status === 'offered' || b.pausedByMe === paused) return
    b.pausedByMe = paused
    if (b.direction === 'send' || b.synced) this.control(b, 'pause', { paused })
    this.refresh(b)
  }

  private refresh(b: Batch) {
    b.status = b.pausedByMe || b.pausedByPeer ? 'paused' : 'transferring'
    this.publish(b)
    if (b.direction === 'send') void this.pump(b)
  }

  private find(id: string) {
    if (this.outgoing?.id === id) return this.outgoing
    if (this.incoming?.id === id) return this.incoming
  }

  private publish(b: Batch, progress = false) {
    const now = performance.now()
    const elapsed = now - b.timestamp
    if (progress && elapsed < 100) return
    b.rate = progress ? (b.bytes - b.measured) * 1000 / elapsed : 0
    b.measured = b.bytes
    b.timestamp = now
    const { id, direction, status, bytes, total, rate, pausedByMe, pausedByPeer, error } = b
    const files = b.files.map(({ name, size, sha256, file }) =>
      direction === 'receive' && status === 'completed' ? { name, size, sha256, file } : { name, size, sha256 })
    this.update({ id, direction, status, files, bytes, total, rate, pausedByMe, pausedByPeer, error })
  }

  private stop(b: Batch, reason: Stop, error?: string) {
    this.control(b, 'stop', { reason })
    this.finish(b, reason, error)
  }

  private finish(b: Batch, status: Stop | 'completed', error?: string) {
    b.status = status
    b.error = error
    b.chunks = []
    b.parts = []
    b.hash.destroy()
    b.checkpoints.clear()
    this.publish(b)
    // Keep the terminal receipt for reconnection, but let the UI own any Files.
    for (const f of b.files) delete f.file
  }

  private enqueue(frame: Uint8Array) {
    const link = this.link
    if (!link) return
    link.queue = link.queue.then(() => {
      if (link === this.link) return link.send(frame)
    }).catch(() => {
      if (link === this.link) this.detach()
    })
    return link.queue
  }

  private control(b: Batch, kind: string, fields = {}) {
    return this.enqueue(encoder.encode(JSON.stringify({ kind, id: b.id, ...fields })))
  }

  private advertise(b: Batch) {
    const files = b.files.map(({ name, size }) => ({ name, size }))
    for (let start=0; start<files.length; start+=PAGE) {
      this.control(b, 'offer', { files:files.slice(start,start+PAGE), start, more:start+PAGE<files.length, paused:b.pausedByMe })
    }
  }

  private ready(b: Batch) {
    this.control(b, 'ready', { index: b.index, offset: b.offset, paused: b.pausedByMe })
  }

  /** Throws on protocol violations. The caller should close that link. */
  receive(frame: Uint8Array) {
    check(this.link && frame.length > 0 && frame.length <= FRAME)
    if (frame[0] === 1 || frame[0] === 2) return this.data(frame)
    check(frame[0] === 123)
    const msg = JSON.parse(decoder.decode(frame))
    const { kind, id, paused, reason, bytes, index, offset } = msg
    check(typeof id === 'string' && /^[0-9a-f]{32}$/.test(id))
    if (kind === 'offer') {
      const start = msg.start ?? 0
      const page = manifest(msg.files)
      check(page.length <= PAGE && typeof paused === 'boolean')
      check(msg.more === undefined || typeof msg.more === 'boolean')
      if (start===0) {
        check(!this.pages)
        this.pages={id,files:[]}
      }
      const pages=this.pages
      check(pages?.id === id && start === pages.files.length && start + page.length <= MAX_FILES)
      pages.files.push(...page)
      if (msg.more === true) {
        check(page.length === PAGE && pages.files.length < MAX_FILES)
        return
      }
      this.pages=undefined
      return this.incomingOffer(id,manifest(pages.files),paused)
    }
    check(['ready', 'ack', 'end', 'pause', 'stop', 'done'].includes(kind))
    const b = this.find(id)
    // In-flight messages can arrive after local cancellation or a new batch.
    if (!b || !active(b)) return
    if (kind === 'stop') {
      check(reason === 'failed' || reason === 'cancelled' ||
        (reason === 'declined' && b.direction === 'send' && b.status === 'offered'))
      this.finish(b, reason, reason === 'failed' ? 'The other device could not read or verify the files.' : undefined)
    } else if (kind === 'pause') {
      check(b.status !== 'offered' && typeof paused === 'boolean')
      b.pausedByPeer = paused
      this.refresh(b)
    } else if (kind === 'end') {
      check(b.direction === 'receive' && b.synced && b.status !== 'offered' && b.index === index)
      this.verify(b, msg.sha256)
    } else {
      check(b.direction === 'send')
      if (kind === 'ready') {
        check(!b.synced && typeof paused === 'boolean')
        check(Number.isInteger(index) && index >= 0 && index < b.files.length)
        const file = b.files[index]!
        check(Number.isInteger(offset) && offset >= 0 && offset <= file.size)
        check(offset === file.size || offset % (FRAME - b.header) === 0)
        const received = b.files.slice(0, index).reduce((sum, f) => sum + f.size, offset)
        check(index <= b.index && received >= b.bytes && received <= b.sent)
        const hash = offset ? b.checkpoints.get(received) : sha256.create()
        check(hash)
        b.hash = hash.clone()
        b.sent = b.bytes = received
        b.offset = offset
        b.index = index
        b.synced = true
        b.pausedByPeer = paused
        this.refresh(b)
      } else if (kind === 'ack') {
        check(b.synced && Number.isInteger(bytes) && bytes >= b.bytes && bytes <= b.sent)
        b.bytes = bytes
        for (const position of b.checkpoints.keys()) if (position < bytes) b.checkpoints.delete(position)
        this.publish(b, true)
        void this.pump(b)
      } else {
        check(b.index === b.files.length)
        b.bytes = b.total
        this.finish(b, 'completed')
      }
    }
  }

  private incomingOffer(id: string, files: TransferFile[], paused: boolean) {
    check(this.outgoing?.id !== id && typeof paused === 'boolean')
    const b = this.incoming
    if (b?.id === id) {
      check(files.length === b.files.length && files.every((f, i) =>
        b.files[i]?.name === f.name && b.files[i]?.size === f.size))
      if (b.status === 'completed') return void this.control(b, 'done')
      if (!active(b)) return void this.control(b, 'stop', { reason: b.status })
      check(!b.synced)
      b.synced = true
      b.pausedByPeer = paused
      if (b.status !== 'offered') {
        this.ready(b)
        this.refresh(b)
      }
      return
    }
    if (b && active(b)) {
      // A cancellation followed immediately by another offer can lose both
      // frames on disconnect. Only a new link may supersede a stale batch.
      check(!b.synced)
      this.finish(b, 'cancelled')
    }
    const next = createBatch(id, 'receive', files)
    this.incoming = next
    next.synced = true
    next.pausedByPeer = paused
    this.publish(next)
  }

  private async pump(b: Batch) {
    const link = this.link
    if (!link || b.pumping === link) return
    b.pumping = link
    // Each File.slice().arrayBuffer() may reopen an Android content provider.
    // Read one ACK interval at a time and retain the original wire framing.
    // The buffer is local so pause, cancellation or link loss discards it.
    let pending = new Uint8Array()
    try {
      while (this.link === link && b.synced && b.status === 'transferring' &&
             b.index < b.files.length && b.sent - b.bytes < (FRAME - b.header) * 32) {
        const item = b.files[b.index]!
        if (b.offset === item.size) {
          item.sha256 = bytesToHex(b.hash.digest())
          b.offset = 0
          b.hash = sha256.create()
          await this.control(b, 'end', { index: b.index++, sha256: item.sha256 })
          continue
        }
        const length = Math.min(FRAME - b.header, item.size - b.offset)
        if (!pending.length) {
          const count = Math.min(8 * (FRAME - b.header), item.size - b.offset)
          pending = new Uint8Array(await item.file!.slice(b.offset, b.offset + count).arrayBuffer())
          if (this.link !== link || b.status !== 'transferring') return
          if (pending.length !== count) throw new Error('Short file read')
        }
        const payload = pending.subarray(0, length)
        pending = pending.subarray(length)
        const frame = new Uint8Array(b.header + length)
        frame[0] = b.header === HEADER ? 1 : 2
        frame.set(hexToBytes(b.id), 1)
        const view = new DataView(frame.buffer)
        if (b.header === HEADER) {
          frame[17] = b.index
          view.setUint32(18, b.offset)
        } else {
          view.setUint16(17,b.index)
          view.setBigUint64(19,BigInt(b.offset))
        }
        frame.set(payload, b.header)
        b.offset += length
        b.sent += length
        b.hash.update(payload)
        b.checkpoints.set(b.sent, b.hash.clone())
        await this.enqueue(frame)
      }
    } catch {
      if (this.link === link && active(b)) this.stop(b, 'failed', 'Could not read the selected file.')
    } finally {
      if (b.pumping === link) delete b.pumping
    }
  }

  private data(frame: Uint8Array) {
    check(frame.length > HEADER)
    const b = this.incoming
    if (!b || !active(b) || b.id !== bytesToHex(frame.subarray(1, 17))) return
    const view = new DataView(frame.buffer,frame.byteOffset,frame.byteLength)
    check(b.synced && b.status !== 'offered' && frame.length > b.header)
    if (b.header === HEADER) check(frame[0]===1 && b.index===frame[17] && view.getUint32(18)===b.offset)
    else check(frame[0]===2 && b.index===view.getUint16(17) && view.getBigUint64(19)===BigInt(b.offset))
    const payload = frame.subarray(b.header)
    const remaining = b.files[b.index]!.size - b.offset
    check(payload.length === Math.min(FRAME - b.header, remaining))
    b.hash.update(payload)
    b.chunks.push(new Uint8Array(payload).buffer)
    // Compact completed chunks into immutable Blob segments to avoid building
    // a second contiguous file-sized buffer during verification.
    if (b.chunks.length >= 32) {
      b.parts.push(new Blob(b.chunks))
      b.chunks = []
    }
    b.offset += payload.length
    b.bytes += payload.length
    if (b.bytes - b.acknowledged >= 8 * (FRAME - b.header)) {
      b.acknowledged = b.bytes
      this.control(b, 'ack', { bytes: b.bytes })
    }
    this.publish(b, true)
  }

  private verify(b: Batch, digest: unknown) {
    const item = b.files[b.index]!
    check(b.offset === item.size && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
    if (bytesToHex(b.hash.digest()) !== digest)
      return this.stop(b, 'failed', 'SHA-256 mismatch. The received batch was discarded.')
    item.sha256 = digest
    item.file = new File([...b.parts, ...b.chunks], item.name, { type: 'application/octet-stream' })
    b.parts = []
    b.chunks = []
    b.hash = sha256.create()
    b.index++
    b.offset = 0
    if (b.index === b.files.length) {
      this.control(b, 'done')
      this.finish(b, 'completed')
    } else {
      b.acknowledged = b.bytes
      this.control(b, 'ack', { bytes: b.bytes })
      this.publish(b, true)
    }
  }
}
