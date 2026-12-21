// Benchmark components, written in plain JS so they work against both the
// current core (decorators / static `events` allow-list) and the original
// core (any method callable by name). No console logging in handlers, so we
// measure the framework, not the example's debug output.

export function makeComponents(core) {
  const { LiveView, html, classNames, escapeHtml } = core;

  /** Same markup as examples/counter's CounterComponent (minus logging/pubsub). */
  class BenchCounter extends LiveView {
    static events = ['increment', 'decrement', 'noop'];

    constructor(props) {
      super(props);
      this.state = { count: 0, step: 1 };
    }

    mount() {
      this.setState({ count: 0, step: 1 });
    }

    increment() {
      this.setState({ count: this.state.count + this.state.step });
    }

    decrement() {
      this.setState({ count: this.state.count - this.state.step });
    }

    /** Changes nothing (e.g. a click on an already selected tab). */
    noop() {
      this.setState({ count: this.state.count });
    }

    render() {
      const { count, step } = this.state;
      const isPositive = count > 0;
      const counterClasses = classNames({
        'text-green-600': isPositive,
        'text-red-600': !isPositive,
        'font-bold': true
      });
      return String(html`
      <div class="max-w-md mx-auto p-8 bg-white rounded-lg shadow-lg">
        <h1 class="text-2xl font-bold text-center mb-6">LiveTS Counter</h1>

        <div class="text-center mb-6">
          <div class="${counterClasses}">${count}</div>
          <p class="text-gray-600 mt-2">Current count</p>
        </div>

        <div class="flex gap-3 justify-center mb-6">
          <button
            ts-on:click="decrement"
            class="px-4 py-2 bg-red-500 text-white rounded hover:bg-red-600 transition-colors"
          >
            -${step}
          </button>

          <button
            ts-on:click="increment"
            class="px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 transition-colors"
          >
            +${step}
          </button>
        </div>

        <div class="mb-6">
          <label id="step-label" class="block text-sm font-medium text-gray-700 mb-2">
            Step size: ${step}
          </label>
          <input
            type="range"
            min="1"
            max="10"
            value="${step}"
            ts-on:input="setStep"
            class="w-full h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer"
          />
        </div>

        <div class="flex gap-3 justify-center">
          <button ts-on:click="reset" class="px-4 py-2 bg-gray-500 text-white rounded">Reset</button>
          <button ts-on:click="random" class="px-4 py-2 bg-purple-500 text-white rounded">Random</button>
        </div>

        <div id="status-message" class="mt-6 text-center text-sm text-gray-500">
          Count is ${isPositive ? 'positive' : 'negative or zero'}
        </div>
      </div>
    `);
    }
  }

  /** <ul> of `rows` (array of strings). Built by concatenation: the original html`` escaped nested templates. */
  class BenchList extends LiveView {
    static events = ['touch'];

    constructor(props) {
      super(props);
      this.state = { rows: [] };
    }
    // `?rows=N` on the page URL (server benches); differ.mjs sets state directly.
    mount() {
      const n = Number(this.props?.rows ?? 0);
      if (n > 0) this.setState({ rows: Array.from({ length: n }, (_, i) => `Row ${i}`) });
    }
    /** Changes the middle row's text (one text patch per event). */
    touch() {
      const rows = this.state.rows.slice();
      this.ticks = (this.ticks ?? 0) + 1;
      rows[rows.length >> 1] = `Row touched ${this.ticks}`;
      this.setState({ rows });
    }
    render() {
      let out = '<div class="list-wrap"><h2 class="title">Rows</h2><ul class="rows">';
      for (const r of this.state.rows) out += `<li class="row">${escapeHtml(r)}</li>`;
      return out + '</ul></div>';
    }
  }

  /** A ~50 KB document-like page: sections with headings, paragraphs and tables. */
  class BenchPage extends LiveView {
    static events = ['touch'];

    constructor(props) {
      super(props);
      this.state = { sections: 96, marker: 'initial' };
    }
    mount() {}
    /** Changes one table cell (one text patch per event). */
    touch() {
      this.ticks = (this.ticks ?? 0) + 1;
      this.setState({ marker: `touched ${this.ticks}` });
    }
    render() {
      let out = '<main class="page"><header class="hdr"><h1>Report</h1></header>';
      for (let s = 0; s < this.state.sections; s++) {
        out += `<section class="sec" id="s${s}"><h2 class="sec-title">Section ${s}</h2>`;
        out += `<p class="lead">Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor ${s}.</p>`;
        out += '<table class="tbl"><tbody>';
        for (let r = 0; r < 5; r++) {
          const val = s === 48 && r === 2 ? this.state.marker : `v${s}.${r}`;
          out += `<tr><td>Row ${r}</td><td class="num">${r * s}</td><td>${escapeHtml(val)}</td></tr>`;
        }
        out += '</tbody></table></section>';
      }
      return out + '<footer class="ftr">end</footer></main>';
    }
  }

  /**
   * A chat room: subscribes to the 'bench:room' topic (needs the pub/sub API,
   * protocol v2) and shows the last 50 messages. Each message carries its
   * sequence number and publish time so the load generator can measure
   * publish → patch latency. Rows have ts-key, as the README recommends.
   */
  class BenchChat extends LiveView {
    constructor(props) {
      super(props);
      this.state = { messages: [] };
    }
    mount() {
      this.subscribe('bench:room', m => {
        this.setState({ messages: [...this.state.messages.slice(-49), m] });
      });
    }
    render() {
      let out = '<div class="chat"><h2>Room</h2><ul class="msgs">';
      for (const m of this.state.messages) {
        out += `<li ts-key="m${m.seq}" class="msg"><b>bot</b>: m${m.seq}@${m.t.toFixed(3)}</li>`;
      }
      return out + '</ul></div>';
    }
  }

  return { BenchCounter, BenchList, BenchPage, BenchChat };
}
