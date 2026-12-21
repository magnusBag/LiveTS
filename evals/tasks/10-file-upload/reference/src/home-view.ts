import { readFile } from 'node:fs/promises';
import { LiveView, html, type UploadedFile } from '@magnusbag/livets-core';

const MAX_BYTES = 1_048_576;

/** Mirrors the connector's data-progress attribute into the progress label. */
export const PROGRESS_SCRIPT = `
new MutationObserver(() => {
  const input = document.querySelector('[data-testid="file-input"]');
  const label = document.querySelector('[data-testid="upload-progress"]');
  if (input && label) label.textContent = (input.getAttribute('data-progress') || '0') + '%';
}).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-progress'] });
`;

export class HomeView extends LiveView {
  mount() {
    this.setState({ file: null });
    // The server refuses other types (415) and larger files (413) before
    // handleUpload runs; the client then marks the input with ts-upload-error.
    this.allowUpload('file', { accept: ['.txt', '.csv'], maxFileSize: MAX_BYTES, maxEntries: 1 });
  }

  render() {
    const { file } = this.state;
    return html`<main id="analyzer">
      <style>
        #analyzer .upload-error { display: none; color: #b00; }
        #analyzer:has(input.ts-upload-error) .upload-error { display: block; }
      </style>
      <h1>Text file analyzer</h1>
      <input data-testid="file-input" type="file" accept=".txt,.csv" ts-upload="file" />
      <p>Progress: <span data-testid="upload-progress" ts-update="ignore">0%</span></p>
      <p data-testid="upload-error" class="upload-error" role="alert">
        Upload refused: only .txt and .csv files up to 1 MB.
      </p>
      ${
        file &&
        html`<dl>
        <dt>Name</dt>
        <dd data-testid="file-name">${file.name}</dd>
        <dt>Size</dt>
        <dd data-testid="file-size">${file.size}</dd>
        <dt>Lines</dt>
        <dd data-testid="line-count">${file.lines}</dd>
      </dl>`
      }
    </main>`;
  }

  async handleUpload(_name: string, files: UploadedFile[]) {
    const file = files[0];
    if (!file) return;
    const text = await readFile(file.path, 'utf8');
    const lines = text === '' ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length;
    this.setState({ file: { name: file.name, size: file.size, lines } });
  }
}
