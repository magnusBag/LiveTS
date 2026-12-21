import { LiveView, Event, html } from '@magnusbag/livets-core';

type Status = 'Idle' | 'Running' | 'Done';

export class HomeView extends LiveView {
  private timer: ReturnType<LiveView['setInterval']>;

  mount() {
    this.setState({ seconds: 10, remaining: 10, status: 'Idle' as Status });
  }

  render() {
    const { seconds, remaining, status } = this.state;
    return html`<main>
      <h1>Countdown</h1>
      <input data-testid="seconds" type="number" min="1" value="${seconds}" ts-on:input="setSeconds" />
      <button data-testid="start" ts-on:click="start">Start</button>
      <button data-testid="cancel" ts-on:click="cancel">Cancel</button>
      <p><span data-testid="remaining">${remaining}</span> s · <span data-testid="status">${status}</span></p>
    </main>`;
  }

  @Event() setSeconds(payload: { target: { value: string } }) {
    const seconds = Number.parseInt(payload.target.value, 10);
    if (!Number.isFinite(seconds) || seconds < 0) return;
    this.setState(
      this.state.status === 'Running'
        ? { seconds }
        : { seconds, remaining: seconds, status: 'Idle' }
    );
  }

  @Event() start() {
    this.clearTimer(this.timer);
    this.setState({ remaining: this.state.seconds, status: 'Running' });
    this.timer = this.setInterval(() => {
      const remaining = this.state.remaining - 1;
      if (remaining <= 0) {
        this.clearTimer(this.timer);
        this.setState({ remaining: 0, status: 'Done' });
      } else {
        this.setState({ remaining });
      }
    }, 1000);
  }

  @Event() cancel() {
    this.clearTimer(this.timer);
    this.setState({ remaining: this.state.seconds, status: 'Idle' });
  }
}
