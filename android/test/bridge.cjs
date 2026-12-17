const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { randomBytes } = require('node:crypto');
const bridge = readFileSync(__dirname + '/../bridge.js', 'utf8');

function create(fetch = () => { throw Error('Unexpected request'); }, document = {}) {
  let listener;
  const window = {
    addEventListener: (key, fn) => { listener = fn; },
    removeEventListener: () => { listener = null; },
  };
  vm.runInNewContext(bridge, { window, document, Blob, File, btoa, DOMException, Response, ReadableStream, fetch });
  const messages = [];
  const port = { postMessage: data => messages.push(data) };
  function connect(source = null) {
    listener({ source, data: 'dropsend-android', ports: [port] });
  }
  async function emit(data) {
    port.onmessage({ data });
    await new Promise(setImmediate);
  }
  return { app: window.DropSendAndroid, messages, emit, port, connect };
}

test('only accepts the native channel, queues early invites, and delivers once', async () => {
  const { app, connect, emit, port } = create();
  connect({});
  assert.equal(port.onmessage, undefined);
  connect();
  const link = 'dropsend://join/0123456789ABCDEF';
  await emit(JSON.stringify({ link }));
  const invites = [];
  app.onLink(url => invites.push(url));
  app.onLink(url => invites.push(url));
  assert.deepEqual(invites, [link]);
});

test('only keeps the screen awake during active transfers and saves', async () => {
  const { app, connect, emit, messages } = create();
  app.setTransferring(true);
  connect();
  await new Promise(setImmediate);
  assert.deepEqual(messages, ['sending']);
  const save = app.save(new Blob(), 'empty');
  await new Promise(setImmediate);
  app.setTransferring(false);
  await emit('ok');
  assert.ok(!messages.includes('idle'));
  await emit('ok');
  await save;
  assert.equal(messages.pop(), 'idle');
});

test('saves binary blocks with bounded memory and only one pending write', async () => {
  const { app, connect, emit, messages } = create();
  const payload = randomBytes(192 * 1024 * 2 + 13);
  const save = app.save(new Blob([payload]), 'test.bin');
  connect();
  await new Promise(setImmediate);
  assert.equal(messages.shift(), 'sending');
  assert.deepEqual(JSON.parse(messages.shift()), { name: 'test.bin', size: payload.length });
  await assert.rejects(app.save(new Blob(), 'busy'), /Finish saving/);
  const chunks = [];
  for (let i = 0; i < 3; i++) {
    await emit('ok');
    assert.equal(messages.length, 1);
    const block = messages.shift();
    assert.equal(block[0], '+');
    assert.ok(block.length <= 262145);
    chunks.push(Buffer.from(block.slice(1), 'base64'));
  }
  await emit('ok');
  assert.equal(messages.shift(), 'finish');
  await emit('ok');
  await save;
  assert.deepEqual(Buffer.concat(chunks), payload);
});

test('reports cancellation and failed writes, then accepts empty files', async () => {
  const { app, connect, emit, messages } = create();
  connect();
  for (const [response, pattern] of [['cancel', /Save cancelled/], ['failed', /Could not save/]]) {
    const rejected = assert.rejects(app.save(new Blob(), 'file'), pattern);
    await new Promise(setImmediate);
    await emit(response);
    await rejected;
    assert.equal(messages.pop(), 'idle');
    assert.equal(messages.pop(), 'abort');
  }
  const saved = app.save(new Blob(), 'empty');
  await new Promise(setImmediate);
  await emit('ok');
  assert.equal(messages.pop(), 'finish');
  await emit('ok');
  await saved;
});

test('accepts shared files with and without size metadata, preserving bytes', async () => {
  const payload = randomBytes(50000);
  const { app, connect, emit, messages } = create(async path =>
    new Response(path === '/share/1' ? payload : new Uint8Array(0)));
  connect();
  const received = new Promise(resolve => app.onShare(resolve));
  const files = [
    { name: 'Test#1.txt', path: '/share/1', size: -1, type: 'text/plain' },
    { name: 'Empty', path: '/share/2', size: 0, type: 'application/octet-stream' },
  ];
  await emit(JSON.stringify({ files }));
  const result = await received;
  assert.equal(result[0].name, 'Test#1.txt');
  assert.equal(result[0].type, 'text/plain');
  assert.equal(result[1].size, 0);
  assert.deepEqual(Buffer.from(await result[0].arrayBuffer()), payload);
  assert.deepEqual(messages, ['shared']);
});

test('aborts truncated shares including large declared sizes without forwarding partial data', async () => {
  let requests = 0;
  const { app, connect, emit, messages } = create(async () => {
    requests++;
    return new Response('bad');
  });
  connect();
  let delivered = false;
  app.onShare(() => { delivered = true; });
  for (const size of [9, 256 * 1024 * 1024 + 1]) {
    await emit(JSON.stringify({ files: [{ path: '/share/1', name: 'x', size }] }));
    assert.equal(messages.shift(), 'unreadable');
  }
  assert.equal(requests, 2);
  assert.equal(delivered, false);
});

test('accepts shared text without interpreting it as HTML', async () => {
  const { app, connect, emit } = create();
  connect();
  const text = '<img src="x"> नमस्ते';
  await emit(JSON.stringify({ text }));
  let file;
  app.onShare(files => { [file] = files; });
  assert.equal(file.name, 'Shared text.txt');
  assert.equal(await file.text(), text);
});

test('Back closes the open scanner or dialog before backgrounding the app', async () => {
  let open = true;
  const document = { querySelector: () => open ? { close: () => { open = false; } } : null };
  const { connect, emit, messages } = create(undefined, document);
  connect();
  await emit('back');
  assert.equal(open, false);
  assert.equal(messages.length, 0);
  await emit('back');
  assert.deepEqual(messages, ['background']);
});
