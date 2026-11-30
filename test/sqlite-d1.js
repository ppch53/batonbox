import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

// Execute the production SQL on actual SQLite; adapt its result shape to the D1 binding.
export class SqliteD1 {
  db = new DatabaseSync(":memory:");
  constructor() {
    const dir = new URL("../migrations/", import.meta.url);
    for (const file of readdirSync(dir).filter(name => name.endsWith(".sql")).sort()) {
      this.db.exec(readFileSync(new URL(file, dir), "utf8"));
    }
  }
  prepare(sql) {
    const statement = this.db.prepare(sql);
    const build = args => ({
      bind: (...values) => build(values),
      first: async () => statement.get(...args) || null,
      all: async () => ({ success: true, results: statement.all(...args) }),
      run: async () => ({ success: true, meta: statement.run(...args) }),
      sync: () => ({ success: true, results: statement.all(...args) }),
    });
    return build([]);
  }
  async batch(statements) {
    this.db.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(statement.sync());
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
