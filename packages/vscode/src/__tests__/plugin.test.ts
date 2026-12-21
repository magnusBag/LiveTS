/**
 * The plugin wired into a real TypeScript LanguageService, the way tsserver
 * loads it.
 */
import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, it } from 'node:test';
import * as ts from 'typescript/lib/tsserverlibrary';
import init = require('../plugin');
import { FIXTURES } from './helpers';

function languageService(fileName: string, config: object = {}) {
  const text = readFileSync(fileName, 'utf8');
  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => ({ experimentalDecorators: true, noLib: true }),
    getScriptFileNames: () => [fileName],
    getScriptVersion: () => '1',
    getScriptSnapshot: f => (f === fileName ? ts.ScriptSnapshot.fromString(text) : undefined),
    getCurrentDirectory: () => FIXTURES,
    getDefaultLibFileName: () => 'lib.d.ts',
    fileExists: f => f === fileName,
    readFile: f => (f === fileName ? text : undefined)
  };
  const base = ts.createLanguageService(host);
  const logs: string[] = [];
  const info = {
    languageService: base,
    config,
    project: { projectService: { logger: { info: (m: string) => logs.push(m) } } }
  } as unknown as ts.server.PluginCreateInfo;
  return { ls: init({ typescript: ts }).create(info), text, logs };
}

describe('language service plugin', () => {
  const problems = join(FIXTURES, 'problems.ts');
  const valid = join(FIXTURES, 'valid.ts');

  it('adds LiveTS diagnostics to the semantic diagnostics', () => {
    const { ls, text } = languageService(problems);
    const ours = ls.getSemanticDiagnostics(problems).filter(d => d.source === 'livets');
    assert.equal(ours.length, 14);
    const first = ours[0]!;
    assert.equal(first.code, 99001);
    assert.equal(first.category, ts.DiagnosticCategory.Error);
    assert.equal(text.slice(first.start, first.start! + first.length!), 'incremnt');
    const modifier = ours.find(d => d.code === 99007);
    assert.equal(modifier?.category, ts.DiagnosticCategory.Warning);
  });

  it('reads events and modifiers from the plugin config', () => {
    const { ls } = languageService(problems, {
      events: ['click', 'input', 'change', 'submit', 'clik']
    });
    const codes = ls.getSemanticDiagnostics(problems).filter(d => d.source === 'livets');
    assert.equal(codes.filter(d => d.code === 99005).length, 0);
  });

  it('returns completions with a replacement span', () => {
    const { ls, text } = languageService(valid);
    const pos = text.indexOf('ts-on:click="increment" ts-disable-with') + 'ts-on:click="inc'.length;
    const result = ls.getCompletionsAtPosition(valid, pos, undefined);
    assert.ok(result);
    assert.ok(result.entries.some(e => e.name === 'decrement'));
    const entry = result.entries[0]!;
    assert.equal(entry.kind, ts.ScriptElementKind.memberFunctionElement);
    assert.equal(
      text.slice(
        entry.replacementSpan!.start,
        entry.replacementSpan!.start + entry.replacementSpan!.length
      ),
      'increment'
    );
  });

  it('marks attribute completions as snippets', () => {
    const { ls, text } = languageService(valid);
    const pos = text.indexOf('ts-nav>') + 'ts-n'.length;
    const entry = ls.getCompletionsAtPosition(valid, pos, undefined)?.entries[0];
    assert.equal(entry?.name, 'ts-on:click');
    assert.equal(entry?.isSnippet, true);
  });

  it('falls back to TypeScript completions elsewhere', () => {
    const { ls, text } = languageService(valid);
    const pos = text.indexOf("this.on('custom', this.onCustom)") + "this.on('custom', this.".length;
    const result = ls.getCompletionsAtPosition(valid, pos, undefined);
    assert.ok(result?.entries.some(e => e.name === 'increment'));
    assert.ok(result?.entries.some(e => e.name === 'onCustom'));
  });

  it('goes to definition from a handler string', () => {
    const { ls, text } = languageService(valid);
    const pos = text.indexOf('stop="decrement"') + 'stop="dec'.length;
    const result = ls.getDefinitionAndBoundSpan(valid, pos);
    const def = result?.definitions?.[0];
    assert.ok(def);
    assert.equal(def.fileName, valid);
    assert.equal(
      text.slice(def.textSpan.start, def.textSpan.start + def.textSpan.length),
      'decrement'
    );
    assert.equal(ls.getDefinitionAtPosition(valid, pos)?.[0]?.textSpan.start, def.textSpan.start);
  });

  it('falls back to TypeScript definitions elsewhere', () => {
    const { ls, text } = languageService(valid);
    const pos = text.indexOf('${items.map(') + '${ite'.length;
    const result = ls.getDefinitionAndBoundSpan(valid, pos);
    assert.equal(result?.definitions?.[0]?.name, 'items');
  });
});
