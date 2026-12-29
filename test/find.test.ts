import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findText } from '../public/find.js';

test('words are found in any case, across nodes, and in Thai', () => {
  assert.deepEqual(findText(['hello'], 'x'), []);
  assert.deepEqual(findText(['hello'], ' '), []);
  assert.deepEqual(findText([], 'x'), []);
  assert.deepEqual(findText(['One one ', 'ONE'], 'one'), [[[0, 0], [0, 3]], [[0, 4], [0, 7]], [[1, 0], [1, 3]]]);
  assert.deepEqual(findText(['สวัสดี', 'ครับ', 'ผม'], 'สวัสดีครับ'), [[[0, 0], [1, 4]]]);
  assert.deepEqual(findText(['ไปเที่ยวเชียงใหม่กัน'], 'เชียงใหม่'), [[[0, 8], [0, 17]]]);
  assert.deepEqual(findText(['a', '', 'b', 'c'], 'abc'), [[[0, 0], [3, 1]]]);
  assert.deepEqual(findText(['İİ x'], 'X'), [[[0, 3], [0, 4]]]);
  assert.deepEqual(findText(['one\ntwo'], 'one two'), [[[0, 0], [0, 7]]]); // The page shows a line break in a paragraph as a space.
  assert.deepEqual(findText(['a.c (abc) \\d /x-y/'], 'a.c'), [[[0, 0], [0, 3]]]);
  for (const sign of '\\^$.*+?()[]{}|/-') assert.equal(findText([`a${sign}b`], sign).length, 1, sign);
});
