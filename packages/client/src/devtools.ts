/**
 * LiveTS DevTools panel (dev only). Served at /_livets/devtools.js and loaded
 * on first use by the small loader the server adds to dev pages (a badge and
 * Alt+Shift+L). Plain DOM inside a shadow root, so page CSS does not leak in
 * or out. Polls the server's dev endpoints while open:
 *
 *   GET /_livets/devtools/api/components
 *   GET /_livets/devtools/api/component/:id?sinceSeq=N
 *
 * which read the same introspection core as the MCP endpoint (/_livets/mcp).
 */

interface ComponentSummary {
  componentId: string;
  className: string;
  route?: string;
  status: 'joined' | 'waiting-for-join' | 'unmounted';
  connectionId?: string;
  eventCount: number;
  errorCount: number;
}

interface ActivityEntry {
  seq: number;
  ts: number;
  kind: string;
  name?: string;
  source?: string;
  payload?: unknown;
  handlerMs?: number;
  renderMs?: number;
  diffMs?: number;
  patchCount?: number;
  patchBytes?: number;
  patches?: unknown;
  error?: string;
  message?: string;
}

interface ComponentDetail {
  mounted: boolean;
  state?: unknown;
  eventHandlers?: string[];
  lastSeq: number;
  activity: ActivityEntry[];
}

const API = '/_livets/devtools/api';
const STORAGE_KEY = 'livets-devtools';
const POLL_MS = 500;
const MAX_ACTIVITY = 200;

const CSS = `
:host { all: initial; }
.panel { position: fixed; left: 0; right: 0; bottom: 0; height: 42vh; min-height: 220px;
  z-index: 2147483647; display: flex; flex-direction: column; background: #15171b; color: #d8dadf;
  font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  border-top: 1px solid #3a3d44; box-shadow: 0 -4px 16px rgba(0,0,0,.35); }
header { display: flex; align-items: center; gap: 12px; padding: 4px 8px; border-bottom: 1px solid #2c2f35; }
header strong { color: #fff; }
header .muted { flex: 1; }
button { font: inherit; color: inherit; background: #23262c; border: 1px solid #3a3d44; border-radius: 4px; padding: 1px 8px; cursor: pointer; }
button:hover { background: #2d3138; }
.body { flex: 1; display: grid; grid-template-columns: minmax(180px, 24%) 1fr; min-height: 0; }
.tree { overflow: auto; border-right: 1px solid #2c2f35; padding: 4px 0; }
.group { padding: 4px 8px 2px; color: #8b9099; text-transform: uppercase; font-size: 10px; letter-spacing: .05em; }
.item { padding: 3px 8px 3px 16px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.item:hover { background: #20232a; }
.item[aria-selected="true"] { background: #2b3a55; color: #fff; }
.dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; margin-right: 6px; background: #5c6370; }
.dot.joined { background: #4caf7a; }
.err { color: #ff7b72; }
.muted { color: #8b9099; }
.detail { display: grid; grid-template-columns: minmax(200px, 30%) 1fr minmax(200px, 28%); min-height: 0; }
.detail > section { overflow: auto; padding: 6px 8px; border-right: 1px solid #2c2f35; min-width: 0; }
.detail > section:last-child { border-right: 0; }
h3 { margin: 0 0 4px; font-size: 10px; color: #8b9099; text-transform: uppercase; letter-spacing: .05em; font-weight: 600; }
pre { margin: 0; white-space: pre-wrap; word-break: break-word; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 2px 6px 2px 0; white-space: nowrap; }
th { color: #8b9099; font-weight: 500; position: sticky; top: 0; background: #15171b; }
td.num, th.num { text-align: right; }
tbody tr { cursor: pointer; }
tbody tr:hover { background: #20232a; }
tbody tr[aria-selected="true"] { background: #2b3a55; }
tr.error td { color: #ff7b72; }
.empty { color: #8b9099; padding: 8px; }
`;

