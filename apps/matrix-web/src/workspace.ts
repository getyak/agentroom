import { ClientEvent, createClient, HttpApiEvent, MatrixEventEvent, RoomEvent, RoomStateEvent,
  type MatrixClient } from 'matrix-js-sdk';
import type { Logger } from 'matrix-js-sdk/lib/logger.js';
import { CryptoEvent, VerificationPhase, VerificationRequestEvent, VerifierEvent,
  type ShowSasCallbacks, type VerificationRequest, type Verifier } from 'matrix-js-sdk/lib/crypto-api/index.js';
import { eligibleRoom, messageRow, roomRow, type MessageRow, type RoomRow } from './rooms.ts';
import { AuthorityFailure, authorizeFriends, loginMatrix, matchesBinding, matrixFetch, parseSavedSession,
  sessionKey, storageNamespace, verifyMatrixIdentity, type FriendsBinding, type Policy, type Session } from './transport.ts';

type DeviceTrust = 'unknown' | 'unverified' | 'verified';
type ViewState = 'checking' | 'login' | 'connecting' | 'live' | 'paused' | 'locked' | 'ended';
type VerificationView = { device?: string; phase: 'incoming' | 'waiting' | 'ready' | 'comparing';
  emoji?: [string, string][]; decimal?: number[] };
export type WorkspaceView = {
  state: ViewState; note?: string; rooms?: RoomRow[]; messages?: MessageRow[]; roomId?: string;
  device?: { mxid: string; id: string; home: string; trust: DeviceTrust }; verification?: VerificationView;
};

const quiet = () => {};
const logger: Logger = { trace: quiet, debug: quiet, info: quiet, warn: quiet, error: quiet, getChild: () => logger };
const interval = 25_000;
const sasMethod = 'm.sas.v1';

export class MatrixWorkspace {
  private readonly policy: Policy;
  private readonly render: (view: WorkspaceView) => void;
  private readonly lifetime = new AbortController();
  private readonly dismissed = Promise.withResolvers<void>();
  private commands: Promise<void> = Promise.resolve();
  private recheckPending = false;
  private client?: MatrixClient;
  private session?: Session;
  private binding?: FriendsBinding;
  private namespace?: string;
  private timer?: number;
  private frame?: number;
  private current: ViewState = 'checking';
  private roomId?: string;
  private trust: DeviceTrust = 'unknown';
  private synchronized = false;
  private visibleAuthority = false;
  private discard = false;
  private closing = false;
  private request?: VerificationRequest;
  private verifier?: Verifier;
  private sas?: ShowSasCallbacks;
  private verificationBusy = false;

  constructor(policy: Policy, render: (view: WorkspaceView) => void) {
    this.policy = policy;
    this.render = render;
  }

