# AI Statusbar

AI Statusbar puts low-overhead review signals in the VS Code status bar:

- selected word count (hidden when there is no selection);
- aggregate Git added/removed lines and changed-file count across workspace roots;
- exact line count and an intentionally approximate UTF-8-bytes ÷ 4 token count for `AGENTS.md`, `CLAUDE.md`, and `SKILL.md`;
- active `codex`, `claude`, `cursor-agent`, and `pi` session trees scoped to the workspace.

The extension activates after startup and uses debounced editor/Git events. Git refreshes are coalesced per repository, run at most two repositories at a time, and pause while the VS Code window is unfocused. Agent discovery runs periodically after the configured delay following each completed focused scan. Git fallback repositories without API state listeners are also polled at `aiStatusbar.gitUpdateIntervalMs`; API-backed repositories with state listeners remain event-driven. Neither operation overlaps scans, and both stop when unfocused.

## Configuration

| Setting | Default | Range | Meaning |
| --- | ---: | ---: | --- |
| `aiStatusbar.gitUpdateIntervalMs` | `1000` | `250`–`60000` | Minimum milliseconds between starts of dirty Git refreshes. A lower value is more responsive; a higher value reduces Git work in large repositories. |
| `aiStatusbar.agentUpdateIntervalMs` | `5000` | `1000`–`60000` | Delay in milliseconds between completed focused agent scans. |

Configuration changes are applied without reloading the extension. Git invalidations are coalesced while a refresh is running, and only the repositories whose state changed are rescanned. A window blur cancels active Git/process commands; focus queues a fresh refresh.

## Trust and workspace limitations

Git and process commands run only in a trusted workspace. In an untrusted workspace their status items explain that they are disabled. Virtual and untitled workspaces with non-file roots are skipped. Remote workspaces work when the remote extension host exposes file roots and the required Git/process utilities; platform detection limits still apply. Multi-root workspaces are aggregated; a nested repository may therefore contribute its own stats.

Git uses the built-in `vscode.git` API when available and falls back to top-level local workspace folders. Nested-repository discovery is therefore optimized when the built-in API is available; fallback mode intentionally scans top-level folders to avoid counting the same parent repository twice. API-backed repositories use one fixed, asynchronous `git diff --shortstat HEAD --` command (`--cached` for an unborn repository); changed-file paths come from the API and are deduplicated across staged, unstaged, merge, and untracked states. Fallback repositories use fixed `git diff --numstat` and `git status --porcelain` commands. Untracked files count in the file total but not line totals, and binary files report zero lines. A failed refresh keeps the previous numbers and shows a bounded error in the Git tooltip.

Large repositories benefit from the per-repository cache and two-worker limit. The extension does not run Git commands for virtual/non-file roots or untrusted workspaces. The Git command output is bounded to protect the extension host; unusually large fallback status output may therefore be reported as an error rather than allocating unbounded memory.

Agent discovery uses `ps` plus `/proc/PID/cwd` on Linux, one bounded `lsof` call on macOS, and static PowerShell process JSON on Windows. Only known executable/package tokens are matched (prompt text is not); Windows falls back only when a command line explicitly contains an absolute workspace path. A process that cannot be scoped to a workspace is ignored.

## Installation and Marketplace preparation

The extension is published as [`trungnt13.ai-statusbar`](https://marketplace.visualstudio.com/items?itemName=trungnt13.ai-statusbar) when a Marketplace release is available. Until then, build and install a local VSIX:

```sh
npm ci
npm run package:vsix -- --out /tmp/ai-statusbar.vsix
code --install-extension /tmp/ai-statusbar.vsix
```

To prepare a Marketplace release:

1. Create the Marketplace publisher with display name **AI Statusbar** and publisher ID `trungnt13` in [Visual Studio Marketplace publisher management](https://marketplace.visualstudio.com/manage). The publisher ID must match `publisher` in `package.json`.
2. Read the official [VS Code publishing guide](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) and [Azure DevOps authentication guidance](https://learn.microsoft.com/azure/devops/integrate/get-started/authentication/authentication-guidance?view=azure-devops).
3. Prefer a Microsoft Entra ID workload identity (for example, GitHub Actions OIDC) or a managed identity for durable automation. See [GitHub's Azure OIDC guidance](https://docs.github.com/actions/security-for-github-actions/security-hardening-your-deployments/configuring-openid-connect-in-azure) and [Azure DevOps authentication guidance](https://learn.microsoft.com/azure/devops/integrate/get-started/authentication/authentication-guidance?view=azure-devops).

### Temporary pre-retirement fallback: `VSCE_PAT`

Azure DevOps global personal access tokens (PATs) stopped allowing new creation or regeneration on **March 15, 2026** and are scheduled for full retirement on **December 1, 2026**. Treat the `VSCE_PAT` workflow secret as a temporary pre-retirement fallback, not a durable authentication design: it can use only an existing compatible pre-retirement global PAT, if your tenant still permits it. Do not create or regenerate a global PAT. For an existing token, confirm **All accessible organizations** and only **Marketplace → Manage** scope, set the shortest practical expiration (before the retirement date), and rotate or revoke it after use. If no compatible token exists, use the recommended Entra identity flow or install a local VSIX instead. Follow the [Azure DevOps PAT guidance](https://learn.microsoft.com/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate?view=azure-devops); never commit the token or put it in a file.

Add the token to the repository as the `VSCE_PAT` Actions secret, then run the guarded **Publish Marketplace** workflow manually from `main`. Its `marketplace` environment can require owner approval before publishing. The [Azure DevOps global PAT retirement announcement](https://devblogs.microsoft.com/devops/retirement-of-global-personal-access-tokens-in-azure-devops/) explains the transition and why Entra-backed identities are preferred.

Project links: [source repository](https://github.com/trungnt13/ai-statusbar), [issue tracker](https://github.com/trungnt13/ai-statusbar/issues), [support policy](SUPPORT.md), and [security policy](SECURITY.md).

## Development

Use Node.js 22 or newer for development, checks, builds, and VSIX packaging.

```sh
npm install
npm run check
npm run build
npm run package:vsix -- --out /tmp/ai-statusbar.vsix
```
