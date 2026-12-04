import { ClientEvent, createClient, EventStatus, EventType, HttpApiEvent, MatrixEventEvent, MatrixScheduler, RoomEvent, RoomStateEvent,
  type EventTimeline, type MatrixClient, type Room } from 'matrix-js-sdk';
import type { Logger } from 'matrix-js-sdk/lib/logger.js';
import { CryptoEvent, VerificationPhase, VerificationRequestEvent, VerifierEvent,
  type ShowSasCallbacks, type VerificationRequest, type Verifier } from 'matrix-js-sdk/lib/crypto-api/index.js';
import { eligibleRoom, joinedStandardRoom, messageRow, roomRow, selectedAudio, selectedImage, selectedReply, selectedTextFile, timelineLimit,
  type MessageRow, type RoomRow } from './rooms.ts';
import { AuthorityFailure, loginMatrix, logoutMatrix, matchesBinding, matrixFetch, parseSavedSession,
  sessionKey, storageNamespace, verifyMatrixIdentity, type FriendsBinding, type Policy, type Session } from './transport.ts';
import { expiredPermit, permitDeadline, requestPermit, type Permit } from './permit.ts';
import { isCurrentCryptoScope, rememberCryptoScope, retireCryptoScope } from './crypto-scope.ts';
import { decryptMatrixImage, downloadMatrixImage, imageThumbnail, matrixEncryptedEventProof, matrixImageProof, matrixRoomProof,
  type EncryptedEventAnchor, type RoomGeneration } from './encrypted-image.ts';
import { readMatrixTextFile, type TextFileContent } from './encrypted-text-file.ts';
import { readMatrixAudio } from './encrypted-audio.ts';
import { bufferHistoryResponse, historyPageSize, MatrixHistoryWindow, type HistoryView, type RecentFrontier } from './history.ts';
import { matrixReplyContent, withReplyQuotes } from './replies.ts';
import { confirmedRoomSend, matchesSendDraft, matrixEncryptedSendPath, protectMatrixRoomMessages, rejectedRoomSend, RoomSendUnconfirmed,
  matrixSendTransaction, scopedRoomSendKey, withinSendScope, type OutboundPermit, type UnconfirmedRoomSend } from './outbound.ts';
import { BlobPreview, ScopedPreview, type BlobPreviewView, type PreviewView } from './image-preview.ts';
import type { MatrixImageContent } from './image-send.ts';
import type { MatrixMediaUpload } from './media-send.ts';
import type { MatrixTextFileContent } from './text-file-send.ts';

type DeviceTrust = 'unknown' | 'unverified' | 'verified';
type ViewState = 'checking' | 'login' | 'connecting' | 'live' | 'paused' | 'locked' | 'ended';
type VerificationView = { device?: string; phase: 'incoming' | 'waiting' | 'ready' | 'comparing';
  emoji?: [string, string][]; decimal?: number[] };
export type WorkspaceView = {
  state: ViewState; note?: string; rooms?: RoomRow[]; messages?: MessageRow[]; roomId?: string;
  device?: { mxid: string; id: string; home: string; trust: DeviceTrust }; verification?: VerificationView;
  image?: BlobPreviewView; textFile?: PreviewView<TextFileContent>; audio?: BlobPreviewView; history?: HistoryView;
};

const quiet = () => {};
const logger: Logger = { trace: quiet, debug: quiet, info: quiet, warn: quiet, error: quiet, getChild: () => logger };
const interval = 20_000;
const retryDelay = 6000;
const sasMethod = 'm.sas.v1';
const replyProofMs = 4_000;
const attachmentFinalProofMs = 4_000;
type TimelineFrontier = { recent: RecentFrontier; generation: RoomGeneration };
type RoomHistory = { room: Room; generation: RoomGeneration; window: MatrixHistoryWindow; allowOlder: boolean };
export type AttachmentKind = 'image' | 'text-file';
export type MatrixAttachmentContent = MatrixImageContent | MatrixTextFileContent;
type RoomMessageDraft = { kind: 'text'; text: string; replyTo?: string } | { kind: 'attachment'; content: MatrixAttachmentContent };

function sameGeneration(left: RoomGeneration, right: RoomGeneration | undefined) {
  return right !== undefined && left.creation === right.creation && left.encryption === right.encryption && left.membership === right.membership;
}

const powerLevels = (room: Room) => room.currentState.getStateEvents(EventType.RoomPowerLevels, '')?.getId() ?? null;

export class MatrixWorkspace {
  private readonly policy: Policy;
  private readonly attachmentSending: Partial<Record<AttachmentKind, boolean>>;
  private readonly render: (view: WorkspaceView) => void;
  private readonly lifetime = new AbortController();
  private readonly dismissed = Promise.withResolvers<void>();
  private commands: Promise<void> = Promise.resolve();
  private foreground = new AbortController();
  private recheckPending?: AbortSignal;
  private frozen = false;
  private networkOnline = navigator.onLine;
  private permit?: Permit;
  private permitTimer?: number;
  private syncLifetime?: AbortController;
  private client?: MatrixClient;
  private cleanupClient?: MatrixClient;
  private session?: Session;
  private provisional = false;
  private binding?: FriendsBinding;
  private namespace?: string;
  private timer?: number;
  private frame?: number;
  private current: ViewState = 'checking';
  private roomId?: string;
  private history?: RoomHistory;
  private pageFetch?: { path: string; signal: AbortSignal; authorize: () => Promise<void> };
  private outbound?: OutboundPermit & { controller: AbortController; draftId: string };
  private mediaUpload?: { controller: AbortController; draftId: string };
  private readonly unconfirmedSends = new Map<string, UnconfirmedRoomSend>();
  private readonly historyFrontiers = new WeakMap<EventTimeline, TimelineFrontier>();
  private trust: DeviceTrust = 'unknown';
  private synchronized = false;
  private visibleAuthority = false;
  private discard = false;
  private revoke = false;
  private explicitDisconnect = false;
  private readonly imagePreview = new BlobPreview(() => this.publish());
  private readonly textFilePreview = new ScopedPreview<TextFileContent, TextFileContent>(() => this.publish(), file => file);
  private readonly audioPreview = new BlobPreview(() => this.publish());
  private request?: VerificationRequest;
  private verifier?: Verifier;
  private sas?: ShowSasCallbacks;
  private verificationBusy = false;

