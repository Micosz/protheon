import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseQuestionCard } from '../public/render.js';

test('parseQuestionCard parses valid blocks and safely rejects invalid ones', () => {
  const valid = 'Pick one:\n```protheon-question\n{"question":"Which theme?","options":["Day","Night","Auto"]}\n```';
  assert.deepEqual(parseQuestionCard(valid), { question: 'Which theme?', options: ['Day', 'Night', 'Auto'] });

  const withHtml = '```protheon-question\n{"question":"<b>Safe?</b>","options":["<script>x</script>","OK"]}\n```';
  assert.deepEqual(parseQuestionCard(withHtml), { question: '<b>Safe?</b>', options: ['<script>x</script>', 'OK'] });

  assert.equal(parseQuestionCard('plain text without card'), null);
  assert.equal(parseQuestionCard('```protheon-question\n{bad json\n```'), null);
  assert.equal(parseQuestionCard('```protheon-question\n{"question":"Only one?","options":["Yes"]}\n```'), null);
  assert.equal(parseQuestionCard('```protheon-question\n{"question":"","options":["A","B"]}\n```'), null);

  const many = '```protheon-question\n{"question":"Pick","options":["1","2","3","4","5","6","7","8"]}\n```';
  assert.equal(parseQuestionCard(many)?.options.length, 6);
});
