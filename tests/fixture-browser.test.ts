import test from 'node:test';
import assert from 'node:assert/strict';
import defaults from '../config/defaults.json';
const { fixtureArguments } = require('./fixture-browser.cjs');

test('local Chrome fixtures run without a window and never change the shipped login arguments', () => {
  const args = defaults.dot.backgroundArguments;
  const flags = fixtureArguments(args, false);
  assert.ok(flags.includes('--headless=new'));
  assert.ok(args.every(arg => flags.includes(arg)));
  assert.ok(!args.some(arg => arg.startsWith('--headless')));
  assert.deepEqual(fixtureArguments(args, true), args);
});
