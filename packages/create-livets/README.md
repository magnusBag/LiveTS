# create-livets

Scaffolds a new [LiveTS](https://github.com/magnusbag/livets) app.

```bash
npm create livets my-app
# or pick the template up front
npm create livets my-app -- --template app
```

Then:

```bash
cd my-app
npm install
npm run dev
```

## Templates

| Template  | What you get                                                                             |
| --------- | ---------------------------------------------------------------------------------------- |
| `counter` | One live component on `/`. The smallest LiveTS app.                                      |
| `app`     | Home, shared counter and chat pages, linked with `ts-nav`; counter and chat use pub/sub. |

Both are TypeScript with a `tsconfig.json`, a `dev` script (tsx, watching
files), `build`, `start`, `typecheck` and `check` (`livets check`) scripts,
and a README. They depend on
the `@magnusbag/livets-*` release this package was built with.

## Options

| Option                  | Meaning                                        |
| ----------------------- | ---------------------------------------------- |
| `[directory]`           | Where to create the app. Asked for if missing. |
| `-t, --template <name>` | `counter` or `app`. Asked for if missing.      |
| `-h, --help`            | Show help.                                     |

The target directory must not exist or be empty. Nothing is installed for you.

## Development

From the repository root:

```bash
npm run build          # also writes versions.json from the workspace packages
npm test               # unit tests: file sets, prompts, type-check of both templates
npm run test:create    # pack, scaffold, install from tarballs, build and serve both templates
```
