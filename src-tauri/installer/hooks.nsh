!macro NSIS_HOOK_PREINSTALL
  ${If} ${FileExists} "$INSTDIR\alethe.exe"
    !insertmacro CheckIfAppIsRunning "alethe.exe" "${PRODUCTNAME}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Delete "$INSTDIR\alethe-orchestrator-mcp.exe"
!macroend
