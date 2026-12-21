import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'fs';
import { dirname, basename } from 'path';
import { tmpdir } from 'os';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { sanitizeFilename, isAccepted, resolveUploadConfig, type UploadedFile } from '../uploads';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const MAX = 1000;

let lastInstance: Avatar | undefined;

class Avatar extends LiveView {
  calls: Array<{ name: string; files: UploadedFile[]; contents: string[] }> = [];
  /** Optional hook a test can use to stall or fail the handler. */
  hook?: (files: UploadedFile[]) => Promise<void> | void;
  mount() {
    this.setState({ files: [] as string[] });
    this.allowUpload('avatar', { accept: ['.png', 'image/jpeg'], maxFileSize: MAX, maxEntries: 2 });
    this.allowUpload('doc', { accept: ['application/pdf'], maxFileSize: MAX });
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    lastInstance = this;
  }
  render() {
    return `<div><ul>${(this.state.files as string[]).map(f => `<li>${f}</li>`).join('')}</ul></div>`;
  }
  async handleUpload(name: string, files: UploadedFile[]) {
    const contents = files.map(f => readFileSync(f.path, 'latin1'));
    this.calls.push({ name, files, contents });
    await this.hook?.(files);
    this.setState({ files: files.map(f => `${f.name}:${f.size}`) });
  }
}

const servers: LiveTSServer[] = [];
let nextPort = 47000 + Math.floor(Math.random() * 2000) * 2;

after(async () => {
  for (const s of servers) await s.close();
});

async function setup({ join = true } = {}) {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', Avatar);
  const sent: unknown[][] = [];
  (server as any).send = (_c: string, message: string) => sent.push(JSON.parse(message));
  const html = await (await app.request('/')).text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  if (join) assert.equal(await server.handleJoin('c1', id, token), true);
  return { app, server, sent, id, token, component: lastInstance! };
}

function form(...files: Array<[filename: string, content: string, type?: string]>): FormData {
  const fd = new FormData();
  for (const [filename, content, type] of files) {
    fd.append('files', new Blob([content], { type: type ?? 'image/png' }), filename);
  }
  return fd;
}

function upload(
  app: Hono,
  id: string,
  body: BodyInit,
  headers: Record<string, string> = {},
  name = 'avatar'
) {
  return app.request(`/livets/upload/${id}/${name}`, {
    method: 'POST',
    body,
    headers,
    // Required by undici for a streaming body
    ...({ duplex: 'half' } as object)
  });
}

// ----- unit: helpers -----

test('sanitizeFilename strips directories, control chars and leading dots', () => {
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilename('..\\..\\windows\\win.ini'), 'win.ini');
  assert.equal(sanitizeFilename('/abs/path/a.png'), 'a.png');
  assert.equal(sanitizeFilename('a\u0000b\nc.png'), 'abc.png');
  assert.equal(sanitizeFilename('evil\u202Egnp.exe'), 'evilgnp.exe');
  assert.equal(sanitizeFilename('..'), 'upload');
  assert.equal(sanitizeFilename('.htaccess'), 'htaccess');
  assert.equal(sanitizeFilename(''), 'upload');
  assert.equal(sanitizeFilename(undefined), 'upload');
  assert.equal(sanitizeFilename('x'.repeat(500) + '.png').length, 200);
  assert.ok(sanitizeFilename('x'.repeat(500) + '.png').endsWith('.png'));
});

test('isAccepted matches extensions, exact MIME types and wildcards', () => {
  const cfg = resolveUploadConfig('a', { accept: ['.PNG', 'image/jpeg', 'text/*'] });
  assert.equal(isAccepted(cfg, 'a.png', 'application/octet-stream'), true);
  assert.equal(isAccepted(cfg, 'a.PnG', ''), true);
  assert.equal(isAccepted(cfg, 'a.jpg', 'image/jpeg'), true);
  assert.equal(isAccepted(cfg, 'notes', 'text/plain'), true);
  assert.equal(isAccepted(cfg, 'a.png.exe', 'application/x-msdownload'), false);
  assert.equal(isAccepted(cfg, 'png', 'image/gif'), false);
});

