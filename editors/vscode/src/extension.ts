// Cavix VS Code extension — pre-PR local review. It collects the open workspace
// files, posts them to the local Cavix review server (@cavix/ide
// createLocalReviewServer), and renders the results as native diagnostics. The
// SAME engine runs here as in the PR pipeline, so what you see locally is what
// Cavix would post.
import * as vscode from "vscode";

interface CavixDiagnostic {
  path: string;
  line: number;
  endLine?: number;
  severity: "error" | "warning" | "information" | "hint";
  source: string;
  ruleId?: string;
  message: string;
}

const SEVERITY: Record<CavixDiagnostic["severity"], vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  information: vscode.DiagnosticSeverity.Information,
  hint: vscode.DiagnosticSeverity.Hint,
};

export function activate(context: vscode.ExtensionContext) {
  const collection = vscode.languages.createDiagnosticCollection("cavix");
  context.subscriptions.push(collection);

  const decoder = new TextDecoder();
  let running = false;
  let again = false;

  const review = async () => {
    if (!vscode.workspace.workspaceFolders?.length) return;
    // Saving five files in a row is one review of the last state, not five
    // racing each other to paint the Problems panel.
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        await reviewOnce();
      } while (again);
    } catch (err) {
      // Almost always the server is not running. Said quietly: this happens on
      // every save, and a pop-up on every save is how an extension gets removed.
      vscode.window.setStatusBarMessage(`Cavix: ${(err as Error).message}. Is the local review server running (npm run ide-server)?`, 5000);
    } finally {
      running = false;
    }
  };

  const reviewOnce = async () => {
    const uris = await vscode.workspace.findFiles("**/*.{js,ts,tsx,py,go,c,cpp,java,cs,cob,pls,sql,tf,yaml}", "**/node_modules/**", 500);
    // Keyed by the path sent, so a finding goes back to the exact file it came
    // from. With several folders open that path starts with the folder's name,
    // and joining it onto the first folder pointed at a file that did not exist.
    const byPath = new Map<string, vscode.Uri>();
    const files = await Promise.all(
      uris.map(async (u) => {
        const path = vscode.workspace.asRelativePath(u);
        byPath.set(path, u);
        // Decoded, not toString(): readFile gives bytes, and a Uint8Array turned
        // into a string is "47,47,32,..." rather than the file.
        return { path, content: decoder.decode(await vscode.workspace.fs.readFile(u)) };
      }),
    );
    const base = vscode.workspace.getConfiguration("cavix").get<string>("serverUrl", "http://127.0.0.1:7077");
    const res = await fetch(`${base}/review`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ files }) });
    if (!res.ok) throw new Error(`the review server answered ${res.status}`);
    const { diagnostics, summary } = (await res.json()) as { diagnostics: CavixDiagnostic[]; summary: string };

    collection.clear();
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const d of diagnostics) {
      const uri = byPath.get(d.path);
      if (!uri) continue;
      const line = Math.max(0, d.line - 1);
      const range = new vscode.Range(line, 0, Math.max(line, (d.endLine ?? d.line) - 1), 200);
      const diag = new vscode.Diagnostic(range, d.message, SEVERITY[d.severity]);
      diag.source = d.source;
      diag.code = d.ruleId;
      const abs = uri.toString();
      (byFile.get(abs) ?? byFile.set(abs, []).get(abs)!).push(diag);
    }
    for (const [uri, diags] of byFile) collection.set(vscode.Uri.parse(uri), diags);
    vscode.window.setStatusBarMessage(`🔬 ${summary}`, 5000);
  };

  context.subscriptions.push(vscode.commands.registerCommand("cavix.reviewWorkingTree", review));
  // Asked on each save, so the setting takes effect when it is changed.
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(() => {
      if (vscode.workspace.getConfiguration("cavix").get<boolean>("reviewOnSave", true)) void review();
    }),
  );
}

export function deactivate() {}
