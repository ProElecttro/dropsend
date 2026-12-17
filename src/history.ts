import { $, dialog, escapeText, fileRow, icon, modal, notice, size } from './view'
import { archive, save } from './files'
import { MAX_BYTES, type Transfer, type TransferEngine } from './transfer'

const list = $('#history')
type Record = { t: Transfer; el: HTMLElement }
const items = new Map<string, Record>()
const active = (t: Transfer) => ['offered','paused','transferring'].includes(t.status)
export const hasActive = () => [...items.values()].some(({t})=>active(t))
export const sending = () => [...items.values()].some(({t})=>active(t) && t.direction==='send')
export const unsaved = () => [...items.values()].some(({t})=>t.files.some(f=>f.file))

function updateList() {
  $('#count').textContent = String(items.size)
  $('#count').hidden = !items.size
  $('#empty').hidden = !!items.size
  $('#clear').hidden = ![...items.values()].some(({t})=>!active(t))
  $('#session').hidden = !$('#clear').hidden
}

function clearFinished() {
  for (const [id, {t,el}] of items) {
    if (active(t)) continue
    items.delete(id)
    el.remove()
  }
  updateList()
}

$('#clear').onclick = () => {
  if (!unsaved()) return clearFinished()
  modal('Clear finished transfers?', `<p>Save received files first. Clearing removes the copies kept in this session.</p>
    <button id="confirm-clear" class="primary">Clear finished</button>`)
  $('#confirm-clear').onclick = () => { clearFinished(); dialog.close() }
}

export function endTransfers() {
  for (const item of items.values()) {
    if (active(item.t)) {
      item.t = {...item.t, status:'cancelled'}
      render(item)
    }
  }
  updateList()
}

function describe(t:Transfer) {
  const incoming = t.direction==='receive'
  switch (t.status) {
    case 'offered': return incoming ? 'Incoming request' : 'Waiting for approval'
    case 'transferring': return incoming ? 'Receiving' : 'Sending'
    case 'paused': return t.pausedByMe ? 'Paused' : 'Paused by other device'
    case 'completed': return (incoming ? 'Received' : 'Sent')+' · SHA-256 verified'
    case 'failed': return t.error ?? 'Transfer failed'
    case 'cancelled': return 'Cancelled'
    case 'declined': return 'Declined'
  }
}

function render({t,el}: Record) {
  const incoming = t.direction==='receive'
  const complete = t.status==='completed'
  const pending = t.status==='offered'
  const multiple = t.files.length > 1
  const title = multiple ? t.files.length+' files' : t.files[0].name
  const progressing = t.status==='paused' || t.status==='transferring'
  const btn = (action:string,label:string,primary=false) =>
    `<button class="${primary?'primary':'outline'}" data-action="${action}">${label}</button>`
  let actions = ''
  if (pending && incoming) actions = btn('decline','Decline') + btn('accept','Accept',true)
  else if (active(t)) {
    if (progressing) actions += t.pausedByMe ? btn('resume',icon('Play')+'Resume') : btn('pause',icon('Pause')+'Pause')
    actions += btn('cancel','Cancel')
  } else if (complete && incoming) {
    if (!multiple) actions = btn('0',icon('Download')+'Save file',true)
    else if (!window.DropSendAndroid || t.total + 65536 < MAX_BYTES) actions = btn('zip',icon('Download')+'Save ZIP',true)
  }

  const expanded = $('details',el)?.hasAttribute('open') || (incoming && (pending || complete) && multiple)
  const files = multiple || complete ? `
    <details ${expanded?'open':''}><summary>${multiple?'View files':'View checksum'}</summary>
      <div class="files">${t.files.map((file,i)=>fileRow(file,
        (file.sha256 ? '<button class="icon-btn" aria-label="Copy SHA-256" title="Copy SHA-256" data-hash="'+i+'">'+icon('Copy')+'</button>' : '')+
        (multiple && file.file ? btn(String(i),'Save') : ''))).join('')}</div>
      ${complete && !multiple?'<code>'+escapeText(t.files[0].sha256 ?? '')+'</code>':''}
    </details>` : ''
  el.innerHTML = `<div class="row"><div class="info">
    <span class="file-type">${icon(complete ? 'CheckCheck' : incoming ? 'ArrowDownLeft':'ArrowUpRight')}</span>
    <div class="name"><strong dir="auto" title="${escapeText(title)}">${escapeText(title)}</strong>
    <small role="status">${escapeText(describe(t))} · ${size(t.total)}</small></div></div>
    <div class="actions">${actions}</div></div>
    ${progressing?'<progress aria-label="Transfer progress" max="1"></progress><div class="stats"><span></span><span></span></div>':''}
    ${complete && incoming ? '<small>Save before closing this session.</small>' : ''}${files}`
}

export function updateTransfer(t:Transfer, engine:TransferEngine) {
  let record = items.get(t.id)
  const first = !record
  if (!record) {
    const el = document.createElement('article')
    list.prepend(el)
    record = {t,el}
    items.set(t.id,record)
    el.onclick = async (event) => {
      const button = (event.target as Element).closest('button')
      if (!button) return
      const {action, hash} = button.dataset
      const current = items.get(t.id)?.t
      if (!current) return
      if (action==='accept' || action==='decline' || action==='pause' || action==='resume' || action==='cancel') {
        engine[action](current.id)
        return
      }
      button.disabled = true
      try {
        if (hash !== undefined) {
          await navigator.clipboard.writeText(current.files[+hash].sha256!)
          notice('SHA-256 copied')
        } else if (action==='zip') {
          const zip = await archive(current.files)
          await save(zip, 'DropSend-'+current.id.slice(0,8)+'.zip')
        } else if (action !== undefined) {
          const item = current.files[+action]
          if (item.file) await save(item.file,item.name)
        }
      } catch (err) {
        if (!(err instanceof DOMException && err.name==='AbortError'))
          notice(hash !== undefined ? 'Clipboard unavailable.' : 'Could not save. Try saving individual files.')
      } finally { button.disabled = false }
    }
  }
  const redraw = first || record.t.status !== t.status || record.t.pausedByMe !== t.pausedByMe
  record.t = t
  if (redraw) {
    render(record)
    updateList()
    if (first && t.direction==='receive') {
      notice('Incoming transfer · Review before accepting')
      record.el.scrollIntoView({block:'nearest'})
    }
  }
  if (t.status==='transferring' || t.status==='paused') {
    const ratio = t.total ? t.bytes/t.total : 0
    $('progress',record.el).setAttribute('value',String(ratio))
    $('.stats span',record.el).textContent = Math.floor(ratio*100)+'% · '+size(t.bytes)
    $('.stats span:last-child',record.el).textContent = t.rate && t.status==='transferring' ? size(t.rate)+'/s' : ''
  }
}
