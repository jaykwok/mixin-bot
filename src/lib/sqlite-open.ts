import { constants, Database } from "bun:sqlite";

type Options = ConstructorParameters<typeof Database>[1];

/** A writable SQLite connection whose last close removes the -wal and -shm sidecar files. */
export function openWritable(path: string, options: Options): Database {
  const db = new Database(path, options);
  try { db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0); }
  catch (error) { db.close(); throw error; }
  return db;
}

/** A read-only connection to an existing SQLite database. */
export function openReadable(path: string, options: { strict?: boolean } = {}): Database {
  return new Database(path, { ...options, readonly: true });
}
