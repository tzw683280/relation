; Relation Windows x64 安装脚本（Inno Setup 7）
;
; 构建：powershell -ExecutionPolicy Bypass -File installer\build.ps1
; 产物：dist\Relation-Setup-x64.exe
;
; 设计约束：
;   * 按当前用户安装，默认不要求管理员权限；
;   * 程序目录与用户数据目录分离，卸载不删除用户数据与凭据；
;   * 不在安装包中写入任何云端地址，已包含本机前端与 API 生产产物；
;   * WebView2 缺失时只调用微软官方引导程序。

#define AppName "Relation"
#define AppVersion "0.1.3"
#define AppPublisher "Relation"
#define AppExeName "Relation.Launcher.exe"
#define StagingDir "..\dist\staging"

[Setup]
AppId={{B7E9E3A4-2C4F-4A53-9F4A-1D9C7B6E5A21}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
VersionInfoVersion={#AppVersion}.0
DefaultDirName={localappdata}\Programs\Relation
DefaultGroupName=Relation
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=Relation-Setup-x64
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0.26200
CloseApplications=yes
RestartApplications=no
AppMutex=Local\RelationLauncher
UninstallDisplayIcon={app}\{#AppExeName}
SetupIconFile=..\assets\branding\relation.ico
SetupLogging=yes

; build.ps1 仅在显式配置 RELATION_SIGN_CERT_SHA1 时定义此宏。
; 配置签名工具后 Inno Setup 会在编译期签 Setup 与 Uninstaller。
#ifdef RelationSignToolName
SignTool={#RelationSignToolName}
#endif

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Messages]
WindowsVersionNotSupported=Relation 需要 Windows 11 25H2 或更高版本（x64，内部版本 26200 起）。请通过 Windows 更新升级系统后重试。
OnlyOnTheseArchitectures=Relation 仅支持 Windows 11 x64（Intel 或 AMD），不支持 ARM64 或 32 位系统。

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务："

[Files]
Source: "{#StagingDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Relation"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\{#AppExeName}"
Name: "{autoprograms}\卸载 Relation"; Filename: "{uninstallexe}"; IconFilename: "{uninstallexe}"
Name: "{autodesktop}\Relation"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExeName}"; Description: "立即启动 Relation"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; 仅删除安装程序生成的配置与运行时缓存；用户数据与凭据不在 {app} 下。
Type: files; Name: "{app}\launcher.json"
Type: filesandordirs; Name: "{app}\local-engine\__pycache__"
Type: filesandordirs; Name: "{app}\local-engine\moect\__pycache__"
Type: filesandordirs; Name: "{app}\local-engine\moect\wx4\__pycache__"

[Code]
const
  WebView2ClientGuid = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  WebView2DownloadUrl = 'https://go.microsoft.com/fwlink/p/?LinkId=2124703';
  WebView2InfoUrl = 'https://developer.microsoft.com/microsoft-edge/webview2/';

function InitializeSetup(): Boolean;
var
  Version: TWindowsVersion;
begin
  GetWindowsVersionEx(Version);
  Result := Version.ProductType = 1;
  if not Result then
  begin
    Log('Relation requires Windows 11 x64 workstation.');
    SuppressibleMsgBox('Relation 仅支持 Windows 11 x64 桌面系统，不支持 Windows Server。', mbError, MB_OK, IDOK);
  end;
end;

function QueryWebView2Version(RootKey: Integer; const SubKey: String): String;
var
  Value: String;
begin
  Result := '';
  if RegQueryStringValue(RootKey, SubKey, 'pv', Value) then
    if (Value <> '') and (Value <> '0.0.0.0') then
      Result := Value;
end;

function IsWebView2Installed(): Boolean;
begin
  Result :=
    (QueryWebView2Version(HKLM64, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WebView2ClientGuid) <> '') or
    (QueryWebView2Version(HKLM32, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WebView2ClientGuid) <> '') or
    (QueryWebView2Version(HKCU, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WebView2ClientGuid) <> '');
end;

function TryInstallWebView2(): Boolean;
var
  Bootstrapper: String;
  ResultCode: Integer;
begin
  Result := False;
  Bootstrapper := ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe');

  try
    DownloadTemporaryFile(WebView2DownloadUrl, 'MicrosoftEdgeWebview2Setup.exe', '', nil);
  except
    Log('WebView2 引导程序下载失败：' + GetExceptionMessage);
    Exit;
  end;

  if not Exec(Bootstrapper, '/silent /install', '', SW_HIDE,
              ewWaitUntilTerminated, ResultCode) then
  begin
    Log(Format('WebView2 引导程序无法执行，code=%d。', [ResultCode]));
    Exit;
  end;
  Log(Format('WebView2 引导程序退出码=%d。', [ResultCode]));
  Result := IsWebView2Installed();
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if IsWebView2Installed() then Exit;
  Result := 'Relation 需要 Microsoft Edge WebView2 Runtime。请安装后重试。' + #13#10 + WebView2InfoUrl;
  if not WizardSilent() then
    if MsgBox('缺少 WebView2 Runtime。是否从微软下载安装到当前用户？',
              mbConfirmation, MB_YESNO) <> IDYES then Exit;
  if TryInstallWebView2() then
    Result := ''
  else
    Log(Result);
end;
