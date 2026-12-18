; ClaudeWatch NSIS installer hooks (per-user install).
;
; On uninstall, but not when the uninstaller runs as part of an update
; (/UPDATE): "tokentally-agent.exe uninstall-user" asks for the uninstall
; password (a small window) and removes this person's pause hook, device
; token, data and start-at-login entry. Without the right password it exits 1,
; and the uninstall stops before any file is removed.
;
; A silent uninstall gives the password on the command line:
;   uninstall.exe /S /PASSWORD=the-password
; It reaches the agent through the environment, not its command line.

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ClearErrors
    ${GetOptions} $CMDLINE "/PASSWORD=" $R1
    ${IfNot} ${Errors}
      System::Call 'Kernel32::SetEnvironmentVariable(t "TOKENTALLY_UNINSTALL_PASSWORD", t R1)i'
    ${EndIf}
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" uninstall-user' $R0
    System::Call 'Kernel32::SetEnvironmentVariable(t "TOKENTALLY_UNINSTALL_PASSWORD", n)i'
    ${If} $R0 <> 0
      MessageBox MB_ICONSTOP|MB_OK "ClaudeWatch was not removed: it needs the uninstall password from your administrator." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
!macroend

; ClaudeWatch was called TokenTally. Installed over a per-user TokenTally, it
; takes that install over instead of running its uninstaller, which would ask
; for the uninstall password and remove this person's setup (pause hook,
; device token, data). Only TokenTally's program files, shortcuts and
; uninstall entry go. Its data folder, %LOCALAPPDATA%\TokenTally (by default
; the old install folder too), stays: ClaudeWatch keeps its data there.
Var TookOverTokenTally

!macro NSIS_HOOK_PREINSTALL
  StrCpy $TookOverTokenTally 0
  ClearErrors
  ReadRegStr $R2 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\TokenTally" "UninstallString"
  ${IfNot} ${Errors}
  ${AndIf} $R2 != ""
    StrCpy $TookOverTokenTally 1
    ; Where TokenTally was installed (stored in quotes), else its default.
    ReadRegStr $R4 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\TokenTally" "InstallLocation"
    StrCpy $R5 $R4 1
    ${If} $R5 == '"'
      StrCpy $R4 $R4 -1 1
    ${EndIf}
    ${If} $R4 == ""
      StrCpy $R4 "$LOCALAPPDATA\TokenTally"
    ${EndIf}
    nsExec::Exec 'taskkill /F /IM tokentally-agent.exe'
    Pop $R3
    Sleep 500
    Delete "$R4\tokentally-agent.exe"
    Delete "$R4\tokentally-hook.exe"
    Delete "$R4\uninstall.exe"
    Delete "$SMPROGRAMS\TokenTally.lnk"
    Delete "$SMPROGRAMS\TokenTally\TokenTally.lnk"
    RMDir "$SMPROGRAMS\TokenTally"
    Delete "$DESKTOP\TokenTally.lnk"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\TokenTally"
    DeleteRegKey HKCU "Software\TokenTally\TokenTally"
    DeleteRegKey /ifempty HKCU "Software\TokenTally"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Point the start-at-login entry (still named TokenTally) at the new
  ; program, so it starts at the next sign-in even if it is not run now.
  ${If} $TookOverTokenTally = 1
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "TokenTally" '"$INSTDIR\${MAINBINARYNAME}.exe" --minimized'
  ${EndIf}
!macroend
