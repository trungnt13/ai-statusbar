import * as path from 'node:path';
import * as vscode from 'vscode';
import { CommandResult, runCommand } from './command';

type GitChange = { uri: vscode.Uri };
type GitState = {
  mergeChanges?: readonly GitChange[];
  indexChanges?: readonly GitChange[];
  workingTreeChanges?: readonly GitChange[];
  untrackedChanges?: readonly GitChange[];
  onDidChange?: (listener: () => void) => vscode.Disposable;
};
type GitRepository = { rootUri?: vscode.Uri; state?: GitState };
type GitApi = {
  repositories?: readonly GitRepository[];
  onDidOpenRepository?: vscode.Event<GitRepository>;
  onDidCloseRepository?: vscode.Event<GitRepository>;
};
type GitExtension = { getAPI(version: 1): GitApi | undefined };
type GitStats = { added: number; removed: number; files: number; error?: string };
type GitRoot = { key: string; cwd: string; repository?: GitRepository };
type RepositoryEntry = GitRoot & {
  dirty: boolean;
  cache: GitStats;
  listener?: vscode.Disposable;
  nextPollAt: number;
  pollIntervalMs: number;
};

function rootKey(cwd: string): string {
  const normalized = path.normalize(path.resolve(cwd));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function parseNumstat(output: Buffer): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  const text = output.toString('utf8');
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf('\0', start);
    const record = text.slice(start, end < 0 ? text.length : end);
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(record);
    if (match) {
      if (match[1] !== '-') added += Number(match[1]);
      if (match[2] !== '-') removed += Number(match[2]);
    }
    if (end < 0) break;
    start = end + 1;
  }
  return { added, removed };
}

function parseStatusFiles(output: Buffer): number {
  const text = output.toString('utf8');
  let files = 0;
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf('\0', start);
    const record = text.slice(start, end < 0 ? text.length : end);
    if (/^[ MADRCU?!][ MADRCU?!] /.test(record)) {
      files += 1;
      const status = record.slice(0, 2);
      if ((status.includes('R') || status.includes('C')) && end >= 0) {
        const renamedPathEnd = text.indexOf('\0', end + 1);
        start = renamedPathEnd < 0 ? text.length : renamedPathEnd + 1;
        continue;
      }
    }
    if (end < 0) break;
    start = end + 1;
  }
  return files;
}

function parseShortstat(data: Buffer): { added: number; removed: number } {
  const text = data.toString('utf8');
  const insertion = /([\d,]+) insertion(?:s)?\(\+\)/u.exec(text);
  const deletion = /([\d,]+) deletion(?:s)?\(-\)/u.exec(text);
  return {
    added: insertion ? Number(insertion[1].replaceAll(',', '')) : 0,
    removed: deletion ? Number(deletion[1].replaceAll(',', '')) : 0
  };
}

function parseApiFiles(state: GitState | undefined): number {
  const uris = new Set<string>();
  for (const changes of [state?.mergeChanges, state?.indexChanges, state?.workingTreeChanges, state?.untrackedChanges]) {
    for (const change of changes ?? []) {
      if (change?.uri) uris.add(change.uri.toString());
    }
  }
  return uris.size;
}

function commandErrorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const value = error as { stderr?: string; message?: string };
    return value.stderr?.trim() || value.message || String(error);
  }
  return String(error);
}