class DevtoolsPanel {
  private host: HTMLElement;
  private root: ShadowRoot;
  private open = false;
  private timer?: ReturnType<typeof setInterval>;
  private selectedId?: string;
  private selectedSeq?: number;
  private components: ComponentSummary[] = [];
  private activity: ActivityEntry[] = [];
  private lastSeq = 0;
  private detail?: ComponentDetail;
  private polling = false;
  private lastSignature = '';

  constructor() {
    this.host = document.createElement('div');
    this.host.id = 'livets-devtools';
    this.root = this.host.attachShadow({ mode: 'open' });
  }

  toggle(open?: boolean): void {
    const next = open ?? !this.open;
    if (next === this.open) return;
    this.open = next;
    try {
      sessionStorage.setItem(STORAGE_KEY, next ? 'open' : 'closed');
    } catch {
      // storage unavailable: the panel just won't reopen after a reload
    }
    if (next) {
      document.body.appendChild(this.host);
      this.lastSignature = '';
      this.render();
      void this.poll();
      this.timer = setInterval(() => void this.poll(), POLL_MS);
    } else {
      clearInterval(this.timer);
      this.highlight(undefined);
      this.host.remove();
    }
  }

  isOpen(): boolean {
    return this.open;
  }

  /** Component ids rendered in this page's DOM. */
  private pageIds(): Set<string> {
    const ids = new Set<string>();
    document.querySelectorAll('[data-livets-id]').forEach(el => {
      const id = el.getAttribute('data-livets-id');
      if (id) ids.add(id);
    });
    return ids;
  }

  private async poll(): Promise<void> {
    if (this.polling || !this.open) return;
    this.polling = true;
    try {
      const list = await getJson<{ components: ComponentSummary[] }>(`${API}/components`);
      this.components = list.components;
      const onPage = this.pageIds();
      if (!this.selectedId || !this.components.some(c => c.componentId === this.selectedId)) {
        const first = this.components.find(c => onPage.has(c.componentId)) ?? this.components[0];
        this.select(first?.componentId);
      }
      if (this.selectedId) {
        const id = this.selectedId;
        const detail = await getJson<ComponentDetail>(
          `${API}/component/${encodeURIComponent(id)}?sinceSeq=${this.lastSeq}`
        );
        if (id === this.selectedId) {
          this.detail = detail;
          this.activity = this.activity.concat(detail.activity).slice(-MAX_ACTIVITY);
          this.lastSeq = Math.max(this.lastSeq, detail.lastSeq);
        }
      }
      // Re-render only when something changed, so scrolling and hovering survive polls
      const signature = JSON.stringify([
        this.components,
        this.selectedId,
        this.activity.length && this.activity[this.activity.length - 1]!.seq,
        this.detail?.mounted,
        this.detail?.state
      ]);
      if (signature !== this.lastSignature) {
        this.lastSignature = signature;
        this.render();
      }
    } catch (e) {
      this.renderError(e instanceof Error ? e.message : String(e));
    } finally {
      this.polling = false;
    }
  }

  private select(id: string | undefined): void {
    if (id === this.selectedId) return;
    this.selectedId = id;
    this.selectedSeq = undefined;
    this.activity = [];
    this.lastSeq = 0;
    this.detail = undefined;
  }

  private highlight(id: string | undefined): void {
    document.querySelectorAll('[data-livets-devtools-highlight]').forEach(el => {
      (el as HTMLElement).style.outline = '';
      el.removeAttribute('data-livets-devtools-highlight');
    });
    if (!id) return;
    const el = document.querySelector(`[data-livets-id="${cssEscape(id)}"]`) as HTMLElement | null;
    if (el) {
      el.setAttribute('data-livets-devtools-highlight', '');
      el.style.outline = '2px solid #5b8def';
    }
  }

  private renderError(message: string): void {
    const status = this.root.querySelector('[data-testid="lv-dt-status"]');
    if (status) status.textContent = `error: ${message}`;
  }