  constructor(policy: Policy, render: (view: WorkspaceView) => void, attachmentSending: Partial<Record<AttachmentKind, boolean>> = {}) {
    this.policy = policy;
    this.render = render;
    this.attachmentSending = attachmentSending;
  }

  // The callback holds the lock through SDK cancellation and retirement of the current crypto scope.
  async run() {
    this.show('checking');
    await navigator.locks.request('agentroom:matrix-web-device:v1', { ifAvailable: true }, async lock => {
      if (!lock) {
        // A duplicated tab can inherit sessionStorage. It does not get to reuse it later.
        sessionStorage.removeItem(sessionKey);
        this.show('locked', '另一个标签页正在使用 Matrix。关闭该标签页后可以重试。');
        return;
      }
      try {
        if (this.lifetime.signal.aborted) return;
        const raw = sessionStorage.getItem(sessionKey);
        // Capture the retirement handle before admission, without starting the SDK.
        const saved = parseSavedSession(raw, this.policy);
        if (saved) {
          const prefix = await storageNamespace(saved);
          if (isCurrentCryptoScope(localStorage, prefix)) {
            this.session = saved;
            this.namespace = prefix;
          }
        }
        if (raw && !this.session) sessionStorage.removeItem(sessionKey);
        if (this.lifetime.signal.aborted) return;
        document.addEventListener('visibilitychange', this.visibilityChanged);
        document.addEventListener('freeze', this.freeze);
        document.addEventListener('resume', this.resume);
        window.addEventListener('online', this.online);
        window.addEventListener('offline', this.offline);
        this.recheck();
        await this.dismissed.promise;
      } finally {
        this.lifetime.abort();
        this.quiesce();
        document.removeEventListener('visibilitychange', this.visibilityChanged);
        document.removeEventListener('freeze', this.freeze);
        document.removeEventListener('resume', this.resume);
        window.removeEventListener('online', this.online);
        window.removeEventListener('offline', this.offline);
        window.clearTimeout(this.timer);
        if (this.frame !== undefined) window.cancelAnimationFrame(this.frame);
        const session = this.session;
        if (this.discard && session) {
          const receipt = this.revoke ? logoutMatrix(session) : Promise.resolve(false);
          const cleanupClient = this.cleanupClient;
          const cleanup = this.namespace && retireCryptoScope(localStorage, this.namespace, this.commands, prefix => {
            const client = cleanupClient ?? createClient({ baseUrl: session.home, logger, disableVoip: true,
              fetchFn: matrixFetch(session.home, this.lifetime.signal) });
            return client.clearStores({ cryptoDatabasePrefix: prefix });
          }).catch(() => {});
          const [confirmed] = await Promise.all([receipt, cleanup]);
          if (this.explicitDisconnect) this.show('ended', confirmed ? '已断开此浏览器设备。' : '已清除本地会话。请在 Matrix 客户端核对旧设备。');
        } else await this.commands;
        this.session = undefined;
        this.binding = undefined;
        this.cleanupClient = undefined;
      }
    });
  }

  stop(note = '此标签页的 Matrix 会话已结束。', disposition: 'keep' | 'forget' | 'revoke' = 'keep') {
    if (this.lifetime.signal.aborted) return;
    this.discard = disposition !== 'keep' || this.provisional;
    this.revoke = disposition === 'revoke' || this.provisional;
    if (this.discard) {
      try { sessionStorage.removeItem(sessionKey); } catch { /* A blocked store cannot restore the session. */ }
    }
    this.lifetime.abort();
    this.unconfirmedSends.clear();
    this.quiesce();
    this.show('ended', note);
    this.dismissed.resolve();
  }

  recheck() {
    const wave = this.foreground.signal;
    if (!this.isForeground(wave) || this.recheckPending) return;
    window.clearTimeout(this.timer);
    if (!this.visibleAuthority && this.current !== 'checking') this.show('checking');
    this.recheckPending = wave;
    void this.queue(async () => {
      try {
        if (!this.isForeground(wave)) return;
        if (this.session) await this.activate(this.session, wave);
        else {
          await this.matchingPermit(wave);
          this.show('login');
        }
      } catch (error) {
        if (this.isForeground(wave)) this.authorizationError(error);
      } finally {
        if (this.recheckPending === wave) {
          this.recheckPending = undefined;
          this.scheduleRecheck(interval);
        }
      }
    });
  }

