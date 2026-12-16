; Arlo is nearly always running when it is updated or removed, in the tray. Left to itself the
; installer ends every program in the folder, the database among them. This asks first, and
; returns once Arlo has shut its database down and gone: see `--quit` in main.cjs. The usual
; check still follows, for a copy that would not answer, and needs these two lines: the
; template leaves them out when this macro exists.
!include "getProcessInfo.nsh"
Var pid

; Open when I sign in to this computer is an entry of the app's own, so only the app's own name
; knows it. Not while updating, which runs this too and would switch it off every time.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ai.autobricks.arlo-desktop"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "ai.autobricks.arlo-desktop"
  ${endif}
!macroend

!macro customCheckAppRunning
  ${if} ${FileExists} "$INSTDIR\Arlo Desktop.exe"
    nsExec::Exec '"$INSTDIR\Arlo Desktop.exe" --quit'
    Pop $0
  ${endif}
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend
