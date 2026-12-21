# Pub/sub

Components talk to each other through topics. A component subscribes in
`mount()`; anyone can broadcast. Each subscriber re-renders its own page.

## Minimal correct example

```ts
import { LiveView, Event, html } from '@magnusbag/livets-core';

const TOPIC = 'counter:shared';
let shared = 0; // process-wide value; use a database across nodes

export class SharedCounter extends LiveView {
  mount() {
    this.setState({ count: shared });
    // Unsubscribed automatically when the component goes away
    this.subscribe(TOPIC, payload => {
      if (typeof payload === 'number') this.setState({ count: payload });
    });
  }

  render() {
    return html`<div>
      <p id="count">${this.state.count}</p>
      <button ts-on:click="increment">+1 for everyone</button>
    </div>`;
  }

  @Event() async increment() {
    shared += 1;
    // Every subscriber gets it, this component included
    await this.broadcast(TOPIC, shared);
  }
}
```

## API

| API                                | Description                                                       |
| ---------------------------------- | ----------------------------------------------------------------- |
| `this.subscribe(topic, handler)`   | `handler(payload, topic)` per message; returns an unsubscribe fn  |
| `this.broadcast(topic, payload)`   | publish to every subscriber; the promise never rejects            |
| `server.broadcast(topic, payload)` | the same from outside components, e.g. an HTTP route              |
| `server.subscribe(topic, handler)` | subscribe outside components; returns the unsubscribe fn          |

```ts
app.post('/api/announce', async c => {
  await server.broadcast('chat:lobby', (await c.req.json()).text);
  return c.json({ ok: true });
});
```

- Delivery is asynchronous (a microtask after publish), including to the
  sender's own subscription. Do not also `setState` the same change in the
  sender, or apply it twice.
- Handler errors are caught and logged.
- Payloads are untrusted shapes: validate them in the handler.
- `subscribe`/`broadcast` need a component rendered by a `LiveTSServer`.

## Several nodes

The default `InMemoryPubSub` only reaches components in the same process.
Behind a load balancer, pass an adapter backed by a shared broker:

```ts
interface PubSubAdapter {
  publish(topic: string, payload: unknown): void | Promise<void>;
  subscribe(
    topic: string,
    handler: (payload: unknown, topic: string) => void | Promise<void>
  ): Unsubscribe | Promise<Unsubscribe>; // Unsubscribe = () => void | Promise<void>
}

new LiveTSServer({ app, pubsub: myRedisPubSub });
```

The README has a full Redis adapter sketch (`ioredis`, not a LiveTS
dependency). Keep payloads JSON-serializable. Timers are per component and
per node; a job that must run once cluster-wide belongs outside LiveTS and
publishes its result with `server.broadcast`.

`server.getStats()` reports live `timers` and `subscriptions`, useful for
spotting leaks.

## Common wrong guesses

| Wrong                                              | Right                                   |
| -------------------------------------------------- | --------------------------------------- |
| `Phoenix.PubSub`, `socket.broadcast`, `io.emit`    | `this.broadcast(topic, payload)`        |
| `this.subscribe` in `render()` or in a handler     | subscribe once, in `mount()`            |
| manual unsubscribe in `unmount()`                  | not needed (automatic)                  |
| an `EventEmitter` shared between components        | pub/sub, so it also works across nodes  |
| expecting `InMemoryPubSub` to reach other servers  | a Redis/NATS-backed `PubSubAdapter`     |
