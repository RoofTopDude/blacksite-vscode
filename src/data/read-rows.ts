import { openSqlDriver, type SqlRow, type SqlValue } from "./sql-driver.js";

export interface ReadRequest { file: string; sql: string; params?: SqlValue[]; limit: number }

/** One read on a connection of its own, which SQLite itself keeps from writing. */
export function readRows({ file, sql, params, limit }: ReadRequest): SqlRow[] {
  const driver = openSqlDriver(file);
  try {
    driver.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;");
    return driver.all(sql, params).slice(0, limit);
  } finally {
    driver.close();
  }
}
