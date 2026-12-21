# @magnusbag/livets-testing

Test [LiveTS](https://github.com/magnusbag/livets) components without a
browser. `mount()` drives the real `LiveView` lifecycle and the real differ,
so tests see what the client would. Works with any test runner.

```typescript
import { mount } from '@magnusbag/livets-testing';

const view = await mount(Counter, { count: 0 });
await view.event('increment'); // optional payload argument
assert.match(view.html(), />1</);

view.state;          // state snapshot
view.patches();      // patches of the last render
view.pushed();       // this.pushEvent() calls the client received
view.navigatedTo();  // target of the last navigate()/redirect()
await view.advanceTime(1000); // fake clock for this.setTimeout/setInterval
await view.unmount();
```

See "Testing components" in the main README for the full API.
