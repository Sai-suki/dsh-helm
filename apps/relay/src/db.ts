import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

export interface RunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

/**
 * Thin synchronous wrapper around node:sqlite with idempotent migrations and
 * explicit transactions. The SQLite handle is intentionally cheap to share
 * between the HTTP layer and the future WebSocket layer.
 */
export class RelayDatabase {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(databasePath: string, migrationsDir: string = DEFAULT_MIGRATIONS_DIR) {
    if (databasePath !== ':memory:') {
      mkdirSync(dirname(databasePath), { recursive: true });
    }
    this.db = new DatabaseSync(databasePath);
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 5000');
    if (databasePath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = NORMAL');
    }
    this.migrate(migrationsDir);
  }

  /** Escape hatch for repositories added by later packages. */
  get raw(): DatabaseSync {
    return this.db;
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string) {
    return this.db.prepare(sql);
  }

  get<T>(sql: string, ...params: Array<string | number | null>): T | undefined {
    const statement = this.db.prepare(sql);
    return statement.get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: Array<string | number | null>): T[] {
    const statement = this.db.prepare(sql);
    return statement.all(...params) as T[];
  }

  run(sql: string, ...params: Array<string | number | null>): RunResult {
    const statement = this.db.prepare(sql);
    return statement.run(...params) as RunResult;
  }

  /** BEGIN IMMEDIATE serializes writers; any throw rolls the whole unit back. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The original error is more useful than a rollback failure.
      }
      throw error;
    }
  }

  private migrate(migrationsDir: string): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name TEXT PRIMARY KEY,
         applied_at TEXT NOT NULL
       )`,
    );

    const files = readdirSync(migrationsDir)
      .filter((name) => name.endsWith('.sql'))
      .sort();

    for (const file of files) {
      const applied = this.db
        .prepare('SELECT name FROM schema_migrations WHERE name = ?')
        .get(file) as { name: string } | undefined;
      if (applied) continue;

      const sql = readFileSync(join(migrationsDir, file), 'utf8');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(sql);
        this.db
          .prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)')
          .run(file, new Date().toISOString());
        this.db.exec('COMMIT');
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Keep the migration error.
        }
        throw error;
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export function openRelayDatabase(
  databasePath: string,
  migrationsDir?: string,
): RelayDatabase {
  return new RelayDatabase(databasePath, migrationsDir);
}
