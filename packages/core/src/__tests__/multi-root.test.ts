import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import { scanRootShape, singleRootTagEnd } from '../root-shape';

// ----- root-shape scanner -----

test('singleRootTagEnd finds the one top-level element', () => {
  const cases: Array<[string, boolean]> = [
    ['<div>x</div>', true],
    ['  \n<div class="a>b">x</div>\n', true],
    ['<!-- note --><section><p>a</p><p>b</p></section><!-- end -->', true],
    ['<img src="a.png" />', true],
    ['<input value="<b>">', true],
    ['<div><script>if (a < b) document.write("</div><p>")</script></div>', true],
    ["<div title='x > y'><br><hr/></div>", true],
    ['<nav>a</nav><main>b</main>', false],
    ['<nav>a</nav>\n<main>b</main>', false],
    ['<img><img>', false],
    ['just text', false],
    ['<b>bold</b> and text', false],
    ['text first <b>bold</b>', false],
    ['', false],
    ['<div><p>unclosed</div>', false],
    ['<div>', false]
  ];
  for (const [html, single] of cases) {
    assert.equal(singleRootTagEnd(html) !== -1, single, html);
  }
});

test('scanRootShape counts top-level elements and text', () => {
  assert.deepEqual(scanRootShape('<a>1</a><b>2</b><c/>'), {
    elements: 3,
    text: false,
    balanced: true,
    firstTagEnd: 2
  });
  assert.equal(scanRootShape('<p>a</p> tail').text, true);
  assert.equal(scanRootShape('<p>a</p> <!-- c --> ').text, false);
});

// ----- LiveView._render() -----

class Views extends LiveView {
  constructor(private readonly out: string) {
    super();
  }
  mount() {}
  render() {
    return this.out;
  }
}

async function rendered(out: string): Promise<{ html: string; id: string }> {
  const v = new Views(out);
  await v._mount();
  return { html: v._render(), id: v.getComponentId() };
}

test('a single root element carries the id, unwrapped', async () => {
  const { html, id } = await rendered('\n  <main class="m"><p>a</p></main>\n');
  assert.equal(html, `\n  <main class="m" data-livets-id="${id}"><p>a</p></main>\n`);
  const self = await rendered('<!-- c --><img src="x.png" />');
  assert.equal(self.html, `<!-- c --><img src="x.png" data-livets-id="${self.id}" />`);
});

test('several top-level elements are wrapped in a display:contents root', async () => {
  const { html, id } = await rendered('<nav>a</nav><main>b</main>');
  assert.equal(
    html,
    `<div data-livets-id="${id}" data-livets-root style="display:contents"><nav>a</nav><main>b</main></div>`
  );
});

test('text and mixed text roots are wrapped too', async () => {
  for (const out of ['just text', '<b>x</b> tail', '']) {
    const { html, id } = await rendered(out);
    assert.equal(
      html,
      `<div data-livets-id="${id}" data-livets-root style="display:contents">${out}</div>`
    );
  }
});

// ----- end to end through the server and the Rust differ -----

let lastInstance: TwoRoots | undefined;

class TwoRoots extends LiveView {
  mount() {
    this.setState({ page: 'Home', count: 0, footer: false });
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    lastInstance = this;
  }
  render() {
    const { page, count, footer } = this.state;
    return (
      `<nav><span>${page}</span></nav>\n<main><p>${count}</p></main>` +
      (footer ? '<footer>f</footer>' : '')
    );
  }
  @Event()
  update() {
    this.setState({ page: 'About', count: this.state.count + 1 });
  }
  @Event()
  toggleFooter() {
    this.setState({ footer: !this.state.footer });
  }
}

const servers: LiveTSServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

test('a two-root component patches both roots', async () => {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: 45000 + Math.floor(Math.random() * 2000) * 2 });
  servers.push(server);
  server.registerComponent('/', TwoRoots);
  const sent: unknown[][] = [];
  (server as any).send = (_conn: string, message: string) => sent.push(JSON.parse(message));

  const page = await (await app.request('/')).text();
  const id = /data-livets-id="([^"]+)"/.exec(page)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(page)![1]!;
  assert.match(page, /<div data-livets-id="[^"]+" data-livets-token="[^"]+" data-livets-root/);
  assert.ok(lastInstance);
  assert.equal(await server.handleJoin('c1', id, token), true);
  sent.length = 0;

  await server.handleClientEvent('c1', id, 'update', {});
  const patches = sent.filter(f => f[0] === 'p').flatMap(f => f[2] as unknown[][]);
  assert.deepEqual(patches, [
    ['t', '0.0', 'About'],
    ['t', '1.0', '1']
  ]);

  sent.length = 0;
  await server.handleClientEvent('c1', id, 'toggleFooter', {});
  const inserted = sent.filter(f => f[0] === 'p').flatMap(f => f[2] as unknown[][]);
  assert.deepEqual(inserted, [['i', '', 2, '<footer>f</footer>']]);
});
