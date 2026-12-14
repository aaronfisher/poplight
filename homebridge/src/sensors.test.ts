import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextLowAlert } from './sensors';

test('low-battery alert switches on at the threshold', () => {
  assert.equal(nextLowAlert(false, 75, 50), false);
  assert.equal(nextLowAlert(false, 50, 50), true);
  assert.equal(nextLowAlert(false, 1, 25), true);
});

test('low-battery alert stays on while the reading recovers under no load', () => {
  // One evening on 13 Dec 2026: 25% at rest, 1% nine minutes after the lamp went on.
  let alert = false;
  for (const reading of [50, 25, 1, 25, 50, 75]) {
    alert = nextLowAlert(alert, reading, 25);
  }
  assert.equal(alert, true);
});

test('low-battery alert clears only when the light reads full', () => {
  assert.equal(nextLowAlert(true, 75, 50), true);
  assert.equal(nextLowAlert(true, 100, 50), false);
});
