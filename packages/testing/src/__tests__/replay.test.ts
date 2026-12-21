/**
 * Session replay: record a session through a real LiveTSServer, replay it
 * headlessly, and report divergences.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { Hono } from 'hono';
import {
  LiveTSServer,
  LiveView,
  Event,
  html,
  parseTrace,
  type LiveEvent,
  type RecordOptions,
  type TraceRecord
} from '@magnusbag/livets-core';
import { replay, assertReplays, toRegressionTest, loadTrace } from '../index';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const dirs: string[] = [];
const servers: LiveTSServer[] = [];
let nextPort = 45000 + Math.floor(Math.random() * 2000) * 2;

after(async () => {
  for (const s of servers) await s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface DiceState {
  n: number;
  ticks: number;
  rolls: number[];
  rolledAt: number;
  rollId: string;
  messages: string[];
  user: { name: string; password: string };
}

class Dice extends LiveView<DiceState> {
  protected state: DiceState = {
    n: 0,
    ticks: 0,
    rolls: [],
    rolledAt: 0,
    rollId: '',
    messages: [],
    user: { name: '', password: '' }
  };

  mount(): void {
    this.setState({ n: Number(this.props.start ?? 0) });
    this.startTicking();
    this.subscribe('room', payload => {
      this.setState({ messages: [...this.state.messages, String(payload)] });
    });
  }

  protected startTicking(): void {
    this.setInterval(() => this.setState({ ticks: this.state.ticks + 1 }), 15);
  }

  render(): string {
    const { n, ticks, rolls, messages } = this.state;
    return html`<div><b>${n}</b> <i>${ticks}</i><ul>${rolls.map(r => html`<li>${r}</li>`)}</ul><p>${messages.join(',')}</p></div>`;
  }

  @Event()
  inc(payload: { by?: number }): void {
    this.setState({ n: this.state.n + (payload.by ?? 1) });
  }

  @Event()
  roll(): void {
    this.setState({
      rolls: [...this.state.rolls, this.ctx.randomInt(1, 6)],
      rolledAt: this.ctx.now(),
      rollId: this.ctx.id()
    });
  }

  @Event()
  setPassword(event: LiveEvent): void {
    this.setState({ user: { name: 'ada', password: event.target.value } });
  }

  @Event()
  boom(): void {
    throw new Error('boom (expected by test)');
  }
}

let lastDice: Dice | undefined;
class TrackedDice extends Dice {
  mount(): void {
    super.mount();
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    lastDice = this;
  }
}

function makeServer(record: false | RecordOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'livets-trace-test-'));
  dirs.push(dir);
  const app = new Hono();
  const server = new LiveTSServer({
    app,
    port: nextPort,
    record: record === false ? false : { dir, ...record }
  });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', TrackedDice);
  (server as unknown as { send: () => void }).send = () => {};
  return { app, server, dir };
}

async function open(app: Hono, query = '') {
  const res = await app.request('/' + query);
  const page = await res.text();
  const id = /data-livets-id="([^"]+)"/.exec(page)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(page)![1]!;
  return { id, token };
}

const loginPayload = (value: string) => ({
  type: 'setPassword',
  target: { tagName: 'input', value, dataset: {} }
});

/** Records a session that uses every kind of input. */
async function recordSession(record: RecordOptions = {}) {
  const ctx = makeServer(record);
  const { id, token } = await open(ctx.app, '?start=5');
  const component = lastDice!;
  assert.equal(await ctx.server.handleJoin('c1', id, token), true);
  await ctx.server.handleClientEvent('c1', id, 'inc', { by: 2 } as never);
  await sleep(40); // a few timer ticks
  await ctx.server.handleClientEvent('c1', id, 'roll', {} as never);
  await ctx.server.broadcast('room', 'hello');
  await sleep(5);
  await ctx.server.handleClientEvent('c1', id, 'boom', {} as never);
  await ctx.server.handleClientEvent('c1', id, 'setPassword', loginPayload('hunter2') as never);
  await ctx.server.handleClientEvent('c1', id, 'inc', {} as never);
  await ctx.server.handleClientEvent('c1', id, 'notAHandler', {} as never);
  ctx.server.markTrace(id, 'user says the count looked wrong');
  await ctx.server.handleLeave('c1', id);
  const text = await ctx.server.exportTrace(id);
  assert.ok(text, 'trace exported');
  return { ...ctx, id, token, text: text!, component };
}

