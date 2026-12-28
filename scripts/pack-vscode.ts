// Packs clients/vscode into a valid .vsix (ZIP) package at outputs/noetrel-core-vscode-<ver>.vsix.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const pkg = JSON.parse(readFileSync(join(ROOT, 'clients', 'vscode', 'package.json'), 'utf8')) as {
  name: string;
  publisher: string;
  version: string;
  displayName: string;
  description: string;
};

const outDir = join(ROOT, 'outputs', 'release');
const stage = join(ROOT, 'outputs', 'vsix-stage');
rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, 'extension'), { recursive: true });
mkdirSync(outDir, { recursive: true });

cpSync(join(ROOT, 'clients', 'vscode'), join(stage, 'extension'), { recursive: true });
writeFileSync(
  join(stage, '[Content_Types].xml'),
  `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".svg" ContentType="image/svg+xml"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>\n`,
);
writeFileSync(
  join(stage, 'extension.vsixmanifest'),
  `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}"/>
    <DisplayName>${pkg.displayName}</DisplayName>
    <Description xml:space="preserve">${pkg.description}</Description>
    <Categories>Programming Languages,Other</Categories>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/></Assets>
</PackageManifest>\n`,
);

const outFile = join(outDir, `noetrel-core-vscode-${pkg.version}.vsix`);
rmSync(outFile, { force: true });
if (process.platform === 'win32') {
  execFileSync('powershell.exe', [
    '-NoProfile',
    '-Command',
    `Compress-Archive -Path "${stage}\\*" -DestinationPath "${outFile}.zip" -Force; Move-Item -Force "${outFile}.zip" "${outFile}"`,
  ]);
} else {
  execFileSync('zip', ['-qr', outFile, '.'], { cwd: stage });
}
rmSync(stage, { recursive: true, force: true });
process.stdout.write(`Packed ${outFile}\n`);
