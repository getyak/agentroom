import { RoomSendUnconfirmed } from './outbound.ts';

type AttachmentTarget<Upload> = {
  name: string;
  current(): boolean;
  send(upload: Upload, draftId: string, draftStillActive: () => boolean): Promise<boolean>;
  discard(draftId: string): void;
};

const labels = {
  image: { type: '图片', inputId: 'image-file', chosen: '同一张图片', unsupported: '无法打开这张图片。请选择不超过 8 MiB 的静态 PNG 或 JPEG。' },
  'text-file': { type: '文本文件', inputId: 'text-file-input', chosen: '同一份文本文件', unsupported: '请选择不超过 64 KiB 的 UTF-8 格式 .txt 或 .md 文件。' },
};

export function bindAttachmentComposer<Upload>(kind: keyof typeof labels,
  prepare: (file: File, signal: AbortSignal) => Promise<{ upload: Upload; preview: Blob | string; label?: string }>,
  findTarget: () => AttachmentTarget<Upload> | undefined, announce: (message: string) => void) {
  const { type, inputId, chosen, unsupported } = labels[kind];
  const pick = document.getElementById(`pick-${kind}`) as HTMLButtonElement;
  const fileInput = document.getElementById(inputId) as HTMLInputElement;
  const dialog = document.getElementById(`send-${kind}-preview`) as HTMLDialogElement;
  const room = document.getElementById(`send-${kind}-room`)!;
  const preview = document.getElementById(`send-${kind}-content`)!;
  const name = document.getElementById(`send-${kind}-name`);
  const status = document.getElementById(`send-${kind}-status`)!;
  const send = document.getElementById(`send-${kind}`) as HTMLButtonElement;
  const cancel = document.getElementById(`cancel-${kind}`) as HTMLButtonElement;
  let pickedFor: AttachmentTarget<Upload> | undefined;
  type Draft = { target: AttachmentTarget<Upload>; id: string; lifetime: AbortController; url?: string; upload?: Upload; sending: boolean };
  let draft: Draft | undefined;

  function clear(restore = false) {
    pickedFor = undefined;
    const previous = draft;
    draft = undefined;
    previous?.lifetime.abort();
    if (previous) previous.target.discard(previous.id);
    if (preview instanceof HTMLImageElement) preview.removeAttribute('src');
    else preview.textContent = '';
    if (name) name.textContent = '';
    preview.hidden = true;
    if (previous?.url) URL.revokeObjectURL(previous.url);
    fileInput.value = '';
    status.textContent = '';
    room.textContent = '';
    send.disabled = true;
    send.textContent = `发送${type}`;
    if (dialog.open) dialog.close();
    if (restore && findTarget()) pick.focus();
  }

  pick.addEventListener('click', () => {
    if (draft) return;
    pickedFor = findTarget();
    if (pickedFor) fileInput.click();
  });
  fileInput.addEventListener('cancel', () => { pickedFor = undefined; });
  fileInput.addEventListener('change', async () => {
    const selected = fileInput.files?.[0], target = pickedFor;
    if (fileInput.files?.length !== 1 || !selected || !target?.current() || draft) { clear(); return; }
    clear();
    const next: Draft = { target, id: crypto.randomUUID(), lifetime: new AbortController(), sending: false };
    draft = next;
    room.textContent = target.name;
    status.textContent = '正在准备预览…';
    dialog.showModal();
    try {
      const prepared = await prepare(selected, next.lifetime.signal);
      if (draft !== next || next.lifetime.signal.aborted) return;
      if (!target.current()) { clear(); return; }
      if (preview instanceof HTMLImageElement && prepared.preview instanceof Blob) {
        next.url = URL.createObjectURL(prepared.preview);
        preview.src = next.url;
      } else if (typeof prepared.preview === 'string') preview.textContent = prepared.preview;
      else throw new TypeError('Unexpected attachment preview');
      if (name) name.textContent = prepared.label ?? '';
      next.upload = prepared.upload;
      preview.hidden = false;
      send.disabled = false;
      status.textContent = `${type}已准备好。`;
    } catch {
      if (draft !== next || next.lifetime.signal.aborted) return;
      if (!target.current()) { clear(); return; }
      status.textContent = unsupported;
    }
  });
  send.addEventListener('click', async () => {
    const item = draft;
    if (!item?.upload || item.sending || !item.target.current()) return;
    item.sending = true;
    send.disabled = true;
    status.textContent = `正在上传并发送加密${type}…`;
    try {
      const sent = await item.target.send(item.upload, item.id, () => draft === item && !item.lifetime.signal.aborted);
      if (draft !== item) return;
      if (!item.target.current()) { clear(); return; }
      if (sent) {
        clear(true);
        announce(`${type}已发送。`);
      } else {
        status.textContent = `暂时无法发送${type}。`;
        send.disabled = false;
      }
    } catch (error) {
      if (draft !== item) return;
      if (!item.target.current()) { clear(); return; }
      status.textContent = error instanceof RoomSendUnconfirmed
        ? error.canRetry ? `发送结果尚未确认。重试会核对${chosen}。` : '原发送结果尚未确认。'
        : `${type}暂未发送，可以重试。`;
      send.textContent = `重试发送${type}`;
      send.disabled = error instanceof RoomSendUnconfirmed && !error.canRetry;
    } finally { item.sending = false; }
  });
  const dismiss = () => clear(true);
  cancel.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });

  return {
    sync() {
      if ((draft && !draft.target.current()) || (pickedFor && !pickedFor.current())) clear();
      pick.hidden = !findTarget();
    },
    clear,
  };
}
