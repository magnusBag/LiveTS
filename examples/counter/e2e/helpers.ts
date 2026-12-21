import { expect, type Page } from '@playwright/test';

/**
 * Instruments `window.WebSocket` before any page script runs so tests can
 * (a) wait until the LiveTS connector is really connected, (b) drop the
 * connection to test reconnects, and (c) read/replay the frames the client
 * sent. Deliberately independent of the wire format, which is changing.
 */
export async function instrumentWebSocket(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const NativeWS = window.WebSocket;
    const w = window as unknown as {
      __lvSockets: WebSocket[];
      __lvSent: string[];
    };
    w.__lvSockets = [];
    w.__lvSent = [];

    class TrackedWebSocket extends NativeWS {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        w.__lvSockets.push(this);
      }

      send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
        if (typeof data === 'string') w.__lvSent.push(data);
        super.send(data);
      }
    }

    window.WebSocket = TrackedWebSocket as typeof WebSocket;
  });
}

/** Number of sockets the page has opened so far (including closed ones). */
export function socketCount(page: Page): Promise<number> {
  return page.evaluate(
    () => (window as unknown as { __lvSockets: WebSocket[] }).__lvSockets.length
  );
}

/** Waits until the most recently created socket is OPEN. */
export async function waitForConnected(page: Page, minSockets = 1): Promise<void> {
  await page.waitForFunction(
    min => {
      const sockets = (window as unknown as { __lvSockets: WebSocket[] }).__lvSockets;
      const last = sockets[sockets.length - 1];
      return sockets.length >= min && last?.readyState === WebSocket.OPEN;
    },
    minSockets,
    { timeout: 15_000 }
  );
}

/** Loads a LiveTS route and waits for its WebSocket to be open. */
export async function openLive(page: Page, path: string): Promise<void> {
  await instrumentWebSocket(page);
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await waitForConnected(page);
}

/** Frames (strings) the client has sent so far. */
export function sentFrames(page: Page): Promise<string[]> {
  return page.evaluate(() => [...(window as unknown as { __lvSent: string[] }).__lvSent]);
}

/** Sends a raw frame on the page's current (latest) socket. */
export async function sendRaw(page: Page, frame: string): Promise<void> {
  await page.evaluate(f => {
    const sockets = (window as unknown as { __lvSockets: WebSocket[] }).__lvSockets;
    sockets[sockets.length - 1]!.send(f);
  }, frame);
}

/** Closes the page's current socket from the client side. */
export async function dropConnection(page: Page): Promise<void> {
  await page.evaluate(() => {
    const sockets = (window as unknown as { __lvSockets: WebSocket[] }).__lvSockets;
    sockets[sockets.length - 1]!.close();
  });
}

/** The component id the server rendered into the page. */
export async function componentId(page: Page): Promise<string> {
  const id = await page.locator('[data-livets-id]').first().getAttribute('data-livets-id');
  expect(id, 'page should contain a rendered LiveTS component').toBeTruthy();
  return id!;
}
