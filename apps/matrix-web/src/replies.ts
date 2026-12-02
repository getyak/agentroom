import type { MsgType } from 'matrix-js-sdk';
import type { MessageRow } from './rooms.ts';

const replyWithoutFallback = 'com.agentstudio.reply_without_fallback.v1';
const legacyAuthor = /^> (?:\* )?<@[^<>\s:]+:[^<>\s]+>(?: |\r?$)/;
const isEventId = (value: unknown): value is string =>
  typeof value === 'string' && /^\$[^\s\x00-\x20\x7f]{1,254}$/.test(value);

const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;

export function matrixReplyContent(body: string, eventId: string) {
  return { msgtype: 'm.text' as MsgType.Text, body, [replyWithoutFallback]: true, 'm.relates_to': { 'm.in_reply_to': { event_id: eventId } } };
}

export function matchesReplyRelation(value: unknown, target?: string) {
  if (target === undefined) return value === undefined;
  const relation = record(value), reply = record(relation?.['m.in_reply_to']);
  return isEventId(target) && relation && Object.keys(relation).length === 1 &&
    reply && Object.keys(reply).length === 1 && reply.event_id === target;
}

export function matrixReply(body: string, content: unknown, wire: unknown, source: string) {
  const plain = record(content);
  const decrypted = record(record(plain?.['m.relates_to'])?.['m.in_reply_to']);
  const outer = record(record(record(wire)?.['m.relates_to'])?.['m.in_reply_to']);
  const reference = decrypted?.event_id ?? outer?.event_id;
  const replyTo = isEventId(reference) && reference !== source &&
    (!decrypted || !outer || decrypted.event_id === outer.event_id) ? reference : undefined;
  if ((!decrypted && !outer) || plain?.[replyWithoutFallback] === true || !legacyAuthor.test(body.split('\n', 1)[0] ?? '')) {
    return { body, replyTo };
  }
  // A legacy fallback can contain text from a now redacted or otherwise unavailable event.
  let remaining = body;
  while (remaining.startsWith('> ')) {
    const newline = remaining.indexOf('\n');
    if (newline < 0) return { body: '', replyTo };
    remaining = remaining.slice(newline + 1);
  }
  return { body: remaining.replace(/^\r?\n/, ''), replyTo };
}

export type ReplyQuote = { target: string; text: string };

export function replyExcerpt(original: MessageRow) {
  if (!original.original || !isEventId(original.id)) return '';
  if (original.image) return '加密图片';
  if (original.fileName) return '加密文本文件';
  const chars = Array.from(original.text ?? '');
  const excerpt = chars.slice(0, 160).join('').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  return excerpt && (chars.length > 160 ? excerpt + '…' : excerpt);
}

export function withReplyQuotes(rows: MessageRow[]) {
  const originals = new Map<string, MessageRow | undefined>();
  const references = new Set(rows.map(row => row.replyTo));
  for (const row of rows) if (references.has(row.id)) {
    originals.set(row.id, !originals.has(row.id) && row.original ? row : undefined);
  }
  return rows.map(row => {
    const original = row.original && row.replyTo && row.replyTo !== row.id ? originals.get(row.replyTo) : undefined;
    if (!original) return row;
    const text = replyExcerpt(original);
    return text ? { ...row, quote: { target: original.id, text } } : row;
  });
}
