; NSIS installer for Smart Gallery Timeline.
; Packages the electron-builder win-unpacked output into a per-user installer
; (no admin required), bypassing electron-builder's macOS signing tooling which
; cannot extract on Windows without symlink privilege.
;
; Build it with `npm run dist`: scripts/build-installer.js generates the file
; manifests this script needs.
;
; SAFETY RULE: never delete anything this app did not install.
;   - The app always lives in its own folder, named after the app.
;   - Files are removed one by one from a manifest, never with a recursive RMDir.
;   - Folders are removed only when they are empty.
; test/desktop-installer.test.js compiles this same script with dummy files and
; checks that unrelated files survive install, upgrade and uninstall.
;
; Command line: /S silent, /D=<folder> (last, unquoted), /UPDATE skips the
; welcome and folder pages (used by the in-app updater).
; Exit codes: 3 = the app is still running, 4 = the folder holds other files.

Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

; Everything below can be overridden with makensis -D, which is how the test
; builds a harness that cannot touch a real installation.
!ifndef APPNAME
  !define APPNAME  "Smart Gallery Timeline"
!endif
!define COMPANY    "Smart Gallery"
!define EXE        "${APPNAME}.exe"
!define UNINSTALLER "Uninstall ${APPNAME}.exe"
!ifndef VERSION
  !define VERSION "0.0.0"
!endif
!ifndef ROOT
  !define ROOT "${__FILEDIR__}\.."
!endif
!ifndef SOURCE
  !define SOURCE   "${ROOT}\dist-installer\win-unpacked"
!endif
!ifndef OUTFILE
  !define OUTFILE  "${ROOT}\dist-installer\${APPNAME} Setup ${VERSION}.exe"
!endif
!ifndef MANIFEST
  !define MANIFEST "${ROOT}\dist-installer\install-manifest.txt"
!endif
!ifndef LEGACY_MANIFEST
  !define LEGACY_MANIFEST "${ROOT}\dist-installer\legacy-manifest.txt"
!endif
!ifndef SIZE_KB
  !define SIZE_KB 0
!endif
; How long an update or silent install waits for the app to finish closing.
!ifndef CLOSE_WAIT_SECONDS
  !define CLOSE_WAIT_SECONDS 30
!endif
!define MANIFEST_NAME   "install-manifest.txt"
!define MANIFEST_HEADER "SGT-INSTALL-MANIFEST-1|${APPNAME}"
!define APPKEY     "Software\${APPNAME}"
!define UNINSTKEY  "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APPNAME}"

Name "${APPNAME}"
OutFile "${OUTFILE}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\${APPNAME}"
InstallDirRegKey HKCU "${APPKEY}" "InstallDir"
; A drive root is fine to pick, because the app folder is appended to it.
AllowRootDirInstall true
ShowInstDetails show
ShowUnInstDetails show
BrandingText "${APPNAME} ${VERSION}"

Var IsUpdate
Var ResolveError
Var OtherDir
Var OnlyUnder     ; when set, RemoveListed touches only this folder and below
Var DeleteFailed

!define MUI_ABORTWARNING
!define MUI_ICON   "${ROOT}\build\icon.ico"
!define MUI_UNICON "${ROOT}\build\icon.ico"

!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipPageOnUpdate
!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipPageOnUpdate
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DirectoryLeave
!define MUI_DIRECTORYPAGE_TEXT_TOP "Setup will install ${APPNAME} in its own folder. If you choose a folder with a different name, Setup creates a $\"${APPNAME}$\" folder inside it."
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Launch ${APPNAME}"
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

; ---------------------------------------------------------------------------
; Shared by the installer and uninstaller. Arguments and results use the stack.
; ---------------------------------------------------------------------------
!macro SharedFunctions un