test('allowUpload validates its config', () => {
  assert.throws(() => resolveUploadConfig('a', { accept: [] }));
  assert.throws(() => resolveUploadConfig('a b', { accept: ['.png'] }));
  assert.throws(() => resolveUploadConfig('a', { accept: ['png'] }));
  assert.throws(() => resolveUploadConfig('a', { accept: ['.png'], maxFileSize: 0 }));
  assert.throws(() => resolveUploadConfig('a', { accept: ['.png'], maxEntries: 1.5 }));
  assert.deepEqual(resolveUploadConfig('a', { accept: ['.png'] }), {
    accept: ['.png'],
    maxFileSize: 8_000_000,
    maxEntries: 1
  });
});

// ----- endpoint: success -----

test('upload: success runs handleUpload, pushes a patch and removes temp files', async () => {
  const { app, sent, id, token, component } = await setup();
  const res = await upload(app, id, form(['me.png', 'PNGDATA']), { 'X-LiveTS-Token': token });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    files: [{ name: 'me.png', size: 7, type: 'image/png' }]
  });
  assert.equal(component.calls.length, 1);
  const call = component.calls[0]!;
  assert.equal(call.name, 'avatar');
  assert.deepEqual(call.contents, ['PNGDATA']);
  assert.equal(existsSync(call.files[0]!.path), false, 'temp file removed after handler');
  assert.equal(existsSync(dirname(call.files[0]!.path)), false, 'temp dir removed');
  const patch = sent.find(f => f[0] === 'p');
  assert.ok(patch, 'patch frame pushed');
  assert.equal(patch.length, 3, 'server push carries no ref');
  assert.match(JSON.stringify(patch), /me\.png:7/);
});

test('upload: multiple files up to maxEntries', async () => {
  const { app, id, token, component } = await setup();
  const res = await upload(app, id, form(['a.png', 'A'], ['b.jpg', 'BB', 'image/jpeg']), {
    'X-LiveTS-Token': token
  });
  assert.equal(res.status, 200);
  assert.deepEqual(
    component.calls[0]!.files.map(f => [f.name, f.size]),
    [
      ['a.png', 1],
      ['b.jpg', 2]
    ]
  );
});

// ----- security: path traversal -----

test('upload: the client filename never becomes part of the temp path', async () => {
  const { app, id, token, component } = await setup();
  const res = await upload(
    app,
    id,
    form(['../../../../tmp/pwned.png', 'X'], ['..\\..\\evil.png', 'Y']),
    { 'X-LiveTS-Token': token }
  );
  assert.equal(res.status, 200);
  const [a, b] = component.calls[0]!.files;
  assert.equal(a!.name, 'pwned.png');
  assert.equal(b!.name, 'evil.png');
  for (const f of [a!, b!]) {
    assert.ok(f.path.startsWith(tmpdir()), f.path);
    assert.match(basename(f.path), /^\d+$/, 'server-chosen file name');
    assert.match(basename(dirname(f.path)), /^livets-upload-/);
  }
  assert.equal(existsSync('/tmp/pwned.png'), false);
});

// ----- security: content-type allowlist -----

test('upload: disallowed extension / MIME type is rejected with 415', async () => {
  const { app, id, token, component } = await setup();
  const h = { 'X-LiveTS-Token': token };
  const exe = await upload(app, id, form(['evil.exe', 'MZ', 'application/x-msdownload']), h);
  assert.equal(exe.status, 415);
  // A good file followed by a bad one rejects the whole request
  const mixed = await upload(app, id, form(['ok.png', 'A'], ['evil.html', '<x>', 'text/html']), h);
  assert.equal(mixed.status, 415);
  // MIME-only config: extension alone is not enough
  const pdf = await upload(app, id, form(['a.pdf', '%PDF', 'image/png']), h, 'doc');
  assert.equal(pdf.status, 415);
  const okPdf = await upload(app, id, form(['a.pdf', '%PDF', 'application/pdf']), h, 'doc');
  assert.equal(okPdf.status, 200);
  assert.equal(component.calls.length, 1, 'only the valid pdf reached the handler');
});

