import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { runCommand } from './command';

type Tool = 'codex' | 'claude' | 'cursor-agent' | 'pi';
type ProcessRecord = {
  pid: number;
  ppid: number;
  stat?: string;
  command: string;
  tool?: Tool;
  cwd?: string;
};
type ScanResult = { counts: Record<Tool, number>; total: number; error?: string };

const TOOLS: readonly Tool[] = ['codex', 'claude', 'cursor-agent', 'pi'];
const DIRECT_NAMES: Record<string, Tool> = {
  codex: 'codex',
  'codex-cli': 'codex',
  claude: 'claude',
  'claude-code': 'claude',
  'cursor-agent': 'cursor-agent',
  pi: 'pi'
};
const WRAPPERS = new Set(['node', 'npm', 'npx', 'pnpm', 'bun', 'bunx', 'deno']);
const VALUE_OPTIONS = /^(?:-e|-p|-r|--eval|--print|--require|--import|--loader|--experimental-loader|--inspect(?:-brk|-port)?|--conditions|--title|--watch-path|--env-file|--package|--prefix|--registry|--cache|--workspace|--filter|--config|--cwd)(?:=|$)/u;
const PACKAGES: Record<Tool, readonly string[]> = {
  codex: ['codex', 'codex-cli', '@openai/codex', '@openai/codex-cli'],
  claude: ['claude', 'claude-code', '@anthropic-ai/claude-code'],
  'cursor-agent': ['cursor-agent', '@cursor/agent', '@cursor/cursor-agent'],
  pi: ['pi', 'pi-coding-agent', '@mariozechner/pi-coding-agent']
};
const PACKAGE_TOOL = new Map<string, Tool>(
  Object.entries(PACKAGES).flatMap(([tool, names]) => names.map((name) => [name, tool as Tool]))
);
const WINDOWS_EXECUTABLE_FILTER = [...Object.keys(DIRECT_NAMES), ...WRAPPERS]
  .flatMap((name) => [`Name = '${name}'`, `Name = '${name}.exe'`])
  .concat("Name LIKE 'codex-%'")
  .join(' OR ');

function emptyCounts(): Record<Tool, number> {
  return { codex: 0, claude: 0, 'cursor-agent': 0, pi: 0 };
}

function tokenize(command: string): string[] {
  const tokens: string[] = [];
  const matcher = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+/gu;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(command)) !== null) {
    const token = match[0];
    tokens.push(token.length > 1 && ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))
      ? token.slice(1, -1)
      : token);
  }
  return tokens;
}