  // The callback holds the lock through cancellation, SDK initialization, stop and cleanup.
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
        document.addEventListener('visibilitychange', this.visibilityChanged);
        window.addEventListener('online', this.online);
        window.addEventListener('offline', this.offline);
        this.recheck();
        await this.dismissed.promise;
      } finally {
        this.lifetime.abort();
        document.removeEventListener('visibilitychange', this.visibilityChanged);
        window.removeEventListener('online', this.online);
        window.removeEventListener('offline', this.offline);
        window.clearTimeout(this.timer);
        if (this.frame !== undefined) window.cancelAnimationFrame(this.frame);
        await this.commands;
        this.clearVerification();
        this.client?.stopClient();
        if (this.discard && this.client && this.namespace) {
          await this.client.clearStores({ cryptoDatabasePrefix: this.namespace }).catch(() => {});
        }
        this.session = undefined;
        this.binding = undefined;
        this.client = undefined;
      }
    });
  }

  stop(forget = false, note = '此标签页的 Matrix 会话已结束。') {
    if (this.lifetime.signal.aborted) return;
    this.discard = forget || this.closing;
    if (this.discard) {
      try { sessionStorage.removeItem(sessionKey); } catch { /* A blocked store cannot restore the session. */ }
    }
    this.lifetime.abort();
    this.show('ended', note);
    this.dismissed.resolve();
  }

  recheck() {
    if (this.lifetime.signal.aborted || this.closing || this.recheckPending || document.hidden) return;
    window.clearTimeout(this.timer);
    if (!this.visibleAuthority && this.current !== 'checking') this.show('checking');
    this.recheckPending = true;
    void this.queue(async () => {
      try {
        const binding = await authorizeFriends(this.policy, this.lifetime.signal);
        this.lifetime.signal.throwIfAborted();
        if (!this.session) {
          const raw = sessionStorage.getItem(sessionKey);
          this.session = parseSavedSession(raw, this.policy) ?? undefined;
          if (raw && !this.session) sessionStorage.removeItem(sessionKey);
        }
        if ((this.binding && (this.binding.actorCode !== binding.actorCode || this.binding.sessionBinding !== binding.sessionBinding)) ||
          (this.session && !matchesBinding(this.session, binding))) {
          throw new AuthorityFailure('Friends 登录已变化，请重新连接 Matrix。', true);
        }
        this.binding = binding;
        if (!this.session) { this.show('login'); return; }
        await verifyMatrixIdentity(this.session, this.lifetime.signal);
        this.lifetime.signal.throwIfAborted();
        if (!this.client) {
          await this.startMatrix(this.session);
          await this.checkSession(this.session);
        }
        this.lifetime.signal.throwIfAborted();
        this.visibleAuthority = !this.closing && !document.hidden;
        if (this.visibleAuthority) this.publish();
        await this.refreshTrust();
      } catch (error) {
        this.authorizationError(error);
      } finally {
        this.recheckPending = false;
        if (!this.lifetime.signal.aborted) this.timer = window.setTimeout(() => this.recheck(), interval);
      }
    });
  }

  login(input: { home: string; mxid: string; password: string }) {
    if (this.current !== 'login' || !this.binding || this.closing || this.lifetime.signal.aborted || document.hidden) return;
    const expected = this.binding;
    this.show('connecting');
    void this.queue(async () => {
      try {
        const binding = await authorizeFriends(this.policy, this.lifetime.signal);
        if (expected.actorCode !== binding.actorCode || expected.sessionBinding !== binding.sessionBinding) {
          throw new AuthorityFailure('Friends 登录已变化，请重新连接 Matrix。', true);
        }
        const session = await loginMatrix(this.policy, binding, input, this.lifetime.signal);
        // A login request can finish after a browser cookie switch. Never install that device blindly.
        await verifyMatrixIdentity(session, this.lifetime.signal);
        const fresh = await authorizeFriends(this.policy, this.lifetime.signal);
        if (!matchesBinding(session, fresh)) throw new AuthorityFailure('Friends 登录已变化，请重新连接 Matrix。', true);
        this.lifetime.signal.throwIfAborted();
        this.session = session;
        try { sessionStorage.setItem(sessionKey, JSON.stringify(session)); }
        catch { throw new AuthorityFailure('浏览器无法保护此标签页的加密会话。', true); }
        await this.startMatrix(session);
        await this.checkSession(session);
        this.lifetime.signal.throwIfAborted();
        this.visibleAuthority = !this.closing && !document.hidden;
        if (this.visibleAuthority) this.publish();
      } catch (error) {
        if (this.lifetime.signal.aborted) return;
        if (this.session || error instanceof AuthorityFailure && error.definitive) this.authorizationError(error);
        else this.show('login', error instanceof AuthorityFailure ? error.message : '暂时无法连接服务器。');
      } finally { input.password = ''; }
    });
  }

  select(id: string | undefined) {
    if (!this.visibleAuthority || this.lifetime.signal.aborted) return;
    if (id !== undefined) {
      const room = this.client?.getRoom(id);
      if (!room || !eligibleRoom(room)) return;
    }
    this.roomId = id;
    this.publish();
  }

  async send(roomId: string, input: string) {
    const client = this.client, session = this.session;
    const text = input.trim();
    if (this.current !== 'live' || !this.visibleAuthority || document.hidden || !client || !session || !text || text.length > 10_000 || this.roomId !== roomId) return false;
    const canSend = () => {
      const room = client.getRoom(roomId);
      return this.visibleAuthority && !document.hidden && !this.lifetime.signal.aborted && this.client === client &&
        this.roomId === roomId && room && eligibleRoom(room);
    };
    try { await this.checkSession(session); } catch (error) { this.authorizationError(error); return false; }
    if (!canSend() || !await client.getCrypto()?.isEncryptionEnabledInRoom(roomId) || !canSend()) return false;
    await client.sendTextMessage(roomId, text);
    return !this.lifetime.signal.aborted && this.visibleAuthority && this.roomId === roomId;
  }

  disconnect() {
    if (this.lifetime.signal.aborted || this.closing) return;
    this.closing = true;
    try { sessionStorage.removeItem(sessionKey); } catch { /* The local store is unavailable. */ }
    const session = this.session;
    this.visibleAuthority = false;
    this.show('checking');
    return this.queue(async () => {
      let confirmed = false;
      try {
        if (session) {
          const response = await matrixFetch(session.home, this.lifetime.signal)(`${session.home}/_matrix/client/v3/logout`, {
            method: 'POST', headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
            body: '{}', signal: AbortSignal.timeout(6000),
          });
          confirmed = response.ok || response.status === 401;
        }
      } catch { /* Local access is removed even when the homeserver cannot confirm. */ }
      this.stop(true, confirmed ? '已断开此浏览器设备。' : '已清除本地会话。请在 Matrix 客户端核对旧设备。');
    });
  }

  async verify(action: 'request' | 'accept' | 'start' | 'match' | 'mismatch' | 'cancel') {
    const client = this.client, session = this.session;
    if (!this.visibleAuthority || document.hidden || !client || !session || this.current !== 'live' || this.verificationBusy) return;
    this.verificationBusy = true;
    try {
      if (action === 'request' && !this.request) {
        const request = await client.getCrypto()?.requestOwnUserVerification();
        if (request && !this.lifetime.signal.aborted && this.visibleAuthority) this.useRequest(request);
      } else if (action === 'accept' && this.request?.phase === VerificationPhase.Requested && !this.request.initiatedByMe) {
        await this.request.accept();
      } else if (action === 'start' && this.request?.phase === VerificationPhase.Ready && this.request.otherDeviceId) {
        this.useVerifier(await this.request.startVerification(sasMethod));
      } else if (action === 'match' && this.sas) {
        const sas = this.sas;
        try { await this.checkSession(session); } catch (error) { this.authorizationError(error); return; }
        if (this.sas === sas && this.visibleAuthority && !document.hidden && !this.lifetime.signal.aborted) await sas.confirm();
      }
      else if (action === 'mismatch' && this.sas) this.sas.mismatch();
      else if (action === 'cancel' && this.request) await this.request.cancel();
    } catch { if (!this.lifetime.signal.aborted && this.visibleAuthority) this.publish('设备核验未完成。'); }
    finally { this.verificationBusy = false; }
  }

  private async checkSession(session: Session) {
    const [binding] = await Promise.all([authorizeFriends(this.policy, this.lifetime.signal), verifyMatrixIdentity(session, this.lifetime.signal)]);
    if (!matchesBinding(session, binding)) throw new AuthorityFailure('Friends 登录已变化，请重新连接 Matrix。', true);
  }

  private queue(action: () => Promise<void>) {
    this.commands = this.commands.then(async () => {
      if (!this.lifetime.signal.aborted) await action();
    }).catch(error => this.authorizationError(error));
    return this.commands;
  }

  private async startMatrix(session: Session) {
    this.show('connecting');
    this.namespace = await storageNamespace(session);
    this.lifetime.signal.throwIfAborted();
    const client = createClient({ baseUrl: session.home, userId: session.mxid, deviceId: session.device,
      accessToken: session.token, fetchFn: matrixFetch(session.home, this.lifetime.signal), logger,
      useAuthorizationHeader: true, disableVoip: true, verificationMethods: [sasMethod] });
    this.client = client;
    try {
      await client.initRustCrypto({ useIndexedDB: true, cryptoDatabasePrefix: this.namespace, storageKey: new Uint8Array(session.key) });
      this.lifetime.signal.throwIfAborted();
      client.on(ClientEvent.Sync, phase => {
        this.synchronized = phase === 'PREPARED' || phase === 'SYNCING';
        if (phase === 'ERROR' && this.visibleAuthority) this.offline();
        if (this.visibleAuthority) this.schedulePublish();
        else if (this.synchronized && this.current === 'paused') this.recheck();
      });
      client.on(HttpApiEvent.SessionLoggedOut, () => this.stop(true, 'Matrix 设备已失效，请重新连接。'));
      client.on(ClientEvent.Room, this.schedulePublish);
      client.on(RoomEvent.MyMembership, this.schedulePublish);
      client.on(RoomEvent.Timeline, this.schedulePublish);
      client.on(RoomStateEvent.Events, this.schedulePublish);
      client.on(MatrixEventEvent.Decrypted, this.schedulePublish);
      client.on(RoomEvent.Redaction, this.schedulePublish);
      client.on(CryptoEvent.VerificationRequestReceived, request => {
        if (this.visibleAuthority && request.otherUserId === session.mxid && request.otherDeviceId && request.otherDeviceId !== session.device) {
          this.useRequest(request);
        }
      });
      client.on(CryptoEvent.DevicesUpdated, () => { void this.refreshTrust(); });
      client.on(CryptoEvent.UserTrustStatusChanged, () => { void this.refreshTrust(); });
      await client.startClient({ initialSyncLimit: 40, disablePresence: true });
      this.lifetime.signal.throwIfAborted();
    } catch (error) {
      client.stopClient();
      if (this.discard) await client.clearStores({ cryptoDatabasePrefix: this.namespace }).catch(() => {});
      this.client = undefined;
      throw error;
    }
  }

  private async refreshTrust() {
    const client = this.client, session = this.session;
    if (!client || !session || !this.visibleAuthority || this.lifetime.signal.aborted) return;
    try {
      const status = await client.getCrypto()?.getDeviceVerificationStatus(session.mxid, session.device);
      if (client !== this.client || !this.visibleAuthority || this.lifetime.signal.aborted) return;
      this.trust = !status ? 'unknown' : status.crossSigningVerified ? 'verified' : 'unverified';
      this.schedulePublish();
    } catch {
      if (client === this.client && this.visibleAuthority && !this.lifetime.signal.aborted) { this.trust = 'unknown'; this.schedulePublish(); }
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
    if (this.verifier === verifier || !this.visibleAuthority || this.lifetime.signal.aborted) return;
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

  private offline = () => {
    if (this.lifetime.signal.aborted) return;
    this.visibleAuthority = false;
    this.show('paused', '连接中断。核对会话后会恢复。');
  };

  private online = () => { this.offline(); this.recheck(); };

  private visibilityChanged = () => {
    if (document.hidden) this.offline();
    else { this.visibleAuthority = false; this.recheck(); }
  };

  private authorizationError(error: unknown) {
    if (this.lifetime.signal.aborted) return;
    if (error instanceof AuthorityFailure && error.definitive) { this.stop(true, error.message); return; }
    this.visibleAuthority = false;
    this.show('paused', error instanceof AuthorityFailure ? error.message : '暂时无法核对连接。请重试。');
  }

  private show(state: ViewState, note?: string) {
    this.current = state;
    this.render({ state, note });
  }

  private schedulePublish = () => {
    if (this.frame !== undefined || !this.visibleAuthority || this.lifetime.signal.aborted) return;
    this.frame = window.requestAnimationFrame(() => { this.frame = undefined; this.publish(); });
  };

  private publish(note?: string) {
    if (!this.visibleAuthority || this.lifetime.signal.aborted || !this.client || !this.session) return;
    if (!this.synchronized) { this.show('connecting', note); return; }
    const rooms = this.client.getRooms().filter(eligibleRoom);
    const room = rooms.find(item => item.roomId === this.roomId);
    if (!room) this.roomId = undefined;
    const messages = room?.getLiveTimeline().getEvents().slice(-150).flatMap(event => {
      const row = messageRow(event);
      return row ? [row] : [];
    });
    const request = this.request;
    const verification: VerificationView | undefined = request && {
      device: request.otherDeviceId,
      phase: this.sas ? 'comparing' : request.phase === VerificationPhase.Ready ? 'ready' :
        !request.initiatedByMe && request.phase === VerificationPhase.Requested ? 'incoming' : 'waiting',
      emoji: this.sas?.sas.emoji, decimal: this.sas?.sas.decimal,
    };
    this.current = 'live';
    this.render({ state: 'live', note, rooms: rooms.map(roomRow), roomId: room?.roomId, messages,
      device: { mxid: this.session.mxid, home: this.session.home, id: this.session.device, trust: this.trust }, verification });
  }
}
