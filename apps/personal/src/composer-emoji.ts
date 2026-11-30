const graphemes = new Intl.Segmenter();

export function insertComposerEmoji(value: string, start: number, end: number, emoji: string, maxLength = -1) {
  const segments = graphemes.segment(value);
  const first = segments.containing(start);
  const last = segments.containing(end);
  if (first && first.index < start) {
    start = start === end ? first.index + first.segment.length : first.index;
  }
  if (last && last.index < end) end = last.index + last.segment.length;
  const next = value.slice(0, start) + emoji + value.slice(end);
  if (maxLength >= 0 && next.length > maxLength) return undefined;
  return { value: next, caret: start + emoji.length };
}

export function isComposerSendKey(event: Pick<KeyboardEvent, "key" | "keyCode" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey" | "isComposing">) {
  return event.key === "Enter" && event.keyCode !== 229 && !event.isComposing &&
    !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey;
}
