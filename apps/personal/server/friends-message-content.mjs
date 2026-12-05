import { APIError } from './store.mjs';

export function messageInputText(input) {
  if (input.content === undefined) return input.text;
  const { content } = input;
  const part = content?.parts?.[0];
  if (input.text !== undefined || content?.version !== 1 || !Array.isArray(content.parts) ||
      content.parts.length !== 1 || part?.type !== 'text' || typeof part.text !== 'string' ||
      Object.keys(content).length !== 2 || Object.keys(part).length !== 2) {
    throw new APIError(400, 'invalid_message_content', '无法识别消息内容');
  }
  return part.text;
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
