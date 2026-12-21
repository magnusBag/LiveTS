# LiveTS for VS Code (and any tsserver editor)

Editor support for LiveTS components. Not published to the Marketplace; build
the `.vsix` yourself (see below).

- **Highlighting**: HTML inside `` html`...` `` tagged templates in `.ts`,
  `.tsx`, `.js` and `.jsx` files, with `${...}` kept as TypeScript (also inside
  attribute values and nested templates). `ts-*` attributes get their own
  scopes: `ts-on`, the event, each modifier and the handler name.
- **TypeScript language service plugin** (`livets-ts-plugin`), inside the
  `html` templates of a LiveView class:
  - completion of `ts-*` attributes, `ts-on:<event>` event types and modifiers;
  - completion of handler names from the class's `@Event()` methods (plus
    `static events` and `this.on('name', ...)`), in `ts-on:click="..."` and in
    the typed form `ts-on:click=${this.handler('...')}`;
  - diagnostics, with a "did you mean" where one is close;
  - go to definition from a handler name to its method.
- **Snippets**: `lvcomponent` (a component), `lvevent` (an `@Event()`
  handler), `lvhook` (a client hook, in `.js` and `.ts`).

Because the checks run in tsserver, every editor that uses tsserver shows
them, and so do agents that read diagnostics through an LSP integration.

## Diagnostics

| Code (tsserver) | `livets` code | Severity | Meaning                                                                |
| --------------- | ------------- | -------- | ---------------------------------------------------------------------- |
| 99001           | LIVETS001     | error    | the handler names no allowlisted handler of the component              |
| 99002           | LIVETS002     | error    | the handler names a method that is not allowlisted (add `@Event()`)    |
| 99004           | LIVETS004     | error    | the handler is empty or starts with `_` (always refused)               |
| 99005           | LIVETS005     | error    | `ts-on:<event>` the connector never sends                              |
| 99007           | LIVETS007     | warning  | unknown `ts-on` modifier (the connector ignores it)                    |
| 99008           | LIVETS008     | error    | unknown `ts-*` attribute                                               |
| 99009           | LIVETS009     | error    | invalid value: `ts-update` other than `ignore`, `ts-debounce`/`ts-throttle` not a number, empty `ts-hook`/`ts-upload` |

The numbering follows the `livets check` branch, so the two can share codes.

What is checked and what is not:

- A plain string `ts-on:click="name"` is the client-facing name: the method
  name, or the name given to `@Event('name')`. `this.handler('name')` takes
  the method name.
- Handlers are read from the class and its base classes **in the same file**.
  If a base class comes from another file, or a handler is registered with a
  computed name, unknown names are not reported (the attributes still are).
- Values built from an interpolation (`ts-on:click="${name}"`) are not
  checked, except `${this.handler('literal')}`.
- `html` templates outside a LiveView class get attribute, event and modifier
  checks, but no handler checks.
- Accepted events are `click`, `input`, `change`, `submit`; modifiers
  `prevent`, `stop`, `once` (what the connector supports today). Override
  them in the plugin config when the connector learns more.

## Install

```bash
npm install            # at the repo root
npm run package -w packages/vscode
code --install-extension packages/vscode/livets-vscode-0.1.0.vsix
```

VS Code loads the plugin into its own TypeScript and into a workspace
TypeScript version. To change the accepted events or modifiers, add the
plugin to your `tsconfig.json` with options; tsserver then loads it with
these options instead of the defaults:

```jsonc
{
  "compilerOptions": {
    "plugins": [
      { "name": "livets-ts-plugin", "events": ["click", "input", "change", "submit", "keydown"], "modifiers": ["prevent", "stop", "once"] }
    ]
  }
}
```

### Other editors (Neovim, Zed, Sublime, agents' LSP)

Language service plugins only load from `node_modules` and only in the
editor's tsserver (not in `tsc`). Build the plugin, install it into your app
and list it in `tsconfig.json`:

```bash
npm run build -w packages/vscode                     # stages node_modules/livets-ts-plugin
cd my-app && npm install -D /path/to/LiveTS/packages/vscode/node_modules/livets-ts-plugin
```

```json
{ "compilerOptions": { "plugins": [{ "name": "livets-ts-plugin" }] } }
```

Make sure the editor uses the workspace's TypeScript (`node_modules/typescript`).

## How it is built

| Path                               | What                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| `src/rules.ts`                     | all rules: `getDiagnostics`, `getCompletions`, `getDefinition`. No editor API, only a parsed `SourceFile`, so a `livets check` CLI can reuse it |
| `src/component.ts`                 | what a LiveView class allowlists (`@Event()`, `static events`, `this.on`)       |
| `src/template.ts`                  | `html` templates as text with `${}` placeholders, and a small start-tag scanner |
| `src/plugin.ts`                    | the tsserver plugin: maps rules.ts results to tsserver types                    |
| `syntaxes/livets-html…json`        | injection grammar that embeds HTML in `` html`...` `` (the lit-html approach)  |
| `syntaxes/livets-attributes…json`  | injection inside those templates: `${}` everywhere, `ts-*` attributes          |
| `snippets/`                        | snippets                                                                        |
| `fixtures/`                        | fixture components the tests run against                                        |

`npm run build` compiles to `dist/` and copies the plugin to
`node_modules/livets-ts-plugin`, where tsserver looks for it (VS Code passes
the extension's directory as a plugin probe location). `npm run package`
assembles the extension in a temporary directory with the plugin as a real
dependency and runs `vsce package` there: inside the npm workspace `vsce`
cannot list dependencies, and `--no-dependencies` would drop `node_modules`.

`npm test` runs the rule tests (completions, diagnostics, definitions against
`fixtures/`) and drives the plugin through a real `LanguageService`.

To try changes without packaging, run `npm run build` and then
`code --extensionDevelopmentPath=$PWD/packages/vscode` from the repo root.
