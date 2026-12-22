import { LiveView, Event, html } from '@magnusbag/livets-core';

interface Signup {
  name: string;
  email: string;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class HomeView extends LiveView {
  mount() {
    this.setState({ name: '', email: '', errors: {}, signups: [] as Signup[] });
  }

  render() {
    const { name, email, errors, signups } = this.state;
    return html`<main>
      <h1>Join the mailing list</h1>
      <form ts-on:submit="create">
        <label>Name <input data-testid="name" name="name" value="${name}" ts-on:input="setName" /></label>
        ${errors.name && html`<p data-testid="name-error" class="error">${errors.name}</p>`}
        <label>Email <input data-testid="email" name="email" value="${email}" ts-on:input="setEmail" /></label>
        ${errors.email && html`<p data-testid="email-error" class="error">${errors.email}</p>`}
        <button data-testid="submit" type="submit" ts-disable-with="Saving…">Create account</button>
      </form>
      <ul>
        ${(signups as Signup[]).map(s => html`<li data-testid="signup">${s.name} &lt;${s.email}&gt;</li>`)}
      </ul>
    </main>`;
  }

  @Event() setName(payload: { target: { value: string } }) {
    this.setState({ name: payload.target.value });
  }

  @Event() setEmail(payload: { target: { value: string } }) {
    this.setState({ email: payload.target.value });
  }

  @Event() async create() {
    const name = String(this.state.name).trim();
    const email = String(this.state.email).trim();
    const errors: Record<string, string> = {};
    if (!name) errors.name = 'Name is required';
    if (!EMAIL.test(email)) errors.email = 'Enter a valid email address';
    this.setState({ errors });
    if (Object.keys(errors).length) return;

    await sleep(1000); // the slow part
    this.setState({ name: '', email: '', signups: [...this.state.signups, { name, email }] });
  }
}