; path -> "1" when it is a plain relative path, "0" otherwise. A damaged
; manifest must never be able to name files outside the install folder, and
; Delete expands wildcards.
Function ${un}PathIsSafe
  Exch $0
  Push $1
  Push $2
  StrCpy $1 $0 1
  StrCmp $0 "" unsafe
  StrCmp $1 "\" unsafe
  StrCpy $1 0
  next:
    StrCpy $2 $0 1 $1
    StrCmp $2 "" safe
    StrCmp $2 ":" unsafe
    StrCmp $2 "*" unsafe
    StrCmp $2 "?" unsafe
    StrCmp $2 "/" unsafe
    StrCmp $2 "." 0 advance
    StrCpy $2 $0 2 $1
    StrCmp $2 ".." unsafe
  advance:
    IntOp $1 $1 + 1
    Goto next
  safe:
    StrCpy $0 "1"
    Goto done
  unsafe:
    StrCpy $0 "0"
  done:
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

; line -> line without its trailing CR/LF
Function ${un}TrimLine
  Exch $0
  Push $1
  again:
    StrCpy $1 $0 1 -1
    StrCmp $1 "$\r" cut
    StrCmp $1 "$\n" cut
    Goto done
  cut:
    StrCpy $0 $0 -1
    Goto again
  done:
  Pop $1
  Exch $0
FunctionEnd

; manifest file -> "1" when it is a manifest of this app
Function ${un}IsManifest
  Exch $0
  Push $1
  ClearErrors
  FileOpen $1 "$0" r
  ${If} ${Errors}
    StrCpy $0 "0"
  ${Else}
    FileReadUTF16LE $1 $0
    FileClose $1
    Push $0
    Call ${un}TrimLine
    Pop $0
    ${If} $0 == "${MANIFEST_HEADER}"
      StrCpy $0 "1"
    ${Else}
      StrCpy $0 "0"
    ${EndIf}
  ${EndIf}
  ClearErrors
  Pop $1
  Exch $0
FunctionEnd

; folder, manifest file -> (nothing). Removes what the manifest lists, and folders
; only if they end up empty. Counts files it could not delete in $DeleteFailed.
Function ${un}RemoveListed
  Exch $1            ; manifest file
  Exch
  Exch $0            ; folder
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  StrCpy $DeleteFailed 0
  Push $1
  Call ${un}IsManifest
  Pop $2
  StrCmp $2 "1" 0 finished
  FileOpen $2 "$1" r
  FileReadUTF16LE $2 $3   ; header
  SetDetailsPrint none
  StrLen $6 $OnlyUnder
  next:
    ClearErrors
    FileReadUTF16LE $2 $3
    IfErrors close
    Push $3
    Call ${un}TrimLine
    Pop $3
    StrCpy $4 $3 2        ; "F " or "D "
    StrCpy $3 $3 "" 2     ; relative path
    Push $3
    Call ${un}PathIsSafe
    Pop $5
    StrCmp $5 "1" 0 next
    ${If} $OnlyUnder != ""
      StrCpy $5 "$3\" $6
      StrCmp $5 $OnlyUnder 0 next
    ${EndIf}
    ClearErrors
    ${If} $4 == "F "
      Delete "$0\$3"
      ${If} ${Errors}
        IntOp $DeleteFailed $DeleteFailed + 1
      ${EndIf}
    ${ElseIf} $4 == "D "
      RMDir "$0\$3"
    ${EndIf}
    Goto next
  close:
  FileClose $2
  SetDetailsPrint lastused
  finished:
  ClearErrors
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $0
  Pop $1
FunctionEnd

