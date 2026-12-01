import { useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Smile } from "lucide-react";
import { insertComposerEmoji, isComposerSendKey } from "./composer-emoji";
import "./composer-emoji.css";

const choices = [
  { glyph: "😊", name: "微笑" }, { glyph: "😂", name: "笑哭" },
  { glyph: "❤️", name: "爱心" }, { glyph: "🎉", name: "庆祝" },
  { glyph: "👍", name: "点赞" }, { glyph: "👍🏽", name: "点赞，中等肤色" },
  { glyph: "🤔", name: "思考" }, { glyph: "👀", name: "关注" },
  { glyph: "✅", name: "完成" }, { glyph: "✨", name: "闪光" },
  { glyph: "🇨🇳", name: "中国国旗" }, { glyph: "👨‍👩‍👧‍👦", name: "一家四口" },
];

export function ComposerEmojiButton({ input, onChange, disabled }: {
  input: RefObject<HTMLTextAreaElement | null>;
  onChange(value: string): void;
  disabled?: boolean;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const firstChoice = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);

  function select(emoji: string) {
    const field = input.current;
    if (!field || disabled || field.disabled) return;
    const next = insertComposerEmoji(field.value, field.selectionStart, field.selectionEnd, emoji, field.maxLength);
    if (!next) { setFull(true); return; }
    onChange(next.value);
    setOpen(false);
    requestAnimationFrame(() => {
      if (input.current !== field || field.value !== next.value) return;
      field.focus();
      field.setSelectionRange(next.caret, next.caret);
    });
  }

  return <div className="composer-emoji" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key !== "Escape" || !open) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    trigger.current?.focus();
  }}>
    <button className="im-icon composer-emoji-trigger" ref={trigger} type="button" disabled={disabled}
      aria-label="插入表情" title="插入表情" aria-expanded={open && !disabled} aria-controls={open && !disabled ? id : undefined}
      data-testid="im-composer-emoji" onClick={() => {
        setFull(false);
        setOpen(!open);
        if (!open) requestAnimationFrame(() => firstChoice.current?.focus());
      }}><Smile size={19} aria-hidden="true" /></button>
    {open && !disabled && <div className="composer-emoji-popover" id={id} role="group" aria-label="选择正文表情">
      <div className="composer-emoji-choices">{choices.map(({ glyph, name }, index) =>
        <button type="button" key={glyph} ref={index === 0 ? firstChoice : undefined} aria-label={name}
          data-testid={`im-composer-emoji-${glyph}`} onMouseDown={event => event.preventDefault()} onClick={() => select(glyph)}>{glyph}</button>)}</div>
      {full && <small role="status">消息已接近长度上限</small>}
    </div>}
  </div>;
}

export function submitComposerOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (!isComposerSendKey(event.nativeEvent)) return;
  event.preventDefault();
  if (event.repeat) return;
  const submit = event.currentTarget.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (submit?.disabled) return;
  event.currentTarget.form?.requestSubmit(submit ?? undefined);
}
