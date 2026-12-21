/**
 * Test fixture: an avatar upload (`ts-upload="avatar"`). Shows the uploaded
 * file's name and size and an image preview served by
 * `GET /fixtures/upload/preview/:key` (see index.ts). Upload errors are shown
 * with CSS only, from the `ts-upload-error` class the client sets.
 */

import { readFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { LiveView, html, type UploadedFile } from '@magnusbag/livets-core';

export const AVATAR_MAX_BYTES = 100_000;

/** Uploaded previews, kept in memory (bounded) for the preview route. */
const previews = new Map<string, { type: string; data: Buffer }>();
const MAX_PREVIEWS = 20;

export function getPreview(key: string): { type: string; data: Buffer } | undefined {
  return previews.get(key);
}

interface UploadState {
  name: string;
  size: number;
  preview: string;
}

export class UploadFixture extends LiveView {
  protected state: UploadState = { name: '', size: 0, preview: '' };

  mount(): void {
    this.allowUpload('avatar', {
      accept: ['.png', '.jpg', '.jpeg'],
      maxFileSize: AVATAR_MAX_BYTES,
      maxEntries: 1
    });
  }

  render(): string {
    const { name, size, preview } = this.state;
    return html`<div id="upload-fixture">
      <style>
        #upload-fixture .upload-error { display: none; color: #b00; }
        #upload-fixture:has(input.ts-upload-error) .upload-error { display: block; }
      </style>
      <h1>Upload fixture</h1>
      <input id="avatar-input" type="file" accept=".png,.jpg,.jpeg" ts-upload="avatar" />
      <p class="upload-error" id="upload-error">Upload failed (max ${AVATAR_MAX_BYTES} bytes, .png/.jpg)</p>
      <p>File: <span id="upload-name">${name}</span></p>
      <p>Size: <span id="upload-size">${size}</span></p>
      ${preview ? html`<img id="upload-preview" alt="preview" src="${preview}" />` : ''}
    </div>`;
  }

  async handleUpload(_name: string, files: UploadedFile[]): Promise<void> {
    const file = files[0];
    if (!file) return;
    // The temp file is deleted after this returns, so read it now.
    const key = randomUUID();
    previews.set(key, { type: file.type, data: await readFile(file.path) });
    for (const old of previews.keys()) {
      if (previews.size <= MAX_PREVIEWS) break;
      previews.delete(old);
    }
    this.setState({
      name: file.name,
      size: file.size,
      preview: `/fixtures/upload/preview/${key}`
    });
  }
}