  login(input: { home: string; mxid: string; password: string }) {
    const wave = this.foreground.signal;
    if (this.current !== 'login' || !this.binding || !this.isForeground(wave)) return;
    this.show('connecting');
    void this.queue(async () => {
      let issued: Session | undefined;
      try {
        const permit = await this.matchingPermit(wave);
        // A bounded unauthenticated login may already have issued a device when the tab is cancelled.
        // Keep its reply long enough to retire that device instead of aborting the only known receipt.
        issued = await loginMatrix(this.policy, permit.binding, input, AbortSignal.timeout(15_000));
        if (!this.isForeground(wave)) { await logoutMatrix(issued); return; }
        this.session = issued;
        this.provisional = true;
        await this.activate(issued, wave);
        this.scheduleRecheck(interval);
      } catch (error) {
        if (!this.isForeground(wave)) {
          if (!this.lifetime.signal.aborted && this.provisional && issued && this.session === issued) {
            this.session = undefined;
            this.provisional = false;
            await logoutMatrix(issued);
          }
          return;
        }
        if (this.session || error instanceof AuthorityFailure && error.definitive) this.authorizationError(error);
        else this.show('login', error instanceof AuthorityFailure ? error.message : '暂时无法连接服务器。');
      } finally { input.password = ''; }
    });
  }

  private async activate(session: Session, wave: AbortSignal) {
    await this.checkSession(session, wave);
    if (this.provisional) {
      const prefix = await storageNamespace(session);
      this.assertForeground(wave);
      this.namespace = prefix;
      try {
        rememberCryptoScope(localStorage, prefix);
        sessionStorage.setItem(sessionKey, JSON.stringify(session));
      }
      catch { throw new AuthorityFailure('浏览器无法保护此标签页的加密会话。', true); }
      this.provisional = false;
    }
    if (!this.client) {
      await this.startMatrix(session, wave);
      await this.checkSession(session, wave);
    }
    this.assertForeground(wave);
    this.visibleAuthority = true;
    this.publish();
    await this.refreshTrust();
  }

  select(id: string | undefined) {
    if (!this.hasAuthority()) return;
    if (id !== undefined) {
      const room = this.client?.getRoom(id);
      if (!room || !eligibleRoom(room)) return;
    }
    if (this.roomId !== id) {
      this.clearOutbound();
      this.clearMediaUpload();
      this.clearHistory();
      this.closeAttachments();
    }
    this.roomId = id;
    this.publish();
  }

  async loadOlder(roomId: string) {
    const client = this.client, session = this.session, wave = this.foreground.signal, history = this.history;
    if (!client || !session || !history?.allowOlder || roomId !== history.room.roomId) return;
    const current = () => this.current === 'live' && this.synchronized && this.hasAuthority() && this.isForeground(wave) &&
      this.roomId === roomId && this.history === history && this.client === client && this.session === session &&
      client.getRoom(roomId) === history.room && history.room.getLiveTimeline() === history.window.live &&
      sameGeneration(history.generation, joinedStandardRoom(history.room, session.mxid));
    if (!current()) return;
    const page = history.window.begin();
    if (!page) return;
    this.publish();
    const signal = AbortSignal.any([page.request.signal, wave, AbortSignal.timeout(20_000)]);
    const guard = () => {
      signal.throwIfAborted();
      if (!current()) throw expiredPermit();
    };
    const proveRoom = () => matrixRoomProof(session, roomId, history.generation, signal, guard);
    const authorize = async () => {
      await proveRoom();
      await verifyMatrixIdentity(session, signal);
      const permit = await this.matchingPermit(wave, session, signal);
      guard();
      this.installPermit(permit, wave, signal);
    };
    let authorized = false;
    try {
      guard();
      if (page.target) {
        await this.checkSession(session, wave, signal);
        await proveRoom();
        guard();
        const request = { path: '/_matrix/client/v3/rooms/' + encodeURIComponent(roomId) + '/messages', signal, authorize };
        this.pageFetch = request;
        try {
          await client.paginateEventTimeline(page.target, { backwards: true, limit: historyPageSize });
        } finally {
          if (this.pageFetch === request) this.pageFetch = undefined;
        }
        guard();
      } else await authorize();
      authorized = true;
    } catch (error) {
      if (!signal.aborted && current() && error instanceof AuthorityFailure) this.authorizationError(error);
    } finally {
      if (this.history === history && history.window.finish(page.request, authorized && current())) this.publish();
    }
  }

  private clearHistory() {
    this.history?.window.close();
    this.history = undefined;
    this.pageFetch = undefined;
  }

  private historyFor(room: Room | undefined, session: Session) {
    const generation = room && joinedStandardRoom(room, session.mxid);
    if (!room || !generation) { this.clearHistory(); return undefined; }
    const live = room.getLiveTimeline(), history = this.history;
    if (history?.room === room && history.window.live === live && sameGeneration(history.generation, generation)) return history.window;
    this.clearHistory();
    let frontier = this.historyFrontiers.get(live);
    if (!frontier) {
      frontier = { generation, recent: { first: live.getEvents().slice(-timelineLimit)[0], paged: false } };
      this.historyFrontiers.set(live, frontier);
    }
    const window = new MatrixHistoryWindow(live, frontier.recent);
    this.history = { generation, room, window, allowOlder: sameGeneration(frontier.generation, generation) };
    return window;
  }

  openImage(roomId: string, eventId: string) { return this.openAttachment(roomId, eventId, 'image'); }

  openTextFile(roomId: string, eventId: string) { return this.openAttachment(roomId, eventId, 'text'); }

  openAudio(roomId: string, eventId: string) { return this.openAttachment(roomId, eventId, 'audio'); }

