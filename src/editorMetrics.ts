import * as vscode from 'vscode';

type DocumentMetrics = { version: number; lines: number; tokens: number };

const METRIC_DOCUMENTS = /^(?:AGENTS|CLAUDE|SKILL)\.md$/iu;

function isMetricDocument(document: vscode.TextDocument): boolean {
  return METRIC_DOCUMENTS.test(document.uri.path.split('/').pop() ?? '');
}

export class EditorMetrics implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly cache = new Map<string, DocumentMetrics>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private wordsText = '';
  private documentText = '';
  private documentKey = '';
  private documentTooltip = '';
  private statusText = '';

  public constructor(private readonly status: vscode.StatusBarItem) {
    const schedule = (): void => {
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.refresh();
      }, 50);
    };
    this.subscriptions.push(
      vscode.window.onDidChangeTextEditorSelection(schedule),
      vscode.window.onDidChangeActiveTextEditor(schedule),
      vscode.workspace.onDidChangeTextDocument((change) => {
        if (vscode.window.activeTextEditor?.document === change.document) schedule();
      }),
      vscode.workspace.onDidCloseTextDocument((closed) => {
        this.cache.delete(closed.uri.toString());
      })
    );
    this.refresh();
  }

  public dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    for (const subscription of this.subscriptions) subscription.dispose();
    this.status.dispose();
  }

  private setWords(count: number): void {
    this.wordsText = count > 0 ? `${count}w` : '';
  }

  private setDocument(editor: vscode.TextEditor | undefined): void {
    const name = editor?.document.uri.path.split('/').pop() ?? '';
    if (!editor || !isMetricDocument(editor.document)) {
      this.documentText = '';
      this.documentKey = '';
      this.documentTooltip = '';
      return;
    }
    const key = editor.document.uri.toString();
    const cached = this.cache.get(key);
    const metrics = cached?.version === editor.document.version
      ? cached
      : {
        version: editor.document.version,
        lines: editor.document.lineCount,
        tokens: Math.ceil(Buffer.byteLength(editor.document.getText(), 'utf8') / 4)
      };
    this.cache.set(key, metrics);
    const text = `${metrics.lines}L~${metrics.tokens}t`;
    if (text !== this.documentText || key !== this.documentKey) {
      this.documentText = text;
      this.documentKey = key;
      this.documentTooltip = `**${name}**\n\n${metrics.lines} lines. Token count is an estimate: UTF-8 bytes ÷ 4, rounded up.`;
    }
  }

  private renderStatus(): void {
    const text = `${this.wordsText}${this.documentText}`;
    if (!text) {
      this.status.hide();
      this.statusText = '';
      return;
    }
    if (text !== this.statusText) this.status.text = text;
    const tooltip = [
      this.wordsText ? 'Words in the active non-empty selection(s).' : '',
      this.documentTooltip
    ].filter(Boolean).join('\n\n');
    this.status.tooltip = new vscode.MarkdownString(tooltip);
    this.statusText = text;
    this.status.show();
  }

  public refresh(): void {
    if (this.disposed) return;
    const editor = vscode.window.activeTextEditor;
    let count = 0;
    if (editor) {
      const matcher = /\S+/gu;
      for (const selection of editor.selections) {
        if (selection.isEmpty) continue;
        matcher.lastIndex = 0;
        const selected = editor.document.getText(selection);
        while (matcher.exec(selected) !== null) count += 1;
      }
    }
    this.setWords(count);
    this.setDocument(editor);
    this.renderStatus();
  }
}