test('records every kind of input as JSONL', async () => {
  const { text, id, server } = await recordSession();
  const records = parseTrace(text);
  const header = records[0]!;
  assert.equal(header.t, 'header');
  assert.equal(header.t === 'header' && header.component, 'TrackedDice');
  assert.equal(header.t === 'header' && header.componentId, id);
  const kinds = records.map(r => r.t);
  for (const kind of [
    'mount',
    'event',
    'timer',
    'message',
    'nd',
    'check',
    'error',
    'mark',
    'unmount'
  ]) {
    assert.ok(kinds.includes(kind as never), `has a ${kind} record`);
  }
  const mount = records.find(r => r.t === 'mount');
  assert.deepEqual(mount && mount.t === 'mount' && mount.props, { start: '5' });
  // Inputs are numbered in order
  const seqs = records.filter(r => 'ts' in r && 'seq' in r).map(r => (r as { seq: number }).seq);
  assert.deepEqual(
    seqs,
    seqs.map((_, i) => i + 1)
  );
  // An event that is not a handler is not an input
  assert.ok(!text.includes('notAHandler'));
  // ctx values: one random, one now, one id for the roll
  const nd = records.filter(r => r.t === 'nd').map(r => (r as { k: string }).k);
  assert.deepEqual(nd.sort(), ['id', 'now', 'random']);
  assert.ok(server.getTracePath(id)?.endsWith(`${id}.jsonl`));
});

test('replays a recorded session without divergence', async () => {
  const { text } = await recordSession();
  const result = await replay(text, {
    components: [Dice],
    fillRedacted: input =>
      input.t === 'event' && input.name === 'setPassword' ? loginPayload('hunter2') : undefined
  });
  assert.equal(result.ok, true, result.divergence?.message);
  assert.equal(result.steps, loadTrace(text).filter(r => 'ts' in r && 'seq' in r).length);
});

test('a planted bug is reported at the first step it changes, with a state diff', async () => {
  const { text } = await recordSession();
  class OffByOne extends Dice {
    inc(payload: { by?: number }): void {
      this.setState({ n: this.state.n + (payload.by ?? 1) + 1 });
    }
  }
  const result = await replay(text, { components: [OffByOne] });
  assert.equal(result.ok, false);
  const d = result.divergence!;
  assert.equal(d.kind, 'state');
  assert.equal(d.seq, 2, 'the first inc is step 2 (after mount)');
  assert.equal(d.input.t === 'event' && d.input.name, 'inc');
  assert.match(d.message, /^Step 2 \(event 'inc'\): state differs/);
  assert.match(d.diff!, /n: recorded 7, replay 8/);
  await assert.rejects(assertReplays(text, { components: [OffByOne] }), /Step 2 \(event 'inc'\)/);
});

test('a render-only change is reported as an HTML divergence', async () => {
  const { text } = await recordSession();
  class Restyled extends Dice {
    render(): string {
      return super.render().replace('<b>', '<strong>').replace('</b>', '</strong>');
    }
  }
  const result = await replay(text, { components: [Restyled] });
  assert.equal(result.divergence?.kind, 'html');
  assert.equal(result.divergence?.seq, 1);
});

