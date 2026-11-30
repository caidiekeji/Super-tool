; DeskFlow 桌面效率工作台 — Windows 安装包（NSIS 3.04 / Unicode）
Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

!define APP_NAME "DeskFlow 桌面效率工作台"
!define APP_EXE "DeskFlow 桌面效率工作台.exe"
!define APP_VERSION "1.3.0"
!define APP_PUBLISHER "DeskFlow"
!define APP_ID "DeskFlow"

Name "${APP_NAME}"
OutFile "../dist/DeskFlow-Setup-${APP_VERSION}-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\DeskFlow"
InstallDirRegKey HKCU "Software\${APP_ID}" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 64
ShowInstDetails show
ShowUninstDetails show

VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=2052 "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey /LANG=2052 "FileDescription" "桌面效率工作台安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "MIT License"

!define MUI_ICON "icon-nsis.ico"
!define MUI_UNICON "icon-nsis.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 DeskFlow"
!define MUI_FINISHPAGE_SHOWREADME ""
!define MUI_WELCOMEPAGE_TITLE "DeskFlow 桌面效率工作台"
!define MUI_WELCOMEPAGE_TEXT "把桌面上堆积的文件，变成可预览、可否决、可一键回撤的整理方案；截图随手标注、打码、识别文字，并全部索引在本机。$\r$\n$\r$\n全部处理在本机完成，不上传任何文件内容。"
!define MUI_DIRECTORYPAGE_TEXT_TOP "选择安装位置。建议保留默认目录，无需管理员权限。"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

Section "DeskFlow 主程序" SecMain
  SectionIn RO
  SetOutPath "$INSTDIR"
  File /r "../dist/win-unpacked/*.*"

  CreateDirectory "$SMPROGRAMS\DeskFlow"
  CreateShortCut "$SMPROGRAMS\DeskFlow\DeskFlow 桌面效率工作台.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortCut "$SMPROGRAMS\DeskFlow\卸载 DeskFlow.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortCut "$DESKTOP\DeskFlow 桌面效率工作台.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  WriteRegStr HKCU "Software\${APP_ID}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\${APP_ID}" "Version" "${APP_VERSION}"

  !define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE},0"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1

  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"
SectionEnd

Section "Uninstall"
  Delete "$DESKTOP\DeskFlow 桌面效率工作台.lnk"
  Delete "$SMPROGRAMS\DeskFlow\DeskFlow 桌面效率工作台.lnk"
  Delete "$SMPROGRAMS\DeskFlow\卸载 DeskFlow.lnk"
  RMDir "$SMPROGRAMS\DeskFlow"

  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
  DeleteRegKey HKCU "Software\${APP_ID}"

  ; 保留用户数据（索引、截图、批次日志），避免卸载即删除用户资产
  RMDir /r "$INSTDIR"
SectionEnd
