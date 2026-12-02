import { execFileSync, spawn } from 'node:child_process';
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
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

async function planHomeserver(root, allocatePort, federated, usedPorts) {
  async function reserve() {
    for (let attempt = 0; attempt < 16; attempt++) {
      const port = await allocatePort();
      if (!usedPorts.has(port)) {
        usedPorts.add(port);
        return port;
      }
    }
    throw new Error('Could not allocate distinct loopback Matrix fixture ports.');
  }
  const clientPort = await reserve();
  const federationPort = federated ? await reserve() : null;
  const serverName = federated ? '127.0.0.1:' + federationPort : 'matrix.iphone-fixture.test';
  const homeserver = 'http://127.0.0.1:' + clientPort;
  await mkdir(root, { mode: 0o700 });
  const cert = join(root, 'tls.crt'), key = join(root, 'tls.key');
  if (federated) {
    const certConfig = join(root, 'tls.cnf');
    await writeFile(certConfig, `[req]
prompt = no
distinguished_name = fixture
x509_extensions = loopback
[fixture]
CN = 127.0.0.1
[loopback]
subjectAltName = IP:127.0.0.1
basicConstraints = critical,CA:TRUE
keyUsage = critical,digitalSignature,keyEncipherment,keyCertSign
`, { mode: 0o600 });
    execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-days', '1', '-config', certConfig, '-keyout', key, '-out', cert], { stdio: 'ignore' });
  }
  return { root, clientPort, federationPort, serverName, homeserver, cert, key };
}

async function startHomeserver(plan, peer, python, processes, ipBlocklist, historyBurst) {
  const { root, clientPort, federationPort, serverName, homeserver, cert, key } = plan;
  const config = join(root, 'homeserver.yaml');
  const listeners = [{ type: 'http', port: clientPort, bind_addresses: ['127.0.0.1'], tls: false,
    resources: [{ names: ['client'] }] }];
  if (peer) {
    listeners.push({ type: 'http', port: federationPort, bind_addresses: ['127.0.0.1'], tls: true,
      resources: [{ names: ['federation'] }] });
  }
  await writeFile(config, JSON.stringify({
    server_name: serverName, public_baseurl: homeserver + '/', report_stats: false,
    pid_file: join(root, 'synapse.pid'), signing_key_path: join(root, 'signing.key'),
    media_store_path: join(root, 'media'), suppress_key_server_warning: true, trusted_key_servers: [],
    enable_registration: true, enable_registration_without_verification: true,
    ...(historyBurst && {
      rc_message: { per_second: 100, burst_count: 100 },
      caches: { sync_response_cache_duration: '0s' },
    }),
    database: { name: 'sqlite3', args: { database: join(root, 'homeserver.sqlite') } },
    federation_domain_whitelist: peer ? [peer.serverName] : [],
    ip_range_blacklist: ipBlocklist,
    ...(peer && { tls_certificate_path: cert, tls_private_key_path: key,
      federation_custom_ca_list: [peer.cert] }),
    listeners,
  }), { mode: 0o600 });
  execFileSync(python, ['-m', 'synapse.app.homeserver', '--config-path', config, '--generate-keys'], {
    cwd: root, stdio: 'ignore',
  });
  const log = openSync(join(root, 'synapse.log'), 'wx', 0o600);
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (['http_proxy', 'https_proxy', 'all_proxy'].includes(key.toLowerCase())) delete env[key];
  }
  let child;
  try {
    child = spawn(python, ['-m', 'synapse.app.homeserver', '--config-path', config], {
      cwd: root, env, stdio: ['ignore', log, log],
    });
  } finally { closeSync(log); }
  processes.push(child);
  let startError;
  child.once('error', error => { startError = error; });
  await until(async () => {
    if (startError) throw startError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Isolated Matrix server exited.');
    const response = await fetch(homeserver + '/_matrix/client/versions', { signal: AbortSignal.timeout(1000) }).catch(() => null);
    return response?.ok;
  }, 'Isolated Matrix server did not become ready.', 60_000);
}

async function stopHomeserver(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  const deadline = setTimeout(() => child.kill('SIGKILL'), 2500);
  try {
    child.kill('SIGTERM');
    await exited;
  } finally { clearTimeout(deadline); }
}