  private render(): void {
    const r = this.root;
    if (!r.querySelector('.panel')) {
      r.innerHTML = '';
      const style = document.createElement('style');
      style.textContent = CSS;
      r.appendChild(style);
      const panel = el('div', { class: 'panel', 'data-testid': 'lv-dt-panel' });
      const header = el('header');
      header.append(
        el('strong', {}, 'LiveTS DevTools'),
        el('span', { class: 'muted', 'data-testid': 'lv-dt-status' }, ''),
        button('Close', () => this.toggle(false), 'lv-dt-close')
      );
      const body = el('div', { class: 'body' });
      body.append(
        el('nav', { class: 'tree', 'data-testid': 'lv-dt-tree' }),
        el('div', { class: 'detail', 'data-testid': 'lv-dt-detail' })
      );
      panel.append(header, body);
      r.appendChild(panel);
    }
    this.renderStatus();
    this.renderTree();
    this.renderDetail();
  }

  private renderStatus(): void {
    const live = this.components.filter(c => c.status !== 'unmounted').length;
    const status = this.root.querySelector('[data-testid="lv-dt-status"]')!;
    status.textContent = `${live} component${live === 1 ? '' : 's'} · Alt+Shift+L to toggle`;
  }

  private renderTree(): void {
    const tree = this.root.querySelector('[data-testid="lv-dt-tree"]')!;
    tree.innerHTML = '';
    const onPage = this.pageIds();
    const groups = new Map<string, ComponentSummary[]>();
    for (const c of this.components) {
      let key = 'Not joined';
      if (onPage.has(c.componentId)) key = 'This page';
      else if (c.connectionId) key = `Connection ${c.connectionId.slice(0, 8)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(c);
    }
    if (this.components.length === 0) {
      tree.appendChild(el('div', { class: 'empty' }, 'No live components'));
      return;
    }
    const rank = (key: string) => (key === 'This page' ? 0 : 1);
    const order = [...groups.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    for (const key of order) {
      tree.appendChild(el('div', { class: 'group' }, key));
      for (const c of groups.get(key)!) {
        const item = el('div', {
          class: 'item',
          role: 'option',
          'data-testid': 'lv-dt-component',
          'data-component-id': c.componentId,
          'aria-selected': String(c.componentId === this.selectedId),
          title: `${c.componentId}\n${c.status}`
        });
        item.append(
          el('span', { class: `dot ${c.status === 'joined' ? 'joined' : ''}` }),
          el('span', {}, `${c.className} `),
          el('span', { class: 'muted' }, `${c.route ?? ''} #${c.componentId.slice(0, 6)}`),
          ...(c.errorCount ? [el('span', { class: 'err' }, ` ⚠${c.errorCount}`)] : [])
        );
        item.addEventListener('click', () => {
          this.select(c.componentId);
          this.render();
          void this.poll();
        });
        item.addEventListener('mouseenter', () => this.highlight(c.componentId));
        item.addEventListener('mouseleave', () => this.highlight(undefined));
        tree.appendChild(item);
      }
    }
  }

  private renderDetail(): void {
    const detail = this.root.querySelector('[data-testid="lv-dt-detail"]')!;
    const scroll = Array.from(detail.children).map(c => (c as HTMLElement).scrollTop);
    detail.innerHTML = '';
    if (!this.selectedId) {
      detail.appendChild(el('div', { class: 'empty' }, 'Select a component'));
      return;
    }
    const d = this.detail;

    const state = el('section', { 'data-testid': 'lv-dt-state' });
    state.append(el('h3', {}, 'State'));
    state.append(el('pre', {}, d ? stateText(d) : '…'));
    if (d?.eventHandlers) {
      state.append(
        el('h3', {}, 'Event handlers'),
        el('pre', {}, d.eventHandlers.join(', ') || '(none)')
      );
    }

    const events = el('section', { 'data-testid': 'lv-dt-activity' });
    events.append(el('h3', {}, 'Recent activity'));
    const rows = this.activity.slice().reverse();
    if (rows.length === 0) {
      events.append(el('div', { class: 'muted' }, 'No activity yet'));
    } else {
      const table = el('table');
      const head = el('tr');
      for (const [label, num] of [
        ['time', false],
        ['kind', false],
        ['name', false],
        ['handler ms', true],
        ['render ms', true],
        ['diff ms', true],
        ['patches', true],
        ['bytes', true]
      ] as const) {
        head.append(el('th', num ? { class: 'num' } : {}, label));
      }
      const thead = el('thead');
      thead.append(head);
      const tbody = el('tbody');
      for (const a of rows) {
        const tr = el('tr', {
          'data-testid': 'lv-dt-row',
          'data-kind': a.kind,
          'aria-selected': String(a.seq === this.selectedSeq),
          class: a.kind === 'error' || a.error ? 'error' : '',
          title: [a.source, a.error, a.message].filter(Boolean).join('\n')
        });
        tr.append(
          el('td', { class: 'muted' }, new Date(a.ts).toLocaleTimeString()),
          el('td', {}, a.kind),
          el('td', {}, a.name ?? ''),
          el('td', { class: 'num' }, ms(a.handlerMs)),
          el('td', { class: 'num' }, ms(a.renderMs)),
          el('td', { class: 'num' }, ms(a.diffMs)),
          el('td', { class: 'num' }, a.patchCount === undefined ? '' : String(a.patchCount)),
          el('td', { class: 'num' }, a.patchBytes === undefined ? '' : String(a.patchBytes))
        );
        tr.addEventListener('click', () => {
          this.selectedSeq = a.seq;
          this.renderDetail();
        });
        tbody.append(tr);
      }
      table.append(thead, tbody);
      events.append(table);
    }

    const selected =
      this.activity.find(a => a.seq === this.selectedSeq) ??
      rows.find(a => a.patches !== undefined || a.error !== undefined);
    const patches = el('section', { 'data-testid': 'lv-dt-patches' });
    patches.append(
      el(
        'h3',
        {},
        selected ? `#${selected.seq} ${selected.kind} ${selected.name ?? ''}` : 'Patches'
      )
    );
    if (!selected) {
      patches.append(el('div', { class: 'muted' }, 'Click an activity row'));
    } else {
      if (selected.error) {
        patches.append(
          el('pre', { class: 'err' }, [selected.error, selected.message].filter(Boolean).join('\n'))
        );
      }
      if (selected.payload !== undefined) {
        patches.append(
          el('h3', {}, 'Payload'),
          el('pre', {}, JSON.stringify(selected.payload, null, 2))
        );
      }
      patches.append(el('h3', {}, 'Patches'), el('pre', {}, patchesText(selected.patches)));
    }

    detail.append(state, events, patches);
    [state, events, patches].forEach((section, i) => (section.scrollTop = scroll[i] ?? 0));
  }
}

