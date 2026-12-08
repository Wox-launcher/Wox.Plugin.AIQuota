import { Context, PublicAPI, Query, WoxImage } from "@wox-launcher/wox-plugin"

import { CachedAntigravityUsageProvider } from "./antigravity-usage"
import { ClaudeUsageProvider, ClaudeUsageSnapshot } from "./claude-usage"
import { CodexUsageSnapshot, UsageProvider } from "./codex-usage"
import { CopilotUsageProvider, CopilotUsageSnapshot } from "./copilot-usage"
import { CursorUsageProvider, CursorUsageSnapshot } from "./cursor-usage"
import { GrokUsageProvider, GrokUsageSnapshot } from "./grok-usage"
import { AIQuotaPlugin } from "./index"

const ctx = {} as Context
const env = { ActiveWindowTitle: "", ActiveWindowPid: 0, ActiveBrowserUrl: "", ActiveWindowIcon: { ImageType: "relative", ImageData: "" } as WoxImage }
const baseQuery: Query = {
  Id: "q1",
  Type: "input",
  RawQuery: "quota",
  Search: "",
  Selection: { Type: "text", Text: "", FilePaths: [] },
  Env: env,
  IsGlobalQuery: () => false
}

function makeApi(): PublicAPI {
  return {
    GetSetting: jest.fn().mockResolvedValue("false"),
    GetTranslation: jest.fn().mockResolvedValue(""),
    Log: jest.fn().mockResolvedValue(undefined)
  } as unknown as PublicAPI
}

function makeCodexSnapshot(usedPercent = 25): CodexUsageSnapshot {
  return {
    fetchedAt: Date.now(),
    availability: "ready",
    source: "app-server",
    userAgent: "Codex",
    account: { mode: "chatgpt", planType: "pro" },
    rateLimits: {
      primary: { usedPercent, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 },
      credits: null,
      planType: "pro"
    },
    local: null,
    warnings: []
  }
}

function makeCursorSnapshot(availability: CursorUsageSnapshot["availability"] = "ready"): CursorUsageSnapshot {
  return {
    fetchedAt: Date.now(),
    availability,
    source: "dashboard",
    planName: "Pro",
    planPrice: null,
    membershipType: "pro",
    email: null,
    billingCycleStart: null,
    billingCycleEnd: Math.floor(Date.now() / 1000) + 86400,
    planUsage:
      availability === "ready"
        ? { usedCents: 100, limitCents: 2000, remainingCents: 1900, includedSpendCents: 100, bonusSpendCents: 0, totalPercentUsed: 10, autoPercentUsed: 5, apiPercentUsed: 12 }
        : null,
    spendLimit: null,
    requestUsage: null,
    sandUsage: availability === "ready" ? { usagePercent: 20, periodStart: null, resetAt: Math.floor(Date.now() / 1000) + 3600 } : null,
    displayMessage: null,
    warnings: availability === "error" ? ["temporary failure"] : []
  }
}

function makeClaudeSnapshot(availability: ClaudeUsageSnapshot["availability"] = "ready"): ClaudeUsageSnapshot {
  return {
    fetchedAt: Date.now(),
    availability,
    source: "oauth",
    planName: "Max",
    windows: availability === "ready" ? [{ kind: "session", label: "5H", usedPercent: 30, resetsAt: Math.floor(Date.now() / 1000) + 3600 }] : [],
    extraUsage: availability === "ready" ? { enabled: true, usedCents: 500, limitCents: 2000, utilization: 25 } : null,
    warnings: availability === "error" ? ["network timeout"] : availability === "unavailable" ? ["not-signed-in"] : []
  }
}

function makeGrokSnapshot(availability: GrokUsageSnapshot["availability"] = "ready"): GrokUsageSnapshot {
  return {
    fetchedAt: Date.now(),
    availability,
    source: "cli-proxy",
    planName: "SuperGrok",
    email: null,
    periodType: "monthly",
    billingCycleStart: null,
    billingCycleEnd: Math.floor(Date.now() / 1000) + 86400,
    creditUsagePercent: availability === "ready" ? 15 : null,
    prepaidBalanceCents: null,
    onDemandUsedCents: null,
    onDemandCapCents: null,
    productUsage: [],
    warnings: availability === "error" ? ["grok error"] : []
  }
}

function makeCopilotSnapshot(availability: CopilotUsageSnapshot["availability"] = "ready"): CopilotUsageSnapshot {
  return {
    fetchedAt: Date.now(),
    availability,
    planName: "Copilot Pro",
    entitlement: availability === "ready" ? 300 : null,
    usedCredits: availability === "ready" ? 30 : null,
    remainingCredits: availability === "ready" ? 270 : null,
    remainingPercent: availability === "ready" ? 90 : null,
    overage: null,
    resetsAt: availability === "ready" ? Math.floor(Date.now() / 1000) + 86400 : null,
    protocolVersion: 1,
    message: availability === "error" ? "copilot cli error" : null
  }
}