export async function openMatrixFixture(directory, python, allocatePort, { prepareBackup = false, federated = false, historyBurst = false } = {}) {
  const { ClientEvent, EventType, MsgType, createClient } = await import(pathToFileURL(desktopRequire.resolve('matrix-js-sdk')));
  const processes = [];
  const clients = [];
  let closing;
  function close() {
    closing ??= (async () => {
      try {
        const stopped = await Promise.allSettled(clients.map(async client => {
          try { client.stopClient(); }
          finally { client.http.abort(); }
        }));
        const failure = stopped.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
      } finally {
        await Promise.all(processes.map(stopHomeserver));
      }
    })();
    return closing;
  }
  try {
    const ports = new Set();
    const phoneHome = await planHomeserver(join(directory, 'matrix'), allocatePort, federated, ports);
    const peerHome = federated
      ? await planHomeserver(join(directory, 'matrix-peer'), allocatePort, true, ports)
      : phoneHome;
    // Synapse's literal-IP federation check uses the blocklist before resolving any hostname.
    // Define the permitted loopback address by excluding it from the blocked IPv4 space.
    const blockedIPv4 = federated ? JSON.parse(execFileSync(python, ['-c', [
      'import ipaddress, json',
      'outside = ipaddress.ip_network("0.0.0.0/0").address_exclude(ipaddress.ip_network("127.0.0.1/32"))',
      'print(json.dumps(list(map(str, outside))))',
    ].join('\n')], { encoding: 'utf8' })) : ['0.0.0.0/0'];
    const ipBlocklist = [...blockedIPv4, '::/0'];
    await startHomeserver(phoneHome, federated ? peerHome : null, python, processes, ipBlocklist, historyBurst);
    if (federated) await startHomeserver(peerHome, phoneHome, python, processes, ipBlocklist, historyBurst);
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
      clients.push(client);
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
      const { promise: sync, resolve } = Promise.withResolvers();
      const synced = state => { if (state === 'PREPARED' || state === 'SYNCING') resolve(); };
      const deadline = new AbortController();
      client.on(ClientEvent.Sync, synced);
      try {
        await client.startClient({ initialSyncLimit: 20, disablePresence: true });
        await Promise.race([
          sync,
          delay(15_000, undefined, { signal: deadline.signal }).then(() => { throw new Error('Isolated Matrix peer did not sync.'); }),
        ]);
      } finally {
        deadline.abort();
        client.off(ClientEvent.Sync, synced);
      }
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

    async function assertOnBothHomeservers(eventId, expectedType = EventType.RoomMessageEncrypted, matches = () => true) {
      for (const account of [peer, phone.client]) {
        await until(async () => {
          const event = await account.fetchRoomEvent(roomId, eventId).catch(() => null);
          if (event && (event.type !== expectedType || !matches(event.content))) throw new Error('The Matrix fixture event did not match its wire contract.');
          return Boolean(event);
        }, 'The Matrix fixture event did not reach both accounts.');
      }
    }

    let imageId;
    return {
      contract: { homeserver, userId: phone.userId, password: phone.password, roomId, recoveryKey,
        ...(federated && { federatedPeerUserId: desktop.userId }) },
      async send(expectedDeviceId) {
        await until(async () => {
          const { device_keys: keys } = await peer.downloadKeysForUsers([phone.userId]);
          return Object.keys(keys?.[phone.userId] || {}).some(id => expectedDeviceId ? id === expectedDeviceId : id.startsWith('AGENTROOMIOS'));
        }, 'The fixture device did not upload its Matrix encryption keys.');
        await peer.getCrypto().forceDiscardSession(roomId);
        const { event_id: eventId } = await peer.sendTextMessage(roomId, 'Encrypted message from desktop.');
        await assertOnBothHomeservers(eventId);
        return true;
      },
      async sendReply(original, reply, fallback) {
        const { event_id: originalId } = await peer.sendTextMessage(roomId, original);
        const { event_id: replyId } = await peer.sendMessage(roomId, {
          msgtype: MsgType.Text,
          body: '> <' + peer.getUserId() + '> ' + fallback + '\n\n' + reply,
          'm.relates_to': { 'm.in_reply_to': { event_id: originalId } },
        });
        await assertOnBothHomeservers(originalId);
        await assertOnBothHomeservers(replyId);
        return { originalId };
      },
      async redactReplyOriginal(originalId) {
        return Boolean((await peer.redactEvent(roomId, originalId)).event_id);
      },
      async changePhoneDisplayName(name) {
        await phone.client.setDisplayName(name);
      },
      async sendHistory(prefix) {
        let first, last;
        for (let sequence = 0; sequence < 45; sequence++) {
          const { event_id: eventId } = await peer.sendTextMessage(roomId, prefix + String(sequence).padStart(2, '0'));
          first ??= eventId;
          last = eventId;
        }
        await assertOnBothHomeservers(first);
        await assertOnBothHomeservers(last);
      },
      async sendImages() {
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEElEQVR4nGMQmLABiBhQKABPBQfhkHwF3wAAAABJRU5ErkJggg==', 'base64');
        const key = randomBytes(32);
        const iv = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
        const cipher = createCipheriv('aes-256-ctr', key, iv);
        const bytes = Buffer.concat([cipher.update(png), cipher.final()]);
        const { content_uri: url } = await peer.uploadContent(bytes, { type: 'application/octet-stream', includeFilename: false });
        const { event_id: clearAttachmentId } = await peer.sendMessage(roomId, {
          msgtype: MsgType.Image, url, body: 'Image without encrypted file metadata',
        });
        const image = {
          msgtype: MsgType.Image, body: 'A caption from the Matrix peer.', filename: 'federated-image.png',
          info: { mimetype: 'image/png', size: png.length, w: 2, h: 3 },
          file: { url, v: 'v2', iv: iv.toString('base64').replace(/=+$/, ''),
            key: { kty: 'oct', alg: 'A256CTR', ext: true, key_ops: ['encrypt', 'decrypt'], k: key.toString('base64url') },
            hashes: { sha256: createHash('sha256').update(bytes).digest('base64').replace(/=+$/, '') } },
        };
        // The SDK automatically encrypts sendMessage in this room. Use the fixture's loopback client API for the wire negative.
        const clearWireImage = { ...image, body: 'Plaintext outer image fixture', filename: 'plaintext-outer.png' };
        const raw = await fetch(`${peerHome.homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${randomUUID()}`, {
          method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { Authorization: 'Bearer ' + peer.getAccessToken(), 'Content-Type': 'application/json' },
          body: JSON.stringify(clearWireImage),
        });
        if (!raw.ok) throw new Error('The loopback Matrix peer rejected the plaintext image fixture.');
        const { event_id: plaintextImageId } = await raw.json();
        if (typeof plaintextImageId !== 'string' || !plaintextImageId.startsWith('$')) throw new Error('The plaintext image event has no Matrix event ID.');
        const { event_id: encryptedImageId } = await peer.sendMessage(roomId, image);
        await assertOnBothHomeservers(clearAttachmentId);
        await assertOnBothHomeservers(plaintextImageId, EventType.RoomMessage, content =>
          content?.msgtype === MsgType.Image && content?.filename === clearWireImage.filename &&
          content?.file?.v === image.file.v && content?.file?.url === image.file.url &&
          content?.file?.hashes?.sha256 === image.file.hashes.sha256);
        await assertOnBothHomeservers(encryptedImageId);
        imageId = encryptedImageId;
        return { encryptedImageId, clearAttachmentId, plaintextImageId };
      },
      async redactImage() {
        if (!imageId) return false;
        const redaction = await peer.redactEvent(roomId, imageId);
        return Boolean(redaction.event_id);
      },
      async revokePreviewDevice(expectedDeviceId) {
        const { devices } = await phone.client.getDevices();
        const previews = devices.filter(device => (expectedDeviceId ? device.device_id === expectedDeviceId : /^AGENTROOMIOS[A-F0-9]{32}$/.test(device.device_id))
          && device.device_id !== phone.client.getDeviceId());
        if (previews.length !== 1) throw new Error('Expected one isolated AgentRoom preview device.');
        const { device_id: deviceId } = previews[0];
        try {
          await phone.client.deleteDevice(deviceId);
        } catch (error) {
          if (error.httpStatus !== 401 || typeof error.data?.session !== 'string') throw error;
          await phone.client.deleteDevice(deviceId, {
            type: 'm.login.password', identifier: { type: 'm.id.user', user: phone.userId },
            password: phone.password, session: error.data.session,
          });
        }
        return !(await phone.client.getDevices()).devices.some(device => device.device_id === deviceId);
      },
      async hasPreviewDevice(deviceId) {
        return (await phone.client.getDevices()).devices.some(device => device.device_id === deviceId);
      },
      async verify(expectedText = 'Encrypted message from iPhone.') {
        const eventId = await until(async () => {
          const events = peer.getRoom(roomId)?.getLiveTimeline().getEvents() || [];
          for (const event of events) {
            if (event.getSender() !== phone.userId || event.getWireType() !== EventType.RoomMessageEncrypted) continue;
            await peer.decryptEventIfNeeded(event);
            if (event.getContent().body === expectedText) return event.getId();
          }
          return false;
        }, 'The peer did not decrypt the phone message.');
        await assertOnBothHomeservers(eventId);
        return true;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
