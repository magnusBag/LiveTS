import { strict as assert } from 'assert';
import { describe, it } from 'node:test';
import * as ts from 'typescript';
import { getDiagnostics, type Issue } from '../rules';
import { fixture, source, textOf } from './helpers';

function summarize(sf: ts.SourceFile, issues: Issue[]) {
  return issues.map(i => ({ code: i.code, severity: i.severity, text: textOf(sf, i) }));
}

describe('diagnostics', () => {
  it('reports nothing for a correct component', () => {
    const sf = fixture('valid.ts');
    assert.deepEqual(summarize(sf, getDiagnostics(ts, sf)), []);
  });

  it('reports every problem in problems.ts, on the right text', () => {
    const sf = fixture('problems.ts');
    assert.deepEqual(summarize(sf, getDiagnostics(ts, sf)), [
      { code: 'LIVETS001', severity: 'error', text: 'incremnt' },
      { code: 'LIVETS002', severity: 'error', text: 'helper' },
      { code: 'LIVETS001', severity: 'error', text: 'nothingLikeIt' },
      { code: 'LIVETS004', severity: 'error', text: 'ts-on:click' },
      { code: 'LIVETS004', severity: 'error', text: '_secret' },
      { code: 'LIVETS005', severity: 'error', text: 'clik' },
      { code: 'LIVETS007', severity: 'warning', text: 'prevnt' },
      { code: 'LIVETS008', severity: 'error', text: 'ts-onclick' },
      { code: 'LIVETS009', severity: 'error', text: 'always' },
      { code: 'LIVETS009', severity: 'error', text: 'soon' },
      { code: 'LIVETS001', severity: 'error', text: 'incremnt' },
      { code: 'LIVETS002', severity: 'error', text: 'helper' },
      { code: 'LIVETS001', severity: 'error', text: 'setValue' },
      { code: 'LIVETS008', severity: 'error', text: 'ts-kye' }
    ]);
  });

  it('suggests the closest handler, event, modifier and attribute', () => {
    const sf = fixture('problems.ts');
    const suggestions = getDiagnostics(ts, sf)
      .filter(i => i.suggestion)
      .map(i => `${textOf(sf, i)} -> ${i.suggestion}`);
    assert.deepEqual(suggestions, [
      'incremnt -> increment',
      'clik -> click',
      'prevnt -> prevent',
      'ts-onclick -> ts-on:click',
      'incremnt -> increment',
      'setValue -> input',
      'ts-kye -> ts-key'
    ]);
    const typo = getDiagnostics(ts, sf)[0];
    assert.equal(
      typo?.message,
      "Broken has no event handler 'incremnt'. Did you mean 'increment'?"
    );
  });

  it('lists the handlers when nothing is close', () => {
    const sf = fixture('problems.ts');
    const issue = getDiagnostics(ts, sf).find(i => textOf(sf, i) === 'nothingLikeIt');
    assert.match(issue?.message ?? '', /Handlers: increment, input\.$/);
  });

  it('checks typed this.handler() references against method names', () => {
    const sf = source(`
      class A extends LiveView {
        render() { return html\`<button ts-on:click=\${this.handler('save')}>x</button>
          <button ts-on:click=\${this.handler('sav')}>y</button>\`; }
        @Event('store') save() {}
      }`);
    assert.deepEqual(summarize(sf, getDiagnostics(ts, sf)), [
      { code: 'LIVETS001', severity: 'error', text: 'sav' }
    ]);
  });

  it('accepts handlers from static events and this.on()', () => {
    const sf = source(`
      class A extends LiveView {
        static events = ['a'] as const;
        mount() { this.on('b', () => {}); }
        render() { return html\`<i ts-on:click="a"></i><i ts-on:click="b"></i><i ts-on:click="c"></i>\`; }
      }`);
    assert.deepEqual(summarize(sf, getDiagnostics(ts, sf)), [
      { code: 'LIVETS001', severity: 'error', text: 'c' }
    ]);
  });

  it('does not report handlers it cannot verify', () => {
    const sf = source(`
      const name = 'x';
      class A extends LiveView {
        mount() { this.on(name, () => {}); }
        render() { return html\`<i ts-on:click="whatever"></i><i ts-on:click="\${name}"></i>\`; }
      }`);
    assert.deepEqual(getDiagnostics(ts, sf), []);
  });

  it('skips attribute names and values built from interpolations', () => {
    const sf = source(
      'const t = "click"; html`<i ts-on:${t}="x" ts-update="${t}" ts-debounce=${t}></i>`;'
    );
    assert.deepEqual(getDiagnostics(ts, sf), []);
  });

  it('accepts a custom vocabulary of events and modifiers', () => {
    const sf = source('html`<input ts-on:keydown.enter="go" ts-on:click.prevent="go">`;');
    assert.deepEqual(
      summarize(sf, getDiagnostics(ts, sf, { events: ['keydown'], modifiers: ['enter'] })),
      [
        { code: 'LIVETS005', severity: 'error', text: 'click' },
        { code: 'LIVETS007', severity: 'warning', text: 'prevent' }
      ]
    );
  });

  it('ignores ts-* text outside tags and in comments', () => {
    const sf = source('html`<p>use ts-bogus here</p><!-- <i ts-bogus></i> -->`;');
    assert.deepEqual(getDiagnostics(ts, sf), []);
  });

  it('ignores templates that are not tagged html', () => {
    const sf = source('css`<i ts-bogus></i>`; `<i ts-bogus></i>`;');
    assert.deepEqual(getDiagnostics(ts, sf), []);
  });
});
