import * as vscode from 'vscode';
import { AgentMonitor } from './agentMonitor';
import { EditorMetrics } from './editorMetrics';
import { GitMonitor } from './gitMonitor';

export function activate(context: vscode.ExtensionContext): void {
  const editor = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 110);
  const git = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 109);
  const agents = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 108);
  context.subscriptions.push(
    new EditorMetrics(editor),
    new GitMonitor(git),
    new AgentMonitor(agents)
  );
}

export function deactivate(): void {
}
