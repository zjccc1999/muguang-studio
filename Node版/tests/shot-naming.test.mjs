import test from 'node:test';
import assert from 'node:assert/strict';
import { nextDuplicateCode } from '../server/shotNaming.js';

test('first duplicate uses requested numeric suffix', () => {
  assert.equal(nextDuplicateCode('E01-F001', ['E01-F001']), 'E01-F001-1');
});
test('duplicate of duplicate stays in the original numbering family', () => {
  assert.equal(nextDuplicateCode('E01-F001-1', ['E01-F001', 'E01-F001-1']), 'E01-F001-2');
});
test('collision-free naming fills available suffix', () => {
  assert.equal(nextDuplicateCode('E02-F014', ['E02-F014-1', 'E02-F014-3']), 'E02-F014-2');
});
