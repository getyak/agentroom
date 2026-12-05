import { APIError } from './store.mjs';

const invalidContent = () => new APIError(400, 'invalid_message_content', '无法识别消息内容');
const mediaId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function messageInput(input, textLimit) {
  if (input.content === undefined) return { text: input.text };
  const { content } = input;
  if (input.text !== undefined || content?.version !== 1 || !Array.isArray(content.parts) ||
      !content.parts.length || content.parts.length > 11 || Object.keys(content).length !== 2) {
    throw invalidContent();
  }

  const parts = [];
  const files = new Set();
  let text;
  for (const part of content.parts) {
    if (part?.type === 'text' && typeof part.text === 'string' && Object.keys(part).length === 2 && text === undefined) {
      if (part.text.length > textLimit) throw invalidContent();
      text = part.text.trim();
      if (text) parts.push({ type: 'text', text });
    } else if (part?.type === 'media' && typeof part.id === 'string' && mediaId.test(part.id) &&
        Object.keys(part).length === 2 && !files.has(part.id)) {
      files.add(part.id);
      parts.push({ type: 'media', id: part.id });
    } else {
      throw invalidContent();
    }
  }
  if (files.size > 10 || (!files.size && !text)) throw invalidContent();
  return { text: text || '[附件]', ...(files.size && { parts }) };
}

export function messageContent(text, image) {
  if (image) {
    const caption = text.startsWith('[图片]\n') ? text.slice('[图片]\n'.length) : '';
    return { version: 1, parts: [...(caption ? [{ type: 'text', text: caption }] : []), { type: 'image', ...image }] };
  }
  if (/^https?:\/\/[^\s\\\p{Cc}\p{Bidi_Control}]+$/iu.test(text)) {
    try {
      const url = new URL(text);
      if (url.hostname && !url.username && !url.password) {
        return { version: 1, parts: [{ type: 'link', url: text }] };
      }
    } catch { /* Preserve the original text if URL parsing fails. */ }
  }
  return { version: 1, parts: [{ type: 'text', text }] };
}

export function committedReceipt(clientId, messageId) {
  return { version: 1, state: 'committed', clientId, messageId };
}

export function wantsSendReceipt(input) {
  if (input.receiptVersion === undefined) return false;
  if (input.receiptVersion !== 1) throw new APIError(400, 'invalid_receipt_version', '无法识别发送回执版本');
  return true;
}
