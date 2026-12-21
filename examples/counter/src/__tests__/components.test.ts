/**
 * Component tests without a browser, using @magnusbag/livets-testing.
 * Run with `npm run test:unit` (the Playwright suite in e2e/ covers the
 * browser side).
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryPubSub } from '@magnusbag/livets-core';
import { mount } from '@magnusbag/livets-testing';
import { CounterComponent } from '../counter-component';
import { EchoFixture } from '../fixtures/echo-component';
import { ListFixture } from '../fixtures/list-component';
import { HooksFixture } from '../fixtures/hooks-component';
import { NavAFixture, liveNavComponents } from '../fixtures/nav-components';
import { ClockFixture, liveClocks } from '../fixtures/clock-component';
import { ChatFixture } from '../fixtures/chat-component';

// The counter logs on mount/update; keep the test output readable
const originalLog = console.log;
beforeEach(() => {
  console.log = () => {};
});
afterEach(() => {
  console.log = originalLog;
});

/** Text content of the element with `id`. */
function textOf(html: string, id: string): string | undefined {
  const match = new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(html);
  return match?.[1]?.trim();
}

describe('CounterComponent', () => {
  it('starts at zero', async () => {
    const view = await mount(CounterComponent);
    assert.equal(view.state.count, 0);
    assert.match(view.html(), /Count is negative or zero/);
  });

  it('increments, decrements and resets', async () => {
    const view = await mount(CounterComponent);
    await view.event('increment');
    await view.event('increment');
    assert.equal(view.state.count, 2);
    assert.match(view.html(), /Count is positive/);
    assert.match(view.html(), /text-green-600/);

    await view.event('decrement');
    assert.equal(view.state.count, 1);
    await view.event('reset');
    assert.equal(view.state.count, 0);
    assert.match(view.html(), /text-red-600/);
  });

  it('only patches what changed', async () => {
    const view = await mount(CounterComponent);
    await view.event('increment');
    const ops = view.patches().map(([op, target]) => `${op}@${target}`);
    assert.ok(ops.length > 0);
    assert.ok(!ops.includes('e@'), `expected a targeted patch, got ${ops.join(', ')}`);
  });

  it('uses the step from the range input', async () => {
    const view = await mount(CounterComponent);
    await view.event('setStep', { target: { value: '5' } });
    assert.equal(textOf(view.html(), 'step-label'), 'Step size: 5');
    await view.event('increment');
    assert.equal(view.state.count, 5);
    await view.event('decrement');
    await view.event('decrement');
    assert.equal(view.state.count, -5);

    // Steps outside the slider's 1..10 are rejected at the boundary by the
    // payload schema; the handler does not run
    for (const value of ['abc', '0', '11']) {
      await assert.rejects(
        view.event('setStep', { target: { value } }),
        /CounterComponent: payload of event 'setStep' does not match its schema/
      );
    }
    assert.equal(view.state.step, 5);
  });

  it('keeps random() within -100..100', async () => {
    const view = await mount(CounterComponent);
    for (let i = 0; i < 20; i++) {
      await view.event('random');
      const count = view.state.count as number;
      assert.ok(count >= -100 && count <= 100, String(count));
    }
  });

  it('exposes only its @Event() handlers', async () => {
    const view = await mount(CounterComponent);
    assert.equal(view.canHandle('increment'), true);
    assert.equal(view.canHandle('render'), false);
    assert.equal(view.canHandle('updated'), false);
    await assert.rejects(view.event('setState', { count: 99 }));
    assert.equal(view.state.count, 0);
  });
});

describe('EchoFixture', () => {
  it('renders input as text, not markup', async () => {
    const view = await mount(EchoFixture);
    await view.event('echo', { target: { value: '<b>a|"b"&</b>' } });
    assert.match(view.html(), /&lt;b&gt;a\|&quot;b&quot;&amp;&lt;\/b&gt;/);
    assert.doesNotMatch(view.html(), /<b>a/);
  });
});

describe('ListFixture', () => {
  it('adds, removes and clears items', async () => {
    const view = await mount(ListFixture);
    assert.equal(textOf(view.html(), 'list-count'), '2');
    await view.event('add');
    assert.equal(textOf(view.html(), 'list-count'), '3');
    assert.match(view.html(), /Item 3/);
    await view.event('remove', { target: { value: '0' } });
    assert.doesNotMatch(view.html(), /Item 1</);
    await view.event('clear');
    assert.equal(textOf(view.html(), 'list-count'), '0');
  });
});

describe('HooksFixture', () => {
  it('pushes data points to the hook instead of re-rendering them', async () => {
    const view = await mount(HooksFixture);
    await view.event('feed');
    await view.event('feed');
    assert.deepEqual(view.pushed(), [
      { name: 'points', payload: { values: [11, 12, 13] } },
      { name: 'points', payload: { values: [21, 22, 23] } }
    ]);
  });

  it('accepts the hook pushEvent', async () => {
    const view = await mount(HooksFixture);
    await view.event('hookClicked', { count: 3 });
    assert.match(view.html(), /<p class="hook-received">3<\/p>/);
  });
});

describe('NavAFixture', () => {
  it('navigates to page B after counting', async () => {
    const view = await mount(NavAFixture);
    await view.event('goToB');
    assert.equal(view.state.count, 1);
    assert.deepEqual(view.navigation(), { to: '/fixtures/nav-b', kind: 'live' });
  });

  it('redirects with a full page load', async () => {
    const view = await mount(NavAFixture);
    await view.event('redirectToB');
    assert.equal(view.navigation()?.kind, 'full');
  });

  it('unmount runs the component unmount hook', async () => {
    const view = await mount(NavAFixture);
    const id = view.component.getComponentId();
    assert.ok(liveNavComponents.has(id));
    await view.unmount();
    assert.ok(!liveNavComponents.has(id));
  });
});

describe('ClockFixture', () => {
  it('ticks on its managed interval and pauses', async () => {
    const view = await mount(ClockFixture);
    assert.equal(textOf(view.html(), 'clock-ticks'), '0');
    await view.advanceTime(200 * 3);
    assert.equal(textOf(view.html(), 'clock-ticks'), '3');

    await view.event('toggle');
    assert.equal(textOf(view.html(), 'clock-toggle'), 'Resume');
    await view.advanceTime(1000);
    assert.equal(textOf(view.html(), 'clock-ticks'), '3');

    await view.event('toggle');
    await view.advanceTime(200);
    assert.equal(textOf(view.html(), 'clock-ticks'), '4');
  });

  it('leaves no interval running after unmount', async () => {
    const view = await mount(ClockFixture);
    await view.advanceTime(200);
    await view.unmount();
    assert.equal(view.clock?.pending(), 0);
    assert.ok(!liveClocks.has(view.component.getComponentId()));
  });
});

describe('ChatFixture', () => {
  it('delivers messages to every page in the room', async () => {
    const pubsub = new InMemoryPubSub();
    const room = `test-${Date.now()}`;
    const alice = await mount(ChatFixture, { room, name: 'alice' }, { pubsub });
    const bob = await mount(ChatFixture, { room, name: 'bob' }, { pubsub });
    await alice.settle();
    await bob.settle();

    await alice.event('draft', { target: { value: 'hello' } });
    await alice.event('send');
    await bob.settle();

    for (const view of [alice, bob]) {
      assert.match(view.html(), /<b class="from">alice<\/b>: <span class="text">hello<\/span>/);
    }
    assert.equal(alice.state.draft, '');
    await alice.unmount();
    await bob.unmount();
  });
});
