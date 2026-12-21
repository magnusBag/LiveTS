/**
 * TypeScript language service plugin for LiveTS templates.
 *
 * Adds the results of rules.ts to tsserver: diagnostics, completions inside
 * `html` templates and in `this.handler('...')`, and go-to-definition from a
 * handler name to its method. Because it lives in tsserver it works in every
 * editor (and agent LSP integration) that uses tsserver, not only VS Code.
 *
 * tsconfig.json:
 *   "plugins": [{ "name": "livets-ts-plugin", "events": [...], "modifiers": [...] }]
 * `events` and `modifiers` are optional and replace the defaults in rules.ts.
 */

import type * as TS from 'typescript/lib/tsserverlibrary';
import {
  getCompletions,
  getDefinition,
  getDiagnostics,
  type Completion,
  type CompletionKind,
  type RuleOptions
} from './rules';

/** Diagnostic codes are 99000 + the LIVETS number, e.g. LIVETS001 → 99001. */
const CODE_BASE = 99000;

function readOptions(config: unknown): RuleOptions {
  const c = (config ?? {}) as { events?: unknown; modifiers?: unknown };
  const strings = (v: unknown) =>
    Array.isArray(v) && v.every(x => typeof x === 'string') ? (v as string[]) : undefined;
  return { events: strings(c.events), modifiers: strings(c.modifiers) };
}

function init(modules: { typescript: typeof TS }) {
  const ts = modules.typescript;
  let options: RuleOptions = {};

  const kinds: Record<CompletionKind, TS.ScriptElementKind> = {
    attribute: ts.ScriptElementKind.jsxAttribute,
    event: ts.ScriptElementKind.enumMemberElement,
    modifier: ts.ScriptElementKind.keyword,
    handler: ts.ScriptElementKind.memberFunctionElement,
    value: ts.ScriptElementKind.string
  };

  function toEntry(c: Completion, replacementSpan: TS.TextSpan, i: number): TS.CompletionEntry {
    return {
      name: c.name,
      kind: kinds[c.kind],
      kindModifiers: '',
      sortText: String(i).padStart(4, '0'),
      insertText: c.snippet,
      isSnippet: c.snippet ? true : undefined,
      replacementSpan,
      labelDetails: c.detail ? { description: c.detail } : undefined
    };
  }

  function create(info: TS.server.PluginCreateInfo): TS.LanguageService {
    options = readOptions(info.config);
    const ls = info.languageService;
    const proxy = Object.create(null) as TS.LanguageService;
    for (const key of Object.keys(ls) as (keyof TS.LanguageService)[]) {
      const fn = ls[key] as unknown as (...args: unknown[]) => unknown;
      (proxy as unknown as Record<string, unknown>)[key] = (...args: unknown[]) =>
        fn.apply(ls, args);
    }
    const sourceFile = (fileName: string) => ls.getProgram()?.getSourceFile(fileName);

    proxy.getSemanticDiagnostics = fileName => {
      const prior = ls.getSemanticDiagnostics(fileName);
      const sf = sourceFile(fileName);
      if (!sf) return prior;
      try {
        const ours = getDiagnostics(ts, sf, options).map(
          (issue): TS.Diagnostic => ({
            file: sf,
            start: issue.start,
            length: issue.length,
            messageText: issue.message,
            category:
              issue.severity === 'error'
                ? ts.DiagnosticCategory.Error
                : ts.DiagnosticCategory.Warning,
            code: CODE_BASE + Number(issue.code.slice('LIVETS'.length)),
            source: 'livets'
          })
        );
        return [...prior, ...ours];
      } catch (err) {
        info.project.projectService.logger.info(`livets-ts-plugin: ${String(err)}`);
        return prior;
      }
    };

    proxy.getCompletionsAtPosition = (fileName, position, opts, fmt) => {
      const prior = ls.getCompletionsAtPosition(fileName, position, opts, fmt);
      const sf = sourceFile(fileName);
      const ours = sf && getCompletions(ts, sf, position, options);
      if (!ours) return prior;
      return {
        isGlobalCompletion: false,
        isMemberCompletion: false,
        isNewIdentifierLocation: false,
        optionalReplacementSpan: ours.replacementSpan,
        entries: ours.entries.map((c, i) => toEntry(c, ours.replacementSpan, i))
      };
    };

    proxy.getDefinitionAndBoundSpan = (fileName, position) => {
      const sf = sourceFile(fileName);
      const ours = sf && getDefinition(ts, sf, position);
      if (!ours) return ls.getDefinitionAndBoundSpan(fileName, position);
      return {
        textSpan: ours.textSpan,
        definitions: [
          {
            fileName,
            textSpan: ours.target,
            kind: ts.ScriptElementKind.memberFunctionElement,
            name: ours.name,
            containerKind: ts.ScriptElementKind.classElement,
            containerName: ours.containerName
          }
        ]
      };
    };

    proxy.getDefinitionAtPosition = (fileName, position) =>
      proxy.getDefinitionAndBoundSpan(fileName, position)?.definitions ??
      ls.getDefinitionAtPosition(fileName, position);

    return proxy;
  }

  return {
    create,
    onConfigurationChanged(config: unknown) {
      options = readOptions(config);
    }
  };
}

export = init;
