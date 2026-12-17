import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DeviceLink, INVITE_MS, formatCode, generateCode, normalizeCode, type LinkState } from '../src/link'

// Only signaling and the ordered transport are in memory. These tests run the
// real WebCrypto handshake, encryption and lifecycle on both sides.
vi.mock('peerjs', () => ({ get Peer() { return Broker } }))

const peers = new Map<string, Broker>()
const links: DeviceLink[] = []
const channels: Channel[] = []

class Channel extends EventEmitter {
  serialization = 'raw'
  reliable = true
  other!: Channel
  closed = false
  wire: ArrayBuffer[] = []
  dataChannel = Object.assign(new EventTarget(), {
    bufferedAmount: 0,
    readyState: 'open',
    send: (data: ArrayBuffer) => {
      if (this.closed) throw new Error('Closed')
      this.wire.push(data)
      queueMicrotask(() => this.other.emit('data', data))
    },
  })
  close() {
    if (this.closed) return
    this.closed = true
    this.dataChannel.readyState = 'closed'
    this.dataChannel.dispatchEvent(new Event('close'))
    this.emit('close')
    this.other.close()
  }
}

class Broker extends EventEmitter {
  private pipes: Channel[] = []
  constructor(readonly id: string) {
    super()
    peers.set(id, this)
    queueMicrotask(() => this.emit('open'))
  }
  connect(id: string) {
    const host = peers.get(id)
    if (!host) {
      queueMicrotask(() => this.emit('error', { type: 'peer-unavailable' }))
      return
    }
    const out = new Channel(), incoming = new Channel()
    out.other = incoming
    incoming.other = out
    channels.push(out)
    this.pipes.push(out)
    host.pipes.push(incoming)
    queueMicrotask(() => {
      host.emit('connection', incoming)
      if (!out.closed) {
        incoming.emit('open')
        out.emit('open')
      }
    })
    return out
  }
  destroy() {
    if (peers.get(this.id) === this) peers.delete(this.id)
    for (const pipe of this.pipes) pipe.close()
    this.emit('close')
  }
}

function device(role: 'host' | 'join', code: string) {
  const engine = {
    states: [] as LinkState[],
    send: undefined as ((frame: Uint8Array) => Promise<void>) | undefined,
    attach(send: (frame: Uint8Array) => Promise<void>) { this.send = send },
    detach() { this.send = undefined },
    receive: vi.fn<(frame: Uint8Array) => void>(),
    current() { return this.states.at(-1) },
  }
  const link = new DeviceLink(role, code, engine, state => engine.states.push(state))
  links.push(link)
  link.start()
  return { engine, link }
}

async function pair() {
  const code = generateCode()
  const host = device('host', code)
  await vi.waitFor(() => expect(host.engine.current()).toBe('waiting'), { interval: 5 })
  const join = device('join', code)
  await vi.waitFor(() => {
    expect(host.engine.current()).toBe('connected')
    expect(join.engine.current()).toBe('connected')
  }, { interval: 5 })
  return { host, join, code, channel: channels[0] }
}

