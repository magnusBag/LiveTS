import { LiveView, Event, html } from '@magnusbag/livets-core';
import { layout } from '../layout';

const TOPIC = 'shared-counter';

// One value for the whole process. With several nodes, keep it in a database
// and pass a Redis- or NATS-backed `pubsub` adapter to LiveTSServer.
let sharedCount = 0;

interface CounterState {
  count: number;
}

/** A counter every visitor shares: a change is broadcast to all open pages. */
export class SharedCounterPage extends LiveView {
  protected state: CounterState = { count: sharedCount };

  mount(): void {
    this.setState({ count: sharedCount });
    this.subscribe(TOPIC, count => {
      if (typeof count === 'number') this.setState({ count });
    });
  }

  render(): string {
    return layout(
      '/counter',
      html`
        <h1>Shared counter</h1>
        <p class="muted">Open this page in another window and click.</p>
        <p class="count" id="count">${this.state.count}</p>
        <div class="row">
          <button ts-on:click="decrement">-1</button>
          <button ts-on:click="increment">+1</button>
        </div>
      `
    );
  }

  @Event()
  async increment(): Promise<void> {
    await this.change(1);
  }

  @Event()
  async decrement(): Promise<void> {
    await this.change(-1);
  }

  private async change(delta: number): Promise<void> {
    sharedCount += delta;
    // Every subscriber gets it, this page included.
    await this.broadcast(TOPIC, sharedCount);
  }
}
