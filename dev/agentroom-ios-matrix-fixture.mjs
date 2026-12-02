import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const desktopRequire = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const silent = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error', 'log'].map(level => [level, () => {}]));
const logger = { ...silent, getChild: () => logger };
const contactReceipt = 'com.agentstudio.contact.accept.v1';
const contactPointer = 'com.agentstudio.contact.receipt.v1';
const megolm = 'm.megolm.v1.aes-sha2';

async function until(read, reason, timeout = 18_000) {
  const end = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await delay(150);
  } while (Date.now() < end);
  throw new Error(reason);
}

export async function openMatrixFixture(directory, python, clientPort, { prepareBackup = false, prepareContact = false } = {}) {
  const { ClientEvent, EventType, createClient } = await import(pathToFileURL(desktopRequire.resolve('matrix-js-sdk')));
  const root = join(directory, 'matrix');
  const serverName = 'matrix.iphone-fixture.test';
  const homeserver = 'http://127.0.0.1:' + clientPort;
  const config = join(root, 'homeserver.yaml');
  await mkdir(root, { mode: 0o700 });
  await writeFile(config, JSON.stringify({
    server_name: serverName, public_baseurl: homeserver + '/', report_stats: false,
    pid_file: join(root, 'synapse.pid'), signing_key_path: join(root, 'signing.key'),
    media_store_path: join(root, 'media'), suppress_key_server_warning: true, trusted_key_servers: [],
    enable_registration: true, enable_registration_without_verification: true,
    database: { name: 'sqlite3', args: { database: join(root, 'homeserver.sqlite') } },
    listeners: [{ type: 'http', port: clientPort, bind_addresses: ['127.0.0.1'], tls: false,
      resources: [{ names: ['client'] }] }],
  }), { mode: 0o600 });
  execFileSync(python, ['-m', 'synapse.app.homeserver', '--config-path', config, '--generate-keys'], {
    cwd: root, stdio: 'ignore',
  });
  const log = openSync(join(root, 'synapse.log'), 'wx', 0o600);
  const process = spawn(python, ['-m', 'synapse.app.homeserver', '--config-path', config], {
    cwd: root, stdio: ['ignore', log, log],
  });
  closeSync(log);
  const synced = [];
  async function close() {
    for (const client of synced) client.stopClient();
    if (process.exitCode === null && process.signalCode === null) {
      await new Promise(resolve => { process.once('exit', resolve); process.kill('SIGTERM'); });
    }
  }
  try {
    await until(async () => {
      if (process.exitCode !== null) throw new Error('Isolated Matrix server exited.');
      const response = await fetch(homeserver + '/_matrix/client/versions', { signal: AbortSignal.timeout(1000) }).catch(() => null);
      return response?.ok;
    }, 'Isolated Matrix server did not become ready.');
    const auth = createClient({ baseUrl: homeserver, logger });
    async function register(username, cryptoCallbacks) {
      const password = randomBytes(24).toString('base64url');
      const input = { username, password, initial_device_display_name: 'Isolated desktop fixture' };
      let account;
      try { account = await auth.registerRequest(input); }
      catch (error) {
        if (!error.data?.session) throw new Error('Isolated Matrix account registration failed.');
        account = await auth.registerRequest({ ...input, auth: { type: 'm.login.dummy', session: error.data.session } });
      }
      const client = createClient({ baseUrl: homeserver, logger, userId: account.user_id,
        deviceId: account.device_id, accessToken: account.access_token, cryptoCallbacks });
      return { userId: account.user_id, password, client };
    }
    let secretStorageKey;
    const phone = await register('iphone', {
      cacheSecretStorageKey: (id, _info, key) => { secretStorageKey = [id, key]; },
      getSecretStorageKey: async ({ keys }) => secretStorageKey && keys[secretStorageKey[0]] ? secretStorageKey : null,
    });
    const desktop = await register('desktop');
    const peer = desktop.client;
    async function start(client) {
      await client.initRustCrypto({ useIndexedDB: false });
      synced.push(client);
      const sync = new Promise(resolve => client.on(ClientEvent.Sync, state => {
        if (state === 'PREPARED' || state === 'SYNCING') resolve();
      }));
      await client.startClient({ initialSyncLimit: 20, disablePresence: true });
      await Promise.race([sync, delay(15_000).then(() => { throw new Error('Isolated Matrix peer did not sync.'); })]);
    }
    await start(peer);

    const initialState = [
      { type: EventType.RoomEncryption, state_key: '', content: { algorithm: megolm } },
      { type: EventType.RoomHistoryVisibility, state_key: '', content: { history_visibility: 'joined' } },
    ];
    const { room_id: roomId } = await peer.createRoom({
      name: 'Encrypted acceptance room', room_version: '11', preset: 'private_chat',
      invite: [phone.userId], initial_state: initialState,
    });
    await phone.client.joinRoom(roomId);
    await until(() => peer.getRoom(roomId)?.getMember(phone.userId)?.membership === 'join',
      'Isolated peer did not see the joined phone account.');

    async function readEncryptedEvent(client, targetRoom, eventId, expectedSender) {
      const wire = await client.fetchRoomEvent(targetRoom, eventId);
      if (wire.type !== EventType.RoomMessageEncrypted || wire.sender !== expectedSender ||
          wire.content?.algorithm !== megolm || typeof wire.content.session_id !== 'string' ||
          !wire.content.session_id || typeof wire.content.ciphertext !== 'string' || !wire.content.ciphertext ||
          wire.unsigned?.redacted_because) {
        throw new Error('Matrix fixture expected an unredacted Megolm event.');
      }
      return wire.content.session_id;
    }

    async function readDecrypted(client, targetRoom, id, predicate) {
      const received = client.getRoom(targetRoom)?.findEventById(id);
      if (!received || received.getWireType() !== EventType.RoomMessageEncrypted) return false;
      await client.decryptEventIfNeeded(received);
      return !received.isDecryptionFailure() && predicate(received);
    }

    async function prepareContactRoom(backupSessions) {
      const { room_id: contact } = await peer.createRoom({
        name: 'Encrypted contact acceptance room', room_version: '11', preset: 'private_chat',
        is_direct: true, invite: [phone.userId], initial_state: [
          ...initialState, { type: EventType.RoomGuestAccess, state_key: '', content: { guest_access: 'forbidden' } },
        ],
        creation_content: {
          type: 'com.agentstudio.contact.v1',
          'com.agentstudio.contact.recipient': phone.userId,
        },
      });
      const invitation = await until(() => {
        const member = peer.getRoom(contact)?.currentState.getStateEvents(EventType.RoomMember, phone.userId);
        return member?.getSender() === desktop.userId && member.getContent().membership === 'invite' && member.getId();
      }, 'The desktop peer did not receive the real invitation event ID.');
      await until(() => phone.client.getRoom(contact)?.getMyMembership() === 'invite',
        'The older device did not receive the encrypted contact invitation.');
      await phone.client.joinRoom(contact);
      const membership = await until(() => {
        const room = phone.client.getRoom(contact);
        const initiator = room?.currentState.getStateEvents(EventType.RoomMember, desktop.userId);
        const recipient = room?.currentState.getStateEvents(EventType.RoomMember, phone.userId);
        if (room?.getJoinedMembers().length !== 2 || initiator?.getSender() !== desktop.userId ||
            recipient?.getSender() !== phone.userId || initiator.getContent().membership !== 'join' ||
            recipient.getContent().membership !== 'join' || recipient.getUnsigned().replaces_state !== invitation ||
            !initiator.getId() || !recipient.getId()) return false;
        return { initiatorJoin: initiator.getId(), recipientJoin: recipient.getId(), invitation };
      }, 'The older device could not verify the two original contact joins.');

      const acceptance = { roomId: contact, initiator: desktop.userId, recipient: phone.userId, membership };
      const { event_id: receiptId } = await phone.client.sendEvent(
        contact, contactReceipt, acceptance, 'agentroom-contact-' + membership.recipientJoin.slice(1),
      );
      const receiptSession = await readEncryptedEvent(phone.client, contact, receiptId, phone.userId);
      await until(() => readDecrypted(peer, contact, receiptId, event => {
        const body = event.getContent();
        return event.getType() === contactReceipt && event.getSender() === phone.userId &&
          body.roomId === contact && body.initiator === desktop.userId && body.recipient === phone.userId &&
          body.membership?.initiatorJoin === membership.initiatorJoin &&
          body.membership?.recipientJoin === membership.recipientJoin && body.membership?.invitation === invitation;
      }), 'The desktop peer did not decrypt the exact contact confirmation.');
      await until(() => readDecrypted(phone.client, contact, receiptId, event => event.getType() === contactReceipt),
        'The older device did not retain its own encrypted confirmation.');

      await phone.client.setRoomAccountData(contact, contactPointer, { eventId: receiptId });
      const pointerPath = ['user', phone.userId, 'rooms', contact, 'account_data', contactPointer]
        .map(encodeURIComponent).join('/');
      const pointer = await fetch(homeserver + '/_matrix/client/v3/' + pointerPath, {
        headers: { Authorization: 'Bearer ' + phone.client.getAccessToken() }, signal: AbortSignal.timeout(4000),
      });
      if (!pointer.ok || (await pointer.json()).eventId !== receiptId) {
        throw new Error('The encrypted contact receipt pointer was not persisted.');
      }

      const history = 'Encrypted contact message from before iPhone login.';
      const { event_id: historyId } = await peer.sendTextMessage(contact, history);
      const historySession = await readEncryptedEvent(peer, contact, historyId, desktop.userId);
      await until(() => readDecrypted(phone.client, contact, historyId, event => event.getContent().body === history),
        'The older device did not decrypt the historical contact message.');
      backupSessions.push([contact, receiptSession], [contact, historySession]);
      return contact;
    }

    let recoveryKey, contactRoomId;
    if (prepareBackup || prepareContact) {
      // Only this newly registered loopback account can create a fixture backup.
      await start(phone.client);
      const crypto = phone.client.getCrypto();
      await crypto.bootstrapCrossSigning({ authUploadDeviceSigningKeys: publish => publish(null) });
      const key = await crypto.createRecoveryKeyFromPassphrase();
      await crypto.bootstrapSecretStorage({ createSecretStorageKey: async () => key, setupNewKeyBackup: true });
      const version = await until(() => crypto.getActiveSessionBackupVersion(), 'Isolated backup did not activate.');
      const historical = 'Encrypted message from before iPhone login.';
      const { event_id: eventId } = await peer.sendTextMessage(roomId, historical);
      const sessionId = await readEncryptedEvent(peer, roomId, eventId, desktop.userId);
      await until(() => readDecrypted(phone.client, roomId, eventId, event => event.getContent().body === historical),
        'The older device did not decrypt the backup fixture.');
      const backupSessions = [[roomId, sessionId]];
      if (prepareContact) contactRoomId = await prepareContactRoom(backupSessions);
      await until(async () => {
        const endpoint = homeserver + '/_matrix/client/v3/room_keys/keys?version=' + encodeURIComponent(version);
        const response = await fetch(endpoint, {
          headers: { Authorization: 'Bearer ' + phone.client.getAccessToken() }, signal: AbortSignal.timeout(4000),
        });
        if (!response.ok) return false;
        const data = await response.json();
        return backupSessions.every(([targetRoom, targetSession]) =>
          typeof data.rooms?.[targetRoom]?.sessions?.[targetSession]?.session_data?.ciphertext === 'string');
      }, 'The exact historical room and contact Megolm sessions did not reach the isolated backup.', 55_000);
      recoveryKey = key.encodedPrivateKey;
      if (!recoveryKey) throw new Error('The isolated backup did not generate a recovery key.');
    }

    return {
      contract: { homeserver, userId: phone.userId, password: phone.password, roomId, recoveryKey, contactRoomId },
      async send({ contact = false } = {}) {
        const targetRoom = contact ? contactRoomId : roomId;
        if (!targetRoom) return false;
        await until(async () => {
          const { device_keys: keys } = await peer.downloadKeysForUsers([phone.userId]);
          return Object.keys(keys?.[phone.userId] || {}).some(id => id.startsWith('AGENTROOMIOS'));
        }, 'The phone did not upload its Matrix encryption keys.');
        await peer.getCrypto().forceDiscardSession(targetRoom);
        const text = contact ? 'Encrypted contact message from desktop.' : 'Encrypted message from desktop.';
        const { event_id: eventId } = await peer.sendTextMessage(targetRoom, text);
        await readEncryptedEvent(peer, targetRoom, eventId, desktop.userId);
        return true;
      },
      async verify() {
        return Boolean(await until(async () => {
          const events = peer.getRoom(roomId)?.getLiveTimeline().getEvents() || [];
          for (const event of events) {
            if (event.getSender() !== phone.userId || event.getWireType() !== EventType.RoomMessageEncrypted ||
                !event.getId()) continue;
            await peer.decryptEventIfNeeded(event);
            if (event.getType() === EventType.RoomMessage && event.getContent().body === 'Encrypted message from iPhone.') {
              await readEncryptedEvent(peer, roomId, event.getId(), phone.userId);
              return true;
            }
          }
          return false;
        }, 'The peer did not decrypt the phone message.'));
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
