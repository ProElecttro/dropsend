// The APK includes this small adapter before the web app's module entry point.
(() => {
  const blockSize = 192 * 1024;
  let port, pending, onShare, onLink, sharedFiles, invite, busy = false;
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  let transferring = false;
  function updateScreen() {
    port.postMessage(transferring || busy ? 'sending' : 'idle');
  }

  function dispatch() {
    if (onLink && invite) {
      const url = invite;
      invite = null;
      onLink(url);
    }
    if (onShare && sharedFiles) {
      const files = sharedFiles;
      sharedFiles = null;
      onShare(files);
    }
  }

  // Content providers may omit or misreport the file size. Count the actual
  // bytes and stop reading if a stream exceeds its declared size.
  async function receive(entries) {
    const files = [];
    try {
      for (const { path, name, type, size } of entries) {
        let remaining = size;
        const response = await fetch(path, { cache: 'no-store' });
        if (!response.ok) throw Error('Cannot read shared file');
        const reader = response.body.getReader();
        const stream = new ReadableStream({
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) return controller.close();
            if (size >= 0) remaining -= value.length;
            if (size >= 0 && remaining < 0) {
              await reader.cancel();
              throw Error('File too large');
            }
            controller.enqueue(value);
          },
          cancel: reason => reader.cancel(reason),
        });
        const blob = await new Response(stream).blob();
        if (size >= 0 && blob.size !== size) throw Error('Incomplete file');
        files.push(new File([blob], name, { type }));
      }
      sharedFiles = files;
      dispatch();
      port.postMessage('shared');
    } catch {
      port.postMessage('unreadable');
    }
  }

  function handle({ data }) {
    if (data === 'back') {
      const dialog = document.querySelector('dialog[open]');
      if (dialog) dialog.close();
      else port.postMessage('background');
      return;
    }
    if (data === 'ok' || data === 'cancel' || data === 'failed') {
      const reply = pending;
      pending = null;
      if (!reply) return;
      if (data === 'ok') reply.resolve();
      else reply.reject(data === 'cancel' ?
        new DOMException('Save cancelled', 'AbortError') : Error('Could not save the file.'));
      return;
    }
    const payload = JSON.parse(data);
    if (payload.files) receive(payload.files);
    if (payload.text) {
      sharedFiles = [new File([payload.text], 'Shared text.txt', { type: 'text/plain' })];
      dispatch();
    }
    if (payload.link) {
      invite = payload.link;
      dispatch();
    }
  }

  function connect(event) {
    if (event.data !== 'dropsend-android' || event.source || event.ports.length !== 1) return;
    window.removeEventListener('message', connect);
    port = event.ports[0];
    port.onmessage = handle;
    resolveReady();
  }
  window.addEventListener('message', connect);

  function exchange(data) {
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
      port.postMessage(data);
    });
  }

  async function save(blob, name) {
    if (busy) throw Error('Finish saving the current file first.');
    if (!(blob instanceof Blob)) throw Error('Invalid file.');
    busy = true;
    try {
      await ready;
      updateScreen();
      await exchange(JSON.stringify({ name, size: blob.size }));
      for (let start = 0; start < blob.size; start += blockSize) {
        const bytes = new Uint8Array(await blob.slice(start, start + blockSize).arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        // One outstanding block bounds IPC memory, even on slow storage.
        await exchange('+' + btoa(binary));
      }
      await exchange('finish');
    } catch (error) {
      port.postMessage('abort');
      throw error;
    } finally {
      busy = false;
      updateScreen();
    }
  }

  window.DropSendAndroid = Object.freeze({
    save,
    setTransferring(active) {
      if (transferring === active) return;
      transferring = active;
      ready.then(updateScreen);
    },
    onShare(listener) { onShare = listener; dispatch(); },
    onLink(listener) { onLink = listener; dispatch(); },
  });
})();
