; Uninstalling takes Prep out of the browsers (docs/EXTENSION.md). An entry goes
; only when it points at our own file, so another program's stays. An update
; keeps them. Installing a new version by hand runs the old uninstaller too:
; Prep then adds its entries again at its next start.

!macro PREP_REMOVE_ENTRY VENDOR
  ReadRegStr $0 HKCU "Software\${VENDOR}\NativeMessagingHosts\${BUNDLEID}" ""
  ${If} $0 == "$APPDATA\${BUNDLEID}\browser\${BUNDLEID}.json"
    DeleteRegKey HKCU "Software\${VENDOR}\NativeMessagingHosts\${BUNDLEID}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    SetShellVarContext current
    Push $0
    !insertmacro PREP_REMOVE_ENTRY "Google\Chrome"
    !insertmacro PREP_REMOVE_ENTRY "Microsoft\Edge"
    !insertmacro PREP_REMOVE_ENTRY "BraveSoftware\Brave-Browser"
    !insertmacro PREP_REMOVE_ENTRY "Vivaldi"
    !insertmacro PREP_REMOVE_ENTRY "Chromium"
    Pop $0
  ${EndIf}
!macroend
