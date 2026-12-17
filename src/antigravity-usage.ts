import { Context, PublicAPI } from "@wox-launcher/wox-plugin"
import { homedir } from "os"
import { join } from "path"

import { runExecFile } from "./sqlite"

const CLI_TIMEOUT_MS = 15000

interface AntigravityBucket {
  id: string
  group: string
  window: string
  remainingPercent: number
  resetsAt: number | null
}

export type AntigravitySnapshot = { status: "ready"; fetchedAt: number; buckets: AntigravityBucket[] } | { status: "cli_not_found" | "no_live_data" }

export class CachedAntigravityUsageProvider {
  private snapshot: AntigravitySnapshot | null = null
  private inflight: Promise<AntigravitySnapshot> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null

  start(ctx: Context, api: PublicAPI): void {
    void this.refresh(ctx, api)
  }

  getSnapshot(): AntigravitySnapshot | null {
    return this.snapshot
  }

  refresh(ctx: Context, api: PublicAPI): Promise<AntigravitySnapshot> {
    if (this.inflight !== null) {
      return this.inflight
    }

    if (this.timer !== null) {
      clearTimeout(this.timer)
    }
    this.inflight = (async () => {
      const snapshot = await fetchAntigravityUsage()
      this.snapshot = snapshot
      const delay = await readRefreshDelay(ctx, api)
      this.timer = setTimeout(() => this.start(ctx, api), delay)
      this.timer.unref()
      return snapshot
    })().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }
}

async function readRefreshDelay(ctx: Context, api: PublicAPI): Promise<number> {
  try {
    const seconds = Number(await api.GetSetting(ctx, "cacheTtlSeconds"))
    if (Number.isInteger(seconds) && seconds > 0 && seconds <= 2147483) {
      return seconds * 1000
    }
  } catch {
    // Wox settings can be temporarily unavailable.
  }
  return 180000
}

async function fetchAntigravityUsage(): Promise<AntigravitySnapshot> {
  const windows = process.platform === "win32"
  const executable = windows ? "agy.exe" : "agy"
  // GUI launchers may not inherit the directory added to PATH by the CLI installer.
  const installDir = windows ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "agy", "bin") : join(homedir(), ".local", "bin")
  // Disable agy's 15-minute background auto-updater: on Windows it spawns a detached console subprocess that flashes a terminal window.
  const env: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" }
  for (const command of [executable, join(installDir, executable)]) {
    try {
      const { stdout } = await runExecFile(command, ["usage", "--json"], CLI_TIMEOUT_MS, { env })
      return readAntigravityUsage(JSON.parse(stdout))
    } catch (error) {
      if (asRecord(error)?.code !== "ENOENT") {
        return { status: "no_live_data" }
      }
    }
  }
  return { status: "cli_not_found" }
}

export function readAntigravityUsage(value: unknown): AntigravitySnapshot {
  const report = asRecord(value)
  const command = asRecord(report?.command)
  const groups = asRecord(command?.data)?.groups
  if (report?.status !== "SUCCESS" || command?.name !== "usage" || !Array.isArray(groups)) {
    return { status: "no_live_data" }
  }

  const buckets: AntigravityBucket[] = []
  const seen = new Set<string>()
  for (const entry of groups) {
    const group = asRecord(entry)
    const name = group?.name
    if (typeof name !== "string" || name.trim() === "" || !Array.isArray(group?.buckets)) {
      continue
    }
    for (const entry of group.buckets) {
      const bucket = asRecord(entry)
      const id = bucket?.id
      const fraction = bucket?.remaining_fraction
      if (typeof id !== "string" || id.trim() === "" || seen.has(id) || bucket?.disabled === true || typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        continue
      }
      const reset = typeof bucket?.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN
      buckets.push({
        id,
        group: name.trim(),
        window: typeof bucket?.window === "string" ? bucket.window : "",
        remainingPercent: fraction * 100,
        resetsAt: Number.isFinite(reset) ? Math.floor(reset / 1000) : null
      })
      seen.add(id)
    }
  }
  return buckets.length > 0 ? { status: "ready", fetchedAt: Date.now(), buckets } : { status: "no_live_data" }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}
