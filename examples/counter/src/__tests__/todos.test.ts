/**
 * Declared effects in the todo example, without a browser: the db adapter
 * and the external fetch are stubbed through mount options, and an
 * undeclared call fails in development and is blocked in production.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EffectViolationError, MemoryDb, type FetchLike } from '@magnusbag/livets-core';
import { mount } from '@magnusbag/livets-testing';
import { TodoComponent } from '../todo-component';
import { UndeclaredEffectFixture } from '../fixtures/effects-component';

const suggestion: FetchLike = async () => Response.json({ title: 'Stubbed suggestion' });

/** Pretends to be the real network: records every request. */
function recordingFetch(): { fetch: FetchLike; requests: string[] } {
  const requests: string[] = [];
  return {
    requests,
    fetch: async input => {
      requests.push(String(input));
      return Response.json({ title: 'x' });
    }
  };
}

describe('TodoComponent (declared effects)', () => {
  it('reads seeded todos in mount and writes through the db adapter', async () => {
    const db = new MemoryDb();
    db.seed('todos', [{ title: 'seeded', done: false }]);
    const view = await mount(TodoComponent, {}, { effects: { db, fetch: suggestion } });
    assert.match(view.html(), /seeded/);

    await view.event('draft', { target: { value: 'Buy milk' } });
    assert.deepEqual(view.effects(), []);
    await view.event('add');
    assert.deepEqual(view.effects(), ['db:todos.write', 'db:todos.read']);
    assert.deepEqual(
      db.rows('todos').map(r => r.title),
      ['seeded', 'Buy milk']
    );
    assert.match(view.html(), /2 open/);

    const id = db.rows('todos')[1]!.id;
    await view.event('toggle', { target: { value: id } });
    assert.match(view.html(), /1 open/);
  });

  it('suggest uses the declared external API (stubbed here)', async () => {
    const view = await mount(
      TodoComponent,
      {},
      { effects: { db: new MemoryDb(), fetch: suggestion } }
    );
    await view.event('suggest');
    assert.deepEqual(view.effects(), ['net:localhost']);
    assert.match(view.html(), /value="Stubbed suggestion"/);
  });

  it('an undeclared ambient fetch fails the event in development', async () => {
    const net = recordingFetch();
    const view = await mount(
      UndeclaredEffectFixture,
      {},
      { effects: { db: new MemoryDb(), fetch: net.fetch } }
    );
    await assert.rejects(view.event('sendAnalytics'), (e: unknown) => {
      assert.ok(e instanceof EffectViolationError);
      assert.equal(e.code, 'LTS0601');
      assert.match(
        e.message,
        /UndeclaredEffectFixture\.sendAnalytics used net:127\.0\.0\.1 \(via fetch\)/
      );
      assert.match(e.message, /Prefer this\.fx\.fetch/);
      return true;
    });
    assert.deepEqual(view.effects(), ['net:127.0.0.1']);
  });

  it('is blocked in production, with a short coded error', async () => {
    const lines: string[] = [];
    const view = await mount(
      UndeclaredEffectFixture,
      {},
      { effects: { db: new MemoryDb(), production: true, log: line => lines.push(line) } }
    );
    await assert.rejects(view.event('sendAnalytics'), {
      message: 'LTS0601 effect blocked: net:127.0.0.1 in UndeclaredEffectFixture.sendAnalytics'
    });
    assert.equal(lines.length, 1);
    assert.match(
      lines[0]!,
      /^\[livets\] LTS0601 effect blocked \{"component":"UndeclaredEffectFixture","handler":"sendAnalytics"/
    );
    // The rest of the component keeps working
    await view.event('draft', { target: { value: 'still fine' } });
    await view.event('add');
    assert.match(view.html(), /still fine/);
  });
});
