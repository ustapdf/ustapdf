; Explorer right-click entries, added by the installer and taken away by the uninstaller:
;   "Make a PDF with UstaPDF" on pictures, Office files, text, web pages and e-mails (the program is started with --to-pdf "file"),
;   "Open with UstaPDF" on PDF files, also when another program is the default.
; The file types are those of electron/shellmenu.cjs (CONVERT_EXTS); test/shellmenu.cjs checks that the two agree.

!macro ustaMenuAdd EXT
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\${EXT}\shell\UstaPDF.ToPdf" "" "$1"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\${EXT}\shell\UstaPDF.ToPdf" "Icon" "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\${EXT}\shell\UstaPDF.ToPdf\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --to-pdf "%1"'
!macroend

!macro ustaMenuRemove EXT
  DeleteRegKey SHCTX "Software\Classes\SystemFileAssociations\${EXT}\shell\UstaPDF.ToPdf"
!macroend

!macro customInstall
  ; the words of the entries in the language the installer runs in (1055: Turkish)
  StrCpy $1 "Make a PDF with UstaPDF"
  StrCpy $2 "Open with UstaPDF"
  StrCmp $LANGUAGE "1055" 0 +3
    StrCpy $1 "UstaPDF ile PDF yap"
    StrCpy $2 "UstaPDF ile aç"
  !insertmacro ustaMenuAdd ".jpg"
  !insertmacro ustaMenuAdd ".jpeg"
  !insertmacro ustaMenuAdd ".png"
  !insertmacro ustaMenuAdd ".tif"
  !insertmacro ustaMenuAdd ".tiff"
  !insertmacro ustaMenuAdd ".bmp"
  !insertmacro ustaMenuAdd ".webp"
  !insertmacro ustaMenuAdd ".gif"
  !insertmacro ustaMenuAdd ".docx"
  !insertmacro ustaMenuAdd ".xlsx"
  !insertmacro ustaMenuAdd ".pptx"
  !insertmacro ustaMenuAdd ".csv"
  !insertmacro ustaMenuAdd ".txt"
  !insertmacro ustaMenuAdd ".md"
  !insertmacro ustaMenuAdd ".html"
  !insertmacro ustaMenuAdd ".htm"
  !insertmacro ustaMenuAdd ".eml"
  !insertmacro ustaMenuAdd ".msg"
  !insertmacro ustaMenuAdd ".epub"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.pdf\shell\UstaPDF.Open" "" "$2"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.pdf\shell\UstaPDF.Open" "Icon" "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.pdf\shell\UstaPDF.Open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro customUnInstall
  !insertmacro ustaMenuRemove ".jpg"
  !insertmacro ustaMenuRemove ".jpeg"
  !insertmacro ustaMenuRemove ".png"
  !insertmacro ustaMenuRemove ".tif"
  !insertmacro ustaMenuRemove ".tiff"
  !insertmacro ustaMenuRemove ".bmp"
  !insertmacro ustaMenuRemove ".webp"
  !insertmacro ustaMenuRemove ".gif"
  !insertmacro ustaMenuRemove ".docx"
  !insertmacro ustaMenuRemove ".xlsx"
  !insertmacro ustaMenuRemove ".pptx"
  !insertmacro ustaMenuRemove ".csv"
  !insertmacro ustaMenuRemove ".txt"
  !insertmacro ustaMenuRemove ".md"
  !insertmacro ustaMenuRemove ".html"
  !insertmacro ustaMenuRemove ".htm"
  !insertmacro ustaMenuRemove ".eml"
  !insertmacro ustaMenuRemove ".msg"
  !insertmacro ustaMenuRemove ".epub"
  DeleteRegKey SHCTX "Software\Classes\SystemFileAssociations\.pdf\shell\UstaPDF.Open"
!macroend
