const vscode = require('vscode');

function activate(context) {
  const provider = {
    resolveWebviewView(webviewView) {
      webviewView.webview.options = { enableScripts: true };
      const cfg = vscode.workspace.getConfiguration('noetrelCore');
      const serverUrl = cfg.get('serverUrl', 'http://127.0.0.1:7880').replace(/\/+$/, '');
      webviewView.webview.html = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #0e1116; color: #e6edf3; padding: 14px; }
  a.btn { display: inline-block; margin-top: 10px; padding: 8px 12px; background: #0891b2; color: #fff; text-decoration: none; border-radius: 6px; }
  code { background: #161b22; padding: 2px 6px; border-radius: 4px; color: #22d3ee; }
</style></head>
<body>
  <h3>Noetrel Core</h3>
  <p>Connected server: <code>${serverUrl}</code></p>
  <p>Straight engineering &amp; business harness — zero companion settings.</p>
  <a class="btn" href="${serverUrl}" target="_blank">Open Full Workbench</a>
</body>
</html>`;
    },
  };
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('noetrelCore.workbench', provider));
}

function deactivate() {}

module.exports = { activate, deactivate };
