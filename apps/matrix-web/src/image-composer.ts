import { prepareMatrixImage, type MatrixImageUpload } from './image-send.ts';
import { RoomSendUnconfirmed } from './outbound.ts';

type ImageTarget = {
  name: string;
  current(): boolean;
  send(upload: MatrixImageUpload, draftId: string, draftStillActive: () => boolean): Promise<boolean>;
  discard(draftId: string): void;
};

export function bindImageComposer(findTarget: () => ImageTarget | undefined, announce: (message: string) => void) {
  const pick = document.getElementById('pick-image') as HTMLButtonElement;
  const fileInput = document.getElementById('image-file') as HTMLInputElement;
  const dialog = document.getElementById('send-image-preview') as HTMLDialogElement;
  const room = document.getElementById('send-image-room')!;
  const preview = document.getElementById('send-image-content') as HTMLImageElement;
  const status = document.getElementById('send-image-status')!;
  const send = document.getElementById('send-image') as HTMLButtonElement;
  const cancel = document.getElementById('cancel-image') as HTMLButtonElement;
  let pickedFor: ImageTarget | undefined;
  type Draft = { target: ImageTarget; id: string; lifetime: AbortController; url?: string; upload?: MatrixImageUpload; sending: boolean };
  let draft: Draft | undefined;

  function clear(restore = false) {
    pickedFor = undefined;
    const previous = draft;
    draft = undefined;
    previous?.lifetime.abort();
    if (previous) previous.target.discard(previous.id);
    preview.removeAttribute('src');
    preview.hidden = true;
    if (previous?.url) URL.revokeObjectURL(previous.url);
    fileInput.value = '';
    status.textContent = '';
    room.textContent = '';
    send.disabled = true;
    send.textContent = '发送图片';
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
      const prepared = await prepareMatrixImage(selected, next.lifetime.signal);
      if (draft !== next || next.lifetime.signal.aborted) return;
      if (!target.current()) { clear(); return; }
      next.upload = prepared.upload;
      next.url = URL.createObjectURL(prepared.preview);
      preview.src = next.url;
      preview.hidden = false;
      send.disabled = false;
      status.textContent = '图片已准备好。';
    } catch {
      if (draft !== next || next.lifetime.signal.aborted) return;
      if (!target.current()) { clear(); return; }
      status.textContent = '无法打开这张图片。请选择不超过 8 MiB 的静态 PNG 或 JPEG。';
    }
  });
  send.addEventListener('click', async () => {
    const item = draft;
    if (!item?.upload || item.sending || !item.target.current()) return;
    item.sending = true;
    send.disabled = true;
    status.textContent = '正在上传并发送加密图片…';
    try {
      const sent = await item.target.send(item.upload, item.id, () => draft === item && !item.lifetime.signal.aborted);
      if (draft !== item) return;
      if (!item.target.current()) { clear(); return; }
      if (sent) {
        clear(true);
        announce('图片已发送。');
      } else {
        status.textContent = '暂时无法发送图片。';
        send.disabled = false;
      }
    } catch (error) {
      if (draft !== item) return;
      if (!item.target.current()) { clear(); return; }
      status.textContent = error instanceof RoomSendUnconfirmed
        ? error.canRetry ? '发送结果尚未确认。重试会核对同一张图片。' : '原发送结果尚未确认。'
        : '图片暂未发送，可以重试。';
      send.textContent = '重试发送图片';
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
