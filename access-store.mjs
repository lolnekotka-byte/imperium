import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openAccessDatabase(wheelPath, legacy) {
  const path = join(dirname(wheelPath),'access.sqlite');
  if (path === wheelPath) throw new Error('WHEEL_DB must use a name other than access.sqlite.');

  const access = new DatabaseSync(path);
  access.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
  `);
  access.exec('BEGIN IMMEDIATE');
  try {
    if (access.prepare('PRAGMA user_version').get().user_version === 0) {
      access.exec(`
        CREATE TABLE IF NOT EXISTS app_members(user_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS app_invites(
          code_hash TEXT PRIMARY KEY, recipient_id TEXT, expires_at INTEGER NOT NULL, redeemed_by TEXT
        );
      `);
      const hasTable = legacy.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
      if (hasTable.get('app_members')) {
        const insert = access.prepare('INSERT OR IGNORE INTO app_members(user_id) VALUES (?)');
        for (const {user_id} of legacy.prepare('SELECT user_id FROM app_members').iterate()) insert.run(user_id);
      }
      if (hasTable.get('app_invites')) {
        const insert = access.prepare('INSERT OR IGNORE INTO app_invites VALUES (?,?,?,?)');
        for (const row of legacy.prepare('SELECT * FROM app_invites').iterate()) {
          insert.run(row.code_hash,row.recipient_id,row.expires_at,row.redeemed_by);
        }
      }
      access.exec('PRAGMA user_version=1');
    }
    access.exec('COMMIT');
  } catch (error) {
    access.exec('ROLLBACK');
    access.close();
    throw error;
  }
  return access;
}
