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
!macroend
