// v1.1.0 Tests: Real Isolated MIT Plugin Execution (secret-scanner), Structured Code Diagnostics,
// and Unified Line-by-Line Diff Engine.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoreAudit } from '../src/audit.ts';
import { LivePluginHost } from '../src/plugin-runner.ts';
import { CoreStore } from '../src/store.ts';
import { computeUnifiedDiff, parseDiagnostics } from '../src/tools/diagnostics.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { CoreVault } from '../src/vault.ts';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

describe('Noetrel Core v1.1.0: Live Isolated Plugin Host, Diagnostics & Diff Engine', () => {
  it('boots the bundled MIT secret-scanner plugin in an isolated child process and executes its live tool', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ncore-plug-'));
    try {
      const store = new CoreStore(':memory:');
      const vault = new CoreVault(tmp);
      const audit = new CoreAudit(store.db);
      const tools = new ToolRegistry();
      const host = new LivePluginHost(ROOT, tools);

      const started = await host.startPlugin('secret-scanner');
      try {
        assert.ok(started.tools.includes('plugin_secret_scanner_analyze'));
        const tool = tools.get('plugin_secret_scanner_analyze');
        assert.ok(tool);

        // Synthetic non-real AWS-shaped pattern split in parts to avoid false secret alerts
        const fakeAws = 'AKIA' + 'IOSFODNN7EXAMPLE';
        const res = await tool.run(
          { files: [{ path: 'config.env', text: `AWS_KEY=${fakeAws}\nSAFE=1\n` }] },
          { conversationId: 'c1', workspaceRoot: tmp, store, vault, audit, sandboxMode: false },
        );
        assert.equal(res.ok, true);
        assert.ok(res.output.includes('findings'));
      } finally {
        host.stopAll();
      }
      assert.equal(tools.get('plugin_secret_scanner_analyze'), undefined);
      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('computes clean unified diff lines and parses TypeScript/compiler diagnostics', () => {
    const diff = computeUnifiedDiff('line1\noldValue\nline3', 'line1\nnewValue\nline3');
    assert.ok(diff.some((d) => d.kind === 'del' && d.text === 'oldValue'));
    assert.ok(diff.some((d) => d.kind === 'add' && d.text === 'newValue'));

    const parsed = parseDiagnostics('src/auth.ts(42,10): error TS2304: Cannot find name "Foo".\n');
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].file, 'src/auth.ts');
    assert.equal(parsed[0].line, 42);
    assert.equal(parsed[0].severity, 'error');
  });
});