function basename(value: string): string {
  const clean = value.replace(/^['"]|['"]$/gu, '').replace(/[;,]+$/gu, '');
  return path.basename(clean).toLowerCase().replace(/\.exe$/u, '');
}

function packageFromToken(token: string): string | undefined {
  const clean = token.replace(/^['"]|['"]$/gu, '').replace(/[;,]+$/gu, '').toLowerCase().replace(/^npm:/u, '');
  const segments = clean.split(/[\\/]+/u).filter(Boolean);
  const modulesIndex = segments.lastIndexOf('node_modules');
  if (modulesIndex >= 0 && segments[modulesIndex + 1]) {
    const first = segments[modulesIndex + 1];
    const candidate = first.startsWith('@') && segments[modulesIndex + 2]
      ? `${first}/${segments[modulesIndex + 2]}`
      : first;
    if (PACKAGE_TOOL.has(candidate)) return candidate;
  }
  const plain = clean.replace(/\.(?:m?js|cjs|exe)$/u, '');
  return PACKAGE_TOOL.has(plain) ? plain : undefined;
}

function detectTool(command: string, executableName?: string): Tool | undefined {
  const first = basename(executableName ?? tokenize(command)[0] ?? '');
  const direct = DIRECT_NAMES[first];
  if (direct) return direct;
  if (/^codex-[a-z0-9][a-z0-9._-]*$/u.test(first)) return 'codex';
  if (!WRAPPERS.has(first)) return undefined;
  const tokens = tokenize(command);
  let target: string | undefined;
  const firstNonOption = (start: number): { token: string; index: number } | undefined => {
    for (let index = start; index < tokens.length && tokens[index] !== '--'; index += VALUE_OPTIONS.test(tokens[index]) && !tokens[index].includes('=') ? 2 : 1) {
      if (!tokens[index].startsWith('-')) return { token: tokens[index], index };
    }
    return undefined;
  };
  if (first === 'node' || first === 'bun' || first === 'deno') {
    const commandIndex = firstNonOption(1);
    if (first === 'deno' && commandIndex && /^(?:run|task)$/u.test(commandIndex.token)) {
      target = firstNonOption(commandIndex.index + 1)?.token;
    } else if (first === 'bun' && commandIndex && /^(?:run|x)$/u.test(commandIndex.token)) {
      target = firstNonOption(commandIndex.index + 1)?.token;
    } else {
      target = commandIndex?.token;
    }
  } else if (first === 'npx' || first === 'bunx') {
    target = firstNonOption(1)?.token;
  } else {
    const subcommand = firstNonOption(1);
    if (subcommand && /^(?:exec|dlx)$/u.test(subcommand.token)) {
      target = firstNonOption(subcommand.index + 1)?.token;
    }
  }
  const packageName = target ? packageFromToken(target) : undefined;
  return packageName ? PACKAGE_TOOL.get(packageName) : undefined;
}

function workspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => path.resolve(folder.uri.fsPath));
}

function inWorkspace(candidate: string, roots: readonly string[]): boolean {
  const resolved = path.resolve(candidate);
  return roots.some((root) => {
    const relative = path.relative(root, resolved);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });
}

function explicitWorkspacePath(tokens: readonly string[], roots: readonly string[]): string | undefined {
  for (const token of tokens) {
    const clean = token.replace(/^['"]|['"]$/gu, '');
    if (!path.isAbsolute(clean) || !inWorkspace(clean, roots)) continue;
    return roots.find((root) => inWorkspace(clean, [root]));
  }
  return undefined;
}

function parsePosix(output: Buffer, signal: AbortSignal): ProcessRecord[] {
  const records: ProcessRecord[] = [];
  const text = output.toString('utf8');
  let lineStart = 0;
  while (lineStart < text.length) {
    signal.throwIfAborted();
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(lineStart, lineEnd);
    lineStart = lineEnd + 1;
    if (line.length > 16 * 1024) continue;
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/u.exec(line);
    if (!match || match[3].includes('Z')) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue;
    const tool = detectTool(match[5], match[4]);
    if (tool) records.push({ pid, ppid, stat: match[3], command: match[5], tool });
  }
  return records;
}

async function readLinuxCwds(records: ProcessRecord[], signal: AbortSignal): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(16, records.length) }, async () => {
    while (!signal.aborted) {
      const record = records[next++];
      if (!record) return;
      try {
        record.cwd = await fs.readlink(`/proc/${record.pid}/cwd`);
      } catch {
      }
    }
  }));
}

async function readMacCwds(records: ProcessRecord[], signal: AbortSignal): Promise<void> {
  if (records.length === 0) return;
  const ids = records.slice(0, 512).map((record) => String(record.pid)).join(',');
  const result = await runCommand('lsof', ['-a', '-p', ids, '-d', 'cwd', '-Fn'], { signal });
  const byPid = new Map(records.map((record) => [record.pid, record]));
  let current: ProcessRecord | undefined;
  const text = result.stdout.toString('utf8');
  let lineStart = 0;
  while (lineStart < text.length) {
    signal.throwIfAborted();
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(lineStart, lineEnd);
    lineStart = lineEnd + 1;
    if (line.startsWith('p')) current = byPid.get(Number(line.slice(1)));
    else if (line.startsWith('n') && current) current.cwd = line.slice(1);
  }
}

function commandErrorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const value = error as { stderr?: string; message?: string };
    return value.stderr?.trim() || value.message || String(error);
  }
  return String(error);
}

function countTrees(records: ProcessRecord[], roots: readonly string[], signal: AbortSignal): ScanResult {
  const counts = emptyCounts();
  const byPid = new Map<number, ProcessRecord>();
  for (const record of records) {
    signal.throwIfAborted();
    byPid.set(record.pid, record);
  }
  const groups = new Map<number, { tool: Tool; inWorkspace: boolean }>();
  for (const candidate of records) {
    signal.throwIfAborted();
    let root = candidate;
    let parent = byPid.get(candidate.ppid);
    const visited = new Set<number>();
    while (parent && !visited.has(parent.pid)) {
      visited.add(parent.pid);
      if (parent.tool === candidate.tool) root = parent;
      parent = byPid.get(parent.ppid);
    }
    const group = groups.get(root.pid) ?? { tool: candidate.tool as Tool, inWorkspace: false };
    group.inWorkspace ||= Boolean(candidate.cwd && inWorkspace(candidate.cwd, roots));
    groups.set(root.pid, group);
  }
  for (const group of groups.values()) {
    signal.throwIfAborted();
    if (group.inWorkspace) counts[group.tool] += 1;
  }
  return { counts, total: TOOLS.reduce((total, tool) => total + counts[tool], 0) };
}

async function scanPosix(roots: readonly string[], signal: AbortSignal): Promise<ScanResult> {
  const result = await runCommand('ps', ['-axo', 'pid=,ppid=,stat=,ucomm=,command='], { signal });
  const records = parsePosix(result.stdout, signal);
  if (process.platform === 'linux') await readLinuxCwds(records, signal);
  else await readMacCwds(records, signal);
  return countTrees(records, roots, signal);
}

type WindowsProcess = { ProcessId?: number; ParentProcessId?: number; Name?: string; CommandLine?: string; ExecutablePath?: string };

async function scanWindows(roots: readonly string[], signal: AbortSignal): Promise<ScanResult> {
  const powershellCommand = `Get-CimInstance Win32_Process -Filter "${WINDOWS_EXECUTABLE_FILTER}" | Select-Object ProcessId,ParentProcessId,Name,CommandLine,ExecutablePath | ConvertTo-Json -Compress`;
  const result = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', powershellCommand], { signal });
  const json = result.stdout.toString('utf8').trim();
  signal.throwIfAborted();
  if (json.length === 0) return { counts: emptyCounts(), total: 0 };
  const decoded: unknown = JSON.parse(json);
  const list = Array.isArray(decoded) ? decoded : [decoded];
  const records: ProcessRecord[] = [];
  for (const value of list) {
    signal.throwIfAborted();
    if (!value || typeof value !== 'object') continue;
    const windowsProcess = value as WindowsProcess;
    const pid = Number(windowsProcess.ProcessId);
    const ppid = Number(windowsProcess.ParentProcessId);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue;
    const commandLine = String(windowsProcess.CommandLine ?? '');
    const executable = String(windowsProcess.Name ?? windowsProcess.ExecutablePath ?? '');
    const tool = detectTool(commandLine, executable);
    if (!tool) continue;
    const explicitRoot = explicitWorkspacePath(tokenize(commandLine), roots);
    records.push({ pid, ppid, command: commandLine, tool, cwd: explicitRoot });
  }
  return countTrees(records, roots, signal);
}

