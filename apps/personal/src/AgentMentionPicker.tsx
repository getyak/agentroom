import { useEffect, useRef } from "react";
import { Avatar, type AvatarContact } from "./ContactAvatar";

export function AgentMentionPicker<T extends AvatarContact & { id: string; handle: string }>({
  id, label, candidates, activeIndex, optionTestId, onHighlight, onChoose, className, empty, hint, optionDetail,
}: {
  id: string; label: string; candidates: readonly T[]; activeIndex: number;
  optionTestId(contact: T): string; onHighlight(index: number): void; onChoose(contact: T): void;
  optionDetail?(contact: T): string; className?: string; empty?: string; hint?: string;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = list.current;
    const option = box?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!box || !option) return;
    if (option.offsetTop < box.scrollTop) box.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > box.scrollTop + box.clientHeight) {
      box.scrollTop = option.offsetTop + option.offsetHeight - box.clientHeight;
    }
  }, [activeIndex, candidates.length]);

  return <div id={id} data-testid={id} ref={list} className={className ? `im-mentions ${className}` : "im-mentions"}
    role={candidates.length ? "listbox" : "status"} aria-label={label}>
    {candidates.map((contact, index) => <button type="button" role="option" tabIndex={-1} aria-selected={index === activeIndex}
      id={`${id}-${contact.id}`} key={contact.id} data-testid={optionTestId(contact)}
      onMouseDown={event => event.preventDefault()} onMouseEnter={() => onHighlight(index)} onClick={() => onChoose(contact)}>
      <Avatar contact={contact} size="small" /><span>{contact.name}<small>{optionDetail ? optionDetail(contact) : `@${contact.handle}`}</small></span>
    </button>)}
    {!candidates.length && empty && <p className="im-mention-empty">{empty}</p>}
    {hint && <p className="im-mention-hint" aria-hidden="true">{hint}</p>}
  </div>;
}