  private async openAttachment(roomId: string, eventId: string, kind: 'image' | 'text' | 'audio') {
    const client = this.client, session = this.session, wave = this.foreground.signal;
    const room = client?.getRoom(roomId);
    if (!client || !session || !room || this.roomId !== roomId || this.current !== 'live' || !this.hasAuthority()) return;
    const visible = this.historyFor(room, session);
    if (!visible) return;
    const selectAttachment = { image: selectedImage, text: selectedTextFile, audio: selectedAudio }[kind];
    const anchor = selectAttachment(room, session.mxid, eventId, visible.visible());
    if (!anchor) return;
    const current = () => {
      if (!this.isForeground(wave) || !this.hasAuthority() || this.current !== 'live' || !this.synchronized ||
          this.client !== client || this.session !== session || this.roomId !== roomId || client.getRoom(roomId) !== room) return false;
      if (this.history?.window !== visible) return false;
      const latest = selectAttachment(room, session.mxid, eventId, visible.visible());
      return Boolean(latest && latest.from === anchor.from && latest.ciphertext === anchor.ciphertext &&
        latest.attachment.revision === anchor.attachment.revision && sameGeneration(anchor.generation, latest.generation));
    };
    const guard = () => { if (!current()) throw expiredPermit(); };
    const verify = async <T>(signal: AbortSignal, check: () => Promise<T>) => {
      try {
        const result = await check();
        guard();
        return result;
      } catch (error) {
        if (!signal.aborted && current()) this.authorizationError(error);
        throw error;
      }
    };
    const prepare = async (previewSignal: AbortSignal) => {
      const signal = AbortSignal.any([previewSignal, wave, AbortSignal.timeout(25_000)]);
      await verify(signal, () => this.checkSession(session, wave, signal));
      await matrixImageProof(session, anchor, signal, guard);
      return signal;
    };
    const authorizeView = async (previewSignal: AbortSignal) => {
      const remaining = permitDeadline(undefined, 20_000);
      const signal = AbortSignal.any([previewSignal, wave, AbortSignal.timeout(10_000)]);
      await matrixImageProof(session, anchor, signal, guard);
      await verify(signal, () => verifyMatrixIdentity(session, signal));
      const deadline = permitDeadline(undefined, attachmentFinalProofMs);
      const finalSignal = AbortSignal.any([signal, AbortSignal.timeout(attachmentFinalProofMs)]);
      const permit = await verify(finalSignal, () => this.matchingPermit(wave, session, finalSignal));
      // A delayed Friends response cannot outlive the Matrix event or room generation.
      await matrixImageProof(session, anchor, finalSignal, guard);
      if (!deadline()) throw expiredPermit();
      guard();
      this.installPermit(permit, wave, signal);
      return remaining;
    };
    const attachment = anchor.attachment;
    this.closeAttachments();
    if ('audio' in attachment) {
      await this.audioPreview.open(current, async signal => readMatrixAudio(session, attachment, await prepare(signal), guard), authorizeView);
    } else if ('name' in attachment) {
      await this.textFilePreview.open(current, async signal => readMatrixTextFile(session, attachment, await prepare(signal), guard), authorizeView);
    } else {
      await this.imagePreview.open(current, async previewSignal => {
        const signal = await prepare(previewSignal);
        const ciphertext = await downloadMatrixImage(session, attachment, signal, guard);
        const { bytes, extent } = await decryptMatrixImage(attachment, ciphertext, signal);
        guard();
        return imageThumbnail(bytes, extent, signal);
      }, authorizeView);
    }
  }

  closeImage() { this.imagePreview.close(); }
  closeTextFile() { this.textFilePreview.close(); }
  closeAudio() { this.audioPreview.close(); }
  audioPlaybackFailed(url: string) { this.audioPreview.fail(url); }

  private closeAttachments() {
    this.imagePreview.close();
    this.textFilePreview.close();
    this.audioPreview.close();
  }

  private revalidateAttachments() {
    this.imagePreview.revalidate();
    this.textFilePreview.revalidate();
    this.audioPreview.revalidate();
  }

  private roomWriteScope(roomId: string) {
    const client = this.client, session = this.session, wave = this.foreground.signal;
    const room = client?.getRoom(roomId);
    const generation = room && session && joinedStandardRoom(room, session.mxid);
    if (!client || !session || !room || !generation) return;
    const current = () => this.current === 'live' && this.synchronized && this.hasAuthority() && this.isForeground(wave) &&
      this.roomId === roomId && this.client === client && this.session === session && client.getRoom(roomId) === room &&
      sameGeneration(generation, joinedStandardRoom(room, session.mxid));
    if (current()) return { client, session, wave, room, generation, current };
  }

  attachmentSelectionScope(roomId: string, kind: AttachmentKind) {
    if (!this.attachmentSending[kind]) return;
    const scope = this.roomWriteScope(roomId);
    if (!scope || !scope.room.currentState.maySendEvent(EventType.RoomMessageEncrypted, scope.session.mxid)) return;
    const power = powerLevels(scope.room);
    return () => scope.current() && powerLevels(scope.room) === power &&
      scope.room.currentState.maySendEvent(EventType.RoomMessageEncrypted, scope.session.mxid);
  }

