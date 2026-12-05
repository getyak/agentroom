import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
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

async function startHomeserver(plan, peer, python, processes, ipBlocklist, { historyBurst, federationOutage, existingDeviceLogin = false }) {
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
    ...(existingDeviceLogin && { login_via_existing_session: {
      enabled: true, require_ui_auth: true, token_timeout: '30s',
    } }),
    ...(historyBurst && {
      rc_message: { per_second: 100, burst_count: 100 },
      caches: { sync_response_cache_duration: '0s' },
    }),
    database: { name: 'sqlite3', args: { database: join(root, 'homeserver.sqlite') } },
    federation_domain_whitelist: peer ? [peer.serverName] : [],
    ip_range_blacklist: ipBlocklist,
    ...(federationOutage && { federation: {
      client_timeout: '5s', max_short_retries: 1, max_long_retries: 1, max_long_retry_delay: '1s',
      destination_min_retry_interval: '1s', destination_max_retry_interval: '4s',
    } }),
    ...(peer && { tls_certificate_path: cert, tls_private_key_path: key,
      federation_custom_ca_list: [peer.cert] }),
    listeners,
  }), { mode: 0o600 });
  execFileSync(python, ['-m', 'synapse.app.homeserver', '--config-path', config, '--generate-keys'], {
    cwd: root, stdio: 'ignore', timeout: 30_000,
  });
  return launchHomeserver(plan, python, processes, 'synapse.log');
}

async function launchHomeserver({ root, homeserver }, python, processes, logName) {
  const config = join(root, 'homeserver.yaml');
  const log = openSync(join(root, logName), 'wx', 0o600);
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
  return child;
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

function listenerRefuses(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve(true) : reject(error));
    socket.setTimeout(1_000, () => { socket.destroy(); reject(new Error('Outage listener probe timed out.')); });
  });
}

