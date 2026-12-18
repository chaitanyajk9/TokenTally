; TokenTally NSIS installer hooks (per-user install).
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
      MessageBox MB_ICONSTOP|MB_OK "TokenTally was not removed: it needs the uninstall password from your administrator." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
!macroend