function isUnbornHeadError(error: unknown): boolean {
  const text = commandErrorText(error).toLowerCase();
  return (text.includes('bad revision') && text.includes('head'))
    || (text.includes('unknown revision') && text.includes('head'))
    || (text.includes('ambiguous argument') && text.includes('head'))
    || text.includes('does not have any commits yet')
    || text.includes("not a valid object name 'head'");
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export class GitMonitor implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly entries = new Map<string, RepositoryEntry>();
  private api: GitApi | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: { controller: AbortController; entries: RepositoryEntry[] } | undefined;
  private lastRefreshStart = 0;
  private disposed = false;
  private lastText = '';
  private lastTooltip = '';
  private itemVisible = false;

  public constructor(private readonly item: vscode.StatusBarItem) {
    this.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.queueAllRoots()),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.queueAllRoots()),
      vscode.window.onDidChangeWindowState((state) => {
        if (state.focused) {
          this.syncRoots();
          for (const entry of this.entries.values()) entry.dirty = true;
          this.render();
          this.scheduleRefresh();
        } else {
          this.stopTimer();
          this.abortBatch();
          for (const entry of this.entries.values()) entry.cache.error = undefined;
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('aiStatusbar.gitUpdateIntervalMs')) return;
        this.stopTimer();
        this.abortBatch();
        const interval = this.configuredInterval();
        for (const entry of this.entries.values()) {
          entry.pollIntervalMs = interval;
          entry.nextPollAt = Date.now();
        }
        this.scheduleRefresh();
      })
    );
    const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
    void (async (): Promise<void> => {
      try {
        const exported = extension ? await extension.activate() : undefined;
        this.api = exported?.getAPI(1);
        if (this.disposed) return;
        const opened = this.api?.onDidOpenRepository;
        const closed = this.api?.onDidCloseRepository;
        if (opened) this.subscriptions.push(opened(() => this.queueAllRoots(false)));
        if (closed) this.subscriptions.push(closed(() => this.queueAllRoots(false)));
      } catch {
        this.api = undefined;
      }
      this.queueAllRoots();
    })();
  }

  public dispose(): void {
    this.disposed = true;
    this.stopTimer();
    this.abortBatch();
    for (const entry of this.entries.values()) entry.listener?.dispose();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.entries.clear();
    this.item.dispose();
  }

  private stopTimer(): void {
    if (this.refreshTimer !== undefined) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  private currentRoots(): GitRoot[] {
    const folders = (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => folder.uri.scheme === 'file')
      .map((folder) => path.resolve(folder.uri.fsPath));
    const roots = new Map<string, GitRoot>();
    if (this.api) {
      for (const repository of this.api.repositories ?? []) {
        const uri = repository.rootUri;
        if (uri?.scheme !== 'file') continue;
        const cwd = path.resolve(uri.fsPath);
        if (!folders.some((folder) => isWithin(folder, cwd) || isWithin(cwd, folder))) continue;
        const key = rootKey(cwd);
        roots.set(key, { key, cwd, repository });
      }
    } else {
      const fallback = folders.filter((folder, index) => !folders.some((other, otherIndex) => index !== otherIndex && isWithin(other, folder)));
      for (const cwd of fallback) {
        const key = rootKey(cwd);
        roots.set(key, { key, cwd });
      }
    }
    return [...roots.values()];
  }

  private syncRoots(): void {
    const roots = this.currentRoots();
    const seen = new Set<string>();
    for (const root of roots) {
      seen.add(root.key);
      const previous = this.entries.get(root.key);
      const entry = previous ?? {
        ...root,
        dirty: true,
        cache: { added: 0, removed: 0, files: 0 },
        nextPollAt: Date.now(),
        pollIntervalMs: this.configuredInterval()
      };
      const repositoryChanged = !previous || Boolean(entry.repository) !== Boolean(root.repository) || entry.repository?.state !== root.repository?.state;
      entry.cwd = root.cwd;
      entry.repository = root.repository;
      if (repositoryChanged) {
        entry.dirty = true;
        entry.pollIntervalMs = this.configuredInterval();
        entry.nextPollAt = Date.now();
        entry.listener?.dispose();
        entry.listener = undefined;
        const state = root.repository?.state;
        if (state?.onDidChange) entry.listener = state.onDidChange(() => this.markRepositoryDirty(root.key));
      }
      this.entries.set(root.key, entry);
    }
    for (const [key, entry] of this.entries) {
      if (seen.has(key)) continue;
      entry.listener?.dispose();
      this.entries.delete(key);
    }
  }

  private markRepositoryDirty(key: string): void {
    const entry = this.entries.get(key);
    if (!entry || this.disposed) return;
    entry.dirty = true;
    this.scheduleRefresh();
  }

  private queueAllRoots(markAll = true): void {
    if (this.disposed) return;
    this.abortBatch();
    this.syncRoots();
    if (markAll) {
      const interval = this.configuredInterval();
      for (const entry of this.entries.values()) {
        entry.dirty = true;
        entry.pollIntervalMs = interval;
        entry.nextPollAt = Date.now();
      }
    }
    this.render();
    this.scheduleRefresh();
  }

  private configuredInterval(): number {
    const value = vscode.workspace.getConfiguration('aiStatusbar').get<number>('gitUpdateIntervalMs', 1000);
    return Number.isFinite(value) ? Math.min(60000, Math.max(250, Math.floor(value))) : 1000;
  }

  private scheduleRefresh(): void {
    if (this.disposed || !vscode.workspace.isTrusted || !vscode.window.state.focused || this.inFlight !== undefined) return;
    const now = Date.now();
    let nextDueAt = Number.POSITIVE_INFINITY;
    for (const entry of this.entries.values()) {
      if (entry.dirty) nextDueAt = now;
      else if (!entry.listener) nextDueAt = Math.min(nextDueAt, entry.nextPollAt);
    }
    if (!Number.isFinite(nextDueAt)) return;
    this.stopTimer();
    const batchStartAt = Math.max(nextDueAt, this.lastRefreshStart + this.configuredInterval());
    const delay = Math.max(0, batchStartAt - now);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refreshDirty();
    }, delay);
  }

  private abortBatch(): void {
    const batch = this.inFlight;
    if (!batch) return;
    for (const entry of batch.entries) entry.dirty = true;
    batch.controller.abort();
  }

  private showItem(): void {
    if (this.itemVisible) return;
    this.item.show();
    this.itemVisible = true;
  }

  private showDisabled(): void {
    const text = ' trust';
    const tooltip = 'Git metrics are disabled until this workspace is trusted.';
    if (text !== this.lastText) this.item.text = text;
    if (tooltip !== this.lastTooltip) this.item.tooltip = tooltip;
    this.lastText = text;
    this.lastTooltip = tooltip;
    this.showItem();
  }

  private render(): void {
    if (!vscode.workspace.isTrusted) {
      this.showDisabled();
      return;
    }
    if (this.entries.size === 0) {
      if (this.itemVisible) this.item.hide();
      this.itemVisible = false;
      this.lastText = '';
      return;
    }
    let added = 0;
    let removed = 0;
    let files = 0;
    const errors: string[] = [];
    for (const entry of this.entries.values()) {
      added += entry.cache.added;
      removed += entry.cache.removed;
      files += entry.cache.files;
      if (entry.cache.error) errors.push(`${entry.cwd} — ${entry.cache.error}`);
    }
    const text = `+${added}−${removed} ${files}f`;
    const detail = errors.join('\n').slice(0, 2000);
    const tooltip = `Git stats from all workspace repositories. Tracked staged and unstaged changes contribute line totals; untracked files count toward files but not line totals.${detail ? `\n\n${detail}` : ''}`;
    if (text !== this.lastText) this.item.text = text;
    if (tooltip !== this.lastTooltip) this.item.tooltip = tooltip;
    this.lastText = text;
    this.lastTooltip = tooltip;
    this.showItem();
  }

  private async refreshEntry(entry: RepositoryEntry, signal: AbortSignal): Promise<GitStats> {
    if (entry.repository) {
      let result: CommandResult;
      try {
        result = await runCommand('git', ['diff', '--no-ext-diff', '--no-textconv', '--shortstat', 'HEAD', '--'], { cwd: entry.cwd, signal, env: { LC_ALL: 'C' } });
      } catch (first) {
        if (signal.aborted) throw first;
        if (!isUnbornHeadError(first)) throw first;
        result = await runCommand('git', ['diff', '--no-ext-diff', '--no-textconv', '--shortstat', '--cached', '--'], { cwd: entry.cwd, signal, env: { LC_ALL: 'C' } });
      }
      const counts = parseShortstat(result.stdout);
      return { ...counts, files: parseApiFiles(entry.repository.state) };
    }

    let diffResult: CommandResult | undefined;
    let diffError: unknown;
    try {
      diffResult = await runCommand('git', ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', 'HEAD', '--'], { cwd: entry.cwd, signal, env: { LC_ALL: 'C' } });
    } catch (first) {
      if (signal.aborted) throw first;
      if (isUnbornHeadError(first)) {
        try {
          diffResult = await runCommand('git', ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', '--cached', '--'], { cwd: entry.cwd, signal, env: { LC_ALL: 'C' } });
        } catch (second) {
          if (signal.aborted) throw second;
          diffError = second;
        }
      } else {
        diffError = first;
      }
    }
    let statusResult: CommandResult | undefined;
    let statusError: unknown;
    try {
      statusResult = await runCommand('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: entry.cwd, signal, env: { LC_ALL: 'C' } });
    } catch (error) {
      if (signal.aborted) throw error;
      statusError = error;
    }
    if (diffError || statusError || !diffResult || !statusResult) {
      const detail = [diffError ? `diff: ${commandErrorText(diffError)}` : '', statusError ? `status: ${commandErrorText(statusError)}` : ''].filter(Boolean).join('; ');
      throw new Error(detail || 'Git refresh did not return complete output');
    }
    const counts = parseNumstat(diffResult.stdout);
    return { ...counts, files: parseStatusFiles(statusResult.stdout) };
  }

  private async refreshDirty(): Promise<void> {
    if (this.disposed || !vscode.workspace.isTrusted || !vscode.window.state.focused || this.inFlight !== undefined) return;
    this.syncRoots();
    const now = Date.now();
    const entries = [...this.entries.values()].filter((entry) => entry.dirty || (!entry.listener && entry.nextPollAt <= now));
    if (entries.length === 0) {
      this.render();
      this.scheduleRefresh();
      return;
    }
    const controller = new AbortController();
    this.inFlight = { controller, entries };
    this.lastRefreshStart = Date.now();
    for (const entry of entries) entry.dirty = false;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (!controller.signal.aborted) {
        const entry = entries[next++];
        if (!entry) return;
        try {
          const stats = await this.refreshEntry(entry, controller.signal);
          if (!controller.signal.aborted) {
            const statsChanged = stats.added !== entry.cache.added || stats.removed !== entry.cache.removed || stats.files !== entry.cache.files;
            entry.cache = stats;
            if (!entry.listener) {
              const configuredInterval = this.configuredInterval();
              entry.pollIntervalMs = statsChanged
                ? configuredInterval
                : Math.min(Math.max(configuredInterval, 15000), Math.max(configuredInterval, entry.pollIntervalMs * 2));
              entry.nextPollAt = Date.now() + entry.pollIntervalMs;
            }
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          entry.cache = { ...entry.cache, error: commandErrorText(error).replace(/\s+/gu, ' ').slice(0, 500) };
          const configuredInterval = this.configuredInterval();
          entry.pollIntervalMs = Math.min(Math.max(configuredInterval, 15000), Math.max(configuredInterval, entry.pollIntervalMs * 2));
          entry.nextPollAt = Date.now() + entry.pollIntervalMs;
        }
      }
    };
    try {
      await Promise.all([worker(), worker()]);
    } finally {
      if (this.inFlight?.controller === controller) this.inFlight = undefined;
      if (controller.signal.aborted) {
        if (!this.disposed && vscode.window.state.focused) this.scheduleRefresh();
        return;
      }
      if (!this.disposed) {
        this.render();
        this.scheduleRefresh();
      }
    }
  }
}
