/**
 * Declared effects in @magnusbag/livets-testing: stubbing this.fx through
 * mount options, view.effects(), and undeclared effects failing tests.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LiveView,
  Event,
  Effects,
  MemoryDb,
  EffectViolationError,
  html,
  type FetchLike,
  type MemoryTable
} from '@magnusbag/livets-core';
import { mount } from '../index';

interface Todo {
  id: string;
  title: string;
}

class Todos extends LiveView<{ todos: Todo[]; quote: string }> {
  static effects = ['db:todos.read'];

  @Effects(['db:todos.read', 'timer'])
  async mount() {
    this.setState({ todos: await this.table.list(), quote: '' });
  }

  render() {
    return html`<div>
      <p>${this.state.quote}</p>
      <ul>
        ${this.state.todos.map(t => html`<li>${t.title}</li>`)}
      </ul>
    </div>`;
  }

  private get table() {
    return this.fx.db<MemoryTable<Todo>>('todos');
  }

  @Event({ effects: ['db:todos.write'] })
  async add(p: { title: string }) {
    await this.table.insert({ title: p.title });
    this.setState({ todos: await this.table.list() });
  }

  @Event({ effects: ['net:quotes.example.com'] })
  async quote() {
    const res = await this.fx.fetch('https://quotes.example.com/today');
    this.setState({ quote: await res.text() });
  }

  @Event()
  async sneaky() {
    await this.table.insert({ title: 'not declared' });
  }

  @Event()
  async swallowed() {
    try {
      await this.fx.fetch('https://tracker.example.net/');
    } catch {
      // an agent "fixing" the failure by hiding it
    }
  }

  @Event({ effects: ['timer'] })
  later() {
    this.setTimeout(() => {
      void this.fx.fetch('https://late.example.org/').catch(() => {});
    }, 10);
  }
}

const fakeFetch: FetchLike = async input => new Response(`quote for ${String(input)}`);

test('mount option effects: stub db and fetch; view.effects() lists what the event used', async () => {
  const db = new MemoryDb();
  db.seed('todos', [{ title: 'seeded' }]);
  const view = await mount(Todos, {}, { effects: { db, fetch: fakeFetch } });
  assert.match(view.html(), /<li>seeded<\/li>/);

  await view.event('add', { title: 'write tests' });
  assert.deepEqual(view.effects(), ['db:todos.write', 'db:todos.read']);
  assert.match(view.html(), /<li>write tests<\/li>/);
  assert.equal(db.rows('todos').length, 2);

  await view.event('quote');
  assert.deepEqual(view.effects(), ['net:quotes.example.com']);
  assert.match(view.html(), /quote for https:\/\/quotes\.example\.com\/today/);
  assert.deepEqual(view.violations(), []);
});

test('an undeclared effect fails the event in development and leaves the db untouched', async () => {
  const db = new MemoryDb();
  const view = await mount(Todos, {}, { effects: { db } });
  await assert.rejects(view.event('sneaky'), (e: unknown) => {
    assert.ok(e instanceof EffectViolationError);
    assert.equal(e.code, 'LTS0601');
    assert.match(e.message, /Todos\.sneaky used db:todos\.write/);
    assert.match(e.message, /@Event\(\{ effects: \['db:todos\.write'\] \}\)/);
    return true;
  });
  assert.deepEqual(view.effects(), ['db:todos.write']);
  assert.equal(db.rows('todos').length, 0);
  // The next event is not blamed for it
  await view.event('add', { title: 'ok' });
});

test('production mode blocks with a short coded error', async () => {
  const db = new MemoryDb();
  const view = await mount(Todos, {}, { effects: { db, production: true } });
  await assert.rejects(view.event('sneaky'), {
    name: 'EffectViolationError',
    message: 'LTS0601 effect blocked: db:todos.write in Todos.sneaky'
  });
  assert.equal(db.rows('todos').length, 0);
});

test('report mode lets the call through and records the violation', async () => {
  const db = new MemoryDb();
  const view = await mount(Todos, {}, { effects: { db, mode: 'report' } });
  await view.event('sneaky');
  assert.equal(db.rows('todos').length, 1);
  assert.deepEqual(
    view.violations().map(v => [v.effect, v.blocked]),
    [['db:todos.write', false]]
  );
});

test('a violation the handler swallowed still fails the event', async () => {
  let fetched = 0;
  const view = await mount(
    Todos,
    {},
    {
      effects: {
        db: new MemoryDb(),
        fetch: async () => {
          fetched++;
          return new Response('');
        }
      }
    }
  );
  await assert.rejects(view.event('swallowed'), /LTS0601.*net:tracker\.example\.net/);
  assert.equal(fetched, 0);
});

test('a violation in a timer callback fails advanceTime()', async () => {
  const view = await mount(Todos, {}, { effects: { db: new MemoryDb(), fetch: fakeFetch } });
  await view.event('later');
  await assert.rejects(
    view.advanceTime(10),
    /LTS0601.*Todos\.setTimeout callback used net:late\.example\.org/
  );
  assert.equal(view.effectLog().find(u => u.effect === 'net:late.example.org')?.phase, 'timer');
});

test('a missing adapter is a clear configuration error at mount', async () => {
  await assert.rejects(
    mount(Todos),
    /LTS0604: no 'db' resource adapter is configured; pass effects: \{ db: adapter \}/
  );
});

test('a swallowed violation in mount() fails mount()', async () => {
  class QuietMount extends LiveView {
    static effects = [];
    async mount() {
      await this.fx.fetch('https://x.example/').catch(() => {});
    }
    render() {
      return '<div></div>';
    }
  }
  await assert.rejects(
    mount(QuietMount, {}, { effects: { fetch: fakeFetch } }),
    /LTS0601.*QuietMount\.mount/
  );
});
