import { Context, PublicAPI } from "@wox-launcher/wox-plugin"
import { ChildProcess, execFile, spawn } from "child_process"
import { existsSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { createMessageConnection, MessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node"

/**
 * GitHub Copilot quota provider.
 *
 * Unlike the other providers this one is strictly on-demand: it never polls in the
 * background. A query spawns the locally installed Copilot CLI in headless stdio mode,
 * asks it for `account.getQuota` over JSON-RPC (the same call the official Copilot SDK
 * makes) and shuts it down again. The CLI uses its own stored login (OS credential
 * store), so this plugin never reads, stores or logs any GitHub token.
 */

export const COPILOT_CACHE_TTL_MS = 90 * 1000
export const COPILOT_QUERY_TIMEOUT_MS = 15 * 1000
export const SUPPORTED_COPILOT_PROTOCOL_VERSIONS = [3, 4]
const GRACEFUL_STEP_TIMEOUT_MS = 3000
const UNIX_KILL_GRACE_MS = 1000
const PREMIUM_QUOTA_KEY = "premium_interactions"
const RESET_DATE_MIN_LEAD_MS = 60 * 60 * 1000

export type CopilotAvailability = "ready" | "not-installed" | "not-signed-in" | "unsupported-protocol" | "no-quota" | "error"

export interface CopilotUsageSnapshot {
  fetchedAt: number
  availability: CopilotAvailability
  planName: string | null
  entitlement: number | null
  usedCredits: number | null
  remainingCredits: number | null
  remainingPercent: number | null
  overage: number | null
  resetsAt: number | null
  protocolVersion: number | null
  message: string | null
}

export interface RawCopilotQuotaSnapshot {
  isUnlimitedEntitlement?: boolean
  entitlementRequests?: number
  usedRequests?: number
  remainingPercentage?: number
  overage?: number
  resetDate?: string
}

export interface RawCopilotQuotaResult {
  protocolVersion: number | null
  quotaSnapshots: Record<string, RawCopilotQuotaSnapshot | undefined>
}

export interface CopilotLaunchSpec {
  command: string
  args: string[]
  shell: boolean
}

export interface CopilotFetchOptions {
  cliPath: string
  timeoutMs: number
}

export type CopilotQuotaFetcher = (options: CopilotFetchOptions) => Promise<RawCopilotQuotaResult>

export class CopilotCliError extends Error {
  constructor(
    readonly kind: Exclude<CopilotAvailability, "ready" | "no-quota">,
    message: string
  ) {
    super(message)
    // Keep instanceof working when TypeScript downlevels classes to ES5.
    Object.setPrototypeOf(this, CopilotCliError.prototype)
    this.name = "CopilotCliError"
  }
}

export class CopilotUsageProvider {
  private cache: CopilotUsageSnapshot | null = null
  private inflight: Promise<CopilotUsageSnapshot> | null = null

  constructor(
    private readonly fetcher: CopilotQuotaFetcher = fetchCopilotQuotaFromCli,
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = COPILOT_CACHE_TTL_MS
  ) {}

  getCachedSnapshot(): CopilotUsageSnapshot | null {
    return this.cache
  }

  /** Returns the cached snapshot while it is fresh, otherwise queries the CLI once. */
  async getSnapshot(ctx: Context, api: PublicAPI): Promise<CopilotUsageSnapshot> {
    if (this.cache !== null && this.now() - this.cache.fetchedAt < this.ttlMs) {
      return this.cache
    }
    return this.refresh(ctx, api)
  }

  /** Forces a query. Concurrent callers share the same in-flight request. */
  refresh(ctx: Context, api: PublicAPI): Promise<CopilotUsageSnapshot> {
    if (this.inflight !== null) {
      return this.inflight
    }

    const task = (async () => {
      const settings = await readCopilotSettings(ctx, api)
      const snapshot = await this.load(settings)
      this.cache = snapshot
      return snapshot
    })()
    this.inflight = task.finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private async load(settings: CopilotSettings): Promise<CopilotUsageSnapshot> {
    const now = this.now()
    try {
      const raw = await this.fetcher({ cliPath: settings.cliPath, timeoutMs: COPILOT_QUERY_TIMEOUT_MS })
      return buildCopilotSnapshot(raw, now, settings.planName)
    } catch (error) {
      const kind = error instanceof CopilotCliError ? error.kind : "error"
      return { ...createEmptyCopilotSnapshot(now), availability: kind, planName: settings.planName || null, message: toErrorMessage(error) }
    }
  }
}

export function createEmptyCopilotSnapshot(now: number = Date.now()): CopilotUsageSnapshot {
  return {
    fetchedAt: now,
    availability: "no-quota",
    planName: null,
    entitlement: null,
    usedCredits: null,
    remainingCredits: null,
    remainingPercent: null,
    overage: null,
    resetsAt: null,
    protocolVersion: null,
    message: null
  }
}

export function buildCopilotSnapshot(raw: RawCopilotQuotaResult, now: number, planOverride: string): CopilotUsageSnapshot {
  const premium = raw.quotaSnapshots ? raw.quotaSnapshots[PREMIUM_QUOTA_KEY] : undefined
  const base = { ...createEmptyCopilotSnapshot(now), protocolVersion: raw.protocolVersion }

  if (!premium || premium.isUnlimitedEntitlement === true || !isFiniteNumber(premium.entitlementRequests) || premium.entitlementRequests <= 0) {
    return { ...base, planName: planOverride || null }
  }

  const entitlement = premium.entitlementRequests
  const remainingPercent = isFiniteNumber(premium.remainingPercentage)
    ? clamp(premium.remainingPercentage, 0, 100)
    : isFiniteNumber(premium.usedRequests)
      ? clamp(100 - (premium.usedRequests / entitlement) * 100, 0, 100)
      : null
  const usedCredits = remainingPercent === null ? null : round1((entitlement * (100 - remainingPercent)) / 100)
  const remainingCredits = usedCredits === null ? null : round1(Math.max(0, entitlement - usedCredits))

  return {
    ...base,
    availability: "ready",
    planName: planOverride || deriveCopilotPlanName(entitlement),
    entitlement: entitlement,
    usedCredits: usedCredits,
    remainingCredits: remainingCredits,
    remainingPercent: remainingPercent,
    overage: isFiniteNumber(premium.overage) ? premium.overage : null,
    resetsAt: resolveCopilotResetAt(premium.resetDate, now)
  }
}

const PLAN_BY_ENTITLEMENT: Record<number, string> = {
  200: "Copilot Student",
  1500: "Copilot Pro",
  7000: "Copilot Pro+",
  20000: "Copilot Max"
}

export function deriveCopilotPlanName(entitlement: number): string {
  return PLAN_BY_ENTITLEMENT[entitlement] || "Copilot"
}

/** AI credit allowances reset at 00:00:00 UTC on the first day of each calendar month. */
export function nextMonthlyResetUtc(now: number): number {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 0, 0, 0, 0) / 1000
}

/**
 * Uses the runtime's resetDate only when it is clearly in the future. Some CLI builds
 * report the query time instead of the reset time, so anything within an hour of "now"
 * (or in the past) falls back to the documented monthly reset.
 */
export function resolveCopilotResetAt(resetDate: string | undefined, now: number): number {
  if (typeof resetDate === "string" && resetDate.length > 0) {
    const parsed = Date.parse(resetDate)
    if (Number.isFinite(parsed) && parsed - now > RESET_DATE_MIN_LEAD_MS) {
      return Math.floor(parsed / 1000)
    }
  }
  return nextMonthlyResetUtc(now)
}

export function formatLocalDateTime(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000)
  return pad2(date.getDate()) + "/" + pad2(date.getMonth() + 1) + " " + pad2(date.getHours()) + ":" + pad2(date.getMinutes())
}

export function formatCredits(value: number | null): string {
  if (value === null) {
    return "?"
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

interface CopilotSettings {
  cliPath: string
  planName: string
}

async function readCopilotSettings(ctx: Context, api: PublicAPI): Promise<CopilotSettings> {
  return {
    cliPath: await readSetting(ctx, api, "copilotCliPath"),
    planName: await readSetting(ctx, api, "copilotPlanName")
  }
}

async function readSetting(ctx: Context, api: PublicAPI, key: string): Promise<string> {
  if (typeof api.GetSetting !== "function") {
    return ""
  }
  try {
    const value = await api.GetSetting(ctx, key)
    return typeof value === "string" ? value.trim() : ""
  } catch {
    return ""
  }
}

/** Resolves how to start the installed Copilot CLI. Prefers running the npm package's JS entry with node. */
export function resolveCopilotLaunchSpecs(
  cliPath: string,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  nodePath: string = process.execPath,
  exists: (path: string) => boolean = existsSync
): CopilotLaunchSpec[] {
  const baseArgs = ["--headless", "--no-auto-update", "--stdio", "--log-level", "error"]
  const fromPath = (path: string): CopilotLaunchSpec => {
    if (/\.(c|m)?js$/i.test(path)) {
      return { command: nodePath, args: [path, ...baseArgs], shell: false }
    }
    if (/\.(cmd|bat)$/i.test(path)) {
      return { command: quoteForShell(path), args: baseArgs, shell: true }
    }
    return { command: path, args: baseArgs, shell: false }
  }

  if (cliPath.length > 0) {
    return [fromPath(cliPath)]
  }

  const specs: CopilotLaunchSpec[] = []
  if (platform === "win32") {
    const appData = env.APPDATA && env.APPDATA.length > 0 ? env.APPDATA : ""
    if (appData.length > 0) {
      const loader = join(appData, "npm", "node_modules", "@github", "copilot", "npm-loader.js")
      if (exists(loader)) {
        specs.push(fromPath(loader))
      }
      const cmd = join(appData, "npm", "copilot.cmd")
      if (exists(cmd)) {
        specs.push(fromPath(cmd))
      }
    }
    specs.push({ command: "copilot.cmd", args: baseArgs, shell: true })
  } else {
    specs.push({ command: "copilot", args: baseArgs, shell: false })
  }
  return specs
}

function quoteForShell(path: string): string {
  return /\s/.test(path) && !/^".*"$/.test(path) ? '"' + path + '"' : path
}

export async function fetchCopilotQuotaFromCli(options: CopilotFetchOptions): Promise<RawCopilotQuotaResult> {
  const specs = resolveCopilotLaunchSpecs(options.cliPath)
  let lastError: unknown = new CopilotCliError("not-installed", "GitHub Copilot CLI was not found")
  for (const spec of specs) {
    try {
      return await queryCopilotQuota(spec, options.timeoutMs)
    } catch (error) {
      lastError = error
      if (!(error instanceof CopilotCliError) || error.kind !== "not-installed") {
        throw error
      }
    }
  }
  throw lastError
}

/** Runs one connect → account.getQuota → runtime.shutdown exchange and always reaps the process tree. */
export async function queryCopilotQuota(spec: CopilotLaunchSpec, timeoutMs: number): Promise<RawCopilotQuotaResult> {
  const child = spawn(spec.command, spec.args, {
    cwd: tmpdir(),
    stdio: ["pipe", "pipe", "pipe"],
    shell: spec.shell,
    windowsHide: true,
    // On macOS/Linux the npm launcher starts the native runtime as a grandchild. Give the CLI
    // its own process group so cleanup can signal the whole tree (see killProcessGroup).
    detached: process.platform !== "win32",
    env: process.env
  })
  let stderr = ""
  child.stderr?.on("data", chunk => {
    stderr = (stderr + String(chunk)).slice(-2000)
  })
  child.stdin?.on("error", () => undefined)

  const spawnFailure = new Promise<never>((_, reject) => {
    child.once("error", error => {
      const code = (error as NodeJS.ErrnoException).code
      reject(code === "ENOENT" ? new CopilotCliError("not-installed", "GitHub Copilot CLI was not found") : error)
    })
    child.once("exit", code => {
      const detail = summarizeStderr(stderr)
      if (spec.shell && code === 1 && /not recognized|cannot find/i.test(stderr)) {
        reject(new CopilotCliError("not-installed", "GitHub Copilot CLI was not found"))
        return
      }
      reject(new Error("Copilot CLI exited early (code " + String(code) + ")" + (detail ? ": " + detail : "")))
    })
  })
  spawnFailure.catch(() => undefined)

  let connection: MessageConnection | null = null
  let deadline: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(new Error("Copilot CLI did not answer within " + Math.round(timeoutMs / 1000) + "s")), timeoutMs)
  })
  timeout.catch(() => undefined)

  try {
    if (!child.stdout || !child.stdin) {
      throw new Error("Copilot CLI stdio is unavailable")
    }
    connection = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin))
    connection.onRequest(() => null)
    connection.onNotification(() => undefined)
    connection.onError(() => undefined)
    connection.listen()
    const conn = connection

    const connectResult = await Promise.race([conn.sendRequest<{ protocolVersion?: number }>("connect", { supportedTaskKinds: ["agent", "client", "shell"] }), spawnFailure, timeout])
    const protocolVersion = connectResult && isFiniteNumber(connectResult.protocolVersion) ? connectResult.protocolVersion : null
    if (protocolVersion === null || SUPPORTED_COPILOT_PROTOCOL_VERSIONS.indexOf(protocolVersion) < 0) {
      throw new CopilotCliError("unsupported-protocol", "Copilot CLI protocol v" + String(protocolVersion) + " is not supported (supported: v" + SUPPORTED_COPILOT_PROTOCOL_VERSIONS.join(", v") + ")")
    }

    let quota: { quotaSnapshots?: Record<string, RawCopilotQuotaSnapshot | undefined> }
    try {
      quota = await Promise.race([conn.sendRequest<{ quotaSnapshots?: Record<string, RawCopilotQuotaSnapshot | undefined> }>("account.getQuota", {}), spawnFailure, timeout])
    } catch (error) {
      const message = toErrorMessage(error)
      if (/auth|login|sign.?in|unauthori[sz]ed|401/i.test(message)) {
        throw new CopilotCliError("not-signed-in", "Copilot CLI is not signed in (run copilot login)")
      }
      throw error
    }

    return { protocolVersion: protocolVersion, quotaSnapshots: quota && quota.quotaSnapshots ? quota.quotaSnapshots : {} }
  } finally {
    if (deadline !== null) {
      clearTimeout(deadline)
    }
    await shutdownCopilotCli(child, connection)
  }
}