; folder -> (nothing). Returns once the app in that folder is closed, or quits.
; Windows refuses write access to a running program, so opening it is the test.
Function ${un}WaitForAppClosed
  Exch $0
  Push $1
  Push $2
  StrCpy $2 0
  check:
    IfFileExists "$0\${EXE}" 0 closed
    ClearErrors
    FileOpen $1 "$0\${EXE}" a
    IfErrors busy
    FileClose $1
    Goto closed
  busy:
    ${If} ${Silent}
    ${OrIf} $IsUpdate == "1"
      ${If} $2 < ${CLOSE_WAIT_SECONDS}
        IntOp $2 $2 + 1
        Sleep 1000
        Goto check
      ${EndIf}
    ${EndIf}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${APPNAME} is still running.$\r$\n$\r$\nClose it, then choose Retry." /SD IDCANCEL IDRETRY check
    SetErrorLevel 3
    Quit
  closed:
  ClearErrors
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

!macroend
!insertmacro SharedFunctions ""
!insertmacro SharedFunctions "un."

; ---------------------------------------------------------------------------
; Installer
; ---------------------------------------------------------------------------

; path -> path without trailing backslashes
Function TrimSlash
  Exch $0
  Push $1
  again:
    StrCpy $1 $0 1 -1
    StrCmp $1 "\" 0 done
    StrCpy $0 $0 -1
    Goto again
  done:
  Pop $1
  Exch $0
FunctionEnd

; folder -> "1" when it holds a 0.1.x install, which wrote no manifest. That
; folder may be shared with other programs.
Function IsLegacyInstall
  Exch $0
  ${If} ${FileExists} "$0\${EXE}"
  ${AndIf} ${FileExists} "$0\${UNINSTALLER}"
  ${AndIfNot} ${FileExists} "$0\${MANIFEST_NAME}"
    StrCpy $0 "1"
  ${Else}
    StrCpy $0 "0"
  ${EndIf}
  Exch $0
FunctionEnd

; Turns $INSTDIR into a folder that belongs to this app alone. Sets $ResolveError
; when that folder already exists and holds something else.
Function ResolveInstallDir
  Push $0
  StrCpy $ResolveError ""
  Push $INSTDIR
  Call TrimSlash
  Pop $INSTDIR
  ${GetFileName} "$INSTDIR" $0
  ${If} $0 != "${APPNAME}"
    StrCpy $INSTDIR "$INSTDIR\${APPNAME}"
  ${EndIf}
  Push "$INSTDIR\${MANIFEST_NAME}"
  Call IsManifest
  Pop $0
  ${If} $0 != "1"
    Push $INSTDIR
    Call IsLegacyInstall
    Pop $0
    ${If} $0 != "1"
      ${DirState} "$INSTDIR" $0
      ${If} $0 == "1"
        StrCpy $ResolveError "$INSTDIR already contains other files, so ${APPNAME} was not installed there. Choose another folder."
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ClearErrors
  Pop $0
FunctionEnd

Function .onInit
  Push $0
  Push $1
  StrCpy $IsUpdate "0"
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/UPDATE" $1
  ${IfNot} ${Errors}
    StrCpy $IsUpdate "1"
  ${EndIf}
  ClearErrors
  Call ResolveInstallDir
  ${If} $ResolveError != ""
  ${AndIf} ${Silent}
    SetErrorLevel 4
    Quit
  ${EndIf}
  Pop $1
  Pop $0
FunctionEnd

Function SkipPageOnUpdate
  ${If} $IsUpdate == "1"
  ${AndIf} $ResolveError == ""
    Abort
  ${EndIf}
FunctionEnd

Function DirectoryLeave
  Call ResolveInstallDir
  ${If} $ResolveError != ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "$ResolveError"
    Abort
  ${EndIf}
FunctionEnd

