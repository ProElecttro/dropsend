import type { TransferFile } from './transfer'

declare global {
  interface Window {
    DropSendAndroid?: {
      save(blob: Blob, name:string): Promise<void>
      onLink(cb:(value:string)=>void): void
      onShare(cb:(files:File[])=>void): void
    }
  }
}

export async function save(blob: Blob, name: string) {
  if (window.DropSendAndroid) return window.DropSendAndroid.save(blob, name)
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.download = name
  anchor.href = url
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

// Names were normalized at the protocol boundary. Allocate distinct archive
// names even on systems where paths differing only by case would collide.
export function uniqueNames(files: readonly {name:string}[]) {
  const seen = new Set<string>()
  return files.map(({name}) => {
    let result = name
    let n = 1
    while (seen.has(result.toLowerCase())) result = ++n+'-'+name
    seen.add(result.toLowerCase())
    return result
  })
}

export async function archive(files: TransferFile[]) {
  const { Zip, ZipPassThrough } = await import('fflate')
  const blobs: Blob[] = []
  const names = uniqueNames(files)
  let error: Error | null = null
  const zip = new Zip((err, chunk) => {
    if (err) error = err
    else blobs.push(new Blob([chunk as Uint8Array<ArrayBuffer>]))
  })
  for (const [index, item] of files.entries()) {
    const entry = new ZipPassThrough(names[index])
    zip.add(entry)
    const stream = item.file!.stream().getReader()
    for (;;) {
      const {done,value} = await stream.read()
      entry.push(value ?? new Uint8Array(), done)
      if (error) throw error
      if (done) break
    }
  }
  zip.end()
  if (error) throw error
  return new Blob(blobs, {type:'application/zip'})
}
