import { randomBytes, randomUUID } from 'node:crypto';

const attemptLimitPerSession = 8;
const attemptLimitPerAccount = 32;
const reservationLifetime = 120_000;
const postEligibilityRetention = 5 * 60_000;
const clearReservation = `UPDATE friend_matrix_web_reservations
  SET reservation_id=NULL, device_id=NULL, homeserver=NULL, mxid=NULL, expires_at=NULL`;

export class FriendsManagedWebReservations {
  constructor(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS friend_matrix_web_reservations (
        attempt_id TEXT PRIMARY KEY NOT NULL,
        account_scope TEXT NOT NULL,
        session_scope TEXT NOT NULL,
        retain_until INTEGER NOT NULL,
        reservation_id TEXT UNIQUE,
        device_id TEXT UNIQUE,
        homeserver TEXT,
        mxid TEXT,
        expires_at INTEGER,
        CHECK ((reservation_id IS NULL AND device_id IS NULL AND homeserver IS NULL AND mxid IS NULL AND expires_at IS NULL)
          OR (reservation_id IS NOT NULL AND device_id IS NOT NULL AND homeserver IS NOT NULL AND mxid IS NOT NULL
            AND expires_at IS NOT NULL AND expires_at<=retain_until))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS friend_matrix_web_active_session
        ON friend_matrix_web_reservations(session_scope) WHERE reservation_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS friend_matrix_web_attempt_session ON friend_matrix_web_reservations(session_scope);
      CREATE INDEX IF NOT EXISTS friend_matrix_web_attempt_account ON friend_matrix_web_reservations(account_scope);
      CREATE INDEX IF NOT EXISTS friend_matrix_web_attempt_retention ON friend_matrix_web_reservations(retain_until);
      CREATE INDEX IF NOT EXISTS friend_matrix_web_attempt_expiry ON friend_matrix_web_reservations(expires_at) WHERE expires_at IS NOT NULL;
    `);
    this.prune = db.prepare('DELETE FROM friend_matrix_web_reservations WHERE retain_until<=?');
    this.expire = db.prepare(clearReservation + ' WHERE expires_at<=?');
    this.retire = db.prepare(clearReservation + ' WHERE attempt_id=? AND reservation_id IS NOT NULL');
    this.findAttempt = db.prepare('SELECT * FROM friend_matrix_web_reservations WHERE attempt_id=?');
    this.findActive = db.prepare('SELECT 1 FROM friend_matrix_web_reservations WHERE session_scope=? AND reservation_id IS NOT NULL');
    this.countSession = db.prepare('SELECT count(*) AS count FROM friend_matrix_web_reservations WHERE session_scope=?');
    this.countAccount = db.prepare('SELECT count(*) AS count FROM friend_matrix_web_reservations WHERE account_scope=?');
    this.insert = db.prepare(`INSERT INTO friend_matrix_web_reservations (
      attempt_id,account_scope,session_scope,retain_until,reservation_id,device_id,homeserver,mxid,expires_at
    ) VALUES (?,?,?,?,?,?,?,?,?)`);
  }

  // The caller verifies the current browser session and runs this within its write transaction.
  act({ action, attemptId }, { accountScope, sessionScope, cookieExpiresAt, recentUntil, homeserver, mxid }, now) {
    this.prune.run(now);
    this.expire.run(now);
    const attempt = this.findAttempt.get(attemptId);
    if (attempt) {
      if (attempt.session_scope !== sessionScope || attempt.account_scope !== accountScope) return 'denied';
      if (action === 'cancel') {
        this.retire.run(attemptId);
        return { cancelled: true };
      }
      if (!attempt.reservation_id) return 'inactive';
      if (attempt.homeserver !== homeserver || attempt.mxid !== mxid) {
        this.retire.run(attemptId);
        return 'inactive';
      }
      return { reservationId: attempt.reservation_id, deviceId: attempt.device_id, expiresAt: attempt.expires_at };
    }

    if (action === 'reserve' && this.findActive.get(sessionScope)) return 'busy';
    if (this.countSession.get(sessionScope).count >= attemptLimitPerSession ||
        this.countAccount.get(accountScope).count >= attemptLimitPerAccount) return 'limit';
    const retainUntil = Math.min(cookieExpiresAt, recentUntil + postEligibilityRetention);
    if (action === 'cancel') {
      this.insert.run(attemptId, accountScope, sessionScope, retainUntil, null, null, null, null, null);
      return { cancelled: true };
    }
    const reservationId = randomUUID();
    const deviceId = 'ARWEB_' + randomBytes(16).toString('hex');
    const expiresAt = Math.min(now + reservationLifetime, recentUntil, cookieExpiresAt);
    this.insert.run(attemptId, accountScope, sessionScope, retainUntil, reservationId, deviceId, homeserver, mxid, expiresAt);
    return { reservationId, deviceId, expiresAt };
  }
}