test('a new exception and a missing timer are divergences; a recorded exception is not', async () => {
  const { text } = await recordSession();
  class Throws extends Dice {
    roll(): void {
      throw new Error('roll broke');
    }
  }
  const thrown = await replay(text, { components: [Throws] });
  assert.equal(thrown.divergence?.kind, 'error');
  assert.match(thrown.divergence!.message, /event 'roll'.*roll broke/);

  class NoTimer extends Dice {
    protected startTicking(): void {}
  }
  const timer = await replay(text, { components: [NoTimer] });
  assert.equal(timer.divergence?.kind, 'timer');
  assert.match(timer.divergence!.message, /timer #1 is not pending/);

  class Fixed extends Dice {
    boom(): void {}
  }
  const fixed = await replay(text, { components: [Fixed] });
  assert.equal(fixed.divergence?.kind, 'missing-error');
});

test('redaction: secrets never reach the file; replay stops at a redacted input', async () => {
  const { text } = await recordSession();
  assert.ok(!text.includes('hunter2'), 'password is not in the trace');
  assert.ok(text.includes('[REDACTED]'));
  const records = loadTrace(text);
  const login = records.find(r => r.t === 'event' && r.name === 'setPassword');
  assert.equal(
    login && login.t === 'event' && login.payload,
    '[REDACTED]',
    'event named like a secret'
  );
  const result = await replay(text, { components: [Dice] });
  assert.equal(result.divergence?.kind, 'redacted');
  assert.deepEqual(result.divergence?.input, login);
});

test('redaction by key list and by function', async () => {
  const keyed = await recordSession({ redact: ['by'] });
  const inc = loadTrace(keyed.text).find(r => r.t === 'event' && r.name === 'inc');
  assert.deepEqual(inc && inc.t === 'event' && inc.payload, { by: '[REDACTED]' });
  assert.ok(keyed.text.includes('hunter2'), 'custom key list replaces the defaults');

  const dropped = await recordSession({
    redact: (r: TraceRecord) => (r.t === 'message' ? null : r)
  });
  assert.ok(!loadTrace(dropped.text).some(r => r.t === 'message'));
});

test('recording options: off, sampling, size cap, HTTP export', async () => {
  const off = makeServer(false);
  const a = await open(off.app);
  assert.equal(off.server.getTracePath(a.id), undefined);

  const sampled = makeServer({ sample: 0 });
  const b = await open(sampled.app);
  assert.equal(await sampled.server.exportTrace(b.id), undefined);

  const capped = makeServer({ maxBytes: 600 });
  const c = await open(capped.app);
  await capped.server.handleJoin('c1', c.id, c.token);
  for (let i = 0; i < 10; i++)
    await capped.server.handleClientEvent('c1', c.id, 'inc', {} as never);
  const cappedText = (await capped.server.exportTrace(c.id))!;
  assert.ok(cappedText.length <= 700);
  assert.equal(loadTrace(cappedText).at(-1)?.t, 'truncated');

  const web = makeServer();
  const d = await open(web.app);
  assert.equal((await web.app.request(`/livets/trace/${d.id}`)).status, 403);
  const ok = await web.app.request(`/livets/trace/${d.id}?token=${encodeURIComponent(d.token)}`);
  assert.equal(ok.status, 200);
  assert.equal(parseTrace(await ok.text())[0]!.t, 'header');
});

test('replay warns about direct Date.now()/Math.random() and missing ctx values', async () => {
  const { text } = await recordSession();
  class Sloppy extends Dice {
    render(): string {
      void Date.now();
      return super.render();
    }
    roll(): void {
      super.roll();
      this.setState({ rollId: this.ctx.id() + Math.random() });
    }
  }
  const result = await replay(text, { components: [Sloppy] });
  assert.ok(
    result.warnings.some(w => /Sloppy called Date\.now\(\) in render/.test(w)),
    result.warnings.join('\n')
  );
  assert.ok(result.warnings.some(w => /Math\.random\(\)/.test(w)));
  assert.ok(
    result.warnings.some(w => /asked for a 'id' value the recording does not have/.test(w))
  );
});

test('toRegressionTest emits a runnable test that pins the fixed behaviour', async () => {
  const { text } = await recordSession({ redact: [] });
  class Fixed extends Dice {
    boom(): void {}
  }
  const workDir = join(__dirname, '..', '..', '.tmp-regression');
  mkdirSync(workDir, { recursive: true });
  dirs.push(workDir);
  writeFileSync(
    join(workDir, 'fixed-dice.ts'),
    `import { Dice } from './dice';\nexport class Fixed extends Dice {\n  boom(): void {}\n}\n`
  );
  // The test component lives in this test file; give the generated test its own copy
  writeFileSync(join(workDir, 'dice.ts'), DICE_SOURCE);
  const source = await toRegressionTest(text, {
    importFrom: './fixed-dice',
    exportName: 'Fixed',
    components: [Fixed]
  });
  assert.match(source, /import \{ Fixed \} from '.\/fixed-dice';/);
  assert.match(source, /first differed[\s\S]*at step \d+\n\/\/ \(event 'boom', missing-error\)/);
  assert.ok(!source.includes('"stack"'));
  const file = join(workDir, 'dice.regression.test.ts');
  writeFileSync(file, source);
  const tsx = require.resolve('tsx/cli');
  // A child `--test` run inside this one would report to us instead of failing
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [tsx, '--test', file], {
    encoding: 'utf8',
    cwd: workDir,
    env
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);

  // The same test fails on the original (throwing) component
  const brokenFile = join(workDir, 'dice-unfixed.regression.test.ts');
  writeFileSync(
    brokenFile,
    source.replace(
      "import { Fixed } from './fixed-dice';",
      "import { Dice as Fixed } from './dice';"
    )
  );
  const broken = spawnSync(process.execPath, [tsx, '--test', brokenFile], {
    encoding: 'utf8',
    cwd: workDir,
    env
  });
  assert.notEqual(broken.status, 0);
  assert.match(broken.stdout + broken.stderr, /Step \d+ \(event 'boom'\): the replay threw/);
});

const DICE_SOURCE = `import { LiveView, Event, html, type LiveEvent } from '@magnusbag/livets-core';
export class Dice extends LiveView<any> {
  protected state: any = { n: 0, ticks: 0, rolls: [], rolledAt: 0, rollId: '', messages: [], user: { name: '', password: '' } };
  mount(): void {
    this.setState({ n: Number(this.props.start ?? 0) });
    this.setInterval(() => this.setState({ ticks: this.state.ticks + 1 }), 15);
    this.subscribe('room', payload => {
      this.setState({ messages: [...this.state.messages, String(payload)] });
    });
  }
  render(): string {
    const { n, ticks, rolls, messages } = this.state;
    return html\`<div><b>\${n}</b> <i>\${ticks}</i><ul>\${rolls.map((r: number) => html\`<li>\${r}</li>\`)}</ul><p>\${messages.join(',')}</p></div>\`;
  }
  @Event() inc(payload: { by?: number }): void { this.setState({ n: this.state.n + (payload.by ?? 1) }); }
  @Event() roll(): void {
    this.setState({ rolls: [...this.state.rolls, this.ctx.randomInt(1, 6)], rolledAt: this.ctx.now(), rollId: this.ctx.id() });
  }
  @Event() setPassword(event: LiveEvent): void { this.setState({ user: { name: 'ada', password: event.target.value } }); }
  @Event() boom(): void { throw new Error('boom (expected by test)'); }
}
`;
