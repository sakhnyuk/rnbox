import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AppError, type AppClient, type AppIdentity } from '@rnbox/client';
import { key, profilePath } from './registry.js';

// CLI invocations are separate processes. A transaction per target serializes
// their calls with TypeScript clients, and the OS releases it on process exit.
// Only opaque IDs are stored. The remote recorder remains the source of samples.
export function sharedProfile<T extends AppClient>(app: T, home: string, root: string, target: string, context?: string): T {
  const owner = key([root, target, context ?? null]);
  return {
    ...app,
    async profile(mode, options) {
      const ms = options?.timeoutMs ?? 10000;
      if (!['start', 'read', 'stop'].includes(mode) || !Number.isInteger(ms) || ms < 1 || ms > 120000)
        throw new AppError('INVALID_OPTIONS');
      const deadline = performance.now() + ms;
      const remaining = () => {
        const timeoutMs = Math.ceil(deadline - performance.now());
        if (timeoutMs < 1) throw new AppError('TIMEOUT');
        return timeoutMs;
      };
      let db: DatabaseSync | undefined;
      let sent = false;
      try {
        db = new DatabaseSync(profilePath(home, root, target), { timeout: 0 });
        db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
        db.exec('CREATE TABLE IF NOT EXISTS recording (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, peer TEXT NOT NULL, ticket TEXT NOT NULL) STRICT');
        const status = await app.status({ timeoutMs: remaining() });
        if (status.targetId !== target) throw new AppError('STALE_TARGET');
        if (!status.capabilities.profile) throw new AppError('UNSUPPORTED');
        const fingerprint = (s: AppIdentity) =>
          key([s.targetId, s.runtime, s.connectionId]);
        const peer = fingerprint(status);
        if (options?.expected && fingerprint(options.expected) !== peer) throw new AppError('STALE_TARGET');
        const current = db.prepare('SELECT owner, peer, ticket FROM recording WHERE id=1');
        const prior = current.get();
        if (mode === 'start') {
          if (prior?.peer === peer) throw new AppError('SESSION_BUSY');
          // Persist the claim before a possible write. If the initiator dies,
          // the same context can reconcile it with read, never by replaying.
          const ticket = randomUUID();
          db.prepare('INSERT OR REPLACE INTO recording VALUES (1, ?, ?, ?)').run(owner, peer, ticket);
          db.exec('COMMIT; BEGIN IMMEDIATE');
          if (current.get()?.ticket !== ticket) throw new AppError('STALE_TARGET');
        } else {
          if (!prior) throw new AppError('NOT_FOUND');
          if (prior.peer !== peer) throw new AppError('STALE_TARGET');
          if (prior.owner !== owner) throw new AppError('SESSION_BUSY');
        }
        try {
          const timeoutMs = remaining();
          sent = mode !== 'read';
          const result = await app.profile(mode, { expected: status, timeoutMs });
          if (!result.active) db.exec('DELETE FROM recording');
          db.exec('COMMIT');
          return result;
        } catch (error) {
          if (error instanceof AppError && error.outcome === 'rejected' &&
              (mode === 'start' || error.code === 'NOT_FOUND')) {
            sent = false;
            db.exec('DELETE FROM recording; COMMIT');
          }
          throw error;
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        const busy = (error as { errcode?: number }).errcode === 5;
        throw new AppError(busy ? 'BUSY' : 'INVALID_STATE', sent ? 'unknown' : 'rejected');
      } finally {
        db?.close();
      }
    },
  };
}
