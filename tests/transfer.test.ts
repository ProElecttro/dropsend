import { createHash, randomBytes } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { MAX_FILES, TransferEngine, type Transfer } from '../src/transfer'

const encode = (msg: object) => new TextEncoder().encode(JSON.stringify(msg))
const parse = (frame: Uint8Array) => JSON.parse(new TextDecoder().decode(frame))
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const contents = (size: number) => Uint8Array.from({ length: size }, (_, i) => i * 17 + 13)
const file = (size = 5000) => new File([contents(size)], 'test.bin')
const tag = (frame: Uint8Array) => frame[0] === 1 || frame[0] === 2 ? 'data' : parse(frame).kind

function pair() {
  const left = new Map<string, Transfer>()
  const right = new Map<string, Transfer>()
  const sender = new TransferEngine(t => left.set(t.id, t))
  const receiver = new TransferEngine(t => right.set(t.id, t))
  const errors: unknown[] = []
  // Simulate the framing of a decrypted message, where byteOffset is nonzero.
  const deliver = (target: TransferEngine, frame: Uint8Array) => {
    try {
      expect(frame.length).toBeGreaterThan(0)
      expect(frame.length).toBeLessThanOrEqual(32768)
      const packet = new Uint8Array(1 + frame.length)
      packet.set(frame, 1)
      target.receive(packet.subarray(1))
    } catch (error) {
      errors.push(error)
    }
  }
  const link = {
    sender, receiver,
    sent: (id: string) => left.get(id)!,
    received: (id: string) => right.get(id)!,
    forward: (frame: Uint8Array) => deliver(receiver, frame),
    reverse: (frame: Uint8Array) => deliver(sender, frame),
    detach() {
      sender.detach()
      receiver.detach()
    },
    attach() {
      sender.attach(async frame => link.forward(frame))
      receiver.attach(async frame => link.reverse(frame))
    },
    async settle() {
      await setImmediate()
      if (errors.length) throw errors[0]
    },
  }
  link.attach()
  return link
}

