import { mkdtempSync, rmSync } from "fs"
import { createRequire } from "module"
import { tmpdir } from "os"
import { join } from "path"

import { runExecFile, runSqliteQuery } from "./sqlite"

function loadDatabaseSync(): (new (path: string) => { exec: (sql: string) => void; close: () => void }) | null {
  try {
    const runtimeRequire = createRequire(process.execPath)
    const mod = runtimeRequire(["node", "sqlite"].join(":")) as { DatabaseSync?: new (path: string) => { exec: (sql: string) => void; close: () => void } }
    return typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null
  } catch {
    return null
  }
}

describe("sqlite helpers", () => {
  test("runSqliteQuery uses in-process node:sqlite when available", async () => {
    const DatabaseSync = loadDatabaseSync()
    if (DatabaseSync === null) {
      return
    }

    const dir = mkdtempSync(join(tmpdir(), "aiquota-sqlite-"))
    const dbPath = join(dir, "test.db")
    const db = new DatabaseSync(dbPath)
    try {
      db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);")
      db.exec("INSERT INTO ItemTable (key, value) VALUES ('k1', 'v1'), ('k2', NULL);")
    } finally {
      db.close()
    }

    try {
      const result = await runSqliteQuery("nonexistent-sqlite3-bin", [dbPath, "SELECT key, value FROM ItemTable ORDER BY key;"], 5000)
      expect(result.stdout).toBe("k1|v1\nk2|")
      expect(result.stderr).toBe("")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("runExecFile captures stdout and surfaces ENOENT and non-zero exit codes", async () => {
    const ok = await runExecFile(process.execPath, ["-e", "process.stdout.write('hello')"], 5000)
    expect(ok).toEqual({ stdout: "hello", stderr: "" })

    await expect(runExecFile("definitely-nonexistent-aiquota-binary-xyz", [], 5000)).rejects.toMatchObject({
      code: "ENOENT"
    })

    await expect(runExecFile(process.execPath, ["-e", "process.stderr.write('boom'); process.exit(2)"], 5000)).rejects.toMatchObject({
      code: 2,
      stderr: "boom"
    })

    const withEnv = await runExecFile(process.execPath, ["-e", "process.stdout.write(process.env.AIQUOTA_TEST_ENV || '')"], 5000, {
      env: { ...process.env, AIQUOTA_TEST_ENV: "ok-env" }
    })
    expect(withEnv).toEqual({ stdout: "ok-env", stderr: "" })
  })
})
