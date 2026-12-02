import assert from 'node:assert/strict';
import test from 'node:test';
import { matrixReply, withReplyQuotes } from '../src/replies.ts';

const relation = event_id => ({ 'm.relates_to': { 'm.in_reply_to': { event_id } } });
const target = { id: '$source', from: '@alpha:test', original: true, text: 'Safe current message' };
const reply = { id: '$reply', from: '@beta:test', original: true, text: 'Reply', replyTo: target.id };

test('legacy plaintext reply fallback is removed even for missing or conflicting targets', () => {
  const body = '> <@alpha:test> private fallback\n> still private\n\nVisible reply';
  assert.deepEqual(matrixReply(body, {}, relation(target.id), reply.id), { body: 'Visible reply', replyTo: target.id });
  assert.deepEqual(matrixReply(body, relation('$other'), relation(target.id), reply.id), { body: 'Visible reply', replyTo: undefined });
  assert.deepEqual(matrixReply(body, relation(reply.id), {}, reply.id), { body: 'Visible reply', replyTo: undefined });
  assert.deepEqual(matrixReply(body, relation('not an event id'), {}, reply.id), { body: 'Visible reply', replyTo: undefined });
  assert.deepEqual(matrixReply('> <@alpha:test> abandoned quote', relation(target.id), {}, reply.id),
    { body: '', replyTo: target.id });
});

test('ordinary authored blockquotes and explicitly fallback-free AgentRoom text stay intact', () => {
  const body = '> <@alpha:test> my literal example\n\nBody';
  assert.equal(matrixReply(body, {}, {}, reply.id).body, body);
  assert.equal(matrixReply(body, { ...relation(target.id), 'com.agentstudio.reply_without_fallback.v1': true }, {}, reply.id).body, body);
});

test('only an eligible, unique, loaded original gives the reply an on-device target', () => {
  assert.deepEqual(withReplyQuotes([target, reply])[1].quote, { target: target.id, text: target.text });
  assert.equal(withReplyQuotes([reply])[0].quote, undefined);
  assert.equal(withReplyQuotes([{ ...target, original: false }, reply])[1].quote, undefined);
  assert.equal(withReplyQuotes([target, { ...target, from: '@impostor:test' }, reply])[2].quote, undefined);
  assert.equal(withReplyQuotes([target, { ...reply, replyTo: reply.id }])[1].quote, undefined);
  assert.equal(withReplyQuotes([target, { ...reply, original: false }])[1].quote, undefined);
  assert.deepEqual(withReplyQuotes([{ ...target, text: undefined, image: true }, reply])[1].quote,
    { target: target.id, text: '加密图片' });
});

test('quote text is bounded by Unicode code points and masks single-line controls', () => {
  const text = '开头\u202e\n段落 ' + '日'.repeat(160);
  const quoted = withReplyQuotes([{ ...target, text }, reply])[1].quote.text;
  assert.equal(Array.from(quoted).length <= 161, true);
  assert.match(quoted, /^开头 段落 日+…$/);
});
