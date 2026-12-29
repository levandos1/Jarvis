!define MUI_BGCOLOR "090A0C"
!define MUI_TEXTCOLOR "E6ECF2"
!define MUI_HEADER_TRANSPARENT_TEXT
!define MUI_INSTFILESPAGE_COLORS "E6ECF2 101216"
!define MUI_INSTFILESPAGE_PROGRESSBAR "smooth"
!define MUI_DIRECTORYPAGE_TEXT_TOP "$(JARVIS_DIR_TEXT)"
!ifndef BUILD_UNINSTALLER
  !define MUI_CUSTOMFUNCTION_GUIINIT JarvisDarkGuiInit
!else
  !define MUI_CUSTOMFUNCTION_UNGUIINIT un.JarvisDarkGuiInit
!endif

!macro JARVIS_APPLY_DARK_UI
  ; Windows 10/11 dark titlebar (attr 20 = DWMWA_USE_IMMERSIVE_DARK_MODE, attr 19 legacy fallback)
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 20, *i 1, i 4)'
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 19, *i 1, i 4)'

  ; Dark outer frame, header, title/subtitle, and branding text
  SetCtlColors $HWNDPARENT 0xE6ECF2 0x090A0C
  GetDlgItem $0 $HWNDPARENT 1034
  SetCtlColors $0 0xE6ECF2 0x0D0F13
  GetDlgItem $0 $HWNDPARENT 1037
  SetCtlColors $0 0x38D6FF 0x0D0F13
  GetDlgItem $0 $HWNDPARENT 1038
  SetCtlColors $0 0x9BA5B4 0x0D0F13
  GetDlgItem $0 $HWNDPARENT 1028
  SetCtlColors $0 0x646E7D 0x090A0C
  GetDlgItem $0 $HWNDPARENT 1039
  SetCtlColors $0 0x21252D 0x090A0C
  GetDlgItem $0 $HWNDPARENT 1035
  SetCtlColors $0 0x21252D 0x090A0C

  ; Dark theme for bottom wizard buttons (Next, Cancel, Back)
  GetDlgItem $0 $HWNDPARENT 1
  System::Call 'uxtheme::SetWindowTheme(p r0, w "DarkMode_Explorer", p 0)'
  GetDlgItem $0 $HWNDPARENT 2
  System::Call 'uxtheme::SetWindowTheme(p r0, w "DarkMode_Explorer", p 0)'
  GetDlgItem $0 $HWNDPARENT 3
  System::Call 'uxtheme::SetWindowTheme(p r0, w "DarkMode_Explorer", p 0)'
!macroend

!macro JARVIS_STYLE_INNER_PAGE
  FindWindow $0 "#32770" "" $HWNDPARENT
  ${If} $0 != 0
    SetCtlColors $0 0xE6ECF2 0x090A0C
  ${EndIf}
!macroend

!macro customHeader
  ; Auto-append "\Jarvis" in the NSIS Browse dialog when the user picks any disk/folder (e.g. E:\ -> E:\Jarvis)
  InstallDir "$LOCALAPPDATA\Programs\${APP_FILENAME}"

  LangString JARVIS_DIR_TEXT ${LANG_RUSSIAN} "Выберите папку для установки Jarvis.$\r$\n$\r$\nПри выборе диска или папки (например, E:\) автоматически создастся папка Jarvis со всей программой, моделями и данными внутри (portable-режим).$\r$\nВНИМАНИЕ: для локальных моделей речи и голоса (Piper + F5) нужно 6–9 ГБ свободного места."
  LangString JARVIS_DIR_TEXT ${LANG_ENGLISH} "Choose where to install Jarvis.$\r$\n$\r$\nPicking any disk or folder (e.g. E:\) automatically creates a Jarvis subfolder containing the app, models, and all data (portable mode).$\r$\nNOTE: local speech and voice models (Piper + F5) require 6-9 GB of free disk space."

  !ifndef BUILD_UNINSTALLER
    Function JarvisDarkGuiInit
      !insertmacro JARVIS_APPLY_DARK_UI
      !insertmacro JARVIS_STYLE_INNER_PAGE
    FunctionEnd
  !else
    Function un.JarvisDarkGuiInit
      !insertmacro JARVIS_APPLY_DARK_UI
      !insertmacro JARVIS_STYLE_INNER_PAGE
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
