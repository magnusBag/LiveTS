/**
 * Test fixture: a chat room over LiveTS pub/sub. Every page subscribed to the
 * same room sees every message, no matter which page sent it. Used by the e2e
 * suite with two browser contexts.
 *
 * `?room=` picks the room (so parallel tests stay apart) and `?name=` the
 * sender name. Recent messages are kept per room in process memory so a page
 * opened later sees the history.
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

interface ChatMessage {
  from: string;
  text: string;
}

interface ChatState {
  messages: ChatMessage[];
  draft: string;
}

const HISTORY_LIMIT = 50;
const history = new Map<string, ChatMessage[]>();

function isChatMessage(value: unknown): value is ChatMessage {
  const v = value as ChatMessage | null;
  return typeof v?.from === 'string' && typeof v?.text === 'string';
}

/** Props come from the query string (`?room=...&name=...`). */
interface ChatProps {
  room?: string;
  name?: string;
}

export class ChatFixture extends LiveView<ChatState, ChatProps> {
  protected state: ChatState = { messages: [], draft: '' };

  private get room(): string {
    return (this.props.room ?? 'lobby').slice(0, 64);
  }

  private get name(): string {
    return String(this.props.name ?? 'anonymous').slice(0, 32);
  }

  mount(): void {
    this.setState({ messages: [...(history.get(this.room) ?? [])], draft: '' });
    this.subscribe(`chat:${this.room}`, message => {
      if (!isChatMessage(message)) return;
      this.setState({ messages: [...this.state.messages, message].slice(-HISTORY_LIMIT) });
    });
  }

  render(): string {
    const { messages, draft } = this.state;
    return html`<div id="chat-fixture">
      <h1>Chat fixture: ${this.room}</h1>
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
