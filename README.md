# AI Quota

A Wox plugin that shows Codex, Cursor, Claude, Antigravity, Grok, and GitHub Copilot quotas inside the launcher.

To check your Antigravity quota, sign in to Antigravity CLI v1.5.22 or later with your Google account and enter `quota antigravity` in Wox. The plugin reads the output of `agy usage --json`.

To check your GitHub Copilot quota, sign in to the local Copilot CLI and enter `quota copilot` in Wox.

![Screenshot of AI Quota in Wox](./screenshot.png)

## Install

```bash
wpm install Wox.Plugin.AIQuota
```

## Homepage widget

Add **Remaining AI quota** and choose a service in the card settings. Add another instance for another service. Open the homepage or refresh the card to see the remaining quota for each usage window. Find it in Wox Settings under **UI → Widgets → Manage widgets**.

Building this version requires a sibling Wox checkout with the homepage widget SDK in `../Wox/wox.plugin.nodejs`.
