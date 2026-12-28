// Noetrel Core main entry point: `node src/main.ts`
// Flags: --version | --doctor | --reset-token
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { assertCoreDataRoot, CORE_BRAND, CORE_VERSION, loadCoreConfig } from './config.ts';
import { writeFileAtomic } from './fs-util.ts';
import { createCoreRuntime } from './server.ts';
import { CoreVault } from './vault.ts';
import { CoreAuth } from './auth.ts';

async function main(): Promise<void> {
  const flag = process.argv[2];
  if (flag === '--version' || flag === '-v') {
    process.stdout.write(`${CORE_BRAND} ${CORE_VERSION}\n`);
    return;
  }

  const config = loadCoreConfig(process.env);

  if (flag === '--doctor') {
    const okNode = Number(process.versions.node.split('.')[0]) >= 24;
    const report = {
      product: 'noetrel-core',
      version: CORE_VERSION,
      node: process.versions.node,
      nodeSupported: okNode,
      mode: config.mode,
      host: config.host,
      port: config.port,
      dataDir: config.dataDir,
      dataDirExists: existsSync(config.dataDir),
      privateLocal: config.privateLocal,
    };
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }

  assertCoreDataRoot(config.dataDir);

  if (flag === '--reset-token') {
    const vault = new CoreVault(config.dataDir, config.masterKeyEnv);
    const auth = new CoreAuth(vault);
    const fresh = auth.resetOperatorToken();
    process.stdout.write(`New Noetrel Core operator token:\n${fresh}\n`);
    return;
  }

  const runtime = createCoreRuntime(config);
  const bootstrapToken = runtime.auth.consumeBootstrapToken();

  // Desktop wrapper local session handoff (only when launched by native Windows/macOS desktop app on loopback)
  if (process.env.NOETREL_CORE_DESKTOP_BOOTSTRAP === '1' && (config.host === '127.0.0.1' || config.host === 'localhost')) {
    let desktopTok = runtime.vault.get('auth:desktop-handoff-token');
    if (!desktopTok) {
      desktopTok = runtime.auth.mintApiKey('Noetrel Core Desktop', 'operator').token;
      runtime.vault.set('auth:desktop-handoff-token', desktopTok);
    }
    writeFileAtomic(join(config.dataDir, 'desktop-session.token'), desktopTok + '\n', 0o600);
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    runtime.server.once('error', rejectListen);
    runtime.server.listen(config.port, config.host, () => resolveListen());
  });

  const addr = runtime.server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
  process.stdout.write(`\n${CORE_BRAND} v${CORE_VERSION} (${config.mode} mode)\n`);
  process.stdout.write(`Workbench: http://${config.host}:${actualPort}\n`);
  process.stdout.write(`Data root: ${config.dataDir}\n`);
  if (bootstrapToken) {
    process.stdout.write(`\nFirst-run Operator Token (save this to sign in):\n  ${bootstrapToken}\n\n`);
  }

  const shutdown = () => {
    void runtime.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main().catch((err: unknown) => {
  process.stderr.write(`Noetrel Core startup failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
