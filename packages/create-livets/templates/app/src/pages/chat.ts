import { LiveView, Event, html } from '@magnusbag/livets-core';
import { layout } from '../layout';

const TOPIC = 'chat:lobby';
const HISTORY_LIMIT = 50;

interface Message {
  from: string;
  text: string;
}

// Recent messages, so a page opened later sees the conversation.
const history: Message[] = [];

interface ChatState {
  messages: Message[];
  name: string;
  draft: string;
}

function isMessage(value: unknown): value is Message {
  const m = value as Message | null;
  return typeof m?.from === 'string' && typeof m?.text === 'string';
}

/** A chat room over pub/sub. Try it in two windows. */
export class ChatPage extends LiveView {
  protected state: ChatState = { messages: [], name: '', draft: '' };

  mount(): void {
    this.setState({ messages: [...history], name: `guest-${Math.floor(Math.random() * 1000)}` });
    this.subscribe(TOPIC, message => {
      if (!isMessage(message)) return;
      this.setState({ messages: [...this.state.messages, message].slice(-HISTORY_LIMIT) });
    });
  }

  render(): string {
    const { messages, name, draft } = this.state;
    return layout(
      '/chat',
      html`
        <h1>Chat</h1>
        <ul class="messages" id="messages">
          ${messages.length === 0 && html`<li class="muted">No messages yet.</li>`}
          ${messages.map(m => html`<li><b>${m.from}</b>: ${m.text}</li>`)}
        </ul>
        <label>
          Your name
          <input type="text" value="${name}" ts-on:input="setName" maxlength="32" />
        </label>
        <form ts-on:submit="send">
          <input
            type="text"
            name="text"
            value="${draft}"
            ts-on:input="setDraft"
            placeholder="Say something"
            maxlength="500"
            autocomplete="off"
          />
          <button type="submit">Send</button>
        </form>
      `
    );
  }

  @Event()
  setName(payload: { target?: { value?: string } }): void {
    this.setState({ name: String(payload.target?.value ?? '').slice(0, 32) });
  }

  @Event()
  setDraft(payload: { target?: { value?: string } }): void {
    this.setState({ draft: String(payload.target?.value ?? '').slice(0, 500) });
  }

  @Event()
  async send(): Promise<void> {
    const text = this.state.draft.trim();
    if (!text) return;
    const message: Message = { from: this.state.name.trim() || 'guest', text };
    history.push(message);
    history.splice(0, history.length - HISTORY_LIMIT);
    this.setState({ draft: '' });
    await this.broadcast(TOPIC, message);
  }
}
