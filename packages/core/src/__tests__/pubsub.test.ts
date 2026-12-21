import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryPubSub } from '../pubsub';

const tick = () => new Promise(r => setTimeout(r, 0));

test('delivers to every subscriber of a topic, asynchronously', async () => {
  const ps = new InMemoryPubSub();
  const got: string[] = [];
  ps.subscribe('a', (p, t) => {
    got.push(`1:${t}:${p}`);
  });
  ps.subscribe('a', p => {
    got.push(`2:${p}`);
  });
  ps.subscribe('b', p => {
    got.push(`b:${p}`);
  });
  ps.publish('a', 'x');
  assert.deepEqual(got, [], 'not delivered synchronously');
  await tick();
  assert.deepEqual(got, ['1:a:x', '2:x']);
});

test('unsubscribe removes only that subscription and is idempotent', async () => {
  const ps = new InMemoryPubSub();
  let n = 0;
  const handler = () => {
    n++;
  };
  const off1 = ps.subscribe('a', handler);
  ps.subscribe('a', handler);
  assert.equal(ps.subscriberCount('a'), 2);
  off1();
  off1();
  assert.equal(ps.subscriberCount('a'), 1);
  ps.publish('a', null);
  await tick();
  assert.equal(n, 1);
});

test('a handler removed between publish and delivery is skipped', async () => {
  const ps = new InMemoryPubSub();
  let n = 0;
  const off = ps.subscribe('a', () => {
    n++;
  });
  ps.publish('a', null);
  off();
  await tick();
  assert.equal(n, 0);
  assert.equal(ps.subscriberCount(), 0);
});

test('throwing and rejecting handlers are isolated', async () => {
  const ps = new InMemoryPubSub();
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  let n = 0;
  try {
    ps.subscribe('a', () => {
      throw new Error('sync');
    });
    ps.subscribe('a', async () => {
      throw new Error('async');
    });
    ps.subscribe('a', () => {
      n++;
    });
    ps.publish('a', null);
    await tick();
  } finally {
    console.error = origError;
  }
  assert.equal(n, 1);
  assert.equal(errors.length, 2);
});

test('publishing from a handler does not re-enter synchronously', async () => {
  const ps = new InMemoryPubSub();
  const order: string[] = [];
  ps.subscribe('a', p => {
    order.push(`a:${p}`);
    if (p === 1) {
      ps.publish('a', 2);
      order.push('after publish');
    }
  });
  ps.publish('a', 1);
  await tick();
  await tick();
  assert.deepEqual(order, ['a:1', 'after publish', 'a:2']);
});
