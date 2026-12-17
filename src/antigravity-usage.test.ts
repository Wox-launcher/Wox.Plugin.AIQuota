import { Context, PublicAPI, Query } from "@wox-launcher/wox-plugin"

import { CachedAntigravityUsageProvider, readAntigravityUsage } from "./antigravity-usage"
import { CachedClaudeUsageProvider, createEmptyClaudeSnapshot } from "./claude-usage"
import { CachedCodexUsageProvider, createEmptyCodexSnapshot } from "./codex-usage"
import { CachedCursorUsageProvider, createEmptyCursorSnapshot } from "./cursor-usage"
import { CachedGrokUsageProvider, createEmptyGrokSnapshot } from "./grok-usage"
import { AIQuotaPlugin } from "./index"
import * as cli from "./sqlite"

const resetTime = "2026-11-26T02:00:00Z"
const report = {
  status: "SUCCESS",
  response: "Gemini Models\tFive Hour Limit Remaining\t0%",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: resetTime },
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.625 }
          ]
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-5h", window: "5h", remaining_fraction: 1, disabled: true },
            { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "invalid" },
            { id: "invalid", remaining_fraction: 2 },
            { id: "unknown" }
          ]
        }
      ]
    }
  }
}

afterEach(() => jest.restoreAllMocks())

test("reads enabled quota windows, including an exhausted bucket", () => {
  expect(readAntigravityUsage(report)).toEqual({
    status: "ready",
    fetchedAt: expect.any(Number),
    buckets: [
      { id: "gemini-5h", group: "Gemini Models", window: "5h", remainingPercent: 0, resetsAt: Date.parse(resetTime) / 1000 },
      { id: "gemini-weekly", group: "Gemini Models", window: "weekly", remainingPercent: 62.5, resetsAt: null },
      { id: "3p-weekly", group: "Claude and GPT models", window: "weekly", remainingPercent: 100, resetsAt: null }
    ]
  })
  expect(readAntigravityUsage({ ...report, status: "ERROR" })).toEqual({ status: "no_live_data" })
})

test("refreshes from the official CLI and tries its install directory when missing from PATH", async () => {
  jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-26T00:00:00Z"))
  const missing = Object.assign(new Error("Command not found"), { code: "ENOENT" })
  const run = jest
    .spyOn(cli, "runExecFile")
    .mockRejectedValueOnce(missing)
    .mockResolvedValueOnce({ stdout: JSON.stringify(report), stderr: "" })
  const provider = new CachedAntigravityUsageProvider()
  const ctx = {} as Context
  const api = { GetSetting: jest.fn().mockResolvedValue("180") } as unknown as PublicAPI

  await expect(provider.refresh(ctx, api)).resolves.toEqual(readAntigravityUsage(report))
  const executable = process.platform === "win32" ? "agy.exe" : "agy"
  const expectedOptions = expect.objectContaining({
    env: expect.objectContaining({
      AGY_CLI_DISABLE_AUTO_UPDATE: "true"
    })
  })
  expect(run).toHaveBeenNthCalledWith(1, executable, ["usage", "--json"], expect.any(Number), expectedOptions)
  expect(run).toHaveBeenNthCalledWith(2, expect.stringMatching(/[/\\]bin[/\\]agy(?:\.exe)?$/), ["usage", "--json"], expect.any(Number), expectedOptions)

  run.mockClear().mockRejectedValue(missing)
  await expect(provider.refresh(ctx, api)).resolves.toEqual({ status: "cli_not_found" })
  expect(run).toHaveBeenCalledTimes(2)

  run.mockClear().mockRejectedValueOnce(Object.assign(new Error("Not signed in"), { code: 1 }))
  await expect(provider.refresh(ctx, api)).resolves.toEqual({ status: "no_live_data" })
  expect(run).toHaveBeenCalledTimes(1)

  run.mockResolvedValueOnce({ stdout: "invalid JSON", stderr: "" })
  await expect(provider.refresh(ctx, api)).resolves.toEqual({ status: "no_live_data" })
})

test("renders Antigravity in the overview and directs explicit refreshes to its provider", async () => {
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
  const fetchedAt = Date.parse("2026-11-26T00:00:00Z")
  const clock = jest.spyOn(Date, "now").mockReturnValue(fetchedAt)
  const snapshot = jest.spyOn(CachedAntigravityUsageProvider.prototype, "getSnapshot").mockReturnValue(readAntigravityUsage(report))
  const refresh = jest.spyOn(CachedAntigravityUsageProvider.prototype, "refresh").mockResolvedValue({ status: "cli_not_found" })
  const plugin = new AIQuotaPlugin(codex, cursor, grok, claude)
  const ctx = {} as Context
  const api = { GetSetting: jest.fn().mockResolvedValue("false") } as unknown as PublicAPI
  await plugin.init(ctx, { API: api, PluginDirectory: "" })

  const overview: Query = {
    Id: "overview",
    Type: "input",
    RawQuery: "quota",
    Search: "",
    Selection: { Type: "text", Text: "", FilePaths: [] },
    Env: { ActiveWindowTitle: "", ActiveWindowPid: 0, ActiveWindowIcon: { ImageType: "relative", ImageData: "" }, ActiveBrowserUrl: "" },
    IsGlobalQuery: () => false
  }
  const rows = await plugin.query(ctx, overview)
  expect(rows.map(row => row.Id)).toEqual(["antigravity-usage-gemini-5h", "antigravity-usage-gemini-weekly", "antigravity-usage-3p-weekly"])
  expect(rows[0].SubTitle).toBe("5H reset in 2h")
  expect(rows[0].Tails?.[0].Image?.ImageData).toContain("5H 0%")

  clock.mockReturnValue(fetchedAt + 60_000)
  const instances = [{ WidgetId: "service-quota", InstanceId: "antigravity", Settings: { service: "antigravity" } }]
  const widget = await plugin.getWidgetSnapshots(ctx, { Reason: "open", Instances: instances })
  expect(widget.Snapshots[0].UpdatedAtMs).toBe(fetchedAt)
  expect(widget.Snapshots[0].Gauges?.map(gauge => gauge.Label)).toEqual(["5H · Gemini", "Week · Gemini", "Week · Claude and GPT"])

  api.GetSetting = jest.fn().mockResolvedValue("true")
  const explicit = await plugin.query(ctx, { ...overview, RawQuery: "quota antigravity", Command: "antigravity" })
  expect(explicit[0].Tails?.[0].Image?.ImageData).toContain("5H 100%")

  const unavailable = await plugin.query(ctx, { ...overview, RawQuery: "quota antigravity refresh", Search: "antigravity refresh" })
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(unavailable[0].SubTitle).toBe("Install Antigravity CLI v1.5.22 or later to see your quota")
  snapshot.mockReturnValue({ status: "cli_not_found" })
  await expect(plugin.query(ctx, overview)).resolves.toEqual([])

  refresh.mockResolvedValue(readAntigravityUsage(report))
  await expect(plugin.query(ctx, { ...overview, Command: "antigravity" })).resolves.toHaveLength(3)
  const refreshedWidget = await plugin.getWidgetSnapshots(ctx, { Reason: "manual", Instances: instances })
  expect(refreshedWidget.Snapshots[0].UpdatedAtMs).toBe(fetchedAt + 60_000)
})