; Clears the old version out of $INSTDIR so no stale file can shadow new code.
Function RemoveOldVersionHere
  Push $0
  Push $1
  Push "$INSTDIR\${MANIFEST_NAME}"
  Call IsManifest
  Pop $0
  ${If} $0 == "1"
    Push $INSTDIR
    Push "$INSTDIR\${MANIFEST_NAME}"
    Call RemoveListed
  ${Else}
    Push $INSTDIR
    Call IsLegacyInstall
    Pop $0
    ${If} $0 == "1"
      Push $INSTDIR
      Push "$PLUGINSDIR\legacy-manifest.txt"
      Call RemoveListed
    ${EndIf}
  ${EndIf}
  ; Anything still in the program folder was not ours to delete. Move it aside
  ; so the new version starts clean and the files are kept.
  ${If} ${FileExists} "$INSTDIR\resources\app\*.*"
    StrCpy $1 1
    ${While} ${FileExists} "$INSTDIR\resources\app.kept$1"
      IntOp $1 $1 + 1
    ${EndWhile}
    ClearErrors
    Rename "$INSTDIR\resources\app" "$INSTDIR\resources\app.kept$1"
    ${IfNot} ${Errors}
      DetailPrint "Kept files that Setup did not install: $INSTDIR\resources\app.kept$1"
    ${EndIf}
  ${EndIf}
  ClearErrors
  Pop $1
  Pop $0
FunctionEnd

; Removes an install of this app from another folder ($OtherDir), which may be
; shared. In particular this deletes the 0.1.x uninstaller, which would erase
; the whole folder if anyone ran it.
Function RemoveOldVersionElsewhere
  Push $0
  Push $1
  Push "$OtherDir\${MANIFEST_NAME}"
  Call IsManifest
  Pop $0
  ${If} $0 == "1"
    Push $OtherDir
    Push "$OtherDir\${MANIFEST_NAME}"
    Call RemoveListed
    Delete "$OtherDir\${UNINSTALLER}"
    Delete "$OtherDir\${MANIFEST_NAME}"
  ${Else}
    Push $OtherDir
    Call IsLegacyInstall
    Pop $0
    ${If} $0 == "1"
      Delete "$OtherDir\${UNINSTALLER}"
      Delete "$OtherDir\${EXE}"
      ; Another program here may rely on generic runtime files such as
      ; ffmpeg.dll, so then remove only our own code.
      FindFirst $0 $1 "$OtherDir\*.exe"
      FindClose $0
      ${If} $1 != ""
        StrCpy $OnlyUnder "resources\app\"
      ${EndIf}
      Push $OtherDir
      Push "$PLUGINSDIR\legacy-manifest.txt"
      Call RemoveListed
      StrCpy $OnlyUnder ""
    ${EndIf}
  ${EndIf}
  ${GetFileName} "$OtherDir" $0
  ${If} $0 == "${APPNAME}"
    RMDir "$OtherDir"
  ${EndIf}
  ClearErrors
  Pop $1
  Pop $0
FunctionEnd

Section "Install"
  InitPluginsDir
  File "/oname=$PLUGINSDIR\legacy-manifest.txt" "${LEGACY_MANIFEST}"

  ; Other places an older version may live: where the registry says it is, and
  ; directly in the parent folder (0.1.x did not create its own folder).
  ReadRegStr $R0 HKCU "${APPKEY}" "InstallDir"
  Push $R0
  Call TrimSlash
  Pop $R0
  ${GetParent} "$INSTDIR" $R1

  Push $INSTDIR
  Call WaitForAppClosed
  ${If} $R0 != ""
    Push $R0
    Call WaitForAppClosed
  ${EndIf}
  Push $R1
  Call IsLegacyInstall
  Pop $R2
  ${If} $R2 == "1"
    Push $R1
    Call WaitForAppClosed
  ${EndIf}

  ; A 0.1.x copy has no list of its files. Give it one first: if Setup is cut off while
  ; removing them, the folder is still known as ours and Setup can be run again.
  Push $INSTDIR
  Call IsLegacyInstall
  Pop $0
  ${If} $0 == "1"
    CopyFiles /SILENT "$PLUGINSDIR\legacy-manifest.txt" "$INSTDIR\${MANIFEST_NAME}"
  ${EndIf}
  Call RemoveOldVersionHere

  ; Written before the files, so an interrupted install can be identified,
  ; repaired and uninstalled.
  SetOutPath "$INSTDIR"
  File "/oname=${MANIFEST_NAME}" "${MANIFEST}"
  WriteUninstaller "$INSTDIR\${UNINSTALLER}"
  WriteRegStr HKCU "${APPKEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName"     "${APPNAME}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion"  "${VERSION}"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher"       "${COMPANY}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon"     "$INSTDIR\${EXE}"
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\${UNINSTALLER}$\""
  WriteRegStr HKCU "${UNINSTKEY}" "QuietUninstallString" "$\"$INSTDIR\${UNINSTALLER}$\" /S"
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "EstimatedSize" ${SIZE_KB}

  File /r "${SOURCE}\*"

  ${If} $R0 != ""
  ${AndIf} $R0 != $INSTDIR
    StrCpy $OtherDir $R0
    Call RemoveOldVersionElsewhere
  ${EndIf}
  ${If} $R2 == "1"
    StrCpy $OtherDir $R1
    Call RemoveOldVersionElsewhere
  ${EndIf}

  !ifndef NO_SHORTCUTS
    CreateShortCut "$SMPROGRAMS\${APPNAME}.lnk" "$INSTDIR\${EXE}"
    CreateShortCut "$DESKTOP\${APPNAME}.lnk"   "$INSTDIR\${EXE}"
  !endif
