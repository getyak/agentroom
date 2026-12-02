import { execFileSync, spawn } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const desktopRequire = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const silent = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error', 'log'].map(level => [level, () => {}]));
const logger = { ...silent, getChild: () => logger };

async function until(read, reason, timeout = 18_000) {
  const end = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await delay(150);
  } while (Date.now() < end);
  throw new Error(reason);
}

async function startHomeserver(root, python, allocatePort, federated, processes) {
  const clientPort = await allocatePort();
  let federationPort;
  if (federated) {
    do { federationPort = await allocatePort(); } while (federationPort === clientPort);
  }
  const serverName = federated ? '127.0.0.1:' + federationPort : 'matrix.iphone-fixture.test';
  const homeserver = 'http://127.0.0.1:' + clientPort;
  const config = join(root, 'homeserver.yaml');
  await mkdir(root, { mode: 0o700 });
  const cert = join(root, 'tls.crt'), key = join(root, 'tls.key');
  const listeners = [{ type: 'http', port: clientPort, bind_addresses: ['127.0.0.1'], tls: false,
    resources: [{ names: ['client'] }] }];
  if (federated) {
    execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    listeners.push({ type: 'http', port: federationPort, bind_addresses: ['127.0.0.1'], tls: true,
      resources: [{ names: ['federation'] }] });
  }
  await writeFile(config, JSON.stringify({
    server_name: serverName, public_baseurl: homeserver + '/', report_stats: false,
    pid_file: join(root, 'synapse.pid'), signing_key_path: join(root, 'signing.key'),
    media_store_path: join(root, 'media'), suppress_key_server_warning: true, trusted_key_servers: [],
    enable_registration: true, enable_registration_without_verification: true,
    database: { name: 'sqlite3', args: { database: join(root, 'homeserver.sqlite') } },
    // These self-signed federation listeners and databases belong to the loopback fixture.
    ...(federated && { tls_certificate_path: cert, tls_private_key_path: key,
      federation_verify_certificates: false, ip_range_blacklist: [] }),
    listeners,
  }), { mode: 0o600 });
  execFileSync(python, ['-m', 'synapse.app.homeserver', '--config-path', config, '--generate-keys'], {
    cwd: root, stdio: 'ignore',
  });
  const log = openSync(join(root, 'synapse.log'), 'wx', 0o600);
  const child = spawn(python, ['-m', 'synapse.app.homeserver', '--config-path', config], {
    cwd: root, stdio: ['ignore', log, log],
  });
  closeSync(log);
  processes.push(child);
  await until(async () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Isolated Matrix server exited.');
    const response = await fetch(homeserver + '/_matrix/client/versions', { signal: AbortSignal.timeout(1000) }).catch(() => null);
    return response?.ok;
  }, 'Isolated Matrix server did not become ready.');
  return { homeserver, serverName };
}

