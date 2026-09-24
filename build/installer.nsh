; Register MechMark as an Explorer "Open with" candidate for supported image
; formats. These per-user keys intentionally do NOT change an extension's
; default value and do not touch Windows' protected UserChoice key. The
; customInstall macro only runs for the NSIS installer; the portable target
; uses its own script and therefore never writes these associations.
!macro RegisterMechMarkImageType EXT
  WriteRegNone HKCU "Software\Classes\.${EXT}\OpenWithProgids" "MechMark.Image"
  WriteRegNone HKCU "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" ".${EXT}"
  WriteRegStr HKCU "Software\MechMark\Capabilities\FileAssociations" ".${EXT}" "MechMark.Image"
!macroend

!macro UnregisterMechMarkImageType EXT
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "MechMark.Image"
!macroend

!macro customInstall
  WriteRegStr HKCU "Software\Classes\MechMark.Image" "" "MechMark image"
  WriteRegStr HKCU "Software\Classes\MechMark.Image\DefaultIcon" "" "$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\",0"
  WriteRegStr HKCU "Software\Classes\MechMark.Image\shell\open" "" "Open with MechMark"
  WriteRegStr HKCU "Software\Classes\MechMark.Image\shell\open\command" "" "$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\" $\"%1$\""
  WriteRegStr HKCU "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}" "FriendlyAppName" "MechMark"
  WriteRegStr HKCU "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\shell\open\command" "" "$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\" $\"%1$\""
  WriteRegStr HKCU "Software\MechMark\Capabilities" "ApplicationName" "MechMark"
  WriteRegStr HKCU "Software\MechMark\Capabilities" "ApplicationDescription" "Engineering screenshot annotation tool"
  WriteRegStr HKCU "Software\MechMark\Capabilities" "ApplicationIcon" "$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\",0"
  WriteRegStr HKCU "Software\RegisteredApplications" "MechMark" "Software\MechMark\Capabilities"
  !insertmacro RegisterMechMarkImageType "png"
  !insertmacro RegisterMechMarkImageType "jpg"
  !insertmacro RegisterMechMarkImageType "jpeg"
  !insertmacro RegisterMechMarkImageType "webp"
  !insertmacro RegisterMechMarkImageType "bmp"
  !insertmacro RegisterMechMarkImageType "heic"
  !insertmacro RegisterMechMarkImageType "heif"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, i 0, i 0)'
!macroend

; MechMark self-registers a Windows "launch at login" entry at runtime via
; Electron's app.setLoginItemSettings() (see electron/main.js). electron-builder's
; NSIS uninstaller has no knowledge of that registry write, so a plain
; uninstall leaves a dead Run entry pointing at the now-deleted exe, and
; Windows silently fails to launch it every boot. Clean it up explicitly.
;
; perMachine is false in package.json, so the login item lives under HKCU —
; must match LOGIN_ITEM_OPTS / applyLoginItem() in electron/main.js.
!macro customUnInstall
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.MechMark"
  !insertmacro UnregisterMechMarkImageType "png"
  !insertmacro UnregisterMechMarkImageType "jpg"
  !insertmacro UnregisterMechMarkImageType "jpeg"
  !insertmacro UnregisterMechMarkImageType "webp"
  !insertmacro UnregisterMechMarkImageType "bmp"
  !insertmacro UnregisterMechMarkImageType "heic"
  !insertmacro UnregisterMechMarkImageType "heif"
  DeleteRegKey HKCU "Software\Classes\MechMark.Image"
  DeleteRegKey HKCU "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}"
  DeleteRegValue HKCU "Software\RegisteredApplications" "MechMark"
  DeleteRegKey HKCU "Software\MechMark\Capabilities"
  DeleteRegKey /ifempty HKCU "Software\MechMark"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, i 0, i 0)'
!macroend
