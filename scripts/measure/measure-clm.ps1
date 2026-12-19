# measure-clm.ps1 — THROWAWAY (measure/1217-std-token, never merged).
# Which reader gives each entry's SID in PowerShell's constrained language
# mode: GetAccessRules (a .NET method) and the CIM security descriptor
# (cmdlets only). Never fails.
param([string]$Folder)
"== constrained language: the readers that give a SID per entry"
"  language: $($ExecutionContext.SessionState.LanguageMode)"
"  sddl: $((Get-Acl -LiteralPath $Folder).Sddl)"
"  [GetAccessRules/SecurityIdentifier]"
try {
  (Get-Acl -LiteralPath $Folder).GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) |
    ForEach-Object { "    $($_.IdentityReference.Value) $($_.AccessControlType) inherited=$($_.IsInherited)" }
} catch { "    ERROR: $($_.Exception.Message)" }
"  [Win32_LogicalFileSecuritySetting.GetSecurityDescriptor]"
try {
  $setting = Get-CimInstance -ClassName Win32_LogicalFileSecuritySetting -Filter ("Path='" + ($Folder -replace '\\', '\\') + "'")
  $sd = Invoke-CimMethod -InputObject $setting -MethodName GetSecurityDescriptor
  "    return=$($sd.ReturnValue)"
  foreach ($ace in $sd.Descriptor.DACL) { "    $($ace.Trustee.SIDString) type=$($ace.AceType) flags=$($ace.AceFlags) mask=$($ace.AccessMask)" }
} catch { "    ERROR: $($_.Exception.Message)" }
"  [ConvertFrom-SddlString]"
try {
  (ConvertFrom-SddlString -Sddl (Get-Acl -LiteralPath $Folder).Sddl).DiscretionaryAcl | ForEach-Object { "    $_" }
} catch { "    ERROR: $($_.Exception.Message)" }