// ----- security: auth -----

test('upload: wrong / missing / cookie-only token gets 403', async () => {
  const { app, id, token, component } = await setup();
  const body = () => form(['a.png', 'A']);
  assert.equal((await upload(app, id, body())).status, 403, 'no token');
  assert.equal((await upload(app, id, body(), { 'X-LiveTS-Token': 'nope' })).status, 403);
  // Change a character that carries a full 6 bits (the last one of a base64
  // signature may only carry padding bits), and never to the same character.
  const i = token.length - 2;
  const wrong = token.slice(0, i) + (token[i] === 'A' ? 'B' : 'A') + token.slice(i + 1);
  assert.equal((await upload(app, id, body(), { 'X-LiveTS-Token': wrong })).status, 403);
  // CSRF: a cookie (sent automatically by browsers) is never accepted as auth,
  // nor is a token in the form body.
  assert.equal(
    (await upload(app, id, body(), { Cookie: `livets-token=${token}; X-LiveTS-Token=${token}` }))
      .status,
    403
  );
  const withField = body();
  withField.append('token', token);
  withField.append('X-LiveTS-Token', token);
  assert.equal((await upload(app, id, withField)).status, 403);
  assert.equal(component.calls.length, 0);
});

test('upload: a component that is not joined gets 403', async () => {
  const { app, id, token, component, server } = await setup({ join: false });
  assert.equal(
    (await upload(app, id, form(['a.png', 'A']), { 'X-LiveTS-Token': token })).status,
    403
  );
  // ...and again after its connection closed
  await server.handleJoin('c1', id, token);
  await (server as any).handleBrokerEvent(JSON.stringify({ type: 'Closed', connection_id: 'c1' }));
  assert.equal(
    (await upload(app, id, form(['a.png', 'A']), { 'X-LiveTS-Token': token })).status,
    403
  );
  assert.equal(component.calls.length, 0);
});

test('upload: unknown component, someone else’s token, unknown upload name', async () => {
  const one = await setup();
  const two = await setup();
  // Token of another component (on another server) is not valid for this one
  assert.equal(
    (await upload(one.app, one.id, form(['a.png', 'A']), { 'X-LiveTS-Token': two.token })).status,
    403
  );
  assert.equal(
    (await upload(one.app, 'nope', form(['a.png', 'A']), { 'X-LiveTS-Token': one.token })).status,
    403
  );
  const h = { 'X-LiveTS-Token': one.token };
  assert.equal((await upload(one.app, one.id, form(['a.png', 'A']), h, 'other')).status, 400);
  assert.equal((await upload(one.app, one.id, form(['a.png', 'A']), h, 'a.b')).status, 400);
});

// ----- limits -----

test('upload: a file over maxFileSize gets 413 and never reaches the handler', async () => {
  const { app, id, token, component } = await setup();
  const res = await upload(app, id, form(['big.png', 'x'.repeat(MAX + 1)]), {
    'X-LiveTS-Token': token
  });
  assert.equal(res.status, 413);
  assert.equal(component.calls.length, 0);
  assert.equal(
    (await upload(app, id, form(['ok.png', 'x'.repeat(MAX)]), { 'X-LiveTS-Token': token })).status,
    200,
    'exactly maxFileSize is fine'
  );
});

test('upload: the size limit is enforced while streaming (body never ends)', async () => {
  const { app, id, token, component } = await setup();
  const boundary = 'XBOUNDARY';
  const head =
    `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="big.png"\r\n` +
    `Content-Type: image/png\r\n\r\n` +
    'x'.repeat(MAX * 3);
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      if (pulls === 1) controller.enqueue(new TextEncoder().encode(head));
      // ...and then never ends: a buffering parser would wait forever
      return new Promise(() => {});
    }
  });
  const res = await Promise.race([
    upload(app, id, body, {
      'X-LiveTS-Token': token,
      'Content-Type': `multipart/form-data; boundary=${boundary}`
    }),
    sleep(2000).then(() => null)
  ]);
  assert.ok(res, 'responded before the body ended');
  assert.equal(res.status, 413);
  assert.equal(component.calls.length, 0);
});