export async function openMatrixFixture(directory, python, allocatePort, {
  prepareBackup = false, prepareVerification = false, federated = false, historyBurst = false,
  federationOutage = false, existingDeviceLogin = false,
} = {}) {
  if (federationOutage && !federated) throw new Error('The outage fixture requires two independent homeservers.');
  const { ClientEvent, EventType, MsgType, createClient } = await import(pathToFileURL(desktopRequire.resolve('matrix-js-sdk')));
  const { VerificationPhase } = await import(pathToFileURL(desktopRequire.resolve('matrix-js-sdk/lib/crypto-api/index.js')));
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
    const initialPhoneProcess = await startHomeserver(phoneHome, federated ? peerHome : null, python, processes,
      ipBlocklist, { historyBurst, federationOutage, existingDeviceLogin });
    if (federated) await startHomeserver(peerHome, phoneHome, python, processes, ipBlocklist, { historyBurst, federationOutage });
    const { homeserver } = phoneHome;
    async function register(baseUrl, username, cryptoCallbacks, verificationMethods, fetchFn) {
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
        deviceId: account.device_id, accessToken: account.access_token, cryptoCallbacks, verificationMethods, fetchFn });
      clients.push(client);
      return { userId: account.user_id, password, client };
    }
    let secretStorageKey;
    const phone = await register(homeserver, 'iphone', {
      cacheSecretStorageKey: (id, _info, key) => { secretStorageKey = [id, key]; },
      getSecretStorageKey: async ({ keys }) => secretStorageKey && keys[secretStorageKey[0]] ? secretStorageKey : null,
    }, prepareVerification ? ['m.sas.v1'] : undefined);
    let outageSend;
    const desktop = await register(peerHome.homeserver, 'desktop', undefined, undefined, federationOutage ? (input, init) => {
      const endpoint = new URL(input);
      if (outageSend && init?.method === 'PUT' && endpoint.pathname.endsWith('/' + outageSend.transactionId)) {
        const expected = ['','_matrix','client','v3','rooms',outageSend.roomId,'send','m.room.encrypted',outageSend.transactionId];
        assert.equal(endpoint.origin, peerHome.homeserver, 'Outage send crossed its sender origin.');
        assert.deepEqual(endpoint.pathname.split('/').map(decodeURIComponent), expected, 'Outage send missed the exact encrypted route.');
        assert(typeof init.body === 'string' && init.body.length <= 64 * 1024, 'Invalid encrypted send size.');
        assert(!outageSend.body, 'SDK emitted more than one send for the outage transaction.');
        outageSend.body = init.body;
        outageSend.endpoint = endpoint;
      }
      return fetch(input, init);
    } : undefined);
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

    let recoveryKey, legacyContactRoomId;
    if (prepareBackup || prepareVerification || federationOutage) await start(phone.client);
    if (prepareBackup || prepareVerification) {
      await phone.client.getCrypto().bootstrapCrossSigning({ authUploadDeviceSigningKeys: publish => publish(null) });
    }
    if (prepareVerification) {
      await until(async () => {
        const crypto = phone.client.getCrypto();
        if (!await crypto.isCrossSigningReady()) return false;
        const device = await crypto.getDeviceVerificationStatus(phone.userId, phone.client.getDeviceId());
        return device?.signedByOwner && device.crossSigningVerified;
      }, 'The original isolated Matrix device did not become cross-signed.');
    }
    if (prepareBackup) {
      // Only this newly registered loopback account can create a fixture backup.
      const crypto = phone.client.getCrypto();
      const key = await crypto.createRecoveryKeyFromPassphrase();
      await crypto.bootstrapSecretStorage({ createSecretStorageKey: async () => key, setupNewKeyBackup: true });
      const version = await until(() => crypto.getActiveSessionBackupVersion(), 'Isolated backup did not activate.');
      const { room_id: contactRoom } = await peer.createRoom({
        name: 'Existing encrypted contact', room_version: '11', preset: 'private_chat',
        creation_content: { type: 'com.agentstudio.contact.v1', 'com.agentstudio.contact.recipient': phone.userId },
        invite: [phone.userId], initial_state: [
          { type: EventType.RoomEncryption, state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
          { type: EventType.RoomHistoryVisibility, state_key: '', content: { history_visibility: 'joined' } },
        ],
      });
      legacyContactRoomId = contactRoom;
      await phone.client.joinRoom(contactRoom, { viaServers: [peerHome.serverName] });
      await until(() => peer.getRoom(contactRoom)?.getMember(phone.userId)?.membership === 'join' &&
        phone.client.getRoom(contactRoom)?.getMember(phone.userId)?.membership === 'join',
        'The existing contact did not sync on the original Matrix device.');
      const acceptance = await phone.client.sendEvent(contactRoom, 'com.agentstudio.contact.accept.v1', { roomId: contactRoom });
      await phone.client.setRoomAccountData(contactRoom, 'com.agentstudio.contact.receipt.v1', { eventId: acceptance.event_id });
      for (const [room, text] of [
        [roomId, 'Encrypted message from before iPhone login.'],
        [contactRoom, 'Recovered text from the existing encrypted contact.'],
      ]) {
        const sent = await peer.sendTextMessage(room, text);
        await until(async () => {
          const received = phone.client.getRoom(room)?.findEventById(sent.event_id);
          if (!received) return false;
          await phone.client.decryptEventIfNeeded(received);
          return received.getContent().body === text;
        }, 'The older device did not decrypt the backup fixture.');
      }
      await until(async () => {
        const endpoint = homeserver + '/_matrix/client/v3/room_keys/keys?version=' + encodeURIComponent(version);
        const response = await fetch(endpoint, {
          headers: { Authorization: 'Bearer ' + phone.client.getAccessToken() }, signal: AbortSignal.timeout(4000),
        });
        if (!response.ok) return false;
        const data = await response.json();
        return [roomId, contactRoom].every(room => Object.keys(data.rooms?.[room]?.sessions || {}).length > 0);
      }, 'The historical room keys did not reach the isolated backup.', 45_000);
      recoveryKey = key.encodedPrivateKey;
      if (!recoveryKey) throw new Error('The isolated backup did not generate a recovery key.');
    }

    function requireBrowserVerification(deviceId) {
      if (!prepareVerification || !/^ARWEB_[a-f0-9]{32}$/.test(deviceId) || deviceId === phone.client.getDeviceId()) {
        throw new Error('An exact isolated browser device is required for Matrix verification.');
      }
      return phone.client.getCrypto();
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

    async function uploadEncryptedFixture(plain) {
      const key = randomBytes(32);
      const iv = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
      const cipher = createCipheriv('aes-256-ctr', key, iv);
      const bytes = Buffer.concat([cipher.update(plain), cipher.final()]);
      const { content_uri: url } = await peer.uploadContent(bytes, { type: 'application/octet-stream', includeFilename: false });
      return { url, v: 'v2', iv: iv.toString('base64').replace(/=+$/, ''),
        key: { kty: 'oct', alg: 'A256CTR', ext: true, key_ops: ['encrypt', 'decrypt'], k: key.toString('base64url') },
        hashes: { sha256: createHash('sha256').update(bytes).digest('base64').replace(/=+$/, '') } };
    }

    async function sendPlainFixture(content) {
      const path = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${randomUUID()}`;
      const response = await fetch(peerHome.homeserver + path, {
        method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { Authorization: 'Bearer ' + peer.getAccessToken(), 'Content-Type': 'application/json' },
        body: JSON.stringify(content),
      });
      if (!response.ok) throw new Error('The isolated Matrix peer rejected a plaintext fixture.');
      const { event_id: eventId } = await response.json();
      if (typeof eventId !== 'string' || !eventId.startsWith('$')) throw new Error('The plaintext fixture has no Matrix event ID.');
      return eventId;
    }

    async function readWebMedia(eventId, messageType, expectedMimeType) {
      const local = await phone.client.fetchRoomEvent(roomId, eventId);
      await assertOnBothHomeservers(eventId, EventType.RoomMessageEncrypted, content =>
        typeof content?.ciphertext === 'string' && content.ciphertext === local.content.ciphertext &&
        !content.file && !content.body && !content.filename && !content.info);
      const content = await until(async () => {
        const event = peer.getRoom(roomId)?.getLiveTimeline().getEvents().find(item => item.getId() === eventId);
        if (!event || event.getSender() !== phone.userId || event.getWireType() !== EventType.RoomMessageEncrypted) return;
        await peer.decryptEventIfNeeded(event);
        const result = event.getContent();
        if (result?.msgtype === messageType) return result;
      }, 'The federated recipient did not decrypt the Web attachment event.');
      const { file, info } = content;
      if (content.url || file?.v !== 'v2' || file?.key?.alg !== 'A256CTR' || info?.mimetype !== expectedMimeType ||
          typeof file?.url !== 'string' || !file.url.startsWith('mxc://') || typeof file?.hashes?.sha256 !== 'string') return undefined;
      const target = file.url.slice('mxc://'.length).split('/');
      if (target.length !== 2) return undefined;
      const path = target.map(encodeURIComponent).join('/');
      const response = await fetch(`${peerHome.homeserver}/_matrix/client/v1/media/download/${path}`, {
        headers: { Authorization: 'Bearer ' + peer.getAccessToken() },
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok || response.headers.get('content-type') !== 'application/octet-stream') return undefined;
      const ciphertext = Buffer.from(await response.arrayBuffer());
      if (ciphertext.length !== info.size || !createHash('sha256').update(ciphertext).digest().equals(Buffer.from(file.hashes.sha256, 'base64'))) return undefined;
      const decoder = createDecipheriv('aes-256-ctr', Buffer.from(file.key.k, 'base64url'), Buffer.from(file.iv, 'base64'));
      const plain = Buffer.concat([decoder.update(ciphertext), decoder.final()]);
      return { content, plain };
    }

    let outageRun = false;
    async function verifyFederationOutage(report) {
      if (!federationOutage || outageRun) throw new Error('This fixture cannot run a federation outage.');
      outageRun = true;
      const { DatabaseSync } = await import('node:sqlite');
      const databasePath = plan => join(plan.root, 'homeserver.sqlite');
      function inspect(plan, query) {
        const db = new DatabaseSync(databasePath(plan), { readOnly: true });
        try { return query(db); } finally { db.close(); }
      }
      const encryptedLedger = plan => inspect(plan, db => db.prepare(
        "SELECT event_id FROM events WHERE room_id = ? AND type = 'm.room.encrypted' AND outlier = 0 ORDER BY event_id",
      ).all(roomId).map(row => row.event_id));
      const retryInterval = () => inspect(peerHome, db => db.prepare(
        'SELECT retry_interval FROM destinations WHERE destination = ?',
      ).get(phoneHome.serverName)?.retry_interval ?? 0);
      const isCiphertext = content => content?.algorithm === 'm.megolm.v1.aes-sha2' &&
        typeof content.ciphertext === 'string' && content.ciphertext.length > 0 && !Object.hasOwn(content, 'body');
      const verifyBody = async (eventId, expected, timeout) => until(async () => {
        const event = phone.client.getRoom(roomId)?.getLiveTimeline().getEvents().find(row => row.getId() === eventId);
        if (!event || event.getSender() !== desktop.userId || event.getWireType() !== EventType.RoomMessageEncrypted) return false;
        await phone.client.decryptEventIfNeeded(event);
        return event.getContent().msgtype === MsgType.Text && event.getContent().body === expected;
      }, 'The original recipient did not decrypt the exact encrypted event.', timeout);
      const send = async (body, transactionId) => (await peer.sendEvent(roomId, EventType.RoomMessage,
        { msgtype: MsgType.Text, body }, transactionId)).event_id;
      const assertOutage = async () => {
        assert(initialPhoneProcess.exitCode !== null || initialPhoneProcess.signalCode !== null, 'Receiver did not exit.');
        assert(await listenerRefuses(phoneHome.clientPort) && await listenerRefuses(phoneHome.federationPort),
          'Receiver still answers at its client or federation listener.');
        const sender = await fetch(peerHome.homeserver + '/_matrix/client/versions', { signal: AbortSignal.timeout(3_000) });
        assert(sender.ok, 'Sender is unavailable during the receiver outage.');
        await sender.body?.cancel();
      };

      const warmText = 'Synthetic encrypted baseline before federation outage.';
      await until(async () => {
        const { device_keys: keys } = await peer.downloadKeysForUsers([phone.userId]);
        return Boolean(keys?.[phone.userId]?.[phone.client.getDeviceId()]);
      }, 'Sender did not see the exact recipient device keys before the outage.');
      const warmEventId = await send(warmText, 'baseline-' + randomUUID());
      await assertOnBothHomeservers(warmEventId, EventType.RoomMessageEncrypted, isCiphertext);
      await verifyBody(warmEventId, warmText);
      assert.deepEqual(encryptedLedger(phoneHome), [warmEventId]);
      assert.equal(retryInterval(), 0, 'The sender destination was backed off before the outage.');
      const originalDatabase = await stat(databasePath(phoneHome));
      report('The same joined room and recipient device decrypt the baseline on both authorities.');

      await stopHomeserver(initialPhoneProcess);
      await assertOutage();
      report('Only the receiver Synapse stopped; both receiver listeners refused new connections.');

      const plaintext = 'Synthetic encrypted message committed during federation outage.';
      outageSend = { roomId, transactionId: 'outage-' + randomUUID() };
      const { transactionId } = outageSend;
      const eventId = await send(plaintext, transactionId);
      assert(typeof eventId === 'string' && eventId.startsWith('$') && eventId !== warmEventId, 'Invalid new event receipt.');
      assert(outageSend.endpoint && outageSend.body && isCiphertext(JSON.parse(outageSend.body)), 'The SDK did not emit the exact ciphertext.');
      const local = await peer.fetchRoomEvent(roomId, eventId);
      assert(local.type === EventType.RoomMessageEncrypted && isCiphertext(local.content), 'Sender does not serve the encrypted event.');
      assert.deepEqual(local.content, JSON.parse(outageSend.body), 'Persisted sender ciphertext changed.');
      const expectedLedger = [warmEventId, eventId].sort();
      assert.deepEqual(encryptedLedger(peerHome), expectedLedger, 'Sender SQLite did not commit exactly the two events.');
      await assertOutage();
      report('The sender returned a stable event ID and its SQLite ledger committed the ciphertext while the peer was stopped.');

      async function replayExact() {
        const response = await fetch(outageSend.endpoint, {
          method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(8_000),
          headers: { Authorization: 'Bearer ' + peer.getAccessToken(), 'Content-Type': 'application/json' }, body: outageSend.body,
        });
        assert.equal(response.status, 200, 'The same-device transaction replay failed.');
        assert.equal((await response.json()).event_id, eventId, 'The transaction was assigned a different event ID.');
        assert.deepEqual(encryptedLedger(peerHome), expectedLedger, 'The replay added a sender event.');
      }
      await replayExact();
      await until(() => retryInterval() > 0, 'Sender did not record a failed delivery attempt to the stopped destination.', 18_000);
      await assertOutage();
      report('Exact ciphertext and transaction replay returned the same event; stock federation recorded a failed destination attempt.');

      if (closing) throw new Error('Outage fixture has closed.');
      await launchHomeserver(phoneHome, python, processes, 'synapse-recovered.log');
      const reopenedDatabase = await stat(databasePath(phoneHome));
      assert(originalDatabase.dev === reopenedDatabase.dev && originalDatabase.ino === reopenedDatabase.ino,
        'The receiver reopened a different database file.');
      const original = await phone.client.fetchRoomEvent(roomId, warmEventId);
      assert.equal(original.event_id, warmEventId, 'Original paired account and room did not survive restart.');
      await verifyBody(eventId, plaintext, 95_000);
      await assertOnBothHomeservers(eventId, EventType.RoomMessageEncrypted, content =>
        isCiphertext(content) && content.ciphertext === local.content.ciphertext);
      await replayExact();
      assert.deepEqual(encryptedLedger(phoneHome), expectedLedger, 'Peer ledger contains a missing or duplicated encrypted event.');
      const views = phone.client.getRoom(roomId).getLiveTimeline().getEvents().filter(item => item.getId() === eventId);
      assert.equal(views.length, 1, 'The recovered event did not appear exactly once in the recipient timeline.');
      report('Stock catch-up recovered the exact plaintext and event once from the same receiver database; both ledgers agree.');
      return { roomId, warmEventId, transactionId, eventId, sender: peerHome.serverName, receiver: phoneHome.serverName };
    }

    let imageId, unsupportedVideoId;
    return {
      contract: { homeserver, userId: phone.userId, password: phone.password, roomId, recoveryKey, legacyContactRoomId,
        ...(federated && { federatedPeerUserId: desktop.userId }) },
      existingDeviceReceipt() {
        return { device: phone.client.getDeviceId(), token: phone.client.getAccessToken() };
      },
      ...(federationOutage && { verifyFederationOutage }),
      async verifyWelcomeMembership(reason, queryForRoom) {
        assert(federated, 'Welcome membership needs two independent homeservers.');
        const { room_id: welcome } = await peer.createRoom({
          name: 'Welcome membership fixture', room_version: '11', preset: 'public_chat', visibility: 'private',
          initial_state: [
            { type: EventType.RoomEncryption, state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
            { type: EventType.RoomHistoryVisibility, state_key: '', content: { history_visibility: 'joined' } },
            { type: EventType.RoomGuestAccess, state_key: '', content: { guest_access: 'forbidden' } },
          ],
        });
        const path = '/join/' + encodeURIComponent(welcome);
        const via = [peerHome.serverName];
        const join = () => phone.client.http.authedRequest('POST', path, { via, server_name: via }, { reason });
        assert.equal((await join()).room_id, welcome);
        const member = await until(() => {
          const event = peer.getRoom(welcome)?.getMember(phone.userId)?.events.member;
          return event?.getContent().membership === 'join' ? event : undefined;
        }, 'The room homeserver did not receive the federated welcome.');
        assert.equal(member.getContent().reason, reason);
        assert.equal(member.getSender(), phone.userId);
        assert.equal(member.getStateKey(), phone.userId);
        assert.equal(member.getRoomId(), welcome);
        assert(peer.getRoom(welcome).getLiveTimeline().getEvents().some(event => event.getId() === member.getId()),
          'The room-side timeline did not contain the welcome join.');
        assert.equal((await join()).room_id, welcome);
        const sync = () => phone.client.http.authedRequest('GET', '/sync', queryForRoom(welcome));
        assert(Object.hasOwn((await sync()).rooms?.join ?? {}, welcome), 'Filtered sync did not report joined membership.');
        await phone.client.leave(welcome);
        assert(Object.hasOwn((await sync()).rooms?.leave ?? {}, welcome), 'Filtered sync did not report left membership.');
      },
      ...(existingDeviceLogin && { existingPeerIdentity: () => ({
        mxid: desktop.userId, device: peer.getDeviceId(), token: peer.getAccessToken(),
      }) }),
      async acceptBrowserVerification(deviceId) {
        const crypto = requireBrowserVerification(deviceId);
        const request = await until(() => crypto.getVerificationRequestsToDeviceInProgress(phone.userId).find(item =>
          !item.initiatedByMe && item.otherUserId === phone.userId && item.otherDeviceId === deviceId &&
          item.phase === VerificationPhase.Requested), 'The exact browser Matrix verification request did not arrive.');
        await request.accept();
        return {
          deviceId: phone.client.getDeviceId(),
          async comparison() {
            const verifier = await until(() => request.phase === VerificationPhase.Started && request.verifier,
              'The isolated Matrix SAS comparison did not start.');
            void verifier.verify().catch(() => {});
            const callbacks = await until(() => verifier.getShowSasCallbacks(), 'The isolated Matrix SAS was not available.');
            const sas = callbacks.sas.emoji?.map(([symbol, name]) => `${symbol} ${name}`) ?? callbacks.sas.decimal?.map(String);
            if (!sas || ![3, 7].includes(sas.length)) throw new Error('The isolated Matrix SAS format was unexpected.');
            return {
              // The driver compares the rendered values without logging either side.
              matches: displayed => displayed.length === sas.length && sas.every((value, i) => value === displayed[i]),
              confirm: () => callbacks.confirm(),
              async finished(matches) {
                const phase = await until(() => [VerificationPhase.Done, VerificationPhase.Cancelled].includes(request.phase) && request.phase,
                  'The isolated Matrix verification did not reach a terminal phase.');
                return matches ? phase === VerificationPhase.Done :
                  phase === VerificationPhase.Cancelled && request.cancellationCode === 'm.mismatched_sas';
              },
            };
          },
        };
      },
      async browserCrossSigned(deviceId) {
        const crypto = requireBrowserVerification(deviceId);
        const device = await crypto.getDeviceVerificationStatus(phone.userId, deviceId);
        if (!device?.signedByOwner || !device.crossSigningVerified) return false;
        const keys = await phone.client.downloadKeysForUsers([phone.userId]);
        const selfSigning = Object.keys(keys.self_signing_keys?.[phone.userId]?.keys ?? {});
        const signature = keys.device_keys?.[phone.userId]?.[deviceId]?.signatures?.[phone.userId]?.[selfSigning[0]];
        return selfSigning.length === 1 && typeof signature === 'string' && signature.length > 0;
      },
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
        return { originalId, replyId };
      },
      async redactOriginal(originalId) {
        const redacted = Boolean((await peer.redactEvent(roomId, originalId)).event_id);
        if (redacted) {
          await Promise.all([peer, phone.client].map(account => until(async () => {
            const event = await account.fetchRoomEvent(roomId, originalId).catch(() => null);
            return Boolean(event?.unsigned?.redacted_because);
          }, 'The redaction did not reach the exact original on both homeservers.')));
        }
        return redacted;
      },
      async sendTextMarker(text) {
        const { event_id: eventId } = await peer.sendTextMessage(roomId, text);
        await assertOnBothHomeservers(eventId);
      },
      async changePhoneDisplayName(name) {
        await phone.client.setDisplayName(name);
        await until(async () => (await phone.client.getStateEvent(roomId, EventType.RoomMember, phone.userId)).displayname === name,
          'The joined account did not receive its new Matrix membership state.');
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
        const file = await uploadEncryptedFixture(png);
        const { event_id: clearAttachmentId } = await peer.sendMessage(roomId, {
          msgtype: MsgType.Image, url: file.url, body: 'Image without encrypted file metadata',
        });
        const image = {
          msgtype: MsgType.Image, body: 'A caption from the Matrix peer.', filename: 'federated-image.png',
          info: { mimetype: 'image/png', size: png.length, w: 2, h: 3 },
          file,
        };
        // The SDK automatically encrypts sendMessage in this room. Use the fixture's loopback client API for the wire negative.
        const clearWireImage = { ...image, body: 'Plaintext outer image fixture', filename: 'plaintext-outer.png' };
        const plaintextImageId = await sendPlainFixture(clearWireImage);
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
      async sendTextFile(name, plain, includeNegative = false) {
        const bytes = Buffer.from(plain, 'utf8');
        const file = await uploadEncryptedFixture(bytes);
        const content = { msgtype: MsgType.File, body: 'A separate caption', filename: name,
          info: { size: bytes.length, mimetype: 'text/markdown; charset=utf-8' }, file };
        let clearAttachmentId, plaintextFileId;
        if (includeNegative) {
          ({ event_id: clearAttachmentId } = await peer.sendMessage(roomId, { msgtype: MsgType.File, body: 'clear-file.md', url: file.url }));
          plaintextFileId = await sendPlainFixture({ ...content, filename: 'plaintext-envelope.md' });
          await assertOnBothHomeservers(clearAttachmentId);
          await assertOnBothHomeservers(plaintextFileId, EventType.RoomMessage);
        }
        const { event_id: eventId } = await peer.sendMessage(roomId, content);
        await assertOnBothHomeservers(eventId, EventType.RoomMessageEncrypted, content => typeof content?.ciphertext === 'string' && !content.file);
        return { eventId, clearAttachmentId, plaintextFileId };
      },
      async sendWaveAudio() {
        const rate = 8000, seconds = 30, dataBytes = rate * seconds * 2;
        const bytes = Buffer.alloc(44 + dataBytes);
        bytes.write('RIFF', 0);
        bytes.writeUInt32LE(bytes.length - 8, 4);
        bytes.write('WAVEfmt ', 8);
        bytes.writeUInt32LE(16, 16);
        bytes.writeUInt16LE(1, 20);
        bytes.writeUInt16LE(1, 22);
        bytes.writeUInt32LE(rate, 24);
        bytes.writeUInt32LE(rate * 2, 28);
        bytes.writeUInt16LE(2, 32);
        bytes.writeUInt16LE(16, 34);
        bytes.write('data', 36);
        bytes.writeUInt32LE(dataBytes, 40);
        for (let sample = 0; sample < rate * seconds; sample++) {
          bytes.writeInt16LE(Math.round(800 * Math.sin(sample * Math.PI * 880 / rate)), 44 + 2 * sample);
        }
        const toAudio = async (value, name) => ({ msgtype: MsgType.Audio, body: name,
          info: { mimetype: 'audio/wav', size: value.length }, file: await uploadEncryptedFixture(value) });
        const audio = await toAudio(bytes, 'Private sound file.wav');
        const malformed = await toAudio(Buffer.from('<html>Something else presented as encrypted WAV audio.</html>'), 'Malformed WAV fixture');
        const { event_id: validId } = await peer.sendMessage(roomId, audio);
        const { event_id: malformedId } = await peer.sendMessage(roomId, malformed);
        const { event_id: clearId } = await peer.sendMessage(roomId, { msgtype: MsgType.Audio, body: 'Clear WAV fixture',
          url: audio.file.url, info: audio.info });
        const plaintextId = await sendPlainFixture({ ...audio, body: 'Plaintext outer WAV fixture' });
        for (const id of [validId, malformedId, clearId]) {
          await assertOnBothHomeservers(id, EventType.RoomMessageEncrypted, content => typeof content?.ciphertext === 'string' && !content.file);
        }
        await assertOnBothHomeservers(plaintextId, EventType.RoomMessage);
        return { validId, malformedId, clearId, plaintextId, seconds };
      },
      async sendUnsupportedAttachments() {
        const bytes = Buffer.from('attachment placeholder fixture');
        const file = await uploadEncryptedFixture(bytes);
        const video = { msgtype: MsgType.Video, body: 'Private attachment caption', filename: 'private-attachment.mp4',
          info: { mimetype: 'video/mp4', size: bytes.length }, file };
        const plaintextId = await sendPlainFixture(video);
        const { event_id: clearId } = await peer.sendMessage(roomId, {
          msgtype: MsgType.Video, body: 'Clear attachment fixture', url: file.url,
        });
        const { event_id: videoId } = await peer.sendMessage(roomId, video);
        const { event_id: audioId } = await peer.sendMessage(roomId, {
          msgtype: MsgType.Audio, body: 'private-attachment.ogg', info: { mimetype: 'audio/ogg', size: bytes.length }, file,
        });
        const { event_id: binaryId } = await peer.sendMessage(roomId, {
          msgtype: MsgType.File, body: 'private-attachment.pdf', info: { mimetype: 'application/pdf', size: bytes.length }, file,
        });
        await assertOnBothHomeservers(plaintextId, EventType.RoomMessage, content =>
          content?.msgtype === MsgType.Video && content?.file?.hashes?.sha256 === file.hashes.sha256);
        for (const eventId of [clearId, videoId, audioId, binaryId]) {
          await assertOnBothHomeservers(eventId, EventType.RoomMessageEncrypted, content =>
            typeof content?.ciphertext === 'string' && !content.file);
        }
        unsupportedVideoId = videoId;
        return { videoId, audioId, binaryId, clearId, plaintextId };
      },
      async redactUnsupportedVideo() {
        return Boolean(unsupportedVideoId && (await peer.redactEvent(roomId, unsupportedVideoId)).event_id);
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
      async verify(expectedText = 'Encrypted message from iPhone.', replyTo, { nativeReply = false } = {}) {
        const eventId = await until(async () => {
          const events = peer.getRoom(roomId)?.getLiveTimeline().getEvents() || [];
          for (const event of events) {
            if (event.getSender() !== phone.userId || event.getWireType() !== EventType.RoomMessageEncrypted) continue;
            await peer.decryptEventIfNeeded(event);
            const content = event.getContent();
            if (typeof content.body !== 'string') continue;
            const body = nativeReply ? content.body.replace(/^(?:> [^\n]*\n)+\n/u, '') : content.body;
            if (body !== expectedText) continue;
            const relation = event.getWireContent()['m.relates_to'];
            if (!replyTo && relation !== undefined) continue;
            if (replyTo) {
              if (relation?.['m.in_reply_to']?.event_id !== replyTo) continue;
              if (nativeReply ? Object.keys(relation).length !== 1 :
                (content.formatted_body || content['com.agentstudio.reply_without_fallback.v1'] !== true)) continue;
            }
            return event.getId();
          }
          return false;
        }, 'The peer did not decrypt the phone message.');
        await assertOnBothHomeservers(eventId);
        return true;
      },
      async verifyWebImage(eventId, expectedDigest, expectedMimeType, strippedMarker) {
        const item = await readWebMedia(eventId, MsgType.Image, expectedMimeType);
        return Boolean(item && (!strippedMarker || !item.plain.includes(strippedMarker)) &&
          createHash('sha256').update(item.plain).digest('hex') === expectedDigest);
      },
      async verifyWebTextFile(eventId, expectedName, expectedBytes) {
        const expectedMime = /\.md$/i.test(expectedName) ? 'text/markdown' : 'text/plain';
        const item = await readWebMedia(eventId, MsgType.File, expectedMime);
        return Boolean(item && item.content.filename === expectedName && item.content.body === expectedName &&
          item.plain.equals(expectedBytes));
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
