/**
 * Component rendering utilities for LiveTS
 */

import type { LiveView } from './live-view';
import { escapeHtml } from './utils';
import type { ComponentProps, RenderOptions } from './types';

export class ComponentRenderer {
  /**
   * Renders a component to an HTML string
   */
  static async renderToString<
    P extends object = ComponentProps,
    T extends LiveView<any, P> = LiveView<any, P>
  >(ComponentClass: new (props?: P) => T, props?: P): Promise<string> {
    const component = new ComponentClass(props);

    try {
      await component._mount();
      return component._render();
    } finally {
      await component._unmount();
    }
  }

  /**
   * Renders a component with layout wrapper
   */
  static async renderWithLayout<
    P extends object = ComponentProps,
    T extends LiveView<any, P> = LiveView<any, P>
  >(ComponentClass: new (props?: P) => T, props?: P, options?: RenderOptions): Promise<string> {
    const componentHtml = await this.renderToString(ComponentClass, props);
    return renderLayout(componentHtml, options);
  }
}

/**
 * Wraps rendered component HTML in a full HTML page that loads the LiveTS
 * connector. Every user-supplied value is escaped. `inlineScript` (trusted,
 * framework-generated) is placed before the connector script.
 */
export function renderLayout(html: string, options?: RenderOptions, inlineScript = ''): string {
  const title = options?.title ?? 'LiveTS App';
  const meta = options?.meta ?? {};
  const scripts = options?.scripts ?? [];
  const styles = options?.styles ?? [];

  const metaTags = Object.entries(meta)
    .map(
      ([key, value]) => `<meta name="${escapeHtml(key)}" content="${escapeHtml(String(value))}">`
    )
    .join('\n    ');

  const styleTags = styles
    .map(href => `<link rel="stylesheet" href="${escapeHtml(href)}">`)
    .join('\n    ');

  const scriptTags = scripts
    .map(src => `<script src="${escapeHtml(src)}"></script>`)
    .join('\n    ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(title)}</title>
    ${metaTags}
    ${styleTags}
</head>
<body>
    <div data-livets-root>
        ${html}
    </div>

    ${inlineScript}
    <script src="/livets/connector.js"></script>
    ${scriptTags}
</body>
</html>`;
}
