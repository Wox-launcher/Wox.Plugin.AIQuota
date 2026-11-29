import { Context, PublicAPI, Query } from "@wox-launcher/wox-plugin"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import { CachedClaudeUsageProvider, createEmptyClaudeSnapshot } from "./claude-usage"
import { CachedCodexUsageProvider, createEmptyCodexSnapshot } from "./codex-usage"
import {
  buildCopilotSnapshot,
  CopilotCliError,
  CopilotUsageProvider,
  formatLocalDateTime,
  nextMonthlyResetUtc,
  queryCopilotQuota,
  RawCopilotQuotaResult,
  redactSecrets,
  resolveCopilotLaunchSpecs,
  resolveCopilotResetAt
} from "./copilot-usage"
import { CachedCursorUsageProvider, createEmptyCursorSnapshot } from "./cursor-usage"
import { CachedGrokUsageProvider, createEmptyGrokSnapshot } from "./grok-usage"
import { CachedAntigravityUsageProvider } from "./antigravity-usage"
import { AIQuotaPlugin, resolveUsageFilter } from "./index"

const NOW = Date.parse("2026-11-29T11:51:47.864Z")
const DEC_FIRST_UTC = Date.parse("2026-12-01T00:00:00Z") / 1000

// Shape observed from Copilot CLI 1.0.117 (protocol v4) on a Copilot Student account.
const studentQuota: RawCopilotQuotaResult = {
  protocolVersion: 4,
  quotaSnapshots: {
    chat: { isUnlimitedEntitlement: true, entitlementRequests: 0, usedRequests: 0, remainingPercentage: 100, overage: 0, resetDate: "2026-11-29T11:51:47.864Z" },
    completions: { isUnlimitedEntitlement: true, entitlementRequests: 0, usedRequests: 0, remainingPercentage: 100, overage: 0, resetDate: "2026-11-29T11:51:47.864Z" },
    premium_interactions: { isUnlimitedEntitlement: false, entitlementRequests: 200, usedRequests: 1, remainingPercentage: 99.7, overage: 0, resetDate: "2026-11-29T11:51:47.864Z" }
  }
}

afterEach(() => jest.restoreAllMocks())

describe("snapshot mapping", () => {
  test("maps the Student allowance with precise credits and a computed monthly reset", () => {
    const snapshot = buildCopilotSnapshot(studentQuota, NOW, "")
    expect(snapshot).toMatchObject({
      availability: "ready",
      planName: "Copilot Student",
      entitlement: 200,
      usedCredits: 0.6,
      remainingCredits: 199.4,
      remainingPercent: 99.7,
      overage: 0,
      resetsAt: DEC_FIRST_UTC,
      protocolVersion: 4
    })
  })

  test("honours a plan label override and a resetDate that is clearly in the future", () => {
    const quota: RawCopilotQuotaResult = {
      protocolVersion: 4,
      quotaSnapshots: { premium_interactions: { entitlementRequests: 1500, remainingPercentage: 40, resetDate: "2026-12-01T00:00:00Z" } }
    }
    const snapshot = buildCopilotSnapshot(quota, NOW, "Meu plano")
    expect(snapshot.planName).toBe("Meu plano")
    expect(snapshot.usedCredits).toBe(900)
    expect(snapshot.remainingCredits).toBe(600)
    expect(snapshot.resetsAt).toBe(DEC_FIRST_UTC)
    expect(buildCopilotSnapshot({ ...quota, quotaSnapshots: { premium_interactions: { entitlementRequests: 1500, remainingPercentage: 40 } } }, NOW, "").planName).toBe("Copilot Pro")
  })

  test("falls back to usedRequests when remainingPercentage is missing", () => {
    const snapshot = buildCopilotSnapshot({ protocolVersion: 4, quotaSnapshots: { premium_interactions: { entitlementRequests: 200, usedRequests: 50 } } }, NOW, "")
    expect(snapshot.remainingPercent).toBe(75)
    expect(snapshot.usedCredits).toBe(50)
  })

  test("ignores unlimited chat/completions and reports no quota when the credit bucket is absent", () => {
    const quota: RawCopilotQuotaResult = { protocolVersion: 4, quotaSnapshots: { chat: studentQuota.quotaSnapshots.chat } }
    expect(buildCopilotSnapshot(quota, NOW, "").availability).toBe("no-quota")
    const unlimited: RawCopilotQuotaResult = { protocolVersion: 4, quotaSnapshots: { premium_interactions: { isUnlimitedEntitlement: true, entitlementRequests: -1 } } }
    expect(buildCopilotSnapshot(unlimited, NOW, "").availability).toBe("no-quota")
  })

  test("computes the next first-of-month reset in UTC, including the year rollover", () => {
    expect(nextMonthlyResetUtc(Date.parse("2026-12-31T23:59:59Z"))).toBe(Date.parse("2027-01-01T00:00:00Z") / 1000)
    expect(nextMonthlyResetUtc(Date.parse("2026-12-01T00:00:00Z"))).toBe(Date.parse("2027-01-01T00:00:00Z") / 1000)
    expect(resolveCopilotResetAt("2026-11-29T12:10:00Z", NOW)).toBe(DEC_FIRST_UTC)
    expect(resolveCopilotResetAt("not a date", NOW)).toBe(DEC_FIRST_UTC)
  })

  test("formats local reset time and redacts token-like strings", () => {
    expect(formatLocalDateTime(DEC_FIRST_UTC)).toMatch(/^\d{2}\/\d{2} \d{2}:\d{2}$/)
    expect(redactSecrets("bad gho_abcDEF123 and github_pat_11AA_bb")).toBe("bad gho_*** and github_pat_***")
  })
})

