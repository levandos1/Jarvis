!define MUI_DIRECTORYPAGE_TEXT_TOP "$(JARVIS_DIR_TEXT)"

!ifdef BUILD_UNINSTALLER
  Var JarvisDeleteConfigs
  Var JarvisDeleteConfigsDlg
  Var JarvisDeleteConfigsChk
  Var JarvisDeleteConfigsLbl
!endif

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
    IfFileExists "$INSTDIR\data\*.*" 0 +4
      CreateDirectory "$INSTDIR.update-keep"
      Rename "$INSTDIR\data" "$INSTDIR.update-keep\data"
    IfFileExists "$INSTDIR\jarvis-storage.json" 0 +3
      CreateDirectory "$INSTDIR.update-keep"
      Rename "$INSTDIR\jarvis-storage.json" "$INSTDIR.update-keep\jarvis-storage.json"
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

!macro customInstall
  IfFileExists "$INSTDIR.update-keep\data\*.*" 0 +2
    Rename "$INSTDIR.update-keep\data" "$INSTDIR\data"
  IfFileExists "$INSTDIR.update-keep\jarvis-storage.json" 0 +2
    Rename "$INSTDIR.update-keep\jarvis-storage.json" "$INSTDIR\jarvis-storage.json"
  RMDir "$INSTDIR.update-keep"

  IfFileExists "$INSTDIR\jarvis-storage.json" _jarvis_storage_done 0
    StrCpy $0 "$LOCALAPPDATA\Programs\${APP_FILENAME}"
    StrCpy $2 $INSTDIR
    StrCpy $3 $2 1 -1
    ${if} $3 == "\"
      StrCpy $2 $2 -1
    ${endif}
    ${if} $2 == $0
      FileOpen $1 "$INSTDIR\jarvis-storage.json" w
      FileWrite $1 '{"mode":"appdata"}'
      FileClose $1
    ${else}
      CreateDirectory "$INSTDIR\data"
      FileOpen $1 "$INSTDIR\jarvis-storage.json" w
      FileWrite $1 '{"mode":"portable","dataDir":"data"}'
      FileClose $1
    ${endif}
  _jarvis_storage_done:
!macroend