function el(tag: string, attrs: Record<string, string> = {}, text?: string): HTMLElement {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== '') node.setAttribute(k, v);
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label: string, onClick: () => void, testId: string): HTMLElement {
  const b = el('button', { type: 'button', 'data-testid': testId }, label);
  b.addEventListener('click', onClick);
  return b;
}

/** One patch op per line: [op, target, ...args]. */
function patchesText(patches: unknown): string {
  if (patches === undefined) return '(none)';
  if (!Array.isArray(patches)) return JSON.stringify(patches, null, 2);
  if (patches.length === 0) return '(no change)';
  return patches.map(p => JSON.stringify(p)).join('\n');
}

function stateText(d: ComponentDetail): string {
  return d.mounted ? JSON.stringify(d.state, null, 2) : '(unmounted)';
}

function ms(v: number | undefined): string {
  return v === undefined ? '' : v.toFixed(2);
}

function cssEscape(value: string): string {
  return typeof CSS_ESCAPE === 'function' ? CSS_ESCAPE(value) : value.replace(/["\\]/g, '\\$&');
}
const CSS_ESCAPE: ((v: string) => string) | undefined =
  typeof window !== 'undefined' && window.CSS && typeof window.CSS.escape === 'function'
    ? window.CSS.escape.bind(window.CSS)
    : undefined;

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

declare global {
  interface Window {
    __livetsDevtools?: { toggle(open?: boolean): void; isOpen(): boolean };
  }
}

if (typeof window !== 'undefined' && !window.__livetsDevtools) {
  const panel = new DevtoolsPanel();
  window.__livetsDevtools = {
    toggle: open => panel.toggle(open),
    isOpen: () => panel.isOpen()
  };
}

export {};