describe('transfer protocol', () => {
  it('transfers 1,000 distinct files with wide indices and one consent', async () => {
    const p = pair()
    const values = Array.from({length:1000}, (_, i) => Buffer.from('file-'+i))
    const id = p.sender.offer(values.map((bytes,i) => new File([bytes], i+'.txt')))
    await p.settle()
    expect(p.received(id).status).toBe('offered')
    p.receiver.accept(id)
    await p.settle()
    expect(p.sent(id).status).toBe('completed')
    expect(p.received(id).files.map(f => f.sha256)).toEqual(values.map(digest))
    expect(await p.received(id).files[999].file!.text()).toBe('file-999')
  })

  it('uses a wide offset for a file over 4 GiB and rejects a wrapped offset', async () => {
    const p = pair()
    const source = file(8 * 32768)
    Object.defineProperty(source, 'size', {value:2**32+1})
    const id = p.sender.offer([source])
    await p.settle()
    let first: Uint8Array | undefined
    p.forward = frame => { first ??= frame; p.sender.pause(id) }
    p.receiver.accept(id)
    await p.settle()
    expect(first![0]).toBe(2)
    new DataView(first!.buffer).setBigUint64(19, 2n**32n)
    expect(() => p.receiver.receive(first!)).toThrow(/Invalid/)
    p.receiver.cancel(id)
    await p.settle()
    expect(p.sent(id).status).toBe('cancelled')
  })

  it('rejects missing or out-of-order manifest pages before requesting consent', () => {
    const p = pair()
    const offer = { kind:'offer', id:'b'.repeat(32), paused:false, files:[{name:'file',size:0}] }
    expect(() => p.receiver.receive(encode({...offer, start:100}))).toThrow()
    expect(() => p.receiver.receive(encode({...offer, more:true}))).toThrow()
    expect(p.received(offer.id)).toBeUndefined()
  })

  it('waits for consent and verifies a multi-window batch including an empty file', async () => {
    const p = pair()
    const data = contents(2_500_100)
    const files = [new File([data], '../hello\u202etxt.bin'), new File([], 'NUL.txt'), file(27)]
    const id = p.sender.offer(files)
    expect(p.sent(id).files[0]?.file).toBeUndefined()
    await p.settle()
    expect(p.received(id)).toMatchObject({ status: 'offered', bytes: 0, total: data.length + 27 })
    expect(p.received(id).files.map(f => f.name)).toEqual(['_hello_txt.bin', '_NUL.txt', 'test.bin'])
    expect(p.received(id).files[0]?.file).toBeUndefined()
    expect(() => p.sender.offer([file()])).toThrow(/current/)
    p.receiver.accept(id)
    await p.settle()
    for (const snapshot of [p.sent(id), p.received(id)]) {
      expect(snapshot).toMatchObject({ status: 'completed', bytes: data.length + 27 })
      expect(snapshot.files.map(f => f.sha256)).toEqual([digest(data), digest(new Uint8Array()), digest(contents(27))])
    }
    const received = p.received(id).files[0]!.file!
    expect(received.type).toBe('application/octet-stream')
    expect(Buffer.from(await received.arrayBuffer()).equals(data)).toBe(true)
    expect(p.received(id).files[1]?.file?.size).toBe(0)
  })

  it('allows two simultaneous directions and isolates decline from the opposite transfer', async () => {
    const p = pair()
    const a = p.sender.offer([file(4)])
    const b = p.receiver.offer([file(19)])
    await p.settle()
    p.receiver.decline(a)
    p.sender.accept(b)
    await p.settle()
    expect(p.sent(a).status).toBe('declined')
    expect(p.received(a).status).toBe('declined')
    expect(p.sent(b).status).toBe('completed')
    expect(p.received(b).status).toBe('completed')
    expect(p.sent(b).files[0]?.file?.size).toBe(19)
  })

  it('requires both peers to resume, keeps pause state across reconnect, and cancels cleanly', async () => {
    const p = pair()
    const id = p.sender.offer([file(500_000)])
    await p.settle()
    p.receiver.accept(id)
    p.receiver.pause(id)
    await p.settle()
    expect(p.sent(id)).toMatchObject({ status: 'paused', pausedByPeer: true })
    p.sender.pause(id)
    p.receiver.resume(id)
    await p.settle()
    expect(p.sent(id)).toMatchObject({ status: 'paused', pausedByMe: true, pausedByPeer: false })
    p.detach()
    p.attach()
    await p.settle()
    expect(p.received(id)).toMatchObject({ status: 'paused', pausedByPeer: true })
    p.sender.cancel(id)
    await p.settle()
    expect(p.received(id).status).toBe('cancelled')
    expect(p.received(id).files[0]?.file).toBeUndefined()
    const next = p.sender.offer([file()])
    await p.settle()
    p.receiver.accept(next)
    await p.settle()
    expect(p.sent(next).status).toBe('completed')
  })

  it('bounds outstanding data when ACKs are delayed, and ignores obsolete frames after cancellation', async () => {
    const p = pair()
    const id = p.sender.offer([file(2_000_000)])
    await p.settle()
    const packets: Uint8Array[] = []
    p.forward = frame => packets.push(frame)
    p.receiver.accept(id)
    await p.settle()
    expect(packets.length).toBeGreaterThan(0)
    expect(packets.reduce((sum, f) => sum + f.length, 0)).toBeLessThanOrEqual(1024 * 1024)
    expect(p.sent(id).status).toBe('transferring')
    p.receiver.cancel(id)
    for (const frame of packets) p.receiver.receive(frame)
    await p.settle()
    expect(p.sent(id).status).toBe('cancelled')
    expect(p.received(id).bytes).toBe(0)
  })

  it('can pause mid-file and resume without losing data or requiring a reconnect', async () => {
    const p = pair()
    const id = p.sender.offer([file(1_100_000)])
    await p.settle()
    const forward = p.forward
    p.forward = frame => {
      forward(frame)
      if (tag(frame) === 'data') {
        p.sender.pause(id)
        p.forward = forward
      }
    }
    p.receiver.accept(id)
    await p.settle()
    expect(p.received(id)).toMatchObject({ status: 'paused', pausedByPeer: true })
    expect(p.received(id).bytes).toBeGreaterThan(0)
    p.sender.resume(id)
    await p.settle()
    expect(p.sent(id).status).toBe('completed')
    expect(p.received(id).files[0]?.sha256).toBe(digest(contents(1_100_000)))
  })

  it('retries a rejected transport send after replacement and prevents a stale completion', async () => {
    const p = pair()
    const id = p.sender.offer([file(200_000)])
    await p.settle()
    const forward = p.forward
    p.forward = () => { throw new Error('closed channel') }
    p.receiver.accept(id)
    await p.settle()
    expect(p.sent(id).status).toBe('transferring')
    expect(p.received(id).bytes).toBe(0)
    p.forward = forward
    p.attach()
    await p.settle()
    expect(p.sent(id).status).toBe('completed')
    expect(p.received(id).files[0]?.file?.size).toBe(200_000)
  })

  it('resumes at the actual receiver offset, even if unacknowledged data was lost', async () => {
    const p = pair()
    const id = p.sender.offer([file(1_800_001)])
    await p.settle()
    let accepted = 0
    const forward = p.forward
    p.forward = frame => {
      if (tag(frame) !== 'data') return forward(frame)
      if (accepted > 330_000) {
        p.detach()
        return
      }
      accepted += frame.length - 22
      forward(frame)
    }
    p.receiver.accept(id)
    await p.settle()
    expect(p.received(id).status).toBe('transferring')
    expect(accepted).toBeGreaterThan(330_000)
    let resumedAt: number | undefined
    p.forward = frame => {
      if (tag(frame) === 'data') resumedAt ??= new DataView(frame.buffer, frame.byteOffset).getUint32(18)
      forward(frame)
    }
    p.attach()
    await p.settle()
    expect(resumedAt).toBe(accepted)
    expect(p.sent(id).status).toBe('completed')
    expect(p.received(id).files[0]?.sha256).toBe(digest(contents(1_800_001)))
  })

  const mebibytes = process.env.DROPSEND_STRESS === '1' ? 320 : 8
  it(`reassembles ${mebibytes} MiB across ten interrupted sends with independent digest verification`, async () => {
    const p = pair()
    const seed = randomBytes(1024 * 1024)
    const source = new File(Array(mebibytes).fill(new Blob([seed])), 'large.bin')
    const expected = createHash('sha256')
    for (let i = 0; i < mebibytes; i++) expected.update(seed)
    const id = p.sender.offer([source])
    await p.settle()
    const forward = p.forward
    let delivered = 0
    let interruptAt = 0
    p.forward = frame => {
      if (tag(frame) === 'data') {
        if (delivered >= interruptAt) return p.detach()
        delivered += frame.length - 22
      }
      forward(frame)
    }
    p.receiver.accept(id)
    for (let interruption = 1; interruption <= 10; interruption++) {
      await p.settle()
      expect(p.received(id).status).toBe('transferring')
      expect(delivered).toBeGreaterThanOrEqual(interruptAt)
      interruptAt = source.size * interruption / 10
      p.attach()
    }
    await p.settle()
    expect(p.sent(id).status).toBe('completed')
    expect(delivered).toBe(source.size)
    const output = p.received(id).files[0]!.file!
    const actual = createHash('sha256')
    const reader = output.stream().getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      actual.update(value)
    }
    expect(actual.digest('hex')).toBe(expected.digest('hex'))
  }, 30_000)

  it.each(['offer', 'ready', 'end', 'done'])('recovers a lost %s control frame without losing consent', async lost => {
    const p = pair()
    const key = lost === 'ready' || lost === 'done' ? 'reverse' : 'forward'
    const original = p[key]
    p[key] = frame => {
      if (tag(frame) === lost) {
        p.detach()
        p[key] = original
      } else original(frame)
    }
    const id = p.sender.offer([file(137_911), file(0)])
    await p.settle()
    if (lost !== 'offer') p.receiver.accept(id)
    await p.settle()
    p.attach()
    await p.settle()
    if (lost === 'offer') {
      expect(p.received(id).status).toBe('offered')
      p.receiver.accept(id)
      await p.settle()
    }
    expect(p.sent(id).status).toBe('completed')
    expect(p.received(id).files[0]?.file?.size).toBe(137_911)
  })

  it('preserves a decline or a cancellation while disconnected', async () => {
    const p = pair()
    const a = p.sender.offer([file()])
    await p.settle()
    p.detach()
    p.receiver.decline(a)
    p.attach()
    await p.settle()
    expect(p.sent(a).status).toBe('declined')
    const b = p.sender.offer([file()])
    await p.settle()
    p.detach()
    p.sender.cancel(b)
    p.attach()
    await p.settle()
    expect(p.received(b).status).toBe('cancelled')
  })

  it('requires fresh consent when a new batch replaces a lost cancellation on reconnect', async () => {
    const p = pair()
    const a = p.sender.offer([file()])
    await p.settle()
    p.sender.cancel(a)
    const b = p.sender.offer([file()])
    p.detach() // Neither message left the queue.
    p.attach()
    await p.settle()
    expect(p.received(a).status).toBe('cancelled')
    expect(p.received(b)).toMatchObject({ status: 'offered', bytes: 0 })
    p.receiver.accept(b)
    await p.settle()
    expect(p.sent(b).status).toBe('completed')
  })

  it('fails closed for a bad digest without publishing earlier files in the batch', async () => {
    const p = pair()
    const forward = p.forward
    p.forward = frame => {
      if (tag(frame) === 'data' && frame[17] === 1) frame[22] = frame[22]! ^ 1
      forward(frame)
    }
    const id = p.sender.offer([file(), file()])
    await p.settle()
    p.receiver.accept(id)
    await p.settle()
    expect(p.received(id)).toMatchObject({ status: 'failed', error: expect.stringContaining('SHA-256') })
    expect(p.received(id).files.every(f => !f.file)).toBe(true)
    expect(p.sent(id).status).toBe('failed')
  })

  it('reports a source read failure instead of completing with truncated data', async () => {
    const p = pair()
    const f = file()
    vi.spyOn(f, 'slice').mockImplementation(() => { throw new Error('unavailable') })
    const id = p.sender.offer([f])
    await p.settle()
    p.receiver.accept(id)
    await p.settle()
    expect(p.sent(id).status).toBe('failed')
    expect(p.received(id).status).toBe('failed')
  })

  it('batches provider reads without changing frame boundaries or mixing files', async () => {
    const p = pair()
    const source = file(8 * 32746 + 19)
    const reads = vi.spyOn(source, 'slice')
    const id = p.sender.offer([source, file(122)])
    await p.settle()
    p.receiver.accept(id)
    await p.settle()
    expect(reads.mock.calls).toEqual([[0, 8 * 32746], [8 * 32746, source.size]])
    expect(p.received(id).status).toBe('completed')
    expect(p.received(id).files[1].sha256).toBe(digest(contents(122)))
  })

  it('rejects invalid local and remote manifests and bounds the control frame', async () => {
    const p = pair()
    expect(() => p.sender.offer([])).toThrow()
    expect(() => p.sender.offer(Array(MAX_FILES + 1).fill(file()))).toThrow()
    const id = 'b'.repeat(32)
    const offer = { kind: 'offer', id, paused: false }
    for (const size of [-1, null, '4', Number.MAX_SAFE_INTEGER + 1, 1.5]) {
      expect(() => p.receiver.receive(encode({ ...offer, files: [{ name: 'f', size }] }))).toThrow()
    }
    for (const frame of [new Uint8Array(), new Uint8Array(32769), new Uint8Array([1]), encode({ id, kind: 'weird' })]) {
      expect(() => p.receiver.receive(frame)).toThrow()
    }
    const batch = p.sender.offer(Array.from({ length: MAX_FILES }, () => new File([], '📤'.repeat(300))))
    await p.settle()
    expect(p.received(batch).files).toHaveLength(MAX_FILES)
    p.detach()
    expect(() => p.receiver.offer([file()])).toThrow(/Connect/)
  })

  it('rejects unsolicited bytes, a changed manifest, out-of-order offsets, and forged progress', async () => {
    const p = pair()
    const id = p.sender.offer([file(400_000)])
    await p.settle()
    const data = new Uint8Array(32768)
    data[0] = 1
    data.set(Buffer.from(id, 'hex'), 1)
    expect(() => p.receiver.receive(data)).toThrow()
    expect(() => p.receiver.receive(encode({ kind: 'offer', id, paused: false, files: [{ name: 'swap', size: 2 }] }))).toThrow()
    expect(() => p.sender.receive(encode({ kind: 'ready', id, index: 0, offset: 32746, paused: false }))).toThrow()
    expect(() => p.sender.receive(encode({ kind: 'done', id }))).toThrow()
    p.receiver.accept(id)
    data[21] = 1
    expect(() => p.receiver.receive(data)).toThrow()
    data[21] = 0
    expect(() => p.receiver.receive(data.subarray(0, 50))).toThrow()
    expect(() => p.receiver.receive(encode({ kind: 'end', id, index: 0, sha256: '0'.repeat(64) }))).toThrow()
    await p.settle()
    expect(p.sent(id).status).toBe('completed')
  })
})