async function shutdownCopilotCli(child: ChildProcess, connection: MessageConnection | null): Promise<void> {
  if (connection !== null) {
    if (isRunning(child)) {
      await withTimeout(connection.sendRequest("runtime.shutdown"), GRACEFUL_STEP_TIMEOUT_MS).catch(() => undefined)
    }
    try {
      connection.dispose()
    } catch {
      // already closed
    }
  }

  if (isRunning(child)) {
    try {
      child.stdin?.end()
    } catch {
      // stdin already closed
    }
    await waitForExit(child, GRACEFUL_STEP_TIMEOUT_MS)
  }

  // The npm loader starts the native runtime as a grandchild, so always reap the whole tree.
  if (process.platform === "win32") {
    if (isRunning(child)) {
      await killProcessTree(child)
    }
  } else {
    // Even after a graceful launcher exit, a descendant may still hold the process group.
    await killProcessGroup(child)
  }
}

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (!isRunning(child)) {
    return Promise.resolve(true)
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit)
      resolve(false)
    }, ms)
    const onExit = () => {
      clearTimeout(timer)
      resolve(true)
    }
    child.once("exit", onExit)
  })
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) {
    return
  }
  if (process.platform === "win32") {
    await new Promise<void>(resolve => {
      execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => resolve())
    })
    await waitForExit(child, GRACEFUL_STEP_TIMEOUT_MS)
  } else {
    await killProcessGroup(child)
  }
}

