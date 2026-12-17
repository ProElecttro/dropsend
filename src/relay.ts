import { bytesToHex } from '@noble/hashes/utils.js'

// Each POST meets exactly one GET. The two directions use independent paths
// to let the receiver acknowledge a window while a new one is being sent.
// All messages, apart from the ephemeral handshake, are already AES-GCM sealed.
const LIMIT = 2 * 1024 * 1024
const TIMEOUT = 45_000
const service = import.meta.env.VITE_RELAY_URL || 'https://ppng.io'

export async function relayPath(code: string, connection: string) {
  const input = new TextEncoder().encode('dropsend/pipe/v1/'+code+'/'+connection)
  return service + '/ds-' + bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256',input)))
}

export class Relay {
  private abort = new AbortController()
  private pending: ArrayBuffer[] = []
  private bytes = 0
  private timer?: ReturnType<typeof setTimeout>
  private heartbeat?: ReturnType<typeof setInterval>
  private writing?: Promise<void>
  private tx = 0
  private lastWrite = Date.now()

  constructor(private base:string, private host:boolean, private fail:()=>void) {}

  start(receive:(frame:ArrayBuffer)=>Promise<void>) {
    this.heartbeat = setInterval(()=>{
      if (Date.now()-this.lastWrite > 15_000 && !this.writing) this.flush()
    }, 5000)
    void this.listen(receive).catch(()=>this.drop())
  }

  private async request(path:string, body?:Blob) {
    const deadline = setTimeout(()=>this.drop(), TIMEOUT)
    try {
      const res = await fetch(this.base+path, {method:body?'POST':'GET',body,
        cache:'no-store',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',
        signal:this.abort.signal})
      if (!res.ok || !res.body) throw Error('Relay unavailable')
      const reader = res.body.getReader()
      const chunks:Uint8Array<ArrayBuffer>[] = []
      let length=0
      for (;;) {
        const {value,done}=await reader.read()
        if (done) break
        length+=value.length
        if (length > LIMIT) throw Error('Relay packet too large')
        chunks.push(value)
      }
      return await new Blob(chunks).arrayBuffer()
    } finally { clearTimeout(deadline) }
  }

  private async listen(receive:(frame:ArrayBuffer)=>Promise<void>) {
    for (let i=0;!this.abort.signal.aborted;i++) {
      const packet = await this.request((this.host?'-b-':'-a-')+i)
      if (!packet.byteLength) throw Error('Missing relay packet')
      const view=new DataView(packet)
      for (let start=0;start<packet.byteLength;) {
        const size=view.getUint16(start)
        start+=2
        if (start+size>packet.byteLength || size>32785) throw Error('Invalid relay frame')
        if (size) await receive(packet.slice(start,start+size))
        start+=size
      }
    }
  }

  async send(frame:ArrayBuffer) {
    if (this.bytes + frame.byteLength+2 > LIMIT) {
      await this.writing
      this.flush()
    }
    if (this.abort.signal.aborted) throw Error('Relay closed')
    const header=new ArrayBuffer(2)
    new DataView(header).setUint16(0,frame.byteLength)
    this.pending.push(header,frame)
    this.bytes+=2+frame.byteLength
    if (!this.timer && !this.writing) this.timer=setTimeout(()=>this.flush(),60)
  }

  private flush() {
    clearTimeout(this.timer)
    this.timer=undefined
    if (this.abort.signal.aborted || this.writing) return
    const body=new Blob(this.pending.length ? this.pending : [new Uint8Array(2)])
    this.pending=[]
    this.bytes=0
    this.lastWrite=Date.now()
    this.writing=this.request((this.host?'-a-':'-b-')+this.tx++,body).then(()=>{
      this.writing=undefined
      if (this.bytes) this.flush()
    }).catch(()=>this.drop())
  }

  private drop() {
    if (this.abort.signal.aborted) return
    this.close()
    this.fail()
  }

  close() {
    clearTimeout(this.timer)
    clearInterval(this.heartbeat)
    this.abort.abort()
    this.pending=[]
  }

  async finish() {
    await this.writing
    if (this.bytes) this.flush()
    await this.writing
    this.close()
  }
}
