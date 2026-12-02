import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pollContent } from '../src/import.ts';

const responses = (n: number) => Array.from({ length: n }, (_, i) => ({ text: `Answer ${i + 1}`, votes: i }));

test('a poll becomes a Munda Manager poll', () => {
  const { html, poll } = pollContent({
    question: 'Best <gang>?', voters: 21, multiple: true, closeDate: 1600214400,
    responses: [{ text: 'Goliath', votes: 12 }, { text: 'Escher & co', votes: 9 }],
  });
  // Closed at midnight UTC, so the day before is its last
  assert.deepEqual(poll, { question: 'Best <gang>?', options: ['Goliath', 'Escher & co'], multiple: true, closes_on: '2020-09-15' });
  // As Munda Manager's editor writes the block, which its FORUM_POLL_BLOCK finds
  assert.match(html, /^<figure [^>]*data-type="poll"[^>]*>[\s\S]*?<\/figure>$/);
  const data = /data-poll="([^"]*)"/.exec(html)![1];
  assert.deepEqual(JSON.parse(decodeURIComponent(data)), poll);
  assert.ok(html.includes('<p><strong>Best &lt;gang&gt;?</strong></p><ul><li>Goliath</li><li>Escher &amp; co</li></ul>'));
});

test('a poll with more answers than Munda Manager allows stays as text', () => {
  assert.notEqual(pollContent({ question: 'Q', voters: 10, multiple: false, closeDate: 0, responses: responses(25) }).poll, null);
  const { html, poll } = pollContent({ question: 'Q', voters: 1, multiple: false, closeDate: 0, responses: responses(26) });
  assert.equal(poll, null);
  assert.ok(html.startsWith('<p><strong>Poll: Q</strong></p><ul><li><p>Answer 1: 0 votes</p></li>'));
  assert.ok(html.endsWith('<li><p>Answer 26: 25 votes</p></li></ul><p>1 voter</p>'));
});
