import { readFileSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export function checkFriendsRelease(database, targetAgentCardSource) {
  const columns = new Set(database.prepare('PRAGMA table_info(agent_cards)').all().map(column => column.name));
  if (!/^export const agentCardShareExpirationVersion = 1;$/m.test(targetAgentCardSource) && columns.has('share_open_until') && database.prepare(`
    SELECT 1 FROM agent_cards WHERE share_open_until IS NOT NULL AND revoked=0 LIMIT 1
  `).get()) throw new Error('This Friends database has unrevoked timed shares. Keep a runtime that enforces Agent share expiration.');
  if (!/^export const agentCardShareApprovalVersion = 1;$/m.test(targetAgentCardSource) && columns.has('require_owner_approval') && database.prepare(`
    SELECT 1 FROM agent_cards WHERE require_owner_approval=1 AND revoked=0 LIMIT 1
  `).get()) throw new Error('This Friends database has unrevoked shares requiring owner approval. Keep a runtime that enforces directed share approval.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const [databasePath, targetPath] = process.argv.slice(2);
  if (!databasePath || !targetPath) {
    console.error('Usage: node dev/check-friends-release.mjs <friends.sqlite> <target agent-card-sharing.mjs>');
    process.exitCode = 2;
  } else {
    try {
      const source = readFileSync(targetPath, 'utf8');
      const database = new DatabaseSync(databasePath, { readOnly: true });
      try { checkFriendsRelease(database, source); }
      finally { database.close(); }
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
