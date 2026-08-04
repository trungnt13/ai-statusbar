import * as vscode from 'vscode';

type DocumentMetrics = { version: number; lines: number; tokens: number };
type SelectionMetrics = { selections: number; words: number; lines: number; utf8Bytes: number };

function estimateTokenCount(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

function countTextLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\r') {
      lines += 1;
      if (text[index + 1] === '\n') index += 1;
    } else if (text[index] === '\n') {
      lines += 1;
    }
  }
  return /[\r\n]$/u.test(text) ? lines - 1 : lines;
}

function countSelectionMetrics(editor: vscode.TextEditor | undefined): SelectionMetrics {
  const metrics: SelectionMetrics = { selections: 0, words: 0, lines: 0, utf8Bytes: 0 };
  if (!editor) return metrics;
  const matcher = /\S+/gu;
  for (const selection of editor.selections) {
    if (selection.isEmpty) continue;
    metrics.selections += 1;
    matcher.lastIndex = 0;
    const selected = editor.document.getText(selection);
    while (matcher.exec(selected) !== null) metrics.words += 1;
    metrics.lines += countTextLines(selected);
    metrics.utf8Bytes += Buffer.byteLength(selected, 'utf8');
  }
  return metrics;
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
  private statusTooltip = '';
  private statusVisible = false;

  public constructor(private readonly status: vscode.StatusBarItem) {
    let fullDocumentRefreshAfter = 0;
    const scheduleRefresh = (delay: number): void => {
      if (!vscode.window.state.focused) return;
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        if (fullDocumentRefreshAfter <= Date.now()) fullDocumentRefreshAfter = 0;
        this.refresh();
        const hasSelectedText = vscode.window.activeTextEditor?.selections.some((selection) => !selection.isEmpty);
        if (!hasSelectedText && fullDocumentRefreshAfter > Date.now()) {
          scheduleRefresh(fullDocumentRefreshAfter - Date.now());
        }
      }, delay);
    };
    this.subscriptions.push(
      vscode.window.onDidChangeTextEditorSelection(() => {
        const hasSelectedText = vscode.window.activeTextEditor?.selections.some((selection) => !selection.isEmpty);
        scheduleRefresh(hasSelectedText ? 50 : Math.max(50, fullDocumentRefreshAfter - Date.now()));
      }),
      vscode.window.onDidChangeActiveTextEditor(() => {
        fullDocumentRefreshAfter = 0;
        scheduleRefresh(50);
      }),
      vscode.workspace.onDidChangeTextDocument((change) => {
        if (vscode.window.activeTextEditor?.document === change.document) {
          fullDocumentRefreshAfter = Date.now() + 200;
          const hasSelectedText = vscode.window.activeTextEditor.selections.some((selection) => !selection.isEmpty);
          scheduleRefresh(hasSelectedText ? 50 : 200);
        }
      }),
      vscode.window.onDidChangeWindowState((state) => {
        if (state.focused) {
          fullDocumentRefreshAfter = 0;
          scheduleRefresh(0);
        }
        else if (this.timer !== undefined) {
          clearTimeout(this.timer);
          this.timer = undefined;
        }
      }),
      vscode.workspace.onDidCloseTextDocument((closed) => {
        this.cache.delete(closed.uri.toString());
      })
    );
    scheduleRefresh(0);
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

  private setDocument(editor: vscode.TextEditor | undefined, selectionMetrics: SelectionMetrics): void {
    const name = editor?.document.uri.path.split('/').pop() ?? '';
    if (!editor) {
      this.documentText = '';
      this.documentKey = '';
      this.documentTooltip = '';
      return;
    }
    const key = editor.document.uri.toString();
    const hasSelectedText = selectionMetrics.selections > 0;
    const displayKey = `${key}:${hasSelectedText ? 'selection' : 'document'}`;
    const metrics = hasSelectedText
      ? {
        lines: selectionMetrics.lines,
        tokens: Math.ceil(selectionMetrics.utf8Bytes / 4)
      }
      : this.fullDocumentMetrics(editor.document, key);
    const text = `${metrics.lines}L~${metrics.tokens}t`;
    if (text !== this.documentText || displayKey !== this.documentKey) {
      this.documentText = text;
      this.documentKey = displayKey;
      const scope = hasSelectedText ? 'selected text' : 'active file';
      this.documentTooltip = `**${name}**\n\n${metrics.lines} lines in the ${scope}. Token count is an estimate: UTF-8 bytes ÷ 4, rounded up.`;
    }
  }

  private fullDocumentMetrics(document: vscode.TextDocument, key: string): DocumentMetrics {
    const cached = this.cache.get(key);
    if (cached?.version === document.version) return cached;
    const metrics = {
      version: document.version,
      lines: document.lineCount,
      tokens: estimateTokenCount(document.getText())
    };
    this.cache.set(key, metrics);
    return metrics;
  }

  private renderStatus(): void {
    const text = `${this.wordsText}${this.documentText}`;
    if (!text) {
      if (this.statusVisible) this.status.hide();
      this.statusText = '';
      this.statusTooltip = '';
      this.statusVisible = false;
      return;
    }
    if (text !== this.statusText) this.status.text = text;
    const tooltip = [
      this.wordsText ? 'Words in the active non-empty selection(s).' : '',
      this.documentTooltip
    ].filter(Boolean).join('\n\n');
    if (tooltip !== this.statusTooltip) this.status.tooltip = new vscode.MarkdownString(tooltip);
    this.statusText = text;
    this.statusTooltip = tooltip;
    if (!this.statusVisible) {
      this.status.show();
      this.statusVisible = true;
    }
  }

  public refresh(): void {
    if (this.disposed || !vscode.window.state.focused) return;
    const editor = vscode.window.activeTextEditor;
    const selectionMetrics = countSelectionMetrics(editor);
    this.setWords(selectionMetrics.words);
    this.setDocument(editor, selectionMetrics);
    this.renderStatus();
  }
}
