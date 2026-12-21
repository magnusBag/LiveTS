import { strict as assert } from 'assert';
import { describe, it } from 'node:test';
import * as ts from 'typescript';
import { getDefinition } from '../rules';
import { at, fixture, textOf } from './helpers';

describe('definitions', () => {
  const sf = fixture('valid.ts');
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line;

  it('goes from a handler string to its @Event() method', () => {
    const result = getDefinition(ts, sf, at(sf, 'ts-on:click="incr|ement" ts-disable-with'));
    assert.ok(result);
    assert.equal(textOf(sf, result.textSpan), 'increment');
    assert.equal(textOf(sf, result.target), 'increment');
    assert.equal(result.containerName, 'Counter');
    assert.match(
      sf.text.split('\n')[lineOf(result.target.start)] ?? '',
      /@Event\(\) increment\(\)/
    );
  });

  it('follows a renamed handler to the method', () => {
    const result = getDefinition(ts, sf, at(sf, 'ts-on:input="in|put"'));
    assert.equal(textOf(sf, result!.target), 'setStep');
  });

  it('goes to a base class method in the same file', () => {
    const result = getDefinition(ts, sf, at(sf, 'ts-on:click="re|set"'));
    assert.equal(textOf(sf, result!.target), 'reset');
    assert.ok(lineOf(result!.target.start) < lineOf(at(sf, 'export class Counter|')));
  });

  it('goes to the method behind static events and this.on()', () => {
    const legacy = getDefinition(ts, sf, at(sf, 'ts-on:click="leg|acy"'));
    assert.match(sf.text.split('\n')[lineOf(legacy!.target.start)] ?? '', /^\s*legacy\(\) \{\}/);
    const custom = getDefinition(ts, sf, at(sf, 'ts-on:click="cus|tom"'));
    assert.equal(textOf(sf, custom!.target), 'onCustom');
  });

  it('goes from this.handler() to the method', () => {
    const result = getDefinition(ts, sf, at(sf, "this.handler('incre|ment')"));
    assert.equal(textOf(sf, result!.textSpan), 'increment');
    assert.equal(textOf(sf, result!.target), 'increment');
  });

  it('has nothing for unknown names or other attributes', () => {
    const problems = fixture('problems.ts');
    assert.equal(getDefinition(ts, problems, at(problems, '"incr|emnt">typo')), undefined);
    assert.equal(getDefinition(ts, sf, at(sf, 'ts-hook="Ch|art"')), undefined);
  });
});
