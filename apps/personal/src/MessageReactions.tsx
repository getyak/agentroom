import { useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { SmilePlus } from "lucide-react";
import thumbsUp from "./assets/reactions/thumbs-up.svg";
import heart from "./assets/reactions/heart.svg";
import laugh from "./assets/reactions/laugh.svg";
import celebrate from "./assets/reactions/celebrate.svg";
import thinking from "./assets/reactions/thinking.svg";
import eyes from "./assets/reactions/eyes.svg";
import check from "./assets/reactions/check.svg";
import { MATRIX_REACTION_EMOJI, type MatrixReactionEmoji } from "./matrix-contract";
import "./message-reactions.css";

const artwork = new Map<string, { src: string; name: string }>([
  ["👍", { src: thumbsUp, name: "点赞" }],
  ["❤️", { src: heart, name: "爱心" }],
  ["😂", { src: laugh, name: "笑哭" }],
  ["🎉", { src: celebrate, name: "庆祝" }],
  ["🤔", { src: thinking, name: "思考" }],
  ["👀", { src: eyes, name: "关注" }],
  ["✅", { src: check, name: "完成" }],
]);

type ReactionElement = { scope: "im" | "matrix" | "friends"; messageId: string; disabled?: boolean };
type ReactionActor = { emoji: string; name: string; own: boolean };

function ReactionIcon({ emoji }: { emoji: string }) {
  const icon = artwork.get(emoji === "❤" ? "❤️" : emoji);
  return icon
    ? <img className="im-reaction-icon" src={icon.src} alt="" draggable={false} />
    : <span className="im-reaction-icon" aria-hidden="true">{emoji}</span>;
}

export function MessageReactionPicker({ scope, messageId, disabled, selected, onSelect }: ReactionElement & {
  selected: (emoji: MatrixReactionEmoji) => boolean;
  onSelect: (emoji: MatrixReactionEmoji) => void | boolean | Promise<boolean>;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [portal, setPortal] = useState<HTMLElement>();
  const [open, setOpen] = useState(false);

  function changeOpen(next: boolean) {
    if (next) {
      const button = trigger.current;
      setPortal(button?.closest<HTMLElement>("dialog[open]") ?? button?.closest<HTMLElement>(".im-app") ?? undefined);
    }
    setOpen(next);
  }

  return <Popover.Root open={open} onOpenChange={changeOpen}>
    <Popover.Trigger ref={trigger} className="im-reaction-trigger" type="button" aria-label="回应这条消息"
      title="回应这条消息" data-testid={`${scope}-react-${messageId}`}>
      <SmilePlus size={15} aria-hidden="true" />
    </Popover.Trigger>
    <Popover.Portal container={portal}>
      <Popover.Content className="im-reaction-popover" aria-label="选择回应表情" side="top" sideOffset={7}
        collisionPadding={10} collisionBoundary={portal?.tagName === "DIALOG" ? portal : undefined}
        data-testid={`${scope}-react-picker-${messageId}`} onKeyDown={event => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          const choices = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")];
          const index = choices.findIndex(choice => choice === event.target);
          if (index === -1) return;
          event.preventDefault();
          const direction = event.key === "ArrowLeft" ? -1 : 1;
          choices[(index + direction + choices.length) % choices.length]?.focus();
        }}>
        {MATRIX_REACTION_EMOJI.map(emoji => <button type="button" key={emoji}
          aria-label={`回应 ${artwork.get(emoji)?.name ?? emoji}`} title={artwork.get(emoji)?.name}
          aria-pressed={selected(emoji)} data-testid={`${scope}-react-choice-${messageId}-${emoji}`} disabled={disabled}
          onClick={async () => { if (await onSelect(emoji) !== false) setOpen(false); }}>
          <ReactionIcon emoji={emoji} />
        </button>)}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

export function MessageReactionChips({ scope, messageId, disabled, actors, onSelect }: ReactionElement & {
  actors: readonly ReactionActor[];
  onSelect?: (emoji: string, active: boolean) => void;
}) {
  if (!actors.length) return null;
  const groups = new Map<string, ReactionActor[]>();
  for (const actor of actors) {
    const group = groups.get(actor.emoji);
    if (group) group.push(actor);
    else groups.set(actor.emoji, [actor]);
  }
  return <div className="im-reactions" role="group" aria-label="消息回应" data-testid={`${scope}-reactions-${messageId}`}>
    {[...groups].map(([emoji, people]) => {
      const own = people.some(person => person.own);
      const names = people.map(person => person.own ? "你" : person.name).join("、");
      return <button type="button" className="im-reaction-chip" key={emoji} aria-pressed={own}
        aria-label={`${names} 回应 ${emoji}`} title={names} disabled={disabled || !onSelect}
        data-testid={`${scope}-reaction-${messageId}-${emoji}`} onClick={() => onSelect?.(emoji, !own)}>
        <ReactionIcon emoji={emoji} />
        {people.length > 1 && <span>{people.length}</span>}
      </button>;
    })}
  </div>;
}