export class AgentMonitor implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: AbortController | undefined;
  private pendingRefresh = false;
  private disposed = false;
  private lastCompletedAt = 0;
  private lastText = '';
  private lastTooltip = '';
  private itemVisible = false;

  public constructor(private readonly item: vscode.StatusBarItem) {
    this.subscriptions.push(
      vscode.window.onDidChangeWindowState((state) => {
        if (state.focused) {
          void this.refresh();
        } else {
          this.stopTimer();
          this.inFlight?.abort();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.cancelScanAndRefresh();
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        this.cancelScanAndRefresh();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('aiStatusbar.agentUpdateIntervalMs')) return;
        this.stopTimer();
        if (vscode.window.state.focused && this.inFlight === undefined) this.startTimer();
      })
    );
    void this.refresh();
  }

  private stopTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private cancelScanAndRefresh(): void {
    this.stopTimer();
    if (this.inFlight === undefined) {
      void this.refresh();
      return;
    }
    this.pendingRefresh = true;
    this.inFlight.abort();
  }

  private startTimer(): void {
    if (this.disposed || this.timer !== undefined || this.inFlight !== undefined || !vscode.window.state.focused || !vscode.workspace.isTrusted || workspaceRoots().length === 0) return;
    const configured = vscode.workspace.getConfiguration('aiStatusbar').get<number>('agentUpdateIntervalMs', 5000);
    const interval = Number.isFinite(configured) ? Math.min(60000, Math.max(1000, Math.floor(configured))) : 5000;
    const delay = Math.max(0, interval - (Date.now() - this.lastCompletedAt));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!vscode.window.state.focused) return;
      void this.refresh();
    }, delay);
  }

  public dispose(): void {
    this.disposed = true;
    this.stopTimer();
    this.inFlight?.abort();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.item.dispose();
  }

  private setStatus(result: ScanResult): void {
    const text = result.error ? '🤖 ?' : `🤖 ${result.total}`;
    const breakdown = TOOLS.map((tool) => `${tool}: ${result.counts[tool]}`).join(' · ');
    const tooltip = result.error
      ? `Agent process scan failed: ${result.error}\n\n${breakdown}`
      : `Active AI agent sessions in this workspace.\n\n${breakdown}`;
    if (text !== this.lastText) this.item.text = text;
    if (tooltip !== this.lastTooltip) this.item.tooltip = tooltip;
    this.lastText = text;
    this.lastTooltip = tooltip;
    if (!this.itemVisible) {
      this.item.show();
      this.itemVisible = true;
    }
  }

  private setDisabled(): void {
    const text = '🤖 trust';
    const tooltip = 'Agent process scanning is disabled until this workspace is trusted.';
    if (text !== this.lastText) this.item.text = text;
    if (tooltip !== this.lastTooltip) this.item.tooltip = tooltip;
    this.lastText = text;
    this.lastTooltip = tooltip;
    if (!this.itemVisible) {
      this.item.show();
      this.itemVisible = true;
    }
  }

  public async refresh(): Promise<void> {
    if (this.disposed) return;
    if (this.inFlight !== undefined) {
      this.pendingRefresh = true;
      return;
    }
    if (!vscode.window.state.focused) return;
    const controller = new AbortController();
    this.inFlight = controller;
    this.pendingRefresh = false;
    try {
      if (!vscode.workspace.isTrusted) {
        this.setDisabled();
        return;
      }
      const roots = workspaceRoots();
      if (roots.length === 0) {
        if (this.itemVisible) {
          this.item.hide();
          this.itemVisible = false;
        }
        return;
      }
      let result: ScanResult;
      try {
        result = process.platform === 'win32' ? await scanWindows(roots, controller.signal) : await scanPosix(roots, controller.signal);
      } catch (error) {
        if (controller.signal.aborted || !vscode.window.state.focused) return;
        result = { counts: emptyCounts(), total: 0, error: commandErrorText(error).replace(/\s+/gu, ' ').slice(0, 500) };
      }
      if (this.disposed || controller.signal.aborted || !vscode.window.state.focused) return;
      this.setStatus(result);
    } finally {
      if (this.inFlight === controller) this.inFlight = undefined;
      if (!this.disposed && vscode.window.state.focused) {
        if (this.pendingRefresh) {
          this.pendingRefresh = false;
          void this.refresh();
        } else if (vscode.workspace.isTrusted && workspaceRoots().length > 0) {
          this.lastCompletedAt = Date.now();
          this.startTimer();
        }
      }
    }
  }
}
