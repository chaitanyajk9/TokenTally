; TokenTally NSIS installer hooks (per-user install).
;
; On uninstall, but not when the uninstaller runs as part of an update
; (/UPDATE), remove this person's pause hook, device token, data and
; start-at-login entry before the program files go.

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" uninstall-user'
  ${EndIf}
!macroend
