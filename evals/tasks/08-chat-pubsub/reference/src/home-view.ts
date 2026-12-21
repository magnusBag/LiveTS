import { LiveView, Event, html } from '@magnusbag/livets-core';

interface Message {
  id: number;
  from: string;
  text: string;
}

const TOPIC = 'chat:lobby';
const history: Message[] = [];
let nextId = 1;

export class HomeView extends LiveView {
  mount() {
    this.setState({ name: '', draft: '', messages: [...history] });
    this.subscribe(TOPIC, () => this.setState({ messages: [...history] }));
  }

  render() {
    const { name, draft, messages } = this.state;
    return html`<main>
      <h1>Chat</h1>
      <ul>
        ${(messages as Message[]).map(
          m =>
            html`<li data-testid="chat-message" ts-key="${m.id}"><strong>${m.from}</strong>: ${m.text}</li>`
        )}
      </ul>
      <form ts-on:submit="send">
        <input data-testid="name" placeholder="Name" value="${name}" ts-on:input="setName" />
        <input data-testid="message" placeholder="Message" value="${draft}" ts-on:input="setDraft" autocomplete="off" />
        <button data-testid="send" type="submit">Send</button>
      </form>
    </main>`;
  }

  @Event() setName(payload: { target: { value: string } }) {
    this.setState({ name: payload.target.value });
  }

  @Event() setDraft(payload: { target: { value: string } }) {
    this.setState({ draft: payload.target.value });
  }

  @Event() async send() {
    const text = String(this.state.draft).trim();
    if (!text) return;
    const from = String(this.state.name).trim() || 'Anonymous';
    history.push({ id: nextId++, from, text });
    if (history.length > 50) history.shift();
    this.setState({ draft: '' });
    await this.broadcast(TOPIC, null);
  }
}