describe("launch resolution", () => {
  test("prefers the npm loader run with node, then copilot.cmd", () => {
    const env = { APPDATA: "C:\\Users\\me\\AppData\\Roaming" }
    const specs = resolveCopilotLaunchSpecs("", "win32", env, "C:\\node\\node.exe", () => true)
    expect(specs[0].command).toBe("C:\\node\\node.exe")
    expect(specs[0].args[0]).toMatch(/npm-loader\.js$/)
    expect(specs[0].args).toEqual(expect.arrayContaining(["--headless", "--no-auto-update", "--stdio"]))
    expect(specs[1]).toMatchObject({ shell: true })
    expect(specs[1].command).toMatch(/copilot\.cmd$/)
  })

  test("uses a configured path and quotes .cmd paths with spaces", () => {
    expect(resolveCopilotLaunchSpecs("F:\\My Tools\\copilot.cmd", "win32", {}, "node", () => false)).toEqual([
      { command: '"F:\\My Tools\\copilot.cmd"', args: ["--headless", "--no-auto-update", "--stdio", "--log-level", "error"], shell: true }
    ])
    expect(resolveCopilotLaunchSpecs("/opt/copilot", "linux", {}, "node", () => false)[0]).toMatchObject({ command: "/opt/copilot", shell: false })
  })
})

