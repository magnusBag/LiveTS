/**
 * Test fixture: a chat room over LiveTS pub/sub. Every page subscribed to the
 * same room sees every message, no matter which page sent it. Used by the e2e
 * suite with two browser contexts.
 *
 * `?room=` picks the room (so parallel tests stay apart) and `?name=` the
 * sender name. Recent messages are kept per room in process memory so a page
 * opened later sees the history.
 *
 * "Who's online" uses presence: every tab tracks itself under `?user=`
 * (default: the name), so one user with two tabs is listed once, with 2 tabs.
 * A closed tab leaves the list right away; see docs/design/presence.md.
 */

import { LiveView, html, Event, type PresenceDiff } from '@magnusbag/livets-core';

interface ChatMessage {
  from: string;
  text: string;
}

interface ChatState {
  messages: ChatMessage[];
  draft: string;
  /** Last "came online" / "went offline" notice, from onPresenceDiff. */
  notice: string;
}

interface OnlineMeta {
  name: string;
}

const HISTORY_LIMIT = 50;
const history = new Map<string, ChatMessage[]>();

function isChatMessage(value: unknown): value is ChatMessage {
  const v = value as ChatMessage | null;
  return typeof v?.from === 'string' && typeof v?.text === 'string';
}

/** Props come from the query string (`?room=...&name=...&user=...`). */
interface ChatProps {
  room?: string;
  name?: string;
  /** Presence key (defaults to `name`); tabs of one user share it. */
  user?: string;
}

export class ChatFixture extends LiveView<ChatState, ChatProps> {
  protected state: ChatState = { messages: [], draft: '', notice: '' };

  private get room(): string {
    return (this.props.room ?? 'lobby').slice(0, 64);
  }

  private get name(): string {
    return String(this.props.name ?? 'anonymous').slice(0, 32);
  }

  private get user(): string {
    return String(this.props.user ?? this.name).slice(0, 64);
  }

  mount(): void {
    this.setState({ messages: [...(history.get(this.room) ?? [])], draft: '', notice: '' });
    // Listed from the moment the browser connects until the tab closes
    this.track<OnlineMeta>(`chat:${this.room}`, this.user, { name: this.name });
    this.subscribe(`chat:${this.room}`, message => {
      if (!isChatMessage(message)) return;
      this.setState({ messages: [...this.state.messages, message].slice(-HISTORY_LIMIT) });
    });
  }

  onPresenceDiff(_topic: string, diff: PresenceDiff<OnlineMeta>): void {
    const name = (key: string) =>
      [...diff.joins, ...diff.leaves].find(e => e.key === key)?.metas[0]?.name ?? key;
    const parts = [
      ...diff.joined.filter(k => k !== this.user).map(k => `${name(k)} joined`),
      ...diff.left.map(k => `${name(k)} left`)
    ];
    if (parts.length > 0) this.setState({ notice: parts.join(', ') });
  }

  render(): string {
    const { messages, draft, notice } = this.state;
    const online = this.presence<OnlineMeta>(`chat:${this.room}`);
    return html`<div id="chat-fixture">
      <h1>Chat fixture: ${this.room}</h1>
      <aside id="chat-online">
        <h2>Who's online (<span id="chat-online-count">${online.length}</span>)</h2>
        <ul>
          ${online.map(
            p =>
              html`<li class="online-user" data-user="${p.key}"><span class="online-name">${p.metas[0]?.name ?? p.key}</span> <span class="online-tabs">${p.metas.length} ${p.metas.length === 1 ? 'tab' : 'tabs'}</span></li>`
          )}
        </ul>
        <p id="chat-notice">${notice}</p>
      </aside>
      <ul id="chat-messages">
        ${messages.map(
          m =>
            html`<li class="chat-message"><b class="from">${m.from}</b>: <span class="text">${m.text}</span></li>`
        )}
      </ul>
      <input id="chat-input" type="text" value="${draft}" ts-on:input=${this.handler('draft')} />
      <button id="chat-send" ts-on:click=${this.handler('send')}>Send</button>
    </div>`;
  }

  @Event('draft')
  draft(payload: { target?: { value?: string } }): void {
    this.setState({ draft: String(payload?.target?.value ?? '').slice(0, 500) });
  }

  @Event('send')
  async send(): Promise<void> {
    const text = this.state.draft.trim();
    if (!text) return;
    const message: ChatMessage = { from: this.name, text };
    const roomHistory = history.get(this.room) ?? [];
    roomHistory.push(message);
    history.set(this.room, roomHistory.slice(-HISTORY_LIMIT));
    this.setState({ draft: '' });
    // Delivered to every subscriber, this component included
    await this.broadcast(`chat:${this.room}`, message);
  }
}
