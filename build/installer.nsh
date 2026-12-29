!define MUI_DIRECTORYPAGE_TEXT_TOP "$(JARVIS_DIR_TEXT)"

!macro customHeader
  LangString JARVIS_DIR_TEXT ${LANG_RUSSIAN} "Выберите папку установки Jarvis.$\r$\n$\r$\nВНИМАНИЕ: для локальных моделей речи и голоса (Piper + F5) потребуется 6–9 ГБ свободного места.$\r$\nПо умолчанию данные хранятся в AppData. Если выбрать другую папку (например, на диске D: или E:), все файлы и модели сохранятся внутри папки Jarvis (portable-режим)."
  LangString JARVIS_DIR_TEXT ${LANG_ENGLISH} "Choose where to install Jarvis.$\r$\n$\r$\nNOTE: local speech and voice models (Piper + F5) require 6-9 GB of free disk space.$\r$\nBy default data is stored in AppData. Choosing another location (e.g. D:\ or E:\) creates a self-contained portable Jarvis folder with all data inside."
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
    ${if} $INSTDIR == $0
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
