import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LiveView, Event, html, InMemoryPubSub } from '@magnusbag/livets-core';
import { mount, FakeClock } from '../index';

class Counter extends LiveView {
  static events = ['decrement'];
  unmounted = 0;

  mount(): void {
    this.setState({ count: Number(this.props.start ?? 0), label: 'Count' });
  }

  render(): string {
    return html`<div><span id="label">${this.state.label}</span>: <b>${this.state.count}</b></div>`;
  }

  @Event()
  increment(payload: { by?: number }): void {
    this.setState({ count: this.state.count + (payload.by ?? 1) });
  }

  decrement(): void {
    this.setState({ count: this.state.count - 1 });
  }

  @Event()
  noop(): void {}

  @Event()
  boom(): void {
    this.setState({ count: 999 });
    this.navigate('/never');
    throw new Error('boom');
  }

  /** Not an event: no decorator and not in static events. */
  secret(): void {
    this.setState({ count: -1 });
  }

  unmount(): void {
    this.unmounted++;
  }
}

describe('mount / event / html', () => {
  it('mounts with props and renders the root with data-livets-id', async () => {
    const view = await mount(Counter, { start: 5 });
    assert.equal(view.state.count, 5);
    assert.match(view.html(), /^<div data-livets-id="[0-9a-f-]+">/);
    assert.match(view.html(), /<b>5<\/b>/);
    assert.deepEqual(view.patches(), []);
  });

  it('runs allowlisted events (decorated and static) with payloads', async () => {
    const view = await mount(Counter);
    await view.event('increment');
    assert.match(view.html(), /<b>1<\/b>/);
    await view.event('increment', { by: 10 });
    assert.equal(view.state.count, 11);
    await view.event('decrement');
    assert.equal(view.state.count, 10);
  });

  it('returns the patches from the differ, empty when nothing changed', async () => {
    const view = await mount(Counter);
    await view.event('increment');
    const patches = view.patches();
    assert.ok(patches.length > 0);
    // Only the text changed: no full replace of the root
    assert.ok(
      patches.every(p => !(p[0] === 'e' && p[1] === '')),
      JSON.stringify(patches)
    );
    assert.ok(JSON.stringify(patches).includes('1'));
    await view.event('noop');
    assert.deepEqual(view.patches(), []);
  });

  it('rejects events that are not declared handlers, like the server', async () => {
    const view = await mount(Counter);
    for (const name of ['secret', 'render', 'mount', '_private', 'constructor', 'setState']) {
      assert.equal(view.canHandle(name), false, name);
      await assert.rejects(view.event(name), /not a declared event handler/, name);
    }
    assert.equal(view.state.count, 0);
  });

  it('rethrows handler errors without rendering or navigating', async () => {
    const view = await mount(Counter);
    const before = view.html();
    await assert.rejects(view.event('boom'), /boom/);
    assert.equal(view.html(), before);
    assert.equal(view.navigatedTo(), undefined);
    // The view keeps working
    await view.event('increment');
    assert.match(view.html(), /<b>1000<\/b>/);
  });

  it('unmounts once and refuses later events', async () => {
    const view = await mount(Counter);
    await view.unmount();
    await view.unmount();
    assert.equal(view.component.unmounted, 1);
    assert.equal(view.isMounted(), false);
    await assert.rejects(view.event('increment'), /unmounted/);
  });
});

class Slow extends LiveView {
  log: string[] = [];
  mount(): void {
    this.setState({ n: 0 });
  }
  render(): string {
    return html`<p>${this.state.n}</p>`;
  }
  @Event()
  async slow(): Promise<void> {
    this.log.push('slow:start');
    await new Promise(resolve => setTimeout(resolve, 20));
    this.log.push('slow:end');
    this.setState({ n: this.state.n + 1 });
  }
  @Event()
  fast(): void {
    this.log.push('fast');
    this.setState({ n: this.state.n * 10 });
  }
}

describe('per-component queue', () => {
  it('runs events one at a time, in order', async () => {
    const view = await mount(Slow);
    await Promise.all([view.event('slow'), view.event('fast')]);
    assert.deepEqual(view.component.log, ['slow:start', 'slow:end', 'fast']);
    assert.equal(view.state.n, 10);
    assert.match(view.html(), /<p[^>]*>10<\/p>/);
  });
});

class Hooks extends LiveView {
  mount(): void {
    this.setState({ n: 0 });
    this.pushEvent('dropped', { during: 'mount' });
  }
  render(): string {
    return html`<div>${this.state.n}</div>`;
  }
  @Event()
  feed(): void {
    this.setState({ n: this.state.n + 1 });
    this.pushEvent('points', { values: [1, 2], at: new Date(0) });
  }
  @Event()
  later(): void {
    this.setTimeout(() => this.pushEvent('tick'), 100);
  }
  @Event()
  go(payload: { full?: boolean }): void {
    if (payload.full) this.redirect('https://example.com/x', { replace: true });
    else this.navigate('/items');
  }
}

