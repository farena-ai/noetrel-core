#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#ifndef Stage
  #define Stage "..\..\..\outputs\windows\stage"
#endif

[Setup]
AppId={{9F3E7A12-5B8C-4D91-A6E2-8C4F1B7D2E09}
AppName=Noetrel Core
AppVersion={#AppVersion}
AppVerName=Noetrel Core {#AppVersion}
AppPublisher=Backstage Coding
AppPublisherURL=https://noetrel.com/core/
AppSupportURL=https://github.com/farena-ai/noetrel-core
AppUpdatesURL=https://github.com/farena-ai/noetrel-core/releases/latest
VersionInfoVersion={#AppVersion}
VersionInfoDescription=Noetrel Core — Engineering & Business Agent Harness
DefaultDirName={autopf}\NoetrelCore
DefaultGroupName=Noetrel Core
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputBaseFilename=Noetrel-Core-Setup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
SetupIconFile=..\src\core.ico
WizardImageFile=wizard-large.bmp
WizardSmallImageFile=wizard-small.bmp
UninstallDisplayIcon={app}\NoetrelCore.exe
UninstallDisplayName=Noetrel Core
#ifdef SignTool
SignTool={#SignTool}
SignedUninstaller=yes
#endif
ChangesEnvironment=yes
CloseApplications=yes
DisableProgramGroupPage=yes

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts:"; Flags: unchecked

[Files]
Source: "{#Stage}\NoetrelCore.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\node\*"; DestDir: "{app}\node"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\server\*"; DestDir: "{app}\server"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\bin\*"; DestDir: "{app}\bin"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Noetrel Core"; Filename: "{app}\NoetrelCore.exe"
Name: "{autodesktop}\Noetrel Core"; Filename: "{app}\NoetrelCore.exe"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Environment"; ValueType: expandsz; ValueName: "Path"; ValueData: "{olddata};{app}\bin"; Check: NeedsAddPath('{app}\bin')

[Run]
Filename: "{app}\NoetrelCore.exe"; Description: "Launch Noetrel Core Workbench"; Flags: nowait postinstall skipifsilent

[Code]
function NeedsAddPath(Param: string): boolean;
var
  OrigPath: string;
begin
  if not RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', OrigPath) then begin
    Result := True;
    exit;
  end;
  Result := Pos(';' + Uppercase(ExpandConstant(Param)) + ';', ';' + Uppercase(OrigPath) + ';') = 0;
end;