describe("on-demand provider", () => {
  const ctx = {} as Context
  const api = { GetSetting: jest.fn().mockResolvedValue("") } as unknown as PublicAPI

  test("caches for the TTL, dedupes concurrent queries and forces on refresh", async () => {
    let now = NOW
    let release: (() => void) | null = null
    const fetcher = jest.fn().mockImplementation(
      () =>
        new Promise<RawCopilotQuotaResult>(resolve => {
          release = () => resolve(studentQuota)
        })
    )
    const provider = new CopilotUsageProvider(fetcher, () => now, 90000)
    const first = provider.getSnapshot(ctx, api)
    const second = provider.getSnapshot(ctx, api)
    await new Promise(resolve => setImmediate(resolve))
    expect(fetcher).toHaveBeenCalledTimes(1)
    release!()
    expect((await first).usedCredits).toBe(0.6)
    expect(await second).toBe(await first)

    fetcher.mockResolvedValue(studentQuota)
    now += 60000
    await provider.getSnapshot(ctx, api)
    expect(fetcher).toHaveBeenCalledTimes(1)
    now += 31000
    await provider.getSnapshot(ctx, api)
    expect(fetcher).toHaveBeenCalledTimes(2)
    await provider.refresh(ctx, api)
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  test("turns CLI errors into a typed snapshot instead of throwing", async () => {
    const provider = new CopilotUsageProvider(jest.fn().mockRejectedValue(new CopilotCliError("unsupported-protocol", "v9")), () => NOW)
    await expect(provider.getSnapshot(ctx, api)).resolves.toMatchObject({ availability: "unsupported-protocol", message: "v9" })
  })
})

describe("plugin integration", () => {
  function makePlugin(copilot: CopilotUsageProvider) {
    const codex = new CachedCodexUsageProvider()
    jest.spyOn(codex, "start").mockResolvedValue(undefined)
    jest.spyOn(codex, "getSnapshot").mockResolvedValue(createEmptyCodexSnapshot())
    const cursor = new CachedCursorUsageProvider()
    jest.spyOn(cursor, "start").mockResolvedValue(undefined)
    jest.spyOn(cursor, "getSnapshot").mockResolvedValue(createEmptyCursorSnapshot())
    const grok = new CachedGrokUsageProvider()
    jest.spyOn(grok, "start").mockResolvedValue(undefined)
    jest.spyOn(grok, "getSnapshot").mockResolvedValue(createEmptyGrokSnapshot())
    const claude = new CachedClaudeUsageProvider()
    jest.spyOn(claude, "start").mockResolvedValue(undefined)
    jest.spyOn(claude, "getSnapshot").mockResolvedValue(createEmptyClaudeSnapshot())
    jest.spyOn(CachedAntigravityUsageProvider.prototype, "start").mockImplementation(() => {})
    jest.spyOn(CachedAntigravityUsageProvider.prototype, "getSnapshot").mockReturnValue({ status: "app_not_running" })
    return new AIQuotaPlugin(codex, cursor, grok, claude, copilot)
  }

  const query: Query = {
    Id: "q",
    Type: "input",
    RawQuery: "quota copilot",
    Search: "",
    Command: "copilot",
    Selection: { Type: "text", Text: "", FilePaths: [] },
    Env: { ActiveWindowTitle: "", ActiveWindowPid: 0, ActiveWindowIcon: { ImageType: "relative", ImageData: "" }, ActiveBrowserUrl: "" },
    IsGlobalQuery: () => false
  }

  test("does not query Copilot at init and renders the credits row on demand", async () => {
    jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-29T12:00:00Z"))
    const fetcher = jest.fn().mockResolvedValue(studentQuota)
    const plugin = makePlugin(new CopilotUsageProvider(fetcher, () => NOW))
    const ctx = {} as Context
    const api = { GetSetting: jest.fn().mockResolvedValue("") } as unknown as PublicAPI
    await plugin.init(ctx, { API: api, PluginDirectory: "" })
    expect(fetcher).not.toHaveBeenCalled()

    const rows = await plugin.query(ctx, query)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ Id: "copilot-usage-credits", Group: "Copilot", GroupScore: 75 })
    expect(rows[0].SubTitle).toMatch(/^Copilot Student · 0\.6 \/ 200 used \(0\.3%\) · 199\.4 left · reset in 1d 12h \(\d{2}\/\d{2} \d{2}:\d{2}\)$/)
    expect(rows[0].Tails?.[0].Image?.ImageData).toContain("Credits 100%")

    await plugin.query(ctx, { ...query, RawQuery: "quota copilot refresh", Search: "refresh" })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  test("hides an unavailable Copilot from the bare overview but explains it for quota copilot", async () => {
    const fetcher = jest.fn().mockRejectedValue(new CopilotCliError("not-installed", "GitHub Copilot CLI was not found"))
    const plugin = makePlugin(new CopilotUsageProvider(fetcher, () => NOW))
    const ctx = {} as Context
    const api = { GetSetting: jest.fn().mockResolvedValue("") } as unknown as PublicAPI
    await plugin.init(ctx, { API: api, PluginDirectory: "" })
    await expect(plugin.query(ctx, { ...query, Command: undefined, RawQuery: "quota" })).resolves.toEqual([])
    const rows = await plugin.query(ctx, query)
    expect(rows[0].SubTitle).toBe("GitHub Copilot CLI is not installed on this machine")
  })

  test("resolves the copilot filter from the command or the search text", () => {
    expect(resolveUsageFilter({ Search: "", Command: "copilot" })).toBe("copilot")
    expect(resolveUsageFilter({ Search: "copilot refresh" })).toBe("copilot")
  })
})

describe("JSON-RPC client against a fake Copilot CLI", () => {
  let dir: string
  const jsonrpc = join(__dirname, "..", "node_modules", "vscode-jsonrpc", "lib", "node", "main.js").replace(/\\/g, "\\\\")
  const fake = (protocolVersion: number, hang = false) => `
const rpc = require("${jsonrpc}");
const conn = rpc.createMessageConnection(new rpc.StreamMessageReader(process.stdin), new rpc.StreamMessageWriter(process.stdout));
conn.onRequest("connect", () => ({ ok: true, protocolVersion: ${protocolVersion} }));
conn.onRequest("account.getQuota", () => (${hang ? "new Promise(() => {})" : JSON.stringify({ quotaSnapshots: studentQuota.quotaSnapshots })}));
conn.onRequest("runtime.shutdown", () => { setTimeout(() => process.exit(0), 10); return null; });
conn.listen();
setInterval(() => {}, 1000);
`
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "copilot-fake-"))
    writeFileSync(join(dir, "ok.js"), fake(4))
    writeFileSync(join(dir, "v9.js"), fake(9))
    writeFileSync(join(dir, "hang.js"), fake(4, true))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const spec = (file: string) => ({ command: process.execPath, args: [join(dir, file)], shell: false })

  test("connects, reads the quota and shuts the CLI down", async () => {
    const result = await queryCopilotQuota(spec("ok.js"), 5000)
    expect(result.protocolVersion).toBe(4)
    expect(result.quotaSnapshots.premium_interactions?.entitlementRequests).toBe(200)
  })

  test("rejects unsupported protocol versions with a clear error", async () => {
    await expect(queryCopilotQuota(spec("v9.js"), 5000)).rejects.toMatchObject({ kind: "unsupported-protocol", message: expect.stringContaining("v9 is not supported") })
  })

  test("times out and kills a CLI that never answers", async () => {
    const started = Date.now()
    await expect(queryCopilotQuota(spec("hang.js"), 800)).rejects.toThrow("did not answer within")
    expect(Date.now() - started).toBeLessThan(8000)
  }, 15000)

  const linuxOnly = process.platform === "linux" ? test : test.skip

  linuxOnly(
    "kills the launcher and its unresponsive runtime grandchild after a timeout",
    async () => {
      // Mirrors the npm launcher: it starts the real runtime as a child, never answers, and both ignore SIGTERM.
      const pidFile = join(dir, "pids.json")
      writeFileSync(
        join(dir, "launcher.js"),
        `
const { spawn } = require("child_process");
const fs = require("fs");
process.on("SIGTERM", () => {});
const runtime = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ launcher: process.pid, runtime: runtime.pid }));
process.stdin.resume();
setInterval(() => {}, 1000);
`
      )
      const isAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0)
        } catch {
          return false
        }
        try {
          // A zombie still answers signal 0; treat it as gone.
          return !/^\d+ \(.*\) Z /.test(readFileSync("/proc/" + pid + "/stat", "utf8"))
        } catch {
          return false
        }
      }

      await expect(queryCopilotQuota(spec("launcher.js"), 800)).rejects.toThrow("did not answer within")
      const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { launcher: number; runtime: number }
      const deadline = Date.now() + 3000
      while ((isAlive(pids.launcher) || isAlive(pids.runtime)) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(isAlive(pids.launcher)).toBe(false)
      expect(isAlive(pids.runtime)).toBe(false)
    },
    15000
  )

  linuxOnly(
    "reaps a runtime left behind after a graceful launcher exit",
    async () => {
      const pidFile = join(dir, "orphan.json")
      writeFileSync(
        join(dir, "orphaning.js"),
        fake(4).replace(
          "conn.listen();",
          `const { spawn } = require("child_process");
const runtime = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("fs").writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ runtime: runtime.pid }));
conn.listen();`
        )
      )
      await expect(queryCopilotQuota(spec("orphaning.js"), 5000)).resolves.toMatchObject({ protocolVersion: 4 })
      const { runtime } = JSON.parse(readFileSync(pidFile, "utf8")) as { runtime: number }
      const deadline = Date.now() + 3000
      let alive = true
      while (alive && Date.now() < deadline) {
        try {
          process.kill(runtime, 0)
          alive = !/^\d+ \(.*\) Z /.test(readFileSync("/proc/" + runtime + "/stat", "utf8"))
        } catch {
          alive = false
        }
        if (alive) {
          await new Promise(resolve => setTimeout(resolve, 50))
        }
      }
      expect(alive).toBe(false)
    },
    15000
  )

  test("reports a missing executable as not installed", async () => {
    await expect(queryCopilotQuota({ command: join(dir, "missing-copilot"), args: [], shell: false }, 2000)).rejects.toMatchObject({ kind: "not-installed" })
  })
})