afterEach(() => jest.restoreAllMocks())

test("marks live quota rows as Dynamic restore targets and omits missing/error rows", async () => {
  const codex: UsageProvider = {
    start: jest.fn().mockResolvedValue(undefined),
    invalidate: jest.fn(),
    getSnapshot: jest.fn().mockResolvedValue(makeCodexSnapshot()),
    refresh: jest.fn().mockResolvedValue(makeCodexSnapshot(50))
  }
  const cursor: CursorUsageProvider = {
    start: jest.fn().mockResolvedValue(undefined),
    invalidate: jest.fn(),
    getSnapshot: jest.fn().mockResolvedValue(makeCursorSnapshot()),
    refresh: jest.fn().mockResolvedValue(makeCursorSnapshot())
  }
  const grok: GrokUsageProvider = {
    start: jest.fn().mockResolvedValue(undefined),
    invalidate: jest.fn(),
    getSnapshot: jest.fn().mockResolvedValue(makeGrokSnapshot()),
    refresh: jest.fn().mockResolvedValue(makeGrokSnapshot())
  }
  const claude: ClaudeUsageProvider = {
    start: jest.fn().mockResolvedValue(undefined),
    invalidate: jest.fn(),
    getSnapshot: jest.fn().mockResolvedValue(makeClaudeSnapshot()),
    refresh: jest.fn().mockResolvedValue(makeClaudeSnapshot())
  }
  const copilot = {
    start: jest.fn(),
    getSnapshot: jest.fn().mockResolvedValue(makeCopilotSnapshot()),
    refresh: jest.fn().mockResolvedValue(makeCopilotSnapshot())
  } as unknown as CopilotUsageProvider

  jest.spyOn(CachedAntigravityUsageProvider.prototype, "start").mockImplementation(() => {})
  jest.spyOn(CachedAntigravityUsageProvider.prototype, "getSnapshot").mockReturnValue({
    status: "ready",
    buckets: [{ id: "gemini-5h", group: "Gemini", window: "5h", remainingPercent: 80, resetsAt: null }]
  })

  const plugin = new AIQuotaPlugin(codex, cursor, grok, claude, copilot)
  await plugin.init(ctx, { API: makeApi(), PluginDirectory: "" })

  const results = await plugin.query(ctx, baseQuery)
  const byKey = new Map(results.map(item => [item.IdentityKey, item]))

  expect(byKey.get("codex:5h")?.Restore).toEqual({ Data: { provider: "codex", key: "5h" }, Dynamic: true })
  expect(byKey.get("codex:week")?.Restore).toEqual({ Data: { provider: "codex", key: "week" }, Dynamic: true })
  expect(byKey.get("claude:session")?.Restore).toEqual({ Data: { provider: "claude", key: "session" }, Dynamic: true })
  expect(byKey.get("claude:extra")?.Restore).toEqual({ Data: { provider: "claude", key: "extra" }, Dynamic: true })
  expect(byKey.get("cursor:models")?.Restore).toEqual({ Data: { provider: "cursor", key: "models" }, Dynamic: true })
  expect(byKey.get("cursor:other")?.Restore).toEqual({ Data: { provider: "cursor", key: "other" }, Dynamic: true })
  expect(byKey.get("grok:period")?.Restore).toEqual({ Data: { provider: "grok", key: "period" }, Dynamic: true })
  expect(byKey.get("grok-bot:overview")?.Restore).toEqual({ Data: { provider: "grok-bot", key: "overview" }, Dynamic: true })
  expect(byKey.get("antigravity:gemini-5h")?.Restore).toEqual({ Data: { provider: "antigravity", key: "gemini-5h" }, Dynamic: true })
  expect(byKey.get("copilot:credits")?.Restore).toEqual({ Data: { provider: "copilot", key: "credits" }, Dynamic: true })

  // Unconfigured / error rows must not be marked restorable.
  jest.mocked(codex.getSnapshot).mockRejectedValueOnce(new Error("codex failed"))
  jest.mocked(claude.getSnapshot).mockResolvedValueOnce(makeClaudeSnapshot("unavailable"))
  jest.mocked(cursor.getSnapshot).mockResolvedValueOnce(makeCursorSnapshot("error"))
  jest.spyOn(CachedAntigravityUsageProvider.prototype, "getSnapshot").mockReturnValueOnce({ status: "app_not_running" })

  const codexErr = await plugin.query(ctx, { ...baseQuery, Command: "codex" })
  expect(codexErr[0]?.Restore).toBeUndefined()
  const claudeUnavailable = await plugin.query(ctx, { ...baseQuery, Command: "claude" })
  expect(claudeUnavailable[0]?.Restore).toBeUndefined()
  const cursorErr = await plugin.query(ctx, { ...baseQuery, Command: "cursor" })
  expect(cursorErr[0]?.Restore).toBeUndefined()
  jest.spyOn(CachedAntigravityUsageProvider.prototype, "refresh").mockResolvedValueOnce({ status: "app_not_running" })
  const agUnavailable = await plugin.query(ctx, { ...baseQuery, Command: "antigravity" })
  expect(agUnavailable[0]?.Restore).toBeUndefined()
})

