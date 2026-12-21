import { strict as assert } from 'assert';
import { describe, it } from 'node:test';
import * as ts from 'typescript';
import { DEFAULT_EVENTS, DEFAULT_MODIFIERS, getCompletions } from '../rules';
import { at, fixture, source, textOf } from './helpers';

const names = (r: ReturnType<typeof getCompletions>) => r?.entries.map(e => e.name);

describe('completions', () => {
  const sf = fixture('valid.ts');

  it('offers ts-* attributes in an attribute name', () => {
    const result = getCompletions(ts, sf, at(sf, '<a href="/items" ts-n|av>'));
    assert.ok(result);
    assert.deepEqual(names(result), [
      'ts-on:click',
      'ts-on:input',
      'ts-on:change',
      'ts-on:submit',
      'ts-key',
      'ts-nav',
      'ts-debounce',
      'ts-throttle',
      'ts-disable-with',
      'ts-update',
      'ts-hook',
      'ts-upload'
    ]);
    assert.equal(textOf(sf, result.replacementSpan), 'ts-nav');
    assert.equal(result.entries[0]?.snippet, 'ts-on:click="${1}"');
  });

  it('offers attributes between attributes, replacing nothing', () => {
    const result = getCompletions(ts, sf, at(sf, '<a href="/items"| ts-nav>'));
    assert.equal(result?.replacementSpan.length, 0);
    assert.ok(names(result)?.includes('ts-hook'));
  });

  it('stays quiet in other attribute names, text and outside templates', () => {
    assert.equal(getCompletions(ts, sf, at(sf, '<div cla|ss="counter">')), undefined);
    assert.equal(getCompletions(ts, sf, at(sf, '<a href="/items" ts-nav>It|ems</a>')), undefined);
    assert.equal(getCompletions(ts, sf, at(sf, 'this.setState({ cou|nt: 0 });')), undefined);
  });

  it('offers event types after ts-on:', () => {
    const result = getCompletions(ts, sf, at(sf, 'ts-on:cl|ick.prevent.stop'));
    assert.deepEqual(names(result), DEFAULT_EVENTS);
    assert.equal(textOf(sf, result!.replacementSpan), 'click');
  });

  it('offers modifiers after a dot, without the ones already used', () => {
    const result = getCompletions(ts, sf, at(sf, 'ts-on:click.prevent.st|op'));
    assert.deepEqual(names(result), ['stop', 'once']);
    assert.equal(textOf(sf, result!.replacementSpan), 'stop');
    const typing = source(
      'class A extends LiveView { render() { return html`<a ts-on:click.>`; } }'
    );
    assert.deepEqual(
      names(getCompletions(ts, typing, at(typing, 'ts-on:click.|>'))),
      DEFAULT_MODIFIERS
    );
  });

  it('offers handler names (client-facing) in a ts-on value', () => {
    const result = getCompletions(ts, sf, at(sf, 'ts-on:click="incr|ement" ts-disable-with'));
    assert.deepEqual(names(result), [
      'reset',
      'legacy',
      'increment',
      'decrement',
      'input',
      'custom'
    ]);
    assert.equal(textOf(sf, result!.replacementSpan), 'increment');
    const input = result!.entries.find(e => e.name === 'input');
    assert.equal(input?.detail, 'setStep()');
  });

  it('offers handlers in nested templates and in an empty value while typing', () => {
    const nested = getCompletions(ts, sf, at(sf, 'ts-on:click="|increment">${item}'));
    assert.ok(names(nested)?.includes('decrement'));
    const typing = source(`class A extends LiveView {
      render() { return html\`<button ts-on:click="\`; }
      @Event() go() {}
    }`);
    assert.deepEqual(names(getCompletions(ts, typing, at(typing, 'ts-on:click="|'))), ['go']);
  });

  it('offers method names in this.handler()', () => {
    const result = getCompletions(ts, sf, at(sf, "this.handler('incr|ement')"));
    assert.deepEqual(names(result), ['reset', 'legacy', 'increment', 'decrement', 'setStep']);
    assert.equal(textOf(sf, result!.replacementSpan), 'increment');
  });

  it('offers "ignore" for ts-update', () => {
    const result = getCompletions(ts, sf, at(sf, 'ts-update="ig|nore"'));
    assert.deepEqual(names(result), ['ignore']);
  });

  it('honours a custom vocabulary', () => {
    const result = getCompletions(ts, sf, at(sf, 'ts-on:cl|ick.prevent.stop'), {
      events: ['click', 'keydown']
    });
    assert.deepEqual(names(result), ['click', 'keydown']);
  });
});