test('upload: an oversized Content-Length is rejected up front with 413', async () => {
  const { app, id, token } = await setup();
  const res = await upload(app, id, 'tiny', {
    'X-LiveTS-Token': token,
    'Content-Type': 'multipart/form-data; boundary=x',
    'Content-Length': String(100 * MAX)
  });
  assert.equal(res.status, 413);
});

test('upload: too many files, no file, wrong content type get 400', async () => {
  const { app, id, token, component } = await setup();
  const h = { 'X-LiveTS-Token': token };
  const three = form(['a.png', 'A'], ['b.png', 'B'], ['c.png', 'C']);
  assert.equal((await upload(app, id, three, h)).status, 400);
  assert.equal((await upload(app, id, new FormData(), h)).status, 400);
  assert.equal(
    (await upload(app, id, '{}', { ...h, 'Content-Type': 'application/json' })).status,
    400
  );
  assert.equal(component.calls.length, 0);
});

// ----- cleanup -----

test('upload: a throwing handler gets 500 and temp files are still removed', async () => {
  const { app, id, token, component } = await setup();
  component.hook = () => {
    throw new Error('handler failed (expected by test)');
  };
  const res = await upload(app, id, form(['a.png', 'A']), { 'X-LiveTS-Token': token });
  assert.equal(res.status, 500);
  assert.equal(existsSync(component.calls[0]!.files[0]!.path), false);
});

test('upload: temp files are removed when the component is destroyed mid-handler', async () => {
  const { app, server, id, token, component } = await setup();
  let release!: () => void;
  let started!: () => void;
  const startedP = new Promise<void>(r => (started = r));
  component.hook = () => {
    started();
    return new Promise<void>(r => (release = r));
  };
  const pending = upload(app, id, form(['a.png', 'A']), { 'X-LiveTS-Token': token });
  await startedP;
  const path = component.calls[0]!.files[0]!.path;
  assert.equal(existsSync(path), true);
  await (server as any).destroyComponent(id);
  await sleep(20);
  assert.equal(existsSync(path), false, 'removed on destroy');
  release();
  await pending;
});

test('upload: concurrent uploads per component are capped (429)', async () => {
  const { app, id, token, component } = await setup();
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  component.hook = () => gate;
  const h = { 'X-LiveTS-Token': token };
  const inFlight = [1, 2, 3, 4].map(() => upload(app, id, form(['a.png', 'A']), h));
  while (component.calls.length < 1) await sleep(5);
  await sleep(20);
  const extra = await upload(app, id, form(['a.png', 'A']), h);
  assert.equal(extra.status, 429);
  release();
  const statuses = (await Promise.all(inFlight)).map(r => r.status);
  assert.deepEqual(statuses, [200, 200, 200, 200]);
});

test('upload: uploads run on the component event queue', async () => {
  const { app, server, id, token, component } = await setup();
  const order: string[] = [];
  let release!: () => void;
  component.hook = () => {
    order.push('upload:start');
    return new Promise<void>(r => (release = r)).then(() => {
      order.push('upload:end');
    });
  };
  (component as any).on('ping', () => {
    order.push('event');
  });
  const pending = upload(app, id, form(['a.png', 'A']), { 'X-LiveTS-Token': token });
  while (!release) await sleep(5);
  const ev = server.handleClientEvent('c1', id, 'ping', {});
  await sleep(20);
  assert.deepEqual(order, ['upload:start'], 'event waits for the upload handler');
  release();
  await Promise.all([pending, ev]);
  assert.deepEqual(order, ['upload:start', 'upload:end', 'event']);
});