  async sendAttachment(roomId: string, kind: AttachmentKind, upload: MatrixMediaUpload<MatrixAttachmentContent>, draftId: string,
    draftStillActive: () => boolean) {
    if (!this.attachmentSending[kind]) return false;
    const target = this.roomWriteScope(roomId);
    if (!target || this.outbound || this.mediaUpload || !draftStillActive()) return false;
    const { session, wave, room, current, client } = target;
    const power = powerLevels(room);
    const active = () => current() && draftStillActive() && powerLevels(room) === power &&
      room.currentState.maySendEvent(EventType.RoomMessageEncrypted, session.mxid);
    const proof = { ...target, generation: { ...target.generation, powerLevels: power } };
    const attempt = { controller: new AbortController(), draftId };
    const signal = AbortSignal.any([attempt.controller.signal, wave, AbortSignal.timeout(35_000)]);
    const guard = () => {
      signal.throwIfAborted();
      if (!active() || this.mediaUpload !== attempt) throw expiredPermit();
    };
    const crypto = client.getCrypto();
    if (!active() || !crypto) return false;
    this.mediaUpload = attempt;
    let content: MatrixAttachmentContent;
    try {
      if (!await withinSendScope(crypto.isEncryptionEnabledInRoom(roomId), signal)) return false;
      guard();
      content = await withinSendScope(upload.complete(session, signal, () =>
        this.authorizeRoomWrite(roomId, proof, signal, guard, undefined, kind === 'text-file')), signal);
      guard();
    } catch (error) {
      if (!signal.aborted && active() && error instanceof AuthorityFailure) this.authorizationError(error);
      throw error;
    } finally {
      if (this.mediaUpload === attempt) this.clearMediaUpload();
    }
    if (content.msgtype !== (kind === 'image' ? 'm.image' : 'm.file')) return false;
    return this.sendRoomMessage(roomId, { kind: 'attachment', content }, draftId, active);
  }

  private async authorizeRoomWrite(roomId: string, target: NonNullable<ReturnType<MatrixWorkspace['roomWriteScope']>>,
    signal: AbortSignal, guard: () => void, reply?: EncryptedEventAnchor, recheckRoom = false) {
    const { session, wave, generation } = target;
    guard();
    try { await matrixRoomProof(session, roomId, generation, signal, guard); }
    catch (error) {
      guard();
      await verifyMatrixIdentity(session, signal);
      throw error;
    }
    await verifyMatrixIdentity(session, signal);
    const finalProofMs = reply ? replyProofMs : recheckRoom ? attachmentFinalProofMs : undefined;
    const finalDeadline = finalProofMs && permitDeadline(undefined, finalProofMs);
    const finalSignal = finalProofMs ? AbortSignal.any([signal, AbortSignal.timeout(finalProofMs)]) : signal;
    const permit = await this.matchingPermit(wave, session, finalSignal);
    // A slow Friends response must not let a previously verified original through after its redaction.
    if (reply) await matrixEncryptedEventProof(session, reply, finalSignal, guard);
    if (recheckRoom) await matrixRoomProof(session, roomId, generation, finalSignal, guard);
    if (finalDeadline && !finalDeadline()) throw expiredPermit();
    guard();
    this.installPermit(permit, wave, signal);
  }

  async send(roomId: string, input: string, draftId: string, draftStillActive: () => boolean, replyTo?: string) {
    const text = input.trim();
    if (!text || text.length > 10_000) return false;
    return this.sendRoomMessage(roomId, { kind: 'text', text, replyTo }, draftId, draftStillActive);
  }

