import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readEmail, recipients } from '../src/notify.ts';

test('the email file: subject line, then paragraphs with links', () => {
  const email = readEmail('Subject: Hello\r\n\r\nHi <all>,\nsee https://a.com/x/.\n\nMail admin@yak.test\n');
  assert.equal(email.subject, 'Hello');
  assert.equal(email.text, 'Hi <all>,\nsee https://a.com/x/.\n\nMail admin@yak.test');
  assert.equal(
    email.html,
    '<p>Hi &lt;all&gt;,<br>see <a href="https://a.com/x/">https://a.com/x/</a>.</p>\n<p>Mail <a href="mailto:admin@yak.test">admin@yak.test</a></p>',
  );
  assert.throws(() => readEmail('Hello\n\nText'), /Subject/);
  assert.throws(() => readEmail('Subject: Hello\n\n'), /no text/);
});

test('one email per address, in account order', () => {
  assert.deepEqual(
    recipients([
      { user_id: 3, email: 'Kal@Example.com ' },
      { user_id: 1, email: 'bob@yak.test' },
      { user_id: 2, email: 'kal@example.com' },
    ]),
    [{ email: 'Kal@Example.com', userIds: [3, 2] }, { email: 'bob@yak.test', userIds: [1] }],
  );
});

test('a link holding an address stays one link, and a byte-order mark is ignored', () => {
  assert.equal(
    readEmail('﻿Subject: Hi\n\nhttps://a.com/?to=x@y.com or x@y.com').html,
    '<p><a href="https://a.com/?to=x@y.com">https://a.com/?to=x@y.com</a> or <a href="mailto:x@y.com">x@y.com</a></p>',
  );
});

test('links in quotes or brackets keep a clean address', () => {
  assert.equal(
    readEmail('Subject: Hi\n\nSee "https://a.com/x" or <b@c.com>.').html,
    '<p>See &quot;<a href="https://a.com/x">https://a.com/x</a>&quot; or &lt;<a href="mailto:b@c.com">b@c.com</a>&gt;.</p>',
  );
});
