import { spawn } from "child_process"
import { createRequire } from "module"

import { getPlatformRuntime } from "./platform"

const platformRuntime = getPlatformRuntime()
const MAX_OUTPUT_BYTES = 1024 * 1024
const PYTHON_SQLITE_SCRIPT =
  "import sqlite3, sys\nconn = sqlite3.connect(sys.argv[1])\ncur = conn.cursor()\ncur.execute(sys.argv[2])\nfor row in cur.fetchall():\n    print('|'.join('' if value is None else str(value) for value in row))\nconn.close()"

interface NodeSqliteStatement {
  setReturnArrays?: (enabled: boolean) => void
  all: () => unknown[]
}

interface NodeSqliteDatabase {
  prepare: (sql: string) => NodeSqliteStatement
  close: () => void
}

type NodeSqliteConstructor = new (path: string, options?: { readOnly?: boolean }) => NodeSqliteDatabase

function loadNodeSqliteConstructor(): NodeSqliteConstructor | null {
  try {
    // Load dynamically so @vercel/ncc does not try to bundle the Node 22.5+ built-in.
    const runtimeRequire = createRequire(process.execPath)
    const mod = runtimeRequire(["node", "sqlite"].join(":")) as { DatabaseSync?: NodeSqliteConstructor }
    return typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null
  } catch {
    return null
  }
}

function formatSqliteRow(row: unknown): string {
  const values = Array.isArray(row) ? row : typeof row === "object" && row !== null ? Object.values(row as Record<string, unknown>) : [row]
  return values.map(value => (value === null || value === undefined ? "" : String(value))).join("|")
}

function runNodeSqliteQuery(databasePath: string, sql: string): { stdout: string; stderr: string } | null {
  const DatabaseSync = loadNodeSqliteConstructor()
  if (DatabaseSync === null) {
    return null
  }

  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const stmt = db.prepare(sql)
    if (typeof stmt.setReturnArrays === "function") {
      stmt.setReturnArrays(true)
    }
    const rows = stmt.all()
    const lines = rows.map(formatSqliteRow)
    return { stdout: lines.join("\n"), stderr: "" }
  } finally {
    db.close()
  }
}

export async function runSqliteQuery(executable: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  if (args.length >= 2) {
    const inProcessResult = runNodeSqliteQuery(args[0], args[1])
    if (inProcessResult !== null) {
      return inProcessResult
    }
  }

  const candidates = platformRuntime.getSqliteExecutableCandidates(executable)
  let lastError: Error | null = null

  for (let index = 0; index < candidates.length; index += 1) {
    try {
      return await runExecFile(candidates[index], args, timeoutMs)
    } catch (error) {
      lastError = ensureError(error)
      if (!shouldTryNextCommand(lastError, index, candidates.length)) {
        break
      }
    }
  }

  if (args.length >= 2) {
    try {
      return await runPythonSqliteQuery(args[0], args[1], timeoutMs)
    } catch (error) {
      lastError = ensureError(error)
    }
  }

  throw lastError || new Error("Unable to run sqlite command")
}

async function runPythonSqliteQuery(databasePath: string, sql: string, timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  const candidates = process.platform === "win32" ? ["python", "py", "python3"] : ["python3", "python"]
  let lastError: Error | null = null

  for (let index = 0; index < candidates.length; index += 1) {
    try {
      return await runExecFile(candidates[index], ["-c", PYTHON_SQLITE_SCRIPT, databasePath, sql], timeoutMs)
    } catch (error) {
      lastError = ensureError(error)
      if (!shouldTryNextCommand(lastError, index, candidates.length)) {
        throw lastError
      }
    }
  }

  throw lastError || new Error("Unable to run Python sqlite fallback")
}

export async function runExecFile(command: string, args: string[], timeoutMs: number, options?: { env?: NodeJS.ProcessEnv }): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // Ignore stdin so Windows console CLIs do not probe it as an interactive terminal.
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(options?.env !== undefined ? { env: options.env } : {})
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false

    const timer = setTimeout(() => {
      if (settled) {
        return
      }
      settled = true
      child.kill()
      const err = Object.assign(new Error(`Command timed out after ${timeoutMs}ms: ${command}`), {
        code: "ETIMEDOUT",
        killed: true
      })
      reject(err)
    }, timeoutMs)

    function finishWithError(err: Error): void {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      reject(err)
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_OUTPUT_BYTES) {
        child.kill()
        finishWithError(new Error(`stdout maxBuffer length exceeded: ${command}`))
        return
      }
      stdoutChunks.push(chunk)
    })

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes > MAX_OUTPUT_BYTES) {
        child.kill()
        finishWithError(new Error(`stderr maxBuffer length exceeded: ${command}`))
        return
      }
      stderrChunks.push(chunk)
    })

    child.on("error", (error: Error) => {
      finishWithError(error)
    })

    child.on("close", (code, signal) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks).toString("utf8")
      const stderr = Buffer.concat(stderrChunks).toString("utf8")
      if (code === 0) {
        resolve({ stdout, stderr })
        return
      }
      const err = Object.assign(new Error(`Command failed (${code ?? signal ?? "unknown"}): ${command}${stderr ? "\n" + stderr : ""}`), {
        code: code ?? signal ?? 1,
        stdout,
        stderr
      })
      reject(err)
    })
  })
}

export function ensureError(error: unknown): Error {
  if (error instanceof Error) {
    return error
  }

  return new Error(String(error))
}

export function shouldTryNextCommand(error: Error, index: number, total: number): boolean {
  if (index >= total - 1) {
    return false
  }

  const message = error.message.toLowerCase()
  return message.indexOf("enoent") >= 0 || message.indexOf("spawn") >= 0 || message.indexOf("not recognized as an internal or external command") >= 0 || message.indexOf("cannot find the file") >= 0
}
