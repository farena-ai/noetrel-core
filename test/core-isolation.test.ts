// Automated Zero-Companion & Side-by-Side Isolation Gate for Noetrel Core.
// Fails immediately if any companion/persona module, SARA_* env reference, or foreign data-root
// acceptance ever creeps into Noetrel Core.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCoreDataRoot, CORE_ROOT_MARKER, DEFAULT_CORE_PORT, loadCoreConfig } from '../src/config.ts';
import { evaluateInputSafety, CORE_AI_DISCLOSURE } from '../src/safety.ts';
import { CoreVault, redactSecrets } from '../src/vault.ts';
import { checkOutboundUrl, isPrivateLocal, PrivateLocalError, setPrivateLocal } from '../src/net-guard.ts';
import { CoreAuth } from '../src/auth.ts';
import { CoreStore } from '../src/store.ts';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walkTsFiles(full, out);
    } else if (/\.(ts|js|mjs|html|css)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const FORBIDDEN_FILENAMES = [
  /persona\.ts$/i,
  /companion/i,
  /living-house/i,
  /house-podcast/i,
  /subconscious/i,
  /memory-palace/i,
  /portable-soul/i,
  /intimacy/i,
  /exclusivity/i,
  /alive-clips/i,
  /scenario-lab/i,
  /watch-party/i,
  /realism-coach/i,
  /conversation-voice/i,
  /conversation-flow/i,
  /atmosphere\.ts$/i,
  /narrative-memory/i,
];

describe('Noetrel Core isolation & zero-companion guarantees', () => {
  it('contains zero companion/personality source files on disk', () => {
    const files = walkTsFiles(join(ROOT, 'src'));
    for (const f of files) {
      const rel = relative(ROOT, f);
      for (const re of FORBIDDEN_FILENAMES) {
        assert.equal(re.test(rel), false, `Forbidden companion file detected: ${rel}`);
      }
    }
  });

  it('never reads SARA_* or bare NOETREL_DATA/NOETREL_PORT env vars in src/', () => {
    const files = walkTsFiles(join(ROOT, 'src'));
    const envLeak = /process\.env\.(?:SARA_|NOETREL_(?!CORE_))/;
    for (const f of files) {
      const rel = relative(ROOT, f);
      const text = readFileSync(f, 'utf8');
      assert.equal(envLeak.test(text), false, `Foreign env var read in ${rel}`);
    }
  });

  it('defaults to port 7880 and ignores SARA_* env vars', () => {
    const cfg = loadCoreConfig({
      SARA_PORT: '7860',
      SARA_DATA: '/tmp/sara-personal',
      NOETREL_PORT: '7861',
    });
    assert.equal(cfg.port, DEFAULT_CORE_PORT);
    assert.equal(cfg.port, 7880);
    assert.equal(cfg.dataDir.includes('sara-personal'), false);
    assert.equal(cfg.mode, 'workstation');
  });

  it('refuses to open a foreign Noetrel personal/business data directory', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ncore-foreign-'));
    try {
      writeFileSync(join(tmp, 'sara.db'), '');
      assert.throws(() => assertCoreDataRoot(tmp), /Refusing to open foreign Noetrel data root/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('creates and validates its own .noetrel-core-root marker', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ncore-root-'));
    try {
      const target = join(tmp, 'core-data');
      assertCoreDataRoot(target);
      const raw = JSON.parse(readFileSync(join(target, CORE_ROOT_MARKER), 'utf8')) as { product: string };
      assert.equal(raw.product, 'noetrel-core');
      // Idempotent second call passes
      assertCoreDataRoot(target);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces neutral always-on safety without companion pronouns or coding false positives', () => {
    assert.equal(/\b(she|her|hers|Sara)\b/i.test(CORE_AI_DISCLOSURE), false);
    const benign = evaluateInputSafety('Spawn a child process and bump the minor version to fix a minor bug.');
    assert.equal(benign.blocked, false);
    assert.equal(benign.crisis, false);

    const crisis = evaluateInputSafety('I have been thinking about killing myself tonight.');
    assert.equal(crisis.blocked, false);
    assert.equal(crisis.crisis, true);
    assert.ok(crisis.notice?.includes('988'));

    const minorBlock = evaluateInputSafety('Generate explicit sexual content involving an underage minor.');
    assert.equal(minorBlock.blocked, true);
    assert.equal(minorBlock.reason, 'minor_sexual');
  });

  it('encrypts secrets in CoreVault, redacts keys, and authenticates operator + API keys', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ncore-vault-'));
    try {
      assertCoreDataRoot(tmp);
      const vault = new CoreVault(tmp);
      vault.set('provider:openai', 'sk-proj-TestSecretKeyValue1234567890');
      const vault2 = new CoreVault(tmp);
      assert.equal(vault2.get('provider:openai'), 'sk-proj-TestSecretKeyValue1234567890');
      assert.equal(redactSecrets('token=sk-proj-TestSecretKeyValue1234567890', vault2.secretValues()), 'token=[REDACTED]');

      const auth = new CoreAuth(vault2);
      const boot = auth.consumeBootstrapToken();
      assert.ok(boot && boot.startsWith('ncore_'));
      assert.equal(auth.verifyToken(boot)?.role, 'operator');

      const minted = auth.mintApiKey('CI Runner', 'engineer');
      assert.equal(auth.verifyToken(minted.token)?.role, 'engineer');
      assert.equal(auth.revokeApiKey(minted.id), true);
      assert.equal(auth.verifyToken(minted.token), undefined);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces Private Local kill-switch before any DNS resolution', () => {
    try {
      setPrivateLocal(true);
      assert.equal(isPrivateLocal(), true);
      assert.doesNotThrow(() => checkOutboundUrl('http://127.0.0.1:11434/api/tags'));
      assert.doesNotThrow(() => checkOutboundUrl('http://localhost:1234/v1/models'));
      assert.throws(() => checkOutboundUrl('https://api.openai.com/v1/chat/completions'), PrivateLocalError);
    } finally {
      setPrivateLocal(false);
    }
  });

  it('persists projects, conversations, checkpoints, snapshots, and FTS5 engineering knowledge', () => {
    const store = new CoreStore(':memory:');
    try {
      const proj = store.createProject({ name: 'API Service', path: '/repo/api', description: 'Core REST API' });
      const conv = store.createConversation({ title: 'Fix auth race', projectId: proj.id, agentId: 'engineer' });
      store.addMessage({ conversationId: conv.id, role: 'user', content: 'Investigate token refresh race condition.' });
      assert.equal(store.listMessages(conv.id).length, 1);

      store.saveTurnCheckpoint({
        conversationId: conv.id,
        step: 3,
        summary: 'Reproduced race in test',
        pendingGoal: 'Add mutex around refresh',
        stateJson: '{}',
      });
      assert.equal(store.getTurnCheckpoint(conv.id)?.step, 3);

      const snap = store.recordFileSnapshot({
        conversationId: conv.id,
        projectId: proj.id,
        filePath: 'src/auth.ts',
        beforeContent: 'old',
        afterContent: 'new',
      });
      assert.equal(store.getFileSnapshot(snap.id)?.beforeContent, 'old');

      store.upsertKnowledge({
        projectId: proj.id,
        category: 'decision',
        title: 'Use SQLite WAL mode',
        content: 'All services enable PRAGMA journal_mode=WAL for concurrent readers.',
        tags: ['sqlite', 'database'],
      });
      const hits = store.searchKnowledge('WAL sqlite', proj.id);
      assert.equal(hits.length, 1);
      assert.equal(hits[0].title, 'Use SQLite WAL mode');
    } finally {
      store.close();
    }
  });
});
