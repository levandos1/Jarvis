!define MUI_DIRECTORYPAGE_TEXT_TOP "$(JARVIS_DIR_TEXT)"

!ifdef BUILD_UNINSTALLER
  Var JarvisDeleteConfigs
  Var JarvisDeleteConfigsDlg
  Var JarvisDeleteConfigsChk
  Var JarvisDeleteConfigsLbl
!else
  Var JarvisOldDir
!endif

!macro JARVIS_LOG _MSG
  Push $9
  ClearErrors
  FileOpen $9 "$TEMP\jarvis-update.log" a
  ${IfNot} ${Errors}
    FileSeek $9 0 END
    FileWrite $9 "${_MSG}$\r$\n"
    FileClose $9
  ${EndIf}
  ClearErrors
  Pop $9
!macroend

!macro JARVIS_STRIP_SLASH _VAR
  Push $8
  Push $7
  StrLen $8 ${_VAR}
  ${If} $8 > 3
    StrCpy $7 ${_VAR} 1 -1
    ${If} $7 == "\"
      StrCpy ${_VAR} ${_VAR} -1
    ${EndIf}
  ${EndIf}
  Pop $7
  Pop $8
!macroend

!macro JARVIS_STOP_DIR_PROCESSES _DIR
  Push $8
  ${If} ${_DIR} != ""
    !insertmacro JARVIS_LOG "stop-procs dir=${_DIR}"
    System::Call 'kernel32::SetEnvironmentVariable(t "JARVIS_STOP_DIR", t "${_DIR}")'
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d = $$env:JARVIS_STOP_DIR; if (-not $$d) { exit 0 }; $$p = $$d.TrimEnd('\') + '\'; Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.ProcessId -ne $$PID -and ($$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$p, [StringComparison]::OrdinalIgnoreCase) -or ($$_.Name -match '^(python|pythonw|uv|opencode|piper|node|Jarvis)(\.exe)?$$' -and $$_.CommandLine -and $$_.CommandLine.IndexOf($$p, [StringComparison]::OrdinalIgnoreCase) -ge 0)) } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
    Pop $8
  ${EndIf}
  Pop $8
!macroend

; Safely move DIR\data and DIR\jarvis-storage.json into DIR.update-keep with retries.
; Aborts the update/uninstall if DIR\data exists and cannot be moved out, preventing data loss.
!macro JARVIS_SAVE_DIR_DATA _DIR _ID
  Push $R5
  Push $R6
  Push $R7
  ${If} ${_DIR} != ""
    StrCpy $R5 "${_DIR}"
    !insertmacro JARVIS_STRIP_SLASH $R5
    StrCpy $R6 "$R5.update-keep"

    ${If} ${FileExists} "$R5\data\*.*"
    ${OrIf} ${FileExists} "$R5\jarvis-storage.json"
      !insertmacro JARVIS_LOG "save-start[${_ID}] src=$R5 keep=$R6"
      CreateDirectory "$R6"

      ${If} ${FileExists} "$R5\data\*.*"
        ${If} ${FileExists} "$R6\data\*.*"
          !insertmacro JARVIS_LOG "save-skip-data[${_ID}] keep\data already exists"
        ${Else}
          StrCpy $R7 0
          ${Do}
            IntOp $R7 $R7 + 1
            ${If} $R7 == 1
            ${OrIf} $R7 == 5
            ${OrIf} $R7 == 10
              !insertmacro JARVIS_STOP_DIR_PROCESSES "$R5"
            ${EndIf}
            ClearErrors
            Rename "$R5\data" "$R6\data"
            ${IfNot} ${Errors}
            ${AndIf} ${FileExists} "$R6\data\*.*"
              !insertmacro JARVIS_LOG "save-data-ok[${_ID}] attempt=$R7"
              ${Break}
            ${EndIf}
            ${If} $R7 >= 20
              !insertmacro JARVIS_LOG "save-data-FAIL[${_ID}] src=$R5\data still locked after $R7 attempts"
              Abort "Не удалось сохранить папку данных $R5\data перед обновлением (файлы заняты). Обновление остановлено, чтобы не удалить модели."
            ${EndIf}
            Sleep 500
          ${Loop}
        ${EndIf}
      ${EndIf}

      ${If} ${FileExists} "$R5\jarvis-storage.json"
        ${If} ${FileExists} "$R6\jarvis-storage.json"
          !insertmacro JARVIS_LOG "save-skip-storage[${_ID}] keep\jarvis-storage.json already exists"
        ${Else}
          StrCpy $R7 0
          ${Do}
            IntOp $R7 $R7 + 1
            ClearErrors
            Rename "$R5\jarvis-storage.json" "$R6\jarvis-storage.json"
            ${IfNot} ${Errors}
            ${AndIf} ${FileExists} "$R6\jarvis-storage.json"
              !insertmacro JARVIS_LOG "save-storage-ok[${_ID}] attempt=$R7"
              ${Break}
            ${EndIf}
            ${If} $R7 >= 10
              !insertmacro JARVIS_LOG "save-storage-FAIL[${_ID}] src=$R5\jarvis-storage.json"
              ${Break}
            ${EndIf}
            Sleep 300
          ${Loop}
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $R7
  Pop $R6
  Pop $R5
!macroend

; Restore DIR.update-keep\{data,jarvis-storage.json} back into DIR if present.
!macro JARVIS_RESTORE_DIR_DATA _DIR _ID
  Push $R5
  Push $R6
  Push $R7
  ${If} ${_DIR} != ""
    StrCpy $R5 "${_DIR}"
    !insertmacro JARVIS_STRIP_SLASH $R5
    StrCpy $R6 "$R5.update-keep"

    ${If} ${FileExists} "$R6\*.*"
      !insertmacro JARVIS_LOG "restore-start[${_ID}] keep=$R6 dst=$R5"
      CreateDirectory "$R5"

      ${If} ${FileExists} "$R6\data\*.*"
        ${IfNot} ${FileExists} "$R5\data\*.*"
          StrCpy $R7 0
          ${Do}
            IntOp $R7 $R7 + 1
            ClearErrors
            Rename "$R6\data" "$R5\data"
            ${IfNot} ${Errors}
            ${AndIf} ${FileExists} "$R5\data\*.*"
              !insertmacro JARVIS_LOG "restore-data-ok[${_ID}] attempt=$R7"
              ${Break}
            ${EndIf}
            ${If} $R7 >= 10
              !insertmacro JARVIS_LOG "restore-data-FAIL[${_ID}] keep=$R6\data"
              ${Break}
            ${EndIf}
            Sleep 300
          ${Loop}
        ${Else}
          !insertmacro JARVIS_LOG "restore-skip-data[${_ID}] dst\data already exists"
        ${EndIf}
      ${EndIf}

      ${If} ${FileExists} "$R6\jarvis-storage.json"
        ${IfNot} ${FileExists} "$R5\jarvis-storage.json"
          StrCpy $R7 0
          ${Do}
            IntOp $R7 $R7 + 1
            ClearErrors
            Rename "$R6\jarvis-storage.json" "$R5\jarvis-storage.json"
            ${IfNot} ${Errors}
            ${AndIf} ${FileExists} "$R5\jarvis-storage.json"
              !insertmacro JARVIS_LOG "restore-storage-ok[${_ID}] attempt=$R7"
              ${Break}
            ${EndIf}
            ${If} $R7 >= 5
              !insertmacro JARVIS_LOG "restore-storage-FAIL[${_ID}] keep=$R6\jarvis-storage.json"
              ${Break}
            ${EndIf}
            Sleep 300
          ${Loop}
        ${Else}
          !insertmacro JARVIS_LOG "restore-skip-storage[${_ID}] dst\jarvis-storage.json already exists"
        ${EndIf}
      ${EndIf}

      RMDir "$R6"
    ${EndIf}
  ${EndIf}
  Pop $R7
  Pop $R6
  Pop $R5
!macroend

; Runs before uninstallOldVersion (installer) and at startup of uninstaller.
; Protecting data here ensures upgrades even from older broken uninstallers keep models/clone intact.
!macro customCheckAppRunning
  ${If} ${isUpdated}
    Sleep 800
  ${EndIf}

  !ifndef BUILD_UNINSTALLER
    StrCpy $JarvisOldDir ""
    ReadRegStr $JarvisOldDir HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $JarvisOldDir == ""
      ReadRegStr $R0 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
      ${If} $R0 != ""
        !insertmacro GetInQuotes $R1 "$R0"
        ${If} $R1 != ""
          Push $R1
          Call GetFileParent
          Pop $JarvisOldDir
        ${EndIf}
      ${EndIf}
    ${EndIf}
    !insertmacro JARVIS_STRIP_SLASH $JarvisOldDir

    StrCpy $R2 "$INSTDIR"
    !insertmacro JARVIS_STRIP_SLASH $R2

    !insertmacro JARVIS_LOG "check-running inst=$R2 old=$JarvisOldDir"
    ${If} $JarvisOldDir != ""
      !insertmacro JARVIS_STOP_DIR_PROCESSES "$JarvisOldDir"
      Sleep 400
      !insertmacro JARVIS_SAVE_DIR_DATA "$JarvisOldDir" "pre"
    ${EndIf}

    ${If} $R2 != ""
    ${AndIf} $R2 != $JarvisOldDir
      !insertmacro JARVIS_STOP_DIR_PROCESSES "$R2"
      Sleep 400
      !insertmacro JARVIS_SAVE_DIR_DATA "$R2" "inst"
    ${EndIf}
  !else
    StrCpy $R2 "$INSTDIR"
    !insertmacro JARVIS_STRIP_SLASH $R2
    !insertmacro JARVIS_STOP_DIR_PROCESSES "$R2"
    Sleep 400
  !endif
!macroend

!macro customUnWelcomePage
  !insertmacro MUI_UNPAGE_WELCOME
  UninstPage custom un.JarvisUninstallOptsPage un.JarvisUninstallOptsLeave
!macroend

!macro customUnInit
  StrCpy $JarvisDeleteConfigs "0"
!macroend

!macro customHeader
  ; Auto-append "\Jarvis" in the NSIS Browse dialog when the user picks any disk/folder (e.g. E:\ -> E:\Jarvis)
  InstallDir "$LOCALAPPDATA\Programs\${APP_FILENAME}"

  LangString JARVIS_DIR_TEXT ${LANG_RUSSIAN} "Выберите папку для установки Jarvis.$\r$\n$\r$\nПри выборе диска или папки (например, E:\) автоматически создастся папка Jarvis для программы и моделей (portable-режим). Конфиги, настройки, чаты и память всегда хранятся в AppData и сохраняются при обновлении и переустановке.$\r$\nВНИМАНИЕ: для локальных моделей речи и голоса (Piper + F5) нужно 6–9 ГБ свободного места."
  LangString JARVIS_DIR_TEXT ${LANG_ENGLISH} "Choose where to install Jarvis.$\r$\n$\r$\nPicking any disk or folder (e.g. E:\) automatically creates a Jarvis subfolder for the app and models (portable mode). Configs, settings, chats, and memory are always stored in AppData so they persist across updates and reinstalls.$\r$\nNOTE: local speech and voice models (Piper + F5) require 6-9 GB of free disk space."

  !ifdef BUILD_UNINSTALLER
    !include nsDialogs.nsh

    LangString JARVIS_UNINST_TITLE ${LANG_RUSSIAN} "Параметры удаления"
    LangString JARVIS_UNINST_TITLE ${LANG_ENGLISH} "Uninstall options"
    LangString JARVIS_UNINST_SUBTITLE ${LANG_RUSSIAN} "Выберите, нужно ли удалить конфиги и память Jarvis"
    LangString JARVIS_UNINST_SUBTITLE ${LANG_ENGLISH} "Choose whether to remove Jarvis configs and memory"
    LangString JARVIS_UNINST_DESC ${LANG_RUSSIAN} "По умолчанию конфиги, настройки, чаты, голосовые команды и память Jarvis в AppData сохраняются, чтобы при установке новой версии всё осталось на месте."
    LangString JARVIS_UNINST_DESC ${LANG_ENGLISH} "By default, your Jarvis configs, settings, chats, voice commands, and memory in AppData are preserved so installing a newer version keeps everything intact."
    LangString JARVIS_UNINST_CHK ${LANG_RUSSIAN} "Удалить все конфиги и память (AppData\Jarvis)"
    LangString JARVIS_UNINST_CHK ${LANG_ENGLISH} "Delete all configs and memory (AppData\Jarvis)"

    Function un.JarvisUninstallOptsPage
      ${if} ${isUpdated}
        StrCpy $JarvisDeleteConfigs "0"
        Abort
      ${endif}

      !insertmacro MUI_HEADER_TEXT "$(JARVIS_UNINST_TITLE)" "$(JARVIS_UNINST_SUBTITLE)"

      nsDialogs::Create 1018
      Pop $JarvisDeleteConfigsDlg
      ${If} $JarvisDeleteConfigsDlg == error
        Abort
      ${EndIf}

      ${NSD_CreateLabel} 0u 0u 100% 44u "$(JARVIS_UNINST_DESC)"
      Pop $JarvisDeleteConfigsLbl

      ${NSD_CreateCheckbox} 0u 54u 100% 16u "$(JARVIS_UNINST_CHK)"
      Pop $JarvisDeleteConfigsChk

      ; Always unchecked by default
      ${NSD_Uncheck} $JarvisDeleteConfigsChk
      StrCpy $JarvisDeleteConfigs "0"

      nsDialogs::Show
    FunctionEnd

    Function un.JarvisUninstallOptsLeave
      ${NSD_GetState} $JarvisDeleteConfigsChk $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $JarvisDeleteConfigs "1"
      ${Else}
        StrCpy $JarvisDeleteConfigs "0"
      ${EndIf}
    FunctionEnd
  !endif
!macroend

!macro customUnInstall
  ${if} ${isUpdated}
    !insertmacro JARVIS_SAVE_DIR_DATA "$INSTDIR" "un"
  ${else}
    ${if} $JarvisDeleteConfigs == "1"
      ${if} $installMode == "all"
        SetShellVarContext current
      ${endif}
      RMDir /r "$APPDATA\${APP_FILENAME}"
      !ifdef APP_PRODUCT_FILENAME
        RMDir /r "$APPDATA\${APP_PRODUCT_FILENAME}"
      !endif
      !ifdef APP_PACKAGE_NAME
        RMDir /r "$APPDATA\${APP_PACKAGE_NAME}"
      !endif
      ${if} $installMode == "all"
        SetShellVarContext all
      ${endif}
    ${endif}
  ${endif}
!macroend

; On update, never call RMDir /r $INSTDIR: remove only app files/dirs and preserve data + jarvis-storage.json.
!macro customRemoveFiles
  ${if} ${isUpdated}
    StrCpy $R9 "$INSTDIR"
    !insertmacro JARVIS_STRIP_SLASH $R9
    !insertmacro JARVIS_LOG "remove-files-updated dir=$R9"
    SetOutPath $TEMP
    ClearErrors
    FindFirst $R1 $R2 "$R9\*.*"
    ${DoWhile} $R2 != ""
      ${If} $R2 != "."
      ${AndIf} $R2 != ".."
      ${AndIf} $R2 != "data"
      ${AndIf} $R2 != "jarvis-storage.json"
      ${AndIf} $R2 != "${UNINSTALL_FILENAME}"
        ${If} ${FileExists} "$R9\$R2\*.*"
          RMDir /r "$R9\$R2"
        ${Else}
          Delete "$R9\$R2"
        ${EndIf}
      ${EndIf}
      FindNext $R1 $R2
    ${Loop}
    FindClose $R1
    !insertmacro JARVIS_LOG "remove-files-updated-done"
  ${else}
    SetOutPath $TEMP
    RMDir /r $INSTDIR
  ${endif}
!macroend

!macro customInstall
  StrCpy $R9 "$INSTDIR"
  !insertmacro JARVIS_STRIP_SLASH $R9
  !insertmacro JARVIS_RESTORE_DIR_DATA "$R9" "inst"

  ${If} $JarvisOldDir != ""
  ${AndIf} $JarvisOldDir != $R9
    !insertmacro JARVIS_RESTORE_DIR_DATA "$JarvisOldDir" "old"
  ${EndIf}

  ${IfNot} ${FileExists} "$R9\jarvis-storage.json"
    StrCpy $0 "$LOCALAPPDATA\Programs\${APP_FILENAME}"
    !insertmacro JARVIS_STRIP_SLASH $0
    ${If} $R9 == $0
      !insertmacro JARVIS_LOG "write-storage appdata dir=$R9"
      FileOpen $1 "$R9\jarvis-storage.json" w
      FileWrite $1 '{"mode":"appdata"}'
      FileClose $1
    ${Else}
      !insertmacro JARVIS_LOG "write-storage portable dir=$R9"
      CreateDirectory "$R9\data"
      FileOpen $1 "$R9\jarvis-storage.json" w
      FileWrite $1 '{"mode":"portable","dataDir":"data"}'
      FileClose $1
    ${EndIf}
  ${EndIf}
!macroend