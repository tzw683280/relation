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
#define AppVersion "0.1.1"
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
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
CloseApplications=yes
RestartApplications=no
AppMutex=Local\RelationLauncher
UninstallDisplayIcon={app}\{#AppExeName}
SetupIconFile=..\assets\branding\relation.ico
SetupLogging=yes

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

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
    DownloadTemporaryFile(WebView2DownloadUrl, Bootstrapper, '', nil);
  except
    Log('WebView2 引导程序下载失败：' + GetExceptionMessage);
    Exit;
  end;

  if not ShellExec('runas', Bootstrapper, '/silent /install', '', SW_HIDE,
                   ewWaitUntilTerminated, ResultCode) then
  begin
    Log(Format('WebView2 提权安装失败，code=%d；尝试当前用户安装。', [ResultCode]));
    if not Exec(Bootstrapper, '/silent /install', '', SW_HIDE,
                ewWaitUntilTerminated, ResultCode) then
    begin
      Log(Format('WebView2 引导程序无法执行，code=%d。', [ResultCode]));
      Exit;
    end;
  end;

  Log(Format('WebView2 引导程序退出码=%d。', [ResultCode]));
  Result := IsWebView2Installed();
end;

procedure EnsureWebView2();
var
  Answer: Integer;
  ResultCode: Integer;
begin
  if IsWebView2Installed() then
  begin
    Log('WebView2 Runtime 已安装。');
    Exit;
  end;

  if WizardSilent() then
  begin
    if TryInstallWebView2() then
      Log('WebView2 Runtime 静默安装成功。')
    else
      Log('WebView2 Runtime 缺失且静默安装失败。');
    Exit;
  end;

  Answer := MsgBox(
    '未检测到 Microsoft Edge WebView2 Runtime。' + #13#10#13#10 +
    'Relation 需要它来显示界面。是否现在从微软官方地址下载并安装？',
    mbConfirmation, MB_YESNO);

  if Answer = IDYES then
  begin
    if TryInstallWebView2() then
    begin
      MsgBox('WebView2 Runtime 已安装完成。', mbInformation, MB_OK);
      Exit;
    end;
    MsgBox(
      'WebView2 Runtime 安装失败。' + #13#10#13#10 +
      '请从微软官方页面手动安装后重新启动 Relation：' + #13#10 + WebView2InfoUrl,
      mbError, MB_OK);
  end
  else
  begin
    MsgBox(
      '未安装 WebView2 Runtime，Relation 暂时无法打开页面。' + #13#10#13#10 +
      '官方下载地址：' + #13#10 + WebView2InfoUrl,
      mbError, MB_OK);
  end;

  ShellExec('open', WebView2InfoUrl, '', '', SW_SHOWNORMAL, ewNoWait, ResultCode);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    EnsureWebView2();
  end;
end;
