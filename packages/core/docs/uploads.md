# File uploads

Uploads go over HTTP (the WebSocket caps messages at 64 KiB). Declare an
upload in `mount()`, mark a file input with `ts-upload`, and handle the files
in `handleUpload`.

## Minimal correct example

```ts
import { copyFile } from 'node:fs/promises';
import { LiveView, html, type UploadedFile } from '@magnusbag/livets-core';

export class Profile extends LiveView {
  mount() {
    this.setState({ avatar: null as string | null });
    this.allowUpload('avatar', {
      accept: ['.png', '.jpg', 'image/webp'], // extensions, MIME types or image/*
      maxFileSize: 5_000_000, // bytes per file (default 8 MB)
      maxEntries: 1 // files per upload (default 1, max 100)
    });
  }

  // Runs on the component's event queue, then re-renders and patches
  async handleUpload(name: string, files: UploadedFile[]) {
    const [file] = files; // { name, size, type, path }
    if (!file) return;
    // `path` is a temp file deleted when this method returns: copy or move it
    await copyFile(file.path, `/srv/avatars/${this.getComponentId()}`);
    this.setState({ avatar: file.name });
  }

  render() {
    return html`<div>
      <input type="file" accept=".png,.jpg,.webp" ts-upload="avatar" />
      <p>${this.state.avatar ?? 'No avatar yet'}</p>
    </div>`;
  }
}
```

## How it works

- The upload starts when files are selected (`change`); no form or submit
  button is needed. `ts-upload` needs no `ts-on:` binding and no `@Event()`.
- While uploading the input has `ts-loading ts-uploading`,
  `data-progress="0…100"` and `--ts-progress: 42%`. On success:
  `data-upload-status="done"`. On failure: class `ts-upload-error`,
  `data-upload-status="error"` and `data-upload-error`. A bubbling
  `livets:upload` event fires when it ends.
- Request: `POST /livets/upload/:componentId/:name` (multipart), authorized
  by the component's join token in the `X-LiveTS-Token` header; the component
  must be joined by a live WebSocket.
- Responses: `200`, `403` (bad token / not joined), `400` (unknown upload,
  too many files, malformed body), `413` (too large), `415` (type not
  accepted), `429` (more than 4 in progress), `500` (handler threw).
- Upload names: `[A-Za-z0-9_-]`. `allowUpload` throws on invalid config.
  `this.disallowUpload(name)` removes one.

## Security

- `file.name` is a sanitized display string; never build paths from it.
- `accept` checks the extension and the client-declared MIME type, both
  client-controlled. Check the content (magic bytes) if it matters, and never
  serve uploads back with a client-supplied type.

## Common wrong guesses

| Wrong                                             | Right                                      |
| ------------------------------------------------- | ------------------------------------------ |
| `allow_upload`, `live_file_input`, `consume_uploaded_entries` | `allowUpload`, `ts-upload`, `handleUpload` |
| `@Event() handleUpload` or `ts-on:change` on the file input | `ts-upload="name"` only               |
| reading the file over the WebSocket / base64 in an event | `ts-upload` (HTTP, streamed)        |
| keeping `file.path` for later                     | copy/move it inside `handleUpload`          |
| `allowUpload` in `render()` or a handler          | declare it in `mount()`                     |
| `multer`/`busboy` route of your own for live components | built-in `/livets/upload` endpoint    |