test("restoreQueryResult refreshes live usage, returns null when unavailable, and throws on transient errors", async () => {
  const codex: UsageProvider = {
    start: jest.fn().mockResolvedValue(undefined),
    invalidate: jest.fn(),
    getSnapshot: jest.fn().mockResolvedValue(makeCodexSnapshot(60)),
    refresh: jest.fn().mockResolvedValue(makeCodexSnapshot(60))
  }
  const cursor: CursorUsageProvider = {
    start: jest.fn().mockResolvedValue(undefined),
    invalidate: jest.fn(),
    getSnapshot: jest.fn().mockResolvedValue(makeCursorSnapshot()),
    refresh: jest.fn().mockResolvedValue(makeCursorSnapshot())
  }
  const grok: GrokUsageProvider = {
    start: jest.fn().mockResolvedValue(undefined),
    invalidate: jest.fn(),
    getSnapshot: jest.fn().mockResolvedValue(makeGrokSnapshot()),
    refresh: jest.fn().mockResolvedValue(makeGrokSnapshot())
  }
  const claude: ClaudeUsageProvider = {
    start: jest.fn().mockResolvedValue(undefined),
    invalidate: jest.fn(),
    getSnapshot: jest.fn().mockResolvedValue(makeClaudeSnapshot()),
    refresh: jest.fn().mockResolvedValue(makeClaudeSnapshot())
  }
  const copilot = {
    start: jest.fn(),
    getSnapshot: jest.fn().mockResolvedValue(makeCopilotSnapshot()),
    refresh: jest.fn().mockResolvedValue(makeCopilotSnapshot())
  } as unknown as CopilotUsageProvider

  jest.spyOn(CachedAntigravityUsageProvider.prototype, "start").mockImplementation(() => {})
  const agRefresh = jest.spyOn(CachedAntigravityUsageProvider.prototype, "refresh").mockResolvedValue({
    status: "ready",
    buckets: [{ id: "gemini-5h", group: "Gemini", window: "5h", remainingPercent: 42, resetsAt: null }]
  })

  const plugin = new AIQuotaPlugin(codex, cursor, grok, claude, copilot)
  await plugin.init(ctx, { API: makeApi(), PluginDirectory: "" })

  const restoredCodex = await plugin.restoreQueryResult(ctx, {
    IdentityKey: "codex:5h",
    Data: { provider: "codex", key: "5h" },
    Title: "",
    SubTitle: "",
    Icon: { ImageType: "relative", ImageData: "" },
    Env: env
  })
  expect(codex.refresh).toHaveBeenCalledTimes(1)
  expect(restoredCodex?.Tails?.[0]?.Image?.ImageData).toContain("5H 40%")
  expect(restoredCodex?.Restore).toEqual({ Data: { provider: "codex", key: "5h" }, Dynamic: true })

  // Second row for the same provider within the dedup window reuses the fresh snapshot.
  const restoredCodexWeek = await plugin.restoreQueryResult(ctx, {
    IdentityKey: "codex:week",
    Data: { provider: "codex", key: "week" },
    Title: "",
    SubTitle: "",
    Icon: { ImageType: "relative", ImageData: "" },
    Env: env
  })
  expect(codex.refresh).toHaveBeenCalledTimes(1)
  expect(codex.getSnapshot).toHaveBeenCalledTimes(1)
  expect(restoredCodexWeek?.IdentityKey).toBe("codex:week")

  // Transient error (e.g. Antigravity app not running) throws so Wox keeps the saved snapshot.
  agRefresh.mockResolvedValueOnce({ status: "app_not_running" })
  await expect(
    plugin.restoreQueryResult(ctx, {
      IdentityKey: "antigravity:gemini-5h",
      Data: { provider: "antigravity", key: "gemini-5h" },
      Title: "",
      SubTitle: "",
      Icon: { ImageType: "relative", ImageData: "" },
      Env: env
    })
  ).rejects.toThrow(/unavailable/i)

  // Permanently missing/unconfigured provider returns null so Wox removes it.
  jest.mocked(claude.refresh).mockResolvedValueOnce(makeClaudeSnapshot("unavailable"))
  await expect(
    plugin.restoreQueryResult(ctx, {
      IdentityKey: "claude:session",
      Data: { provider: "claude", key: "session" },
      Title: "",
      SubTitle: "",
      Icon: { ImageType: "relative", ImageData: "" },
      Env: env
    })
  ).resolves.toBeNull()

  // Unknown provider/key returns null.
  await expect(
    plugin.restoreQueryResult(ctx, {
      IdentityKey: "unknown:item",
      Data: { provider: "unknown", key: "item" },
      Title: "",
      SubTitle: "",
      Icon: { ImageType: "relative", ImageData: "" },
      Env: env
    })
  ).resolves.toBeNull()
})
