import type { TransferFile } from './transfer'

declare global {
  interface Window {
    DropSendAndroid?: {
      save(blob: Blob, name:string): Promise<void>
      setTransferring(active:boolean): void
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

// Use a streaming ZIP64 writer. Large desktop archives can go straight to
// the chosen file, avoiding a second full-size Blob alongside the originals.
export async function saveArchive(files: TransferFile[], name: string) {
  const { showSaveFilePicker } = window as Window & {
    showSaveFilePicker?: (options:{suggestedName:string})=>Promise<FileSystemFileHandle>
  }
  const total=files.reduce((sum,f)=>sum+f.size,0)
  const destination=total>=128*1024**2 && showSaveFilePicker && !window.DropSendAndroid
    ? await showSaveFilePicker({suggestedName:name}) : undefined
  const { BlobReader, BlobWriter, ZipWriter } = await import('@zip.js/zip.js/lib/zip-native.js')
  const names=uniqueNames(files)
  const output=await destination?.createWritable()
  const writer=new ZipWriter(output ?? new BlobWriter('application/zip'),{
    level:0, useWebWorkers:false, zip64:total+files.length*1024>=2**32,
  })
  try {
    for (const [i,item] of files.entries()) await writer.add(names[i],new BlobReader(item.file!))
    const blob=await writer.close()
    if (!output) await save(blob as Blob,name)
  } catch(error) {
    await output?.abort().catch(()=>{})
    throw error
  }
}
