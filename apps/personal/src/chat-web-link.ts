export function chatWebLink(text: string | null | undefined) {
  const value = text?.trim();
  if (!value || !/^https?:\/\/[^\s\\\p{Cc}\p{Bidi_Control}]+$/iu.test(value)) return;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return url;
  } catch { /* Invalid URLs remain ordinary chat text. */ }
}