export async function openMatrixFixture(directory, python, allocatePort, { prepareBackup = false, federated = false } = {}) {
  const { ClientEvent, EventType, MsgType, createClient } = await import(pathToFileURL(desktopRequire.resolve('matrix-js-sdk')));
  const processes = [];
  const synced = [];
  async function close() {
    for (const client of synced) client.stopClient();
    await Promise.all(processes.map(async child => {
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
      }
    }));
  }
  try {
    const phoneHome = await startHomeserver(join(directory, 'matrix'), python, allocatePort, federated, processes);
    const peerHome = federated
      ? await startHomeserver(join(directory, 'matrix-peer'), python, allocatePort, true, processes)
      : phoneHome;
    const { homeserver } = phoneHome;
    async function register(baseUrl, username, cryptoCallbacks) {
      const auth = createClient({ baseUrl, logger });
      const password = randomBytes(24).toString('base64url');
      const input = { username, password, initial_device_display_name: 'Isolated Matrix fixture' };
      let account;
      try { account = await auth.registerRequest(input); }
      catch (error) {
        if (!error.data?.session) throw new Error('Isolated Matrix account registration failed.');
        account = await auth.registerRequest({ ...input, auth: { type: 'm.login.dummy', session: error.data.session } });
      }
      const client = createClient({ baseUrl, logger, userId: account.user_id,
        deviceId: account.device_id, accessToken: account.access_token, cryptoCallbacks });
      return { userId: account.user_id, password, client };
    }
    let secretStorageKey;
    const phone = await register(homeserver, 'iphone', {
      cacheSecretStorageKey: (id, _info, key) => { secretStorageKey = [id, key]; },
      getSecretStorageKey: async ({ keys }) => secretStorageKey && keys[secretStorageKey[0]] ? secretStorageKey : null,
    });
    const desktop = await register(peerHome.homeserver, 'desktop');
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

    const { room_id: roomId } = await peer.createRoom({
      name: 'Encrypted acceptance room', room_version: '11', preset: 'private_chat',
      invite: [phone.userId], initial_state: [
        { type: EventType.RoomEncryption, state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
        { type: EventType.RoomHistoryVisibility, state_key: '', content: { history_visibility: 'joined' } },
      ],
    });
    await phone.client.joinRoom(roomId, { viaServers: [peerHome.serverName] });
    await until(() => peer.getRoom(roomId)?.getMember(phone.userId)?.membership === 'join',
      'Isolated peer did not see the joined phone account.');

    let recoveryKey;
    if (prepareBackup) {
      // Only this newly registered loopback account can create a fixture backup.
      await start(phone.client);
      const crypto = phone.client.getCrypto();
      await crypto.bootstrapCrossSigning({ authUploadDeviceSigningKeys: publish => publish(null) });
      const key = await crypto.createRecoveryKeyFromPassphrase();
      await crypto.bootstrapSecretStorage({ createSecretStorageKey: async () => key, setupNewKeyBackup: true });
      const version = await until(() => crypto.getActiveSessionBackupVersion(), 'Isolated backup did not activate.');
      const sent = await peer.sendTextMessage(roomId, 'Encrypted message from before iPhone login.');
      await until(async () => {
        const received = phone.client.getRoom(roomId)?.findEventById(sent.event_id);
        if (!received) return false;
        await phone.client.decryptEventIfNeeded(received);
        return received.getContent().body === 'Encrypted message from before iPhone login.';
      }, 'The older device did not decrypt the backup fixture.');
      await until(async () => {
        const endpoint = homeserver + '/_matrix/client/v3/room_keys/keys?version=' + encodeURIComponent(version);
        const response = await fetch(endpoint, {
          headers: { Authorization: 'Bearer ' + phone.client.getAccessToken() }, signal: AbortSignal.timeout(4000),
        });
        if (!response.ok) return false;
        const data = await response.json();
        return Object.keys(data.rooms?.[roomId]?.sessions || {}).length > 0;
      }, 'The historical room key did not reach the isolated backup.', 45_000);
      recoveryKey = key.encodedPrivateKey;
      if (!recoveryKey) throw new Error('The isolated backup did not generate a recovery key.');
    }

    async function assertEncryptedOnBothHomeservers(eventId) {
      for (const account of [peer, phone.client]) {
        await until(async () => {
          const event = await account.fetchRoomEvent(roomId, eventId).catch(() => null);
          if (event && event.type !== EventType.RoomMessageEncrypted) throw new Error('Matrix peer event was not encrypted on the wire.');
          return Boolean(event);
        }, 'Encrypted event did not reach both Matrix accounts.');
      }
    }

    let imageId;
    return {
      contract: { homeserver, userId: phone.userId, password: phone.password, roomId, recoveryKey,
        ...(federated && { federatedPeerUserId: desktop.userId }) },
      async send() {
        await until(async () => {
          const { device_keys: keys } = await peer.downloadKeysForUsers([phone.userId]);
          return Object.keys(keys?.[phone.userId] || {}).some(id => id.startsWith('AGENTROOMIOS'));
        }, 'The phone did not upload its Matrix encryption keys.');
        await peer.getCrypto().forceDiscardSession(roomId);
        const { event_id: eventId } = await peer.sendTextMessage(roomId, 'Encrypted message from desktop.');
        await assertEncryptedOnBothHomeservers(eventId);
        return true;
      },
      async sendImages() {
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRuoAAAAASUVORK5CYII=', 'base64');
        const key = randomBytes(32);
        const iv = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
        const cipher = createCipheriv('aes-256-ctr', key, iv);
        const bytes = Buffer.concat([cipher.update(png), cipher.final()]);
        const { content_uri: url } = await peer.uploadContent(bytes, { type: 'application/octet-stream', includeFilename: false });
        const { event_id: clearAttachmentId } = await peer.sendMessage(roomId, {
          msgtype: MsgType.Image, url, body: 'Image without encrypted file metadata',
        });
        const { event_id: encryptedImageId } = await peer.sendMessage(roomId, {
          msgtype: MsgType.Image, body: 'A caption from the Matrix peer.', filename: 'federated-image.png',
          info: { mimetype: 'image/png', size: png.length, w: 1, h: 1 },
          file: { url, v: 'v2', iv: iv.toString('base64').replace(/=+$/, ''),
            key: { kty: 'oct', alg: 'A256CTR', ext: true, key_ops: ['encrypt', 'decrypt'], k: key.toString('base64url') },
            hashes: { sha256: createHash('sha256').update(bytes).digest('base64').replace(/=+$/, '') } },
        });
        await assertEncryptedOnBothHomeservers(clearAttachmentId);
        await assertEncryptedOnBothHomeservers(encryptedImageId);
        imageId = encryptedImageId;
        return { encryptedImageId, clearAttachmentId };
      },
      async redactImage() {
        if (!imageId) return false;
        const redaction = await peer.redactEvent(roomId, imageId);
        return Boolean(redaction.event_id);
      },
      async verify() {
        const eventId = await until(async () => {
          const events = peer.getRoom(roomId)?.getLiveTimeline().getEvents() || [];
          for (const event of events) {
            if (event.getSender() !== phone.userId || event.getWireType() !== EventType.RoomMessageEncrypted) continue;
            await peer.decryptEventIfNeeded(event);
            if (event.getContent().body === 'Encrypted message from iPhone.') return event.getId();
          }
          return false;
        }, 'The peer did not decrypt the phone message.');
        await assertEncryptedOnBothHomeservers(eventId);
        return true;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
