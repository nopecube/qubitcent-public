import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VERSION } from '@qubitcent/core';

test('workspace import resolves and runs under type stripping', () => {
  assert.equal(VERSION, '0.1.0');
});