beforeEach(() => {
  vi.stubGlobal('RTCPeerConnection', class {})
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(async () => {
  for (const link of links.splice(0)) link.close()
  await vi.advanceTimersByTimeAsync(2000)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  peers.clear()
  channels.length = 0
})

it('round-trips grouped codes, handles lookalikes and rejects malformed input', () => {
  const codes = Array.from({ length: 100 }, generateCode)
  expect(new Set(codes).size).toBe(codes.length)
  for (const code of codes) expect(normalizeCode(formatCode(code).toLowerCase())).toBe(code)
  expect(normalizeCode('ooo1 llll IIiI-abcd')).toBe('000111111111ABCD')
  for (const invalid of ['', '1234567', 'ABCD1234ABCD1234!', 'U123456789ABCDEF']) {
    expect(normalizeCode(invalid)).toBe('')
    expect(() => device('join', invalid)).toThrow()
  }
})

it('expires unused invitations and releases the listener', async () => {
  const { engine } = device('host', generateCode())
  await vi.waitFor(() => expect(engine.current()).toBe('waiting'), { interval: 5 })
  await vi.advanceTimersByTimeAsync(INVITE_MS)
  expect(engine.current()).toBe('expired')
  expect(peers.size).toBe(0)
})

it('fails closed without WebRTC and never activates after early cancellation', async () => {
  vi.stubGlobal('RTCPeerConnection', undefined)
  expect(device('host', generateCode()).engine.current()).toBe('error')
  vi.stubGlobal('RTCPeerConnection', class {})
  const { link, engine } = device('host', generateCode())
  link.close()
  await vi.advanceTimersByTimeAsync(INVITE_MS)
  expect(engine.states).toEqual(['connecting', 'closed'])
  expect(peers.size).toBe(0)
})

it('does not trust a signaling server routing a different code to the host', async () => {
  const { engine } = device('host', generateCode())
  await vi.waitFor(() => expect(engine.current()).toBe('waiting'), { interval: 5 })
  const broker = peers.values().next().value!
  const lookup = vi.spyOn(peers, 'get').mockReturnValue(broker)
  try {
    const other = device('join', generateCode())
    // Either endpoint can reject the proof first. If the host closes before
    // the joiner's decrypt completes, the joiner retries until its deadline.
    await vi.waitFor(() => expect(channels[0]?.closed).toBe(true), { interval: 5 })
    await vi.advanceTimersByTimeAsync(40_000)
    expect(other.engine.current()).toBe('error')
    expect(other.engine.states).not.toContain('connected')
    expect(engine.states).not.toContain('connected')
    expect(engine.receive).not.toHaveBeenCalled()
  } finally {
    lookup.mockRestore()
  }
})

it('encrypts concurrent frames in order with separate keys per direction and rejects replay', async () => {
  const { host, join, channel, code } = await pair()
  for (const id of peers.keys()) expect(id).not.toContain(code)
  const frames = ['private-file.png', 'private-file.png', 'last'].map(value => new TextEncoder().encode(value))
  await Promise.all([host.engine.send!(frames[0]), ...frames.map(f => join.engine.send!(f))])
  await vi.waitFor(() => expect(host.engine.receive).toHaveBeenCalledTimes(3), { interval: 5 })
  expect(host.engine.receive.mock.calls.flat()).toEqual(frames)
  expect(join.engine.receive).toHaveBeenCalledWith(frames[0])
  const [,, first, repeated] = channel.wire
  expect(Buffer.from(first).includes('private-file.png')).toBe(false)
  expect(Buffer.from(first)).not.toEqual(Buffer.from(repeated))
  expect(Buffer.from(first)).not.toEqual(Buffer.from(channel.other.wire[2]))
  channel.other.emit('data', first)
  await vi.waitFor(() => expect(host.engine.current()).toBe('error'), { interval: 5 })
  expect(host.engine.receive).toHaveBeenCalledTimes(3)
})

it('does not restart a handshake if the open event repeats', async () => {
  const {host,join,channel}=await pair()
  channel.emit('open')
  channel.other.emit('open')
  await join.engine.send!(new Uint8Array([9]))
  await vi.waitFor(()=>expect(host.engine.receive).toHaveBeenCalledOnce(),{interval:5})
  expect(channel.wire.map(data=>data.byteLength)).toEqual([97,17,18])
})

it('holds a saturated send until low water and honors authenticated disconnect', async () => {
  const { host, join, channel } = await pair()
  channel.dataChannel.bufferedAmount = 2 ** 21
  const pending = join.engine.send!(new Uint8Array(32768))
  await vi.waitFor(() => expect(channel.dataChannel).toHaveProperty('bufferedAmountLowThreshold'), { interval: 5 })
  expect(host.engine.receive).not.toHaveBeenCalled()
  channel.dataChannel.bufferedAmount = 0
  channel.dataChannel.dispatchEvent(new Event('bufferedamountlow'))
  await pending
  join.link.close()
  await vi.waitFor(() => expect(host.engine.current()).toBe('closed'), { interval: 5 })
  expect(host.engine.receive).toHaveBeenCalledOnce()
  expect(host.engine.send).toBeUndefined()
})

it('reattaches after transport loss with new keys and rejects another device with the same code', async () => {
  const { host, join, channel, code } = await pair()
  const frame = new Uint8Array([8, 9, 7])
  await join.engine.send!(frame)
  await vi.waitFor(() => expect(host.engine.receive).toHaveBeenCalledOnce(), { interval: 5 })
  channel.close()
  expect(host.engine.current()).toBe('reconnecting')
  expect(join.engine.send).toBeUndefined()
  await vi.advanceTimersByTimeAsync(800)
  await vi.waitFor(() => expect(join.engine.current()).toBe('connected'), { interval: 5 })
  await join.engine.send!(frame)
  await vi.waitFor(() => expect(host.engine.receive).toHaveBeenCalledTimes(2), { interval: 5 })
  expect(Buffer.from(channels[1].wire[2])).not.toEqual(Buffer.from(channel.wire[2]))
  channels[1].close()
  join.link.close()
  await vi.advanceTimersByTimeAsync(800)
  const replacement = device('join', code)
  await vi.waitFor(() => expect(channels.length).toBe(3), { interval: 5 })
  await vi.waitFor(() => expect(channels[2].closed).toBe(true), { interval: 5 })
  expect(host.engine.current()).toBe('reconnecting')
  expect(replacement.engine.send).toBeUndefined()
  expect(host.engine.send).toBeUndefined()
})
