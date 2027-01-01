import { Database } from "bun:sqlite";

/**
 * The one module that knows SQLite. Callers get an exclusive lock that the
 * operating system releases when the process dies, and nothing else of it.
 */

export interface ExclusiveSqliteLock {
  /** Rolls the transaction back and closes the connection. */
  close(): void;
}

export class SqliteLockContention extends Error {
  constructor(path: string, cause: unknown) {
    super(`SQLite database is locked by another connection: ${path}`, {
      cause,
    });
    this.name = "SqliteLockContention";
  }
}

const BEGIN = "BEGIN EXCLUSIVE";
const NO_WAIT = "PRAGMA busy_timeout = 0";
// The lock is the transaction's, which writes nothing. On disk, its rollback
// journal would be a file beside the database for exactly as long as the lock
// is held, open all the while: a host that saves the sandbox while the server
// runs and leaves it running, then restores that save once the server is
// gone, would find the journal gone with it, and gVisor refuses to restore a
// sandbox whose open files are missing. In memory, the lock is the database
// file's alone, which stays.
const JOURNAL_IN_MEMORY = "PRAGMA journal_mode = MEMORY";

/** Open `path` and hold its write lock until `close()`. */
export function lockSqliteExclusively(path: string): ExclusiveSqliteLock {
  const database = new Database(path, { create: true, strict: true });
  try {
    database.run(NO_WAIT);
    database.run(JOURNAL_IN_MEMORY);
    database.run(BEGIN);
  } catch (error) {
    database.close();
    throw isContention(error) ? new SqliteLockContention(path, error) : error;
  }
  return { close: () => database.close(true) };
}

function isContention(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}