  private async sendRoomMessage(roomId: string, draft: RoomMessageDraft, draftId: string, draftStillActive: () => boolean) {
    const target = this.roomWriteScope(roomId);
    if (!target || this.outbound || this.mediaUpload || !draftStillActive()) return false;
    const { client, session, wave, room, generation, current } = target;
    if (!current()) return false;
    const replyTo = draft.kind === 'text' ? draft.replyTo : undefined;
    const window = replyTo ? this.history?.window : undefined;
    const reply = replyTo && window ? selectedReply(room, replyTo, window.visible()) : undefined;
    if (replyTo && !reply) return false;
    const replyStillCurrent = () => {
      if (!reply) return true;
      if (!window || this.history?.window !== window) return false;
      const latest = selectedReply(room, reply.eventId, window.visible());
      return latest?.from === reply.from && latest?.ciphertext === reply.ciphertext;
    };
    const proof = draft.kind === 'attachment' ? { ...target, generation: { ...generation, powerLevels: powerLevels(room) } } : target;
    const scope = JSON.stringify([
      session.friendsOrigin, session.actorCode, session.sessionBinding, session.home, session.device,
      roomId, generation.creation, generation.encryption, generation.membership,
      ...(draft.kind === 'attachment' ? [draft.content.msgtype, proof.generation.powerLevels ?? null] : []),
    ]);
    const fingerprint = draft.kind === 'text' ? await scopedRoomSendKey(reply
      ? [draftId, 'm.in_reply_to', reply.eventId, reply.from, reply.ciphertext] : [draftId], draft.text)
      : await scopedRoomSendKey([draftId, draft.content.msgtype], JSON.stringify(draft.content));
    if (!current() || !draftStillActive() || !replyStillCurrent() || this.outbound || this.mediaUpload) return false;
    const previous = this.unconfirmedSends.get(draftId);
    if (previous && !matchesSendDraft(previous, scope, fingerprint)) throw new RoomSendUnconfirmed(false);
    const transaction = previous?.transaction ?? matrixSendTransaction(draftId);
    const expectedReceipt = previous ?? { scope, fingerprint, transaction };
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, wave, AbortSignal.timeout(25_000)]);
    const guard = () => {
      signal.throwIfAborted();
      if (!current() || !draftStillActive() || !replyStillCurrent() || this.outbound !== attempt) throw expiredPermit();
    };
    const attempt = {
      path: matrixEncryptedSendPath(roomId, transaction), device: session.device, replyTo, controller, draftId, signal,
      startDispatch: () => {
        if (draftStillActive()) this.unconfirmedSends.set(draftId, expectedReceipt);
      },
      noteResponse: (status: number) => {
        if (this.outbound === attempt && !previous && rejectedRoomSend(status) &&
            this.unconfirmedSends.get(draftId) === expectedReceipt) this.unconfirmedSends.delete(draftId);
      },
      authorize: async () => {
        try {
          await this.authorizeRoomWrite(roomId, proof, signal, guard, reply, draft.kind === 'attachment' && draft.content.msgtype === 'm.file');
        } catch (error) {
          // The pinned SDK converts fetch rejections into ConnectionError.
          if (!signal.aborted && current() && this.outbound === attempt && error instanceof AuthorityFailure) {
            this.authorizationError(error);
          }
          throw error;
        }
      },
    };
    const confirm = () => {
      if (!current() || !draftStillActive()) {
        if (draftStillActive() && this.unconfirmedSends.get(draftId) === expectedReceipt) throw new RoomSendUnconfirmed(false);
        return false;
      }
      this.unconfirmedSends.delete(draftId);
      return true;
    };
    this.outbound = attempt;
    try {
      await this.checkSession(session, wave, signal);
      guard();
      const crypto = client.getCrypto();
      if (!crypto || !await withinSendScope(crypto.isEncryptionEnabledInRoom(roomId), signal)) return false;
      guard();
      const cached = previous && room.getLiveTimeline().getEvents().find(event =>
        (event.getTxnId() === transaction || event.getUnsigned().transaction_id === transaction) &&
        event.getRoomId() === roomId && event.getSender() === session.mxid);
      if (cached) {
        if ((cached.status === null || cached.status === EventStatus.SENT) && cached.getWireType() === 'm.room.encrypted' &&
            confirmedRoomSend({ event_id: cached.getId() })) {
          return confirm();
        }
        if (cached.status !== EventStatus.NOT_SENT) throw new RoomSendUnconfirmed();
      }
      const work = cached ? client.resendEvent(cached, room) : draft.kind === 'text'
        ? replyTo ? client.sendEvent(roomId, EventType.RoomMessage, matrixReplyContent(draft.text, replyTo), transaction)
          : client.sendTextMessage(roomId, draft.text, transaction)
        : client.sendEvent(roomId, EventType.RoomMessage, structuredClone(draft.content), transaction);
      const receipt = await withinSendScope(work, signal);
      if (!confirmedRoomSend(receipt)) throw new RoomSendUnconfirmed();
      return confirm();
    } catch (error) {
      if (!signal.aborted && current() && error instanceof AuthorityFailure) this.authorizationError(error);
      if (error instanceof RoomSendUnconfirmed) throw error;
      if (this.unconfirmedSends.get(draftId) === expectedReceipt) throw new RoomSendUnconfirmed();
      throw error;
    } finally {
      if (this.outbound === attempt) this.clearOutbound();
    }
  }

  discardSendDraft(draftId: string) {
    if (this.outbound?.draftId === draftId) this.clearOutbound();
    if (this.mediaUpload?.draftId === draftId) this.clearMediaUpload();
    this.unconfirmedSends.delete(draftId);
  }

  private clearOutbound() {
    this.outbound?.controller.abort();
    this.outbound = undefined;
  }

  private clearMediaUpload() {
    this.mediaUpload?.controller.abort();
    this.mediaUpload = undefined;
  }

  disconnect() {
    if (this.lifetime.signal.aborted) return;
    this.explicitDisconnect = true;
    this.stop('已清除本地会话。正在断开浏览器设备…', 'revoke');
  }

  async verify(action: 'request' | 'accept' | 'start' | 'match' | 'mismatch' | 'cancel') {
    const client = this.client, session = this.session, wave = this.foreground.signal;
    if (!this.hasAuthority() || !client || !session || this.current !== 'live' || this.verificationBusy) return;
    this.verificationBusy = true;
    try {
      if (action === 'request' && !this.request) {
        const request = await client.getCrypto()?.requestOwnUserVerification();
        if (request && this.hasAuthority() && this.client === client) this.useRequest(request);
      } else if (action === 'accept' && this.request?.phase === VerificationPhase.Requested && !this.request.initiatedByMe) {
        await this.request.accept();
      } else if (action === 'start' && this.request?.phase === VerificationPhase.Ready && this.request.otherDeviceId) {
        this.useVerifier(await this.request.startVerification(sasMethod));
      } else if (action === 'match' && this.sas) {
        const sas = this.sas;
        try { await this.checkSession(session, wave); }
        catch (error) { if (this.isForeground(wave)) this.authorizationError(error); return; }
        if (this.sas === sas && this.hasAuthority()) await sas.confirm();
      }
      else if (action === 'mismatch' && this.sas) this.sas.mismatch();
      else if (action === 'cancel' && this.request) await this.request.cancel();
    } catch { if (!this.lifetime.signal.aborted && this.visibleAuthority) this.publish('设备核验未完成。'); }
    finally { this.verificationBusy = false; }
  }

  private async matchingPermit(wave: AbortSignal, session = this.session, signal = wave) {
    this.assertForeground(wave);
    const permit = await requestPermit(this.policy, signal);
    this.assertForeground(wave);
    if ((this.binding && !matchesBinding(this.binding, permit.binding)) || (session && !matchesBinding(session, permit.binding))) {
      throw new AuthorityFailure('Friends 登录已变化，请重新连接 Matrix。', true, true);
    }
    this.binding = permit.binding;
    return permit;
  }

  private async checkSession(session: Session, wave: AbortSignal, signal = wave) {
    const permit = await this.matchingPermit(wave, session, signal);
    await verifyMatrixIdentity(session, signal);
    this.installPermit(permit, wave, signal);
  }

  private installPermit(permit: Permit, wave: AbortSignal, signal: AbortSignal) {
    signal.throwIfAborted();
    this.assertForeground(wave);
    const remaining = permit.remaining();
    if (!remaining) throw expiredPermit();
    this.permit = permit;
    window.clearTimeout(this.permitTimer);
    this.permitTimer = window.setTimeout(() => {
      if (this.permit === permit) this.authorizationError(expiredPermit());
    }, remaining);
  }

  private queue(action: () => Promise<void>) {
    this.commands = this.commands.then(async () => {
      if (!this.lifetime.signal.aborted) await action();
    }).catch(error => this.authorizationError(error));
    return this.commands;
  }

  private isForeground(wave = this.foreground.signal) {
    return !this.lifetime.signal.aborted && !wave.aborted && wave === this.foreground.signal &&
      !document.hidden && !this.frozen && this.networkOnline && navigator.onLine;
  }

  private assertForeground(wave: AbortSignal) {
    if (!this.isForeground(wave)) throw expiredPermit();
  }

  private hasAuthority() {
    return this.visibleAuthority && this.isForeground() && Boolean(this.permit?.remaining());
  }

  private scheduleRecheck(delay: number) {
    window.clearTimeout(this.timer);
    if (this.isForeground()) this.timer = window.setTimeout(() => this.recheck(), delay);
  }

  private async startMatrix(session: Session, wave: AbortSignal) {
    this.show('connecting');
    this.assertForeground(wave);
    const prefix = this.namespace;
    if (!prefix) throw new AuthorityFailure('浏览器无法保护此标签页的加密会话。', true);
    const sync = new AbortController();
    const requirePermit = () => {
      if (!this.isForeground(wave) || this.syncLifetime !== sync || !this.permit?.remaining()) throw expiredPermit();
    };
    this.syncLifetime = sync;
    const fetchScoped: typeof fetch = async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      if (!/^\/_matrix\/client\/v3\/rooms\/[^/]+\/messages$/.test(path)) return fetch(input, init);
      const page = this.pageFetch;
      if (!page || page.path !== path) throw expiredPermit();
      const signal = init?.signal ? AbortSignal.any([init.signal, page.signal]) : page.signal;
      const response = await fetch(input, { ...init, signal });
      if (!response.ok) return response;
      // Retain the bounded response outside the SDK until this exact history operation is authorized.
      const buffered = await bufferHistoryResponse(response, signal);
      await page.authorize();
      signal.throwIfAborted();
      if (this.pageFetch !== page) throw expiredPermit();
      return buffered;
    };
    const network = protectMatrixRoomMessages(fetchScoped, () => this.outbound);
    const client = createClient({ baseUrl: session.home, userId: session.mxid, deviceId: session.device,
      accessToken: session.token, fetchFn: matrixFetch(session.home, AbortSignal.any([wave, sync.signal]), network, requirePermit), logger,
      useAuthorizationHeader: true, disableVoip: true, verificationMethods: [sasMethod],
      // A selected room and user action scope never persists through background SDK retries.
      scheduler: new MatrixScheduler(() => -1, () => null) });
    this.client = this.cleanupClient = client;
    try {
      await client.initRustCrypto({ useIndexedDB: true, cryptoDatabasePrefix: prefix, storageKey: new Uint8Array(session.key) });
      requirePermit();
      client.on(ClientEvent.Sync, phase => {
        if (this.client !== client || sync.signal.aborted) return;
        this.synchronized = phase === 'PREPARED' || phase === 'SYNCING';
        this.revalidateAttachments();
        if (phase === 'ERROR') this.authorizationError(new AuthorityFailure('Matrix 同步连接中断。', false));
        else if (this.hasAuthority()) this.schedulePublish();
      });
      client.on(HttpApiEvent.SessionLoggedOut, () => {
        if (this.client === client && !sync.signal.aborted) this.stop('Matrix 设备已失效，请重新连接。', 'forget');
      });
      client.on(ClientEvent.Room, this.schedulePublish);
      client.on(RoomEvent.MyMembership, this.timelineChanged);
      client.on(RoomEvent.Timeline, (event, room, toStart, removed, info) => {
        if (this.client !== client || sync.signal.aborted) return;
        if (!toStart && !removed && info.liveEvent && room && info.timeline === room.getLiveTimeline()) {
          const frontier = this.historyFrontiers.get(info.timeline);
          if (frontier) frontier.recent.first ??= event;
          if (this.history?.window.live === info.timeline) this.history.window.recordLive(event);
        }
        this.timelineChanged();
      });
      client.on(RoomEvent.TimelineReset, this.timelineChanged);
      client.on(RoomStateEvent.Events, this.timelineChanged);
      client.on(MatrixEventEvent.Decrypted, this.timelineChanged);
      client.on(MatrixEventEvent.Replaced, this.timelineChanged);
      client.on(MatrixEventEvent.VisibilityChange, this.timelineChanged);
      client.on(RoomEvent.Redaction, this.timelineChanged);
      client.on(CryptoEvent.VerificationRequestReceived, request => {
        if (this.hasAuthority() && this.client === client && request.otherUserId === session.mxid && request.otherDeviceId && request.otherDeviceId !== session.device) {
          this.useRequest(request);
        }
      });
      client.on(CryptoEvent.DevicesUpdated, () => { void this.refreshTrust(); });
      client.on(CryptoEvent.UserTrustStatusChanged, () => { void this.refreshTrust(); });
      await client.startClient({ initialSyncLimit: 40, disablePresence: true });
      requirePermit();
    } catch (error) {
      sync.abort();
      client.stopClient();
      if (this.client === client) this.client = undefined;
      throw error;
    }
  }

  private async refreshTrust() {
    const client = this.client, session = this.session;
    if (!client || !session || !this.hasAuthority()) return;
    try {
      const status = await client.getCrypto()?.getDeviceVerificationStatus(session.mxid, session.device);
      if (client !== this.client || !this.hasAuthority()) return;
      this.trust = !status ? 'unknown' : status.crossSigningVerified ? 'verified' : 'unverified';
      this.schedulePublish();
    } catch {
      if (client === this.client && this.hasAuthority()) { this.trust = 'unknown'; this.schedulePublish(); }
    }
  }

  private useRequest(request: VerificationRequest) {
    if (this.request || this.lifetime.signal.aborted || request.otherUserId !== this.session?.mxid ||
        request.otherDeviceId === this.session?.device) return;
    this.request = request;
    request.on(VerificationRequestEvent.Change, this.verificationChanged);
    this.verificationChanged();
  }

  private verificationChanged = () => {
    const request = this.request;
    if (!request) return;
    if (request.phase === VerificationPhase.Done || request.phase === VerificationPhase.Cancelled) {
      this.clearVerification();
      void this.refreshTrust();
    } else if (request.phase === VerificationPhase.Started && request.verifier) this.useVerifier(request.verifier);
    this.schedulePublish();
  };

  private useVerifier(verifier: Verifier) {
    if (this.verifier === verifier || !this.hasAuthority()) return;
    this.verifier = verifier;
    verifier.on(VerifierEvent.ShowSas, this.showSas);
    const callbacks = verifier.getShowSasCallbacks();
    if (callbacks) this.showSas(callbacks);
    void verifier.verify().catch(() => {}).finally(this.verificationChanged);
  }

  private showSas = (callbacks: ShowSasCallbacks) => {
    this.sas = callbacks;
    this.schedulePublish();
  };

  private clearVerification() {
    this.request?.off(VerificationRequestEvent.Change, this.verificationChanged);
    this.verifier?.off(VerifierEvent.ShowSas, this.showSas);
    this.request = this.verifier = this.sas = undefined;
  }

  private quiesce() {
    this.clearOutbound();
    this.clearMediaUpload();
    this.clearHistory();
    this.visibleAuthority = false;
    this.closeAttachments();
    this.synchronized = false;
    this.trust = 'unknown';
    this.foreground.abort();
    this.foreground = new AbortController();
    this.recheckPending = undefined;
    this.permit = undefined;
    window.clearTimeout(this.timer);
    window.clearTimeout(this.permitTimer);
    this.syncLifetime?.abort();
    this.syncLifetime = undefined;
    this.clearVerification();
    const client = this.client;
    this.client = undefined;
    client?.stopClient();
  }

  private pause(note?: string) {
    if (this.lifetime.signal.aborted) return;
    this.quiesce();
    this.show('paused', note ?? '连接已暂停。核对会话后会恢复。');
  }

  private offline = () => { this.networkOnline = false; this.pause(); };

  private online = () => { this.networkOnline = true; this.pause(); this.recheck(); };

  private visibilityChanged = () => {
    if (document.hidden) this.pause();
    else this.recheck();
  };

  private freeze = () => { this.frozen = true; this.pause(); };
  private resume = () => { this.frozen = false; this.recheck(); };

  private authorizationError(error: unknown) {
    if (this.lifetime.signal.aborted) return;
    if (error instanceof AuthorityFailure && error.definitive) {
      this.stop(error.message, error.revokeDevice ? 'revoke' : 'forget');
      return;
    }
    this.pause(error instanceof AuthorityFailure ? error.message : '暂时无法核对连接。请重试。');
    this.scheduleRecheck(retryDelay);
  }

  private show(state: ViewState, note?: string) {
    this.current = state;
    this.render({ state, note });
  }

  private schedulePublish = () => {
    if (this.frame !== undefined || !this.hasAuthority()) return;
    this.frame = window.requestAnimationFrame(() => { this.frame = undefined; this.publish(); });
  };

  private timelineChanged = () => {
    this.revalidateAttachments();
    this.schedulePublish();
  };

  private publish(note?: string) {
    this.revalidateAttachments();
    if (!this.hasAuthority() || !this.client || !this.session) return;
    if (!this.synchronized) { this.show('connecting', note); return; }
    const rooms = this.client.getRooms().filter(eligibleRoom);
    const room = rooms.find(item => item.roomId === this.roomId);
    if (!room) this.roomId = undefined;
    const history = this.historyFor(room, this.session);
    const visible = room && history?.visible().flatMap(event => {
      const row = event.getRoomId() === room.roomId ? messageRow(event) : null;
      if (!row) return [];
      const txn = row.from === this.session?.mxid ? event.getTxnId() ?? event.getUnsigned().transaction_id : undefined;
      return [{ ...row, ...(typeof txn === 'string' && { ownTransactionId: txn }) }];
    });
    const messages = visible && withReplyQuotes(visible);
    const request = this.request;
    const verification: VerificationView | undefined = request && {
      device: request.otherDeviceId,
      phase: this.sas ? 'comparing' : request.phase === VerificationPhase.Ready ? 'ready' :
        !request.initiatedByMe && request.phase === VerificationPhase.Requested ? 'incoming' : 'waiting',
      emoji: this.sas?.sas.emoji, decimal: this.sas?.sas.decimal,
    };
    this.current = 'live';
    this.render({ state: 'live', note, rooms: rooms.map(roomRow), roomId: room?.roomId, messages,
      device: { mxid: this.session.mxid, home: this.session.home, id: this.session.device, trust: this.trust }, verification,
      image: this.imagePreview.view, textFile: this.textFilePreview.view, audio: this.audioPreview.view,
      history: this.history?.allowOlder ? history?.view() : undefined });
  }
}
