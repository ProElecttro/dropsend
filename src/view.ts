import {
  CircleHelp, Smartphone, Plus, Text, Link, ScanLine, QrCode, Keyboard, X, Inbox,
  Clock3, ShieldCheck, Copy, File, FileImage, FileMusic, FileVideo, FileText,
  Send, Pause, Play, Download, ArrowDownLeft, ArrowUpRight, CheckCheck, WifiOff,
  LaptopMinimalCheck, LoaderCircle, Timer, Trash2, type IconNode,
} from 'lucide'

const icons = {
  CircleHelp, Smartphone, Plus, Text, Link, ScanLine, QrCode, Keyboard, X, Inbox, Clock3, ShieldCheck,
  Copy, File, FileImage, FileMusic, FileVideo, FileText, Send, Pause, Play, Download, ArrowDownLeft,
  ArrowUpRight, CheckCheck, WifiOff, LaptopMinimalCheck, LoaderCircle, Timer, Trash2,
}
export type Icon = keyof typeof icons
export const $ = <T extends HTMLElement = HTMLElement>(selector: string, within: ParentNode = document) =>
  within.querySelector<T>(selector)!
export function icon(name: Icon) {
  const nodes: IconNode = icons[name]
  const body = nodes.map(([tag,attrs]) => {
    const props = Object.entries(attrs).map(([key,value]) => key+'="'+value+'"').join(' ')
    return '<'+tag+' '+props+'/>'
  }).join('')
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`
}

export function escapeText(s: string) {
  const entities: Record<string,string> = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}
  return s.replace(/[&<>"']/g, c=>entities[c])
}

export function size(bytes: number) {
  if (bytes >= 1024**3) return (bytes/1024**3).toFixed(2)+' GiB'
  if (bytes < 1024) return bytes+' B'
  return bytes < 1024**2 ? (bytes/1024).toFixed(1)+' KiB' : (bytes/1024**2).toFixed(1)+' MiB'
}

export function fileRow(file: {name:string;size:number}, actions = '') {
  const ext = file.name.split('.').pop()?.toLowerCase()
  const type = ext?.match(/^(png|jpg|jpeg|gif|heic|webp)$/) ? 'FileImage'
    : ext?.match(/^(mp4|mov|mkv|avi|webm)$/) ? 'FileVideo'
    : ext?.match(/^(mp3|flac|wav|ogg|m4a)$/) ? 'FileMusic'
    : ext?.match(/^(pdf|txt|md|docx?)$/) ? 'FileText' : 'File'
  return `<div class="entry"><div class="info"><span class="file-type">${icon(type)}</span>
    <div class="name"><strong dir="auto" title="${escapeText(file.name)}">${escapeText(file.name)}</strong>
    <small>${size(file.size)}</small></div></div>${actions}</div>`
}

document.querySelectorAll<HTMLElement>('[data-icon]').forEach(el => { el.outerHTML = icon(el.dataset.icon as Icon) })

export const dialog = $<HTMLDialogElement>('dialog')
const body = $('#dialog-body')
export function modal(title: string, html: string) {
  $('#dialog-title').textContent = title
  body.innerHTML = html
  if (!dialog.open) dialog.showModal()
  return body
}
$('#dismiss').onclick = () => dialog.close()
dialog.addEventListener('close', () => { if (!dialog.open) body.replaceChildren() })
let timer: number
export function notice(message: string) {
  const el = $('#notice')
  if (dialog.open) dialog.append(el)
  else document.body.append(el)
  el.textContent = message
  el.hidden = false
  window.clearTimeout(timer)
  timer = window.setTimeout(() => { el.hidden = true }, 4000)
}

export function copy(value: string) {
  navigator.clipboard?.writeText(value).then(() => notice('Copied to clipboard')).catch(() => manualCopy(value))
  if (!navigator.clipboard) manualCopy(value)
}
function manualCopy(value:string) {
  modal('Copy manually','<p>Select and copy this invitation.</p><input aria-label="Invitation" readonly>')
  const input = $<HTMLInputElement>('input',body)
  input.value = value
  input.select()
}
