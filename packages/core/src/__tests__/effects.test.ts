/**
 * Declared effects, layer (a): declarations, `this.fx` capabilities, scopes
 * per phase, LiveView's own timers and pub/sub, modes and the replay hook.
 * Ambient interception (layer b) is in effects-ambient.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'os';
import * as path from 'path';
import { mkdtempSync, readFileSync } from 'fs';
import { LiveView, type LiveViewHost } from '../live-view';
import { Event, Effects } from '../decorators';
import { InMemoryPubSub } from '../pubsub';
import {
  EffectRuntime,
  EffectViolationError,
  MemoryDb,
  validateEffect,
  type EffectsOptions,
  type EffectUse,
  type EffectViolation,
  type MemoryTable,
  type FetchLike
} from '../effects';

interface Recorder {
  runtime: EffectRuntime;
  uses: EffectUse[];
  violations: EffectViolation[];
  logs: string[];
  fetched: string[];
}

function attach(component: LiveView<any, any>, options: EffectsOptions = {}): Recorder {
  const rec: Recorder = {
    uses: [],
    violations: [],
    logs: [],
    fetched: [],
    runtime: undefined as unknown as EffectRuntime
  };
  const fakeFetch: FetchLike = async input => {
    rec.fetched.push(String(input instanceof URL ? input.href : input));
    return new Response('ok');
  };
  rec.runtime = new EffectRuntime({
    fetch: fakeFetch,
    ambient: false,
    log: line => rec.logs.push(line),
    onEffect: u => rec.uses.push(u),
    onViolation: v => rec.violations.push(v),
    ...options
  });
  const host: LiveViewHost = {
    requestRender() {},
    pubsub: new InMemoryPubSub(),
    effects: rec.runtime
  };
  component._attachHost(host);
  return rec;
}

async function rejectsWith(
  p: unknown,
  code: string,
  pattern?: RegExp
): Promise<EffectViolationError> {
  let caught: unknown;
  try {
    await p;
  } catch (e) {
    caught = e;
  }
  assert.ok(
    caught instanceof EffectViolationError,
    `expected EffectViolationError, got ${String(caught)}`
  );
  assert.equal(caught.code, code);
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ===== Declarations =====

test('validateEffect: accepts the vocabulary and canonicalises', () => {
  assert.equal(validateEffect('net:API.Example.com'), 'net:api.example.com');
  assert.equal(validateEffect('net:*.stripe.com'), 'net:*.stripe.com');
  assert.equal(validateEffect('net:localhost:3000'), 'net:localhost:3000');
  assert.equal(validateEffect('db:todos.read'), 'db:todos.read');
  assert.equal(validateEffect('db:todos.*'), 'db:todos.*');
  assert.equal(validateEffect('fs:/var/data/**.write'), 'fs:/var/data/**.write');
  assert.equal(validateEffect('fs:data/x.json.read'), `fs:${path.resolve('data/x.json')}.read`);
  assert.equal(validateEffect('env:STRIPE_*'), 'env:STRIPE_*');
  assert.equal(validateEffect('pubsub:chat:lobby.publish'), 'pubsub:chat:lobby.publish');
  assert.equal(validateEffect('timer'), 'timer');
  assert.equal(validateEffect('mail:send'), 'mail:send');
  assert.equal(validateEffect('kv:sessions.read'), 'kv:sessions.read');
});

test('validateEffect: rejects typos and catch-alls with LTS0603', () => {
  for (const bad of [
    '',
    '*',
    '**',
    'db:todos.writ',
    'db:todos',
    'fs:/tmp/x',
    'pubsub:chat',
    'pubsub:chat.send',
    'net:a.com/path',
    'env:has-dash',
    'timer:x',
    'net: a.com',
    'Net:a.com'
  ]) {
    assert.throws(() => validateEffect(bad), /LTS0603/, bad);
  }
});

test('@Event with an invalid effect fails when the class is defined', () => {
  assert.throws(() => {
    class Bad extends LiveView {
      mount() {}
      render() {
        return '<div></div>';
      }
      @Event({ effects: ['db:todos.writ'] }) save() {}
    }
    void Bad;
  }, /LTS0603.*db:todos\.writ/);
  assert.throws(() => {
    class Bad2 extends LiveView {
      @Effects(['nope']) mount() {}
      render() {
        return '<div></div>';
      }
    }
    void Bad2;
  }, /LTS0603/);
});

test('static effects are validated on first use', async () => {
  class BadStatic extends LiveView {
    static effects = ['net:ok.com', 'pubsub:x'];
    mount() {}
    render() {
      return '<div></div>';
    }
  }
  const c = new BadStatic();
  attach(c);
  await assert.rejects(c._mount(), /LTS0603.*BadStatic\.effects/);
});

test("@Event('alias', { effects }) and @Event({ name, effects }) keep the alias", async () => {
  class Aliased extends LiveView {
    static effects = [];
    mount() {}
    render() {
      return '<div></div>';
    }
    @Event('go', { effects: ['net:a.com'] }) first() {
      return this.fx.fetch('https://a.com/');
    }
    @Event({ name: 'other', effects: ['net:b.com'] }) second() {
      return this.fx.fetch('https://b.com/');
    }
  }
  const c = new Aliased();
  const rec = attach(c);
  await c._mount();
  assert.equal(c.canHandleEvent('go'), true);
  assert.equal(c.canHandleEvent('other'), true);
  await c.handleEvent('go', {});
  await c.handleEvent('other', {});
  assert.deepEqual(rec.fetched, ['https://a.com/', 'https://b.com/']);
});

// ===== this.fx.fetch =====

class Fetcher extends LiveView {
  static effects = [];
  mount() {}
  render() {
    return '<div></div>';
  }
  @Event({ effects: ['net:api.example.com'] }) async declared() {
    await this.fx.fetch('https://api.example.com/v1/x');
  }
  @Event({ effects: ['net:api.example.com'] }) async undeclared() {
    await this.fx.fetch('https://evil.example.net/steal');
  }
  @Event({ effects: ['net:*.example.com'] }) async wildcard(p: { url: string }) {
    await this.fx.fetch(p.url);
  }
  @Event({ effects: ['net:localhost:3000'] }) async port(p: { url: string }) {
    await this.fx.fetch(p.url);
  }
  @Event() async nothing() {
    await this.fx.fetch(new URL('https://api.example.com/'));
  }
}

test('fx.fetch: a declared host goes through the configured fetch', async () => {
  const c = new Fetcher();
  const rec = attach(c);
  await c._mount();
  await c.handleEvent('declared', {});
  assert.deepEqual(rec.fetched, ['https://api.example.com/v1/x']);
  assert.deepEqual(
    rec.uses.map(u => [u.effect, u.via, u.handler, u.allowed]),
    [['net:api.example.com', 'this.fx.fetch', 'declared', true]]
  );
});

test('fx.fetch: an undeclared host is refused before any I/O, with a fix in the message', async () => {
  const c = new Fetcher();
  const rec = attach(c);
  await c._mount();
  const err = await rejectsWith(
    c.handleEvent('undeclared', {}),
    'LTS0601',
    /Fetcher\.undeclared used net:evil\.example\.net \(via this\.fx\.fetch\)/
  );
  assert.match(err.message, /@Event\(\{ effects: \['net:evil\.example\.net'\] \}\)/);
  assert.match(err.message, /Declared for undeclared: net:api\.example\.com/);
  assert.deepEqual(rec.fetched, []);
  assert.equal(rec.violations.length, 1);
  assert.equal(rec.violations[0]!.blocked, true);
  // A handler with no declaration of its own may do nothing
  await rejectsWith(c.handleEvent('nothing', {}), 'LTS0601');
});

test('fx.fetch: wildcards and ports', async () => {
  const c = new Fetcher();
  const rec = attach(c);
  await c._mount();
  await c.handleEvent('wildcard', { url: 'https://api.example.com/' });
  await c.handleEvent('wildcard', { url: 'https://a.b.example.com/' });
  await rejectsWith(c.handleEvent('wildcard', { url: 'https://example.com/' }), 'LTS0601');
  await rejectsWith(c.handleEvent('wildcard', { url: 'https://example.com.evil.net/' }), 'LTS0601');
  await c.handleEvent('port', { url: 'http://localhost:3000/x' });
  await rejectsWith(c.handleEvent('port', { url: 'http://localhost:3001/x' }), 'LTS0601');
  await rejectsWith(c.handleEvent('port', { url: 'http://localhost/x' }), 'LTS0601');
  assert.equal(rec.fetched.length, 3);
});

// ===== this.fx.db and other resources =====

interface Todo {
  id: string;
  title: string;
}

class TodoList extends LiveView {
  static effects = ['db:todos.read'];
  mount() {}
  render() {
    return '<div></div>';
  }
  private get todos() {
    return this.fx.db<MemoryTable<Todo>>('todos');
  }
  @Event() async list() {
    return this.todos.list();
  }
  @Event({ effects: ['db:todos.write'] }) async add(p: { title: string }) {
    await this.todos.insert({ title: p.title });
  }
  @Event() async sneakyAdd() {
    await this.todos.insert({ title: 'sneaky' });
  }
  @Event({ effects: ['db:todos.write'] }) async otherTable() {
    await this.fx.db('users').list();
  }
  @Event() rawClient() {
    return Object.keys(this.todos);
  }
}

test('fx.db: operations are gated by the adapter-declared action', async () => {
  const db = new MemoryDb();
  const c = new TodoList();
  attach(c, { db });
  await c._mount();
  await c.handleEvent('add', { title: 'one' });
  assert.deepEqual(
    db.rows('todos').map(r => r.title),
    ['one']
  );
  await rejectsWith(
    c.handleEvent('sneakyAdd', {}),
    'LTS0601',
    /db:todos\.write \(via this\.fx\.db\('todos'\)\.insert\)/
  );
  await rejectsWith(c.handleEvent('otherTable', {}), 'LTS0601', /db:users\.read/);
  assert.equal(db.rows('todos').length, 1);
  // Only the adapter's declared operations exist on the wrapper
  assert.deepEqual(c.handleEvent('rawClient', {}), ['list', 'get', 'insert', 'update', 'delete']);
});

test('fx.db without a db adapter is LTS0604', async () => {
  const c = new TodoList();
  attach(c);
  await c._mount();
  await assert.rejects(
    Promise.resolve().then(() => c.handleEvent('add', { title: 'x' })),
    /LTS0604.*effects: \{ db: adapter \}/
  );
});

test('fx.resource: custom adapters, and callbacks run in the caller scope', async () => {
  const seen: string[] = [];
  const kv = {
    operations: { get: 'read', withLock: 'write' },
    open: (name: string) => ({
      get: (key: string) => `${name}:${key}`,
      withLock: (fn: () => unknown) => fn()
    })
  };
  class KvUser extends LiveView {
    static effects = [];
    mount() {}
    render() {
      return '<div></div>';
    }
    @Event({ effects: ['kv:sessions.*'] }) read() {
      seen.push(this.fx.resource<{ get(k: string): string }>('kv', 'sessions').get('a'));
    }
    @Event({ effects: ['kv:sessions.write'] }) async lockThenFetch() {
      // The callback is the handler's code: still checked, though the adapter is trusted
      await this.fx
        .resource<{ withLock(fn: () => unknown): unknown }>('kv', 'sessions')
        .withLock(() => this.fx.fetch('https://not-declared.example/'));
    }
  }
  const c = new KvUser();
  attach(c, { resources: { kv } });
  await c._mount();
  c.handleEvent('read', {});
  assert.deepEqual(seen, ['sessions:a']);
  await rejectsWith(c.handleEvent('lockThenFetch', {}), 'LTS0601', /net:not-declared\.example/);
});

test('a resource adapter with an invalid action is rejected at configuration', () => {
  assert.throws(
    () =>
      new EffectRuntime({ resources: { db: { operations: { drop: 'nuke' }, open: () => ({}) } } }),
    /LTS0603/
  );
});

// ===== env, fs, run, has =====

test('fx.env, fx.fs, fx.run and fx.has', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'livets-fx-'));
  process.env.LIVETS_FX_TEST = 'secret';
  const sent: string[] = [];
  class Misc extends LiveView {
    static effects = [];
    mount() {}
    render() {
      return '<div></div>';
    }
    @Event({ effects: ['env:LIVETS_FX_TEST'] }) readEnv() {
      return this.fx.env('LIVETS_FX_TEST');
    }
    @Event() readOtherEnv() {
      return this.fx.env('HOME');
    }
    @Event({ effects: [`fs:${dir}/**.write`, `fs:${dir}/*.read`] }) async files() {
      await this.fx.fs.writeFile(path.join(dir, 'a.txt'), 'hello');
      return this.fx.fs.readFile(path.join(dir, 'a.txt'), 'utf8');
    }
    @Event({ effects: [`fs:${dir}/*.read`] }) async writeDenied() {
      await this.fx.fs.writeFile(path.join(dir, 'b.txt'), 'nope');
    }
    @Event({ effects: [`fs:${dir}/*.read`] }) async readOutside() {
      await this.fx.fs.readFile('/etc/hostname');
    }
    @Event({ effects: ['mail:send'] }) mail() {
      return this.fx.run('mail:send', () => sent.push('hi'));
    }
    @Event() mailDenied() {
      return this.fx.run('mail:send', () => sent.push('no'));
    }
    @Event({ effects: ['net:a.com'] }) has() {
      return [this.fx.has('net:a.com'), this.fx.has('net:b.com')];
    }
  }
  const c = new Misc();
  attach(c);
  await c._mount();
  assert.equal(c.handleEvent('readEnv', {}), 'secret');
  assert.throws(() => c.handleEvent('readOtherEnv', {}), /LTS0601.*env:HOME/);
  assert.equal(await c.handleEvent('files', {}), 'hello');
  await rejectsWith(c.handleEvent('writeDenied', {}), 'LTS0601', /\.write/);
  assert.throws(() => readFileSync(path.join(dir, 'b.txt')), /ENOENT/);
  await rejectsWith(c.handleEvent('readOutside', {}), 'LTS0601', /fs:\/etc\/hostname\.read/);
  c.handleEvent('mail', {});
  assert.throws(() => c.handleEvent('mailDenied', {}), /LTS0601.*mail:send/);
  assert.deepEqual(sent, ['hi']);
  assert.deepEqual(c.handleEvent('has', {}), [true, false]);
});

// ===== Phases: static effects, mount, render, timers, pub/sub =====

test('static effects apply to every handler; a handler declaration does not leak to others', async () => {
  class Shared extends LiveView {
    static effects = ['net:shared.com'];
    mount() {}
    render() {
      return '<div></div>';
    }
    @Event({ effects: ['net:only-a.com'] }) a(p: { url: string }) {
      return this.fx.fetch(p.url);
    }
    @Event() b(p: { url: string }) {
      return this.fx.fetch(p.url);
    }
  }
  const c = new Shared();
  attach(c);
  await c._mount();
  await c.handleEvent('a', { url: 'https://shared.com/' });
  await c.handleEvent('a', { url: 'https://only-a.com/' });
  await c.handleEvent('b', { url: 'https://shared.com/' });
  await rejectsWith(c.handleEvent('b', { url: 'https://only-a.com/' }), 'LTS0601');
});

test('subclasses inherit static effects and handler declarations', async () => {
  class Base extends LiveView {
    static effects = ['net:base.com'];
    mount() {}
    render() {
      return '<div></div>';
    }
    @Event({ effects: ['net:handler.com'] }) go(p: { url: string }) {
      return this.fx.fetch(p.url);
    }
  }
  class Child extends Base {}
  const c = new Child();
  attach(c);
  await c._mount();
  await c.handleEvent('go', { url: 'https://base.com/' });
  await c.handleEvent('go', { url: 'https://handler.com/' });
  await rejectsWith(c.handleEvent('go', { url: 'https://x.com/' }), 'LTS0601', /Child\.go/);
});

test('mount() declares with @Effects; undeclared effects in mount fail the mount', async () => {
  const db = new MemoryDb();
  db.seed('todos', [{ title: 'seeded' }]);
  class Loads extends LiveView<{ titles: string[] }> {
    static effects = [];
    @Effects(['db:todos.read'])
    async mount() {
      const rows = await this.fx.db<MemoryTable<Todo>>('todos').list();
      this.setState({ titles: rows.map(r => r.title) });
    }
    render() {
      return `<ul>${this.state.titles.map(t => `<li>${t}</li>`).join('')}</ul>`;
    }
  }
  class LoadsUndeclared extends LiveView {
    static effects = [];
    async mount() {
      await this.fx.db('todos').list();
    }
    render() {
      return '<div></div>';
    }
  }
  const ok = new Loads();
  attach(ok, { db });
  await ok._mount();
  assert.match(ok._render(), /<li>seeded<\/li>/);
  const bad = new LoadsUndeclared();
  attach(bad, { db });
  await rejectsWith(bad._mount(), 'LTS0601', /add @Effects\(\['db:todos\.read'\]\) to mount\(\)/);
});

test('render() must be effect-free, even with static effects (LTS0602)', async () => {
  class Impure extends LiveView {
    static effects = ['env:HOME'];
    mount() {}
    render() {
      return `<div>${this.fx.env('HOME')}</div>`;
    }
  }
  const c = new Impure();
  const rec = attach(c);
  await c._mount();
  assert.throws(
    () => c._render(),
    (e: unknown) => {
      assert.ok(e instanceof EffectViolationError);
      assert.equal(e.code, 'LTS0602');
      assert.match(e.message, /Impure\.render\(\) used env:HOME/);
      assert.match(e.message, /render\(\) must not have effects/);
      return true;
    }
  );
  assert.equal(rec.violations[0]!.phase, 'render');
});

test('timers need `timer`; callbacks get static effects plus their own, not the creator’s', async () => {
  const results: string[] = [];
  class Ticker extends LiveView {
    static effects = ['net:static.com'];
    mount() {}
    render() {
      return '<div></div>';
    }
    @Event() noTimer() {
      this.setTimeout(() => {}, 1);
    }
    @Event({ effects: ['timer', 'net:creator.com'] }) start() {
      this.setTimeout(
        async () => {
          await this.fx.fetch('https://static.com/');
          await this.fx.fetch('https://own.com/');
          results.push('ok');
          try {
            await this.fx.fetch('https://creator.com/');
          } catch (e) {
            results.push((e as EffectViolationError).code);
          }
        },
        1,
        { effects: ['net:own.com'] }
      );
    }
  }
  const c = new Ticker();
  const rec = attach(c);
  await c._mount();
  assert.throws(() => c.handleEvent('noTimer', {}), /LTS0601.*timer \(via this\.setTimeout\)/);
  c.handleEvent('start', {});
  await sleep(30);
  assert.deepEqual(results, ['ok', 'LTS0601']);
  const v = rec.violations.find(x => x.effect === 'net:creator.com')!;
  assert.equal(v.phase, 'timer');
  assert.match(
    (await import('../effects')).describeViolation(v),
    /3rd argument of this\.setTimeout/
  );
  c._disposeResources();
});

test('pub/sub: subscribe and broadcast are checked per topic; handlers get their own scope', async () => {
  const got: unknown[] = [];
  class Room extends LiveView {
    static effects = [];
    @Effects(['pubsub:room:*.subscribe'])
    mount() {
      this.subscribe('room:1', payload => {
        got.push(payload);
        // Undeclared inside the handler scope
        void this.fx.fetch('https://x.com/').catch(e => got.push((e as EffectViolationError).code));
      });
    }
    render() {
      return '<div></div>';
    }
    @Event({ effects: ['pubsub:room:1.publish'] }) send() {
      return this.broadcast('room:1', 'hi');
    }
    @Event({ effects: ['pubsub:room:1.publish'] }) sendElsewhere() {
      return this.broadcast('room:2', 'hi');
    }
    @Event() subscribeLate() {
      this.subscribe('other', () => {});
    }
  }
  const c = new Room();
  attach(c);
  await c._mount();
  await c.handleEvent('send', {});
  await sleep(10);
  assert.deepEqual(got, ['hi', 'LTS0601']);
  assert.throws(() => c.handleEvent('sendElsewhere', {}), /LTS0601.*pubsub:room:2\.publish/);
  assert.throws(() => c.handleEvent('subscribeLate', {}), /LTS0601.*pubsub:other\.subscribe/);
  c._disposeResources();
});

// ===== Unchecked components, strict, modes =====

class Legacy extends LiveView {
  mount() {
    this.setInterval(() => {}, 1000);
  }
  render() {
    return '<div></div>';
  }
  @Event() go() {
    return this.fx.fetch('https://anything.example/');
  }
}

test('unchecked components (no declarations) run as before; fx still works and is recorded', async () => {
  const c = new Legacy();
  const rec = attach(c);
  await c._mount();
  await c.handleEvent('go', {});
  assert.deepEqual(rec.fetched, ['https://anything.example/']);
  assert.equal(rec.violations.length, 0);
  assert.equal(rec.uses.find(u => u.effect === 'net:anything.example')?.phase, 'none');
  c._disposeResources();
});

test('strict: components that declare nothing may do nothing', async () => {
  const c = new Legacy();
  attach(c, { strict: true });
  await rejectsWith(c._mount(), 'LTS0601', /Legacy\.mount used timer/);
});

test('report mode: nothing is blocked, every violation is reported and logged once', async () => {
  const c = new Fetcher();
  const rec = attach(c, { mode: 'report' });
  await c._mount();
  await c.handleEvent('undeclared', {});
  await c.handleEvent('undeclared', {});
  assert.deepEqual(rec.fetched, [
    'https://evil.example.net/steal',
    'https://evil.example.net/steal'
  ]);
  assert.equal(rec.violations.length, 2);
  assert.equal(rec.violations[0]!.blocked, false);
  assert.equal(rec.logs.length, 1);
  assert.match(rec.logs[0]!, /report-only, not blocked/);
});

test('production: blocked with a short message and one structured log line per site', async () => {
  const c = new Fetcher();
  const rec = attach(c, { production: true });
  await c._mount();
  const err = await rejectsWith(c.handleEvent('undeclared', {}), 'LTS0601');
  assert.equal(err.message, 'LTS0601 effect blocked: net:evil.example.net in Fetcher.undeclared');
  await rejectsWith(c.handleEvent('undeclared', {}), 'LTS0601');
  assert.deepEqual(rec.fetched, []);
  assert.equal(rec.logs.length, 1);
  assert.match(
    rec.logs[0]!,
    /^\[livets\] LTS0601 effect blocked \{"component":"Fetcher","handler":"undeclared"/
  );
});

test("mode 'off': no scopes and no checks", async () => {
  const c = new Fetcher();
  const rec = attach(c, { mode: 'off' });
  await c._mount();
  await c.handleEvent('undeclared', {});
  assert.equal(rec.fetched.length, 1);
  assert.equal(rec.violations.length, 0);
});

test('a swallowed violation is still reported', async () => {
  class Swallows extends LiveView {
    static effects = [];
    mount() {}
    render() {
      return '<div></div>';
    }
    @Event() async quiet() {
      try {
        await this.fx.fetch('https://x.com/');
      } catch {
        // ignored on purpose
      }
    }
  }
  const c = new Swallows();
  const rec = attach(c);
  await c._mount();
  await c.handleEvent('quiet', {});
  assert.equal(rec.violations.length, 1);
  assert.equal(rec.fetched.length, 0);
});

// ===== Replay hook =====

test('around: a recorder sees every capability call; a replayer can answer without I/O', async () => {
  const recorded: Array<{ effect: string; handler: string; via: string }> = [];
  const c = new Fetcher();
  const rec = attach(c, {
    around: (call, proceed) => {
      recorded.push({ effect: call.effect, handler: call.handler, via: call.via });
      return call.effect === 'net:api.example.com'
        ? Promise.resolve(new Response('replayed'))
        : proceed();
    }
  });
  await c._mount();
  await c.handleEvent('declared', {});
  assert.deepEqual(recorded, [
    { effect: 'net:api.example.com', handler: 'declared', via: 'fetch' }
  ]);
  assert.deepEqual(rec.fetched, [], 'the replayed call did no I/O');
  // around runs after the check: undeclared calls never reach it
  await rejectsWith(c.handleEvent('undeclared', {}), 'LTS0601');
  assert.equal(recorded.length, 1);
});