/**
 * Unix: the CLI was spawned with `detached: true`, so its pid is also its process group id.
 * Send SIGTERM to the whole group, then SIGKILL whatever is left after a short grace period.
 */
async function killProcessGroup(child: ChildProcess, graceMs: number = UNIX_KILL_GRACE_MS): Promise<void> {
  const pid = child.pid
  if (pid === undefined || !signalProcessGroup(pid, 0)) {
    return
  }
  signalProcessGroup(pid, "SIGTERM")
  await waitForExit(child, graceMs)
  if (signalProcessGroup(pid, 0)) {
    await delay(isRunning(child) ? 0 : Math.min(graceMs, 250))
    signalProcessGroup(pid, "SIGKILL")
  }
  if (isRunning(child)) {
    try {
      child.kill("SIGKILL")
    } catch {
      // already gone
    }
  }
  await waitForExit(child, GRACEFUL_STEP_TIMEOUT_MS)
}

/** Returns false when the group no longer exists (ESRCH) or cannot be signalled. */
function signalProcessGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal)
    return true
  } catch {
    return false
  }
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve()
  }
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer)
    }
  })
}

function summarizeStderr(stderr: string): string {
  return redactSecrets(stderr.replace(/\s+/g, " ").trim()).slice(-300)
}

export function redactSecrets(text: string): string {
  return text.replace(/\b(gh[opsur]_|github_pat_)[A-Za-z0-9_]+/g, "$1***")
}

function toErrorMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error))
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function pad2(value: number): string {
  return value < 10 ? "0" + String(value) : String(value)
}
