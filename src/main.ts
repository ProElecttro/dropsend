import './style.css'
import { $, dialog, fileRow, icon, modal, notice, size } from './view'
import { MAX_BYTES, MAX_FILES } from './transfer'
import { connected, offer, setupPairing } from './pair'
import { hasActive, sending, unsaved } from './history'

const android = window.DropSendAndroid
const selection = $('#selection')
const files = $<HTMLInputElement>('#files')
let queued: File[] = []
const sum = (list:File[]) => list.reduce((total,file)=>total+file.size,0)
function syncButton() {
  if (!queued.length) return
  const send = $<HTMLButtonElement>('#send')
  send.disabled = !connected() || sending()
  $('#hint').textContent = !connected() ? 'Pair a device to send.' : sending() ? 'Finish the current transfer first.' : 'The other device will be asked to accept.'
}
function renderQueue() {
  $('.hero').hidden = queued.length > 0
  selection.hidden = !queued.length
  if (!queued.length) { selection.replaceChildren(); return }
  selection.innerHTML = `<div class="row"><h2>${queued.length} file${queued.length===1?'':'s'} · ${size(sum(queued))}</h2>
    <button class="icon-btn" id="reset" aria-label="Clear selection">${icon('Trash2')}</button></div>
    <p id="hint"></p><div class="files">${queued.map((file,i)=>fileRow(file,`
      <button class="icon-btn" data-remove="${i}" aria-label="Remove file ${i+1}">${icon('X')}</button>`)).join('')}</div>
    <div class="actions"><button class="subtle" id="add">${icon('Plus')}Add files</button>
    <button class="primary" id="send">${icon('Send')}Send ${queued.length===1?'file':'files'}</button></div>`
  syncButton()
  $('#reset').onclick = () => { queued=[]; renderQueue() }
  $('#add').onclick = () => files.click()
  $('#send').onclick = () => {
    try {
      offer(queued)
      queued=[]
      renderQueue()
      $('article').scrollIntoView({block:'nearest'})
    } catch (err) { notice((err as Error).message) }
  }
  selection.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach(btn=>{
    btn.onclick = () => { queued.splice(Number(btn.dataset.remove),1); renderQueue() }
  })
}
function add(incoming:File[]) {
  if (!incoming.length) return
  const combined = [...queued,...incoming]
  if (combined.length > MAX_FILES || sum(combined) > MAX_BYTES)
    return notice('Choose up to 100 files and 256 MiB per transfer.')
  queued = combined
  renderQueue()
}
$('#choose').onclick = () => files.click()
files.onchange = () => { add(Array.from(files.files ?? [])); files.value='' }
android?.onShare(add)
const zone = $('#drop')
window.addEventListener('dragover',e=>{
  if (!e.dataTransfer?.types.includes('Files')) return
  e.preventDefault()
  if (!dialog.open) zone.classList.add('drag')
})
window.addEventListener('dragleave',e=>{ if (!e.relatedTarget) zone.classList.remove('drag') })
window.addEventListener('drop',e=>{
  e.preventDefault()
  zone.classList.remove('drag')
  if (!dialog.open) add(Array.from(e.dataTransfer?.files ?? []))
})
window.addEventListener('paste',e=>{
  if (dialog.open) return
  const pasted = Array.from(e.clipboardData?.files ?? [])
  if (pasted.length) add(pasted)
  else if (e.clipboardData?.getData('text/plain')) note(e.clipboardData.getData('text/plain'))
})
function note(value='') {
  modal('Send text', `<p>Your text will be sent as a UTF-8 file.</p>
    <textarea aria-label="Message" autofocus placeholder="Type or paste a message…" rows="6"></textarea>
    <button class="primary" id="add-note">Add to transfer</button>`)
  const input = $<HTMLTextAreaElement>('textarea')
  input.value = value
  $('#add-note').onclick = () => {
    if (!input.value.trim()) return notice('Enter some text first.')
    dialog.close()
    add([new File([input.value],'Note.txt',{type:'text/plain'})])
  }
}
$('#note').onclick = () => note()
$('#help').onclick = () => {
  modal('How it works',`
    <h3>1. Pair two devices</h3>
    <p>Open DropSend on both devices. Scan the QR code or choose Enter code on one device. On mobile, tap My QR to show your code. Invitations expire after ten minutes.</p>
    <h3>2. Choose what to send</h3>
    <p>Add up to 100 files, 256 MiB total. Tap Send, then Accept on the other device. Keep both apps open. If the connection drops briefly, the transfer can resume.</p>
    <h3>3. Save your files</h3>
    <p>After verification, save individual files or a ZIP. Closing or reloading the app clears the session.</p>
    <h3>Privacy and connection</h3>
    <p>Keep your invite private. Anyone with the link can pair first. Only accept files from someone you trust.</p>
    <p>PeerJS and Google STUN help connect devices and can see network information like IP addresses. File names and bytes travel encrypted between devices. If pairing fails, try the same Wi-Fi.</p>`)
}
if (android) $('#install').hidden = true
else $('#install').onclick = () => {
  modal('Get DropSend',`<h3>Android</h3><p>Install the signed APK for the Android share menu, file picker and camera scanner.</p>
    <a class="button primary" href="https://proelecttro.github.io/dropsend/DropSend.apk" download="DropSend.apk">${icon('Download')}Download Android APK</a>
    <h3>iPhone or iPad</h3><p>Open this page in Safari. Tap Share, then Add to Home Screen.</p>
    <h3>Desktop or Android browser</h3><p>Choose Install app or Add to Home screen from your browser menu.</p>`)
}
function networkChange() { $('#offline').hidden = navigator.onLine }
window.addEventListener('online',networkChange)
window.addEventListener('offline',networkChange)
networkChange()
window.addEventListener('beforeunload',e=>{
  if (hasActive() || unsaved()) { e.preventDefault(); e.returnValue=true }
})
if (import.meta.env.PROD && !android && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('./sw.js').catch(()=>notice('Offline startup is unavailable.'))
}
setupPairing(syncButton)