SectionEnd

; ---------------------------------------------------------------------------
; Uninstaller
; ---------------------------------------------------------------------------

Function un.onInit
  StrCpy $IsUpdate "0"
  ; A copy of this uninstaller run from some other folder must do nothing there.
  Push "$INSTDIR\${MANIFEST_NAME}"
  Call un.IsManifest
  Pop $0
  ReadRegStr $1 HKCU "${APPKEY}" "InstallDir"
  ${If} $0 != "1"
  ${AndIf} $1 != $INSTDIR
    MessageBox MB_OK|MB_ICONEXCLAMATION "${APPNAME} is not installed in $INSTDIR. Nothing was removed." /SD IDOK
    SetErrorLevel 4
    Quit
  ${EndIf}
FunctionEnd

Section "Uninstall"
  Push $INSTDIR
  Call un.WaitForAppClosed

  ; Use the list built into this uninstaller, so it works even if the copy on
  ; disk was damaged or deleted.
  InitPluginsDir
  File "/oname=$PLUGINSDIR\manifest.txt" "${MANIFEST}"
  Push $INSTDIR
  Push "$PLUGINSDIR\manifest.txt"
  Call un.RemoveListed

  Delete "$INSTDIR\${MANIFEST_NAME}"
  Delete "$INSTDIR\${UNINSTALLER}"
  RMDir "$INSTDIR"   ; only succeeds when the folder is empty

  ; Leave the registration alone if it now belongs to a copy in another folder.
  ReadRegStr $1 HKCU "${APPKEY}" "InstallDir"
  ${If} $1 == $INSTDIR
    !ifndef NO_SHORTCUTS
      Delete "$SMPROGRAMS\${APPNAME}.lnk"
      Delete "$DESKTOP\${APPNAME}.lnk"
    !endif
    DeleteRegKey HKCU "${APPKEY}"
    DeleteRegKey HKCU "${UNINSTKEY}"
  ${EndIf}

  ${If} ${FileExists} "$INSTDIR\*.*"
    ${If} $DeleteFailed > 0
      MessageBox MB_OK|MB_ICONINFORMATION "${APPNAME} was uninstalled, but $DeleteFailed file(s) were in use and are still in:$\r$\n$INSTDIR" /SD IDOK
    ${Else}
      MessageBox MB_OK|MB_ICONINFORMATION "${APPNAME} was uninstalled.$\r$\n$\r$\nThis folder still holds files that Setup did not install, so they were kept:$\r$\n$INSTDIR" /SD IDOK
    ${EndIf}
  ${EndIf}
SectionEnd
