import { useCallback, useLayoutEffect, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown, FolderOpen, Plus } from "lucide-react";
import { api, key } from "./api";
import { desktopBridge } from "./native";
import type { Contact, Thread } from "./types";
import "./working-directory.css";

type Project = { id: string; name: string; root: string };
type Directory = { selection: string | null; effectiveProject: Project | null; projects: Project[] };
type DirectoryState = { status: "loading" | "saving" } | { status: "ready"; value: Directory } | { status: "error"; message: string };
type DirectoryAction = { kind: "load" } | { kind: "choose" } | { kind: "select"; selection: string | null };

export function supportsWorkingDirectory(contact: Contact | undefined) {
  return contact?.kind === "agent" && contact.binding?.type === "local" && contact.added !== false &&
    !contact.systemRole && !contact.externalGuest && !contact.groupLegacy &&
    (["codex", "claude", "pi"].includes(contact.binding.localAgentId) ||
      (contact.execution?.runtime ?? contact.profile?.runtime)?.protocol === "acp");
}

export function isOwnerDirectChat(thread: Thread | null | undefined) {
  return thread?.kind === "direct" && !thread.purpose && !thread.sharedAgent && !thread.federatedAgentScope &&
    !thread.taskTeam && thread.memberIds?.length === 2 && thread.memberIds.includes("self");
}

const loading: DirectoryState = { status: "loading" };
const managedDirectory = "AgentRoom 管理的目录";

export function useWorkingDirectory(path: string | undefined, executionBinding: string | undefined, onSelectionSettled?: () => void) {
  const [result, setResult] = useState<{ path: string; binding?: string; state: DirectoryState }>();
  const scope = useRef<{ path: string; binding?: string; busy: boolean; directory?: Directory } | undefined>(undefined);
  const perform = useCallback(async (action: DirectoryAction) => {
    const current = scope.current;
    if (!current || current.busy) return false;
    const apply = (state: DirectoryState) => {
      if (scope.current === current) setResult({ path: current.path, binding: current.binding, state });
    };
    current.busy = true;
    apply({ status: action.kind === "load" ? "loading" : "saving" });
    try {
      let directory: Directory;
      if (action.kind === "load") {
        directory = await api<Directory>(current.path);
      } else {
        let selection: string | null;
        if (action.kind === "choose") {
          const chosen = await desktopBridge()?.chooseExecutionProject?.();
          if (scope.current !== current) return false;
          if (chosen?.cancelled && current.directory) {
            apply({ status: "ready", value: current.directory });
            return false;
          }
          if (!chosen?.projectId) throw new Error("未能添加文件夹，请重试。");
          selection = chosen.projectId;
        } else {
          selection = action.selection;
        }
        try {
          directory = await api<Directory>(current.path, { selection, clientId: key() });
        } finally {
          onSelectionSettled?.();
        }
      }
      current.directory = directory;
      apply({ status: "ready", value: directory });
      return scope.current === current;
    } catch (error) {
      apply({ status: "error", message: error instanceof Error ? error.message : "暂时无法读取工作目录。" });
      return false;
    } finally {
      current.busy = false;
    }
  }, [onSelectionSettled]);
  const reload = useCallback(() => { void perform({ kind: "load" }); }, [perform]);

  useLayoutEffect(() => {
    if (!path) return;
    scope.current = { path, binding: executionBinding, busy: false };
    reload();
    return () => { scope.current = undefined; };
  }, [executionBinding, path, reload]);

  const state = path && result?.path === path && result.binding === executionBinding ? result.state : loading;
  return { state, perform, reload, canSend: !path || (state.status === "ready" && !scope.current?.busy) };
}

export function WorkingDirectoryPicker({ directory, thread, disabled }: {
  directory: ReturnType<typeof useWorkingDirectory>; thread?: boolean; disabled?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [portal, setPortal] = useState<HTMLElement>();
  const [open, setOpen] = useState(false);
  const { state, perform, reload } = directory;
  const active = state.status === "ready" ? state.value : undefined;
  const project = active?.effectiveProject;
  const unavailable = state.status === "error";
  const busy = state.status === "loading" || state.status === "saving";
  const label = thread ? "工作目录" : "默认工作目录";
  const value = state.status === "loading" ? "读取中" : state.status === "saving" ? "更新中" : unavailable ? "待确认" : project?.name ?? (thread ? "AgentRoom 管理" : managedDirectory);
  const id = thread ? "im-chat-working-directory" : "im-agent-working-directory";
  const select = async (action: DirectoryAction) => {
    if (await perform(action)) setOpen(false);
  };

  const option = (selection: string | null, title: string, root?: string) => <button key={selection ?? "managed"} type="button"
    aria-pressed={selection === active?.selection} disabled={busy || disabled} data-testid={`${id}-${selection ?? "managed"}`}
    onClick={() => {
      if (selection === active?.selection) setOpen(false);
      else void select({ kind: "select", selection });
    }}>
    <span><strong>{title}</strong>{root && <small>{root}</small>}</span>
    {selection === active?.selection && <Check size={15} aria-hidden="true" />}
  </button>;

  return <Popover.Root open={open} onOpenChange={next => {
    if (next) setPortal(trigger.current?.closest<HTMLElement>("dialog[open]") ?? trigger.current?.closest<HTMLElement>(".im-app") ?? undefined);
    setOpen(next);
  }}>
    <Popover.Trigger ref={trigger} type="button" data-testid={id} className={`im-working-directory-trigger${thread ? "" : " im-working-directory-default"}`}
      disabled={busy || (disabled && !unavailable)} aria-busy={busy} title={project?.root ?? `${label} · ${value}`}>
      <FolderOpen size={thread ? 15 : 17} aria-hidden="true" /><span>{label}</span><strong>{value}</strong><ChevronDown size={13} aria-hidden="true" />
    </Popover.Trigger>
    <Popover.Portal container={portal}>
      <Popover.Content className="im-working-directory-popover" aria-label={label} data-testid={`${id}-options`}
        side={thread ? "top" : "bottom"} align="start" sideOffset={7} collisionPadding={10}
        collisionBoundary={portal?.tagName === "DIALOG" ? portal : undefined}>
        {state.status === "error" && <>
          <p role="alert">{state.message}</p>
          <button type="button" data-testid={`${id}-retry`} onClick={reload}>重新读取</button>
        </>}
        {busy && <p role="status">{value}…</p>}
        {active && <>
          {thread && option("inherit", "跟随 Agent 设置", active.selection === "inherit" ? project?.root : undefined)}
          {option(null, managedDirectory)}
          {active.projects.map(item => option(item.id, item.name, item.root))}
          <button type="button" data-testid={`${id}-add`} disabled={disabled} onClick={() => void select({ kind: "choose" })}>
            <span>添加文件夹…</span><Plus size={15} aria-hidden="true" />
          </button>
        </>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