describe('hook pushes and navigation', () => {
  it('records pushes the client would receive (JSON round-tripped)', async () => {
    const view = await mount(Hooks);
    assert.deepEqual(view.pushed(), []); // pushes during mount are dropped
    await view.event('feed');
    assert.deepEqual(view.pushed(), [
      { name: 'points', payload: { values: [1, 2], at: '1970-01-01T00:00:00.000Z' } }
    ]);
    await view.event('later');
    await view.advanceTime(100);
    assert.deepEqual(
      view.pushed().map(p => p.name),
      ['points', 'tick']
    );
    assert.equal(view.pushed()[1]!.payload, null);
  });

  it('records navigate() and redirect()', async () => {
    const view = await mount(Hooks);
    await view.event('go');
    assert.equal(view.navigatedTo(), '/items');
    assert.deepEqual(view.navigation(), { to: '/items', kind: 'live' });
    await view.event('go', { full: true });
    assert.deepEqual(view.navigation(), {
      to: 'https://example.com/x',
      kind: 'full',
      replace: true
    });
  });
});

class Clock extends LiveView {
  private handle?: ReturnType<typeof setTimeout>;
  mount(): void {
    this.setState({ ticks: 0, loaded: false });
    this.handle = this.setInterval(() => this.setState({ ticks: this.state.ticks + 1 }), 1000);
    this.setTimeout(async () => {
      await Promise.resolve();
      this.setState({ loaded: true });
    }, 50);
  }
  render(): string {
    return html`<div><i>${this.state.ticks}</i>${this.state.loaded ? 'ready' : ''}</div>`;
  }
  @Event()
  stop(): void {
    this.clearTimer(this.handle);
  }
}

describe('fake timers', () => {
  it('runs managed timers only when time advances, rendering after each', async () => {
    const view = await mount(Clock);
    assert.ok(view.clock instanceof FakeClock);
    assert.equal(view.clock.pending(), 2);
    await view.advanceTime(999);
    assert.equal(view.state.ticks, 0);
    assert.match(view.html(), /ready/); // async setState after the 50ms timeout
    await view.advanceTime(1);
    assert.equal(view.state.ticks, 1);
    assert.match(view.html(), /<i>1<\/i>/);
    assert.ok(view.patches().length > 0);
    await view.advanceTime(3000);
    assert.equal(view.state.ticks, 4);
    await view.event('stop');
    await view.advanceTime(5000);
    assert.equal(view.state.ticks, 4);
  });

  it('clears timers on unmount', async () => {
    const view = await mount(Clock);
    await view.unmount();
    assert.equal(view.clock!.pending(), 0);
  });

  it("supports real timers with timers: 'real'", async () => {
    const view = await mount(Clock, {}, { timers: 'real' });
    assert.equal(view.clock, undefined);
    await assert.rejects(view.advanceTime(10), /fake timers/);
    await new Promise(resolve => setTimeout(resolve, 80));
    await view.settle();
    assert.match(view.html(), /ready/);
    await view.unmount();
  });
});

class Room extends LiveView {
  mount(): void {
    this.setState({ messages: [] as string[] });
    this.subscribe('room', message => {
      this.setState({ messages: [...this.state.messages, String(message)] });
    });
  }
  render(): string {
    return html`<ul>
      ${(this.state.messages as string[]).map(m => html`<li>${m}</li>`)}
    </ul>`;
  }
  @Event()
  async say(payload: { text: string }): Promise<void> {
    await this.broadcast('room', payload.text);
  }
}

describe('pub/sub', () => {
  it('delivers broadcasts between views sharing a pubsub', async () => {
    const pubsub = new InMemoryPubSub();
    const a = await mount(Room, {}, { pubsub });
    const b = await mount(Room, {}, { pubsub });
    await a.settle(); // subscriptions are set up asynchronously
    await b.settle();
    await a.event('say', { text: 'hi' });
    await b.settle();
    assert.match(a.html(), /<li>hi<\/li>/);
    assert.match(b.html(), /<li>hi<\/li>/);
    await b.broadcast('room', 'from outside');
    await a.settle();
    assert.match(a.html(), /from outside/);
  });
});

class BadRender extends LiveView {
  mount(): void {
    this.setState({ broken: false });
    this.setTimeout(() => this.setState({ broken: true }), 10);
  }
  render(): string {
    if (this.state.broken) throw new Error('render failed');
    return '<p>ok</p>';
  }
}

describe('errors', () => {
  it('surfaces errors of server-initiated renders', async () => {
    const view = await mount(BadRender);
    await assert.rejects(view.advanceTime(10), /render failed/);
  });

  it('propagates mount errors', async () => {
    class Broken extends LiveView {
      mount(): void {
        throw new Error('no mount');
      }
      render(): string {
        return '';
      }
    }
    await assert.rejects(mount(Broken), /no mount/);
  });
});
