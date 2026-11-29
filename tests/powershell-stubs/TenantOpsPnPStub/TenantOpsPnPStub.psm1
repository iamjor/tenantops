<#
  Synthetic PnP cmdlet stubs (test only). State lives in pnp-stub-state.json next to the
  synthetic secret directory; every call is appended to pnp-stub-calls.jsonl so the test can
  count remote calls. Property names on returned objects are the ones TenantOps parses; PnP does
  not document them, so this proves TenantOps' own contract, not Microsoft's output format.
#>
Set-StrictMode -Version 3.0

function Get-StubRoot { Split-Path -Parent $env:TENANTOPS_SECRET_DIR }
function Read-StubState {
    $p = Join-Path (Get-StubRoot) 'pnp-stub-state.json'
    if (-not (Test-Path -LiteralPath $p)) { return @{ trim = $null; recycle = @{}; flags = @{} } }
    return (Get-Content -LiteralPath $p -Raw | ConvertFrom-Json -AsHashtable)
}
function Write-StubState([hashtable]$State) {
    $State | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path (Get-StubRoot) 'pnp-stub-state.json')
}
function Write-StubCall([string]$Name, [hashtable]$Data = @{}) {
    (@{ cmdlet = $Name } + $Data | ConvertTo-Json -Compress -Depth 5) | Add-Content -LiteralPath (Join-Path (Get-StubRoot) 'pnp-stub-calls.jsonl')
}
function Get-StubTrimStatus([hashtable]$State) {
    $t = $State.trim
    if ($null -eq $t) { return [pscustomobject]@{ Status = 'NoRequestFound' } }
    $t['reads'] = [int]$t['reads'] + 1
    Write-StubState $State
    $status = if ($t['stopped']) { 'Stopped' } elseif ($t['reads'] -ge 2) { 'CompleteSuccess' } else { 'InProgress' }
    return [pscustomobject]@{ Status = $status; RequestTimeInUTC = $t.requestTime; WorkItemId = $t.workItemId; BatchDeleteMode = $t.mode; VersionsDeleted = '120'; VersionsFailed = '0'; StorageReleasedInBytes = '4096' }
}

function Connect-PnPOnline {
    [CmdletBinding()]
    param([string]$Url, [string]$ClientId, [string]$Tenant, [string]$CertificatePath, [switch]$ReturnConnection, [securestring]$CertificatePassword)
    Write-StubCall 'Connect-PnPOnline' @{ url = $Url }
    return [pscustomobject]@{ Url = $Url; Stub = $true }
}
function Get-PnPSiteFileVersionBatchDeleteJobStatus {
    [CmdletBinding()] param($Connection)
    Write-StubCall 'Get-PnPSiteFileVersionBatchDeleteJobStatus'
    $s = Read-StubState
    if ($s.flags['statusFails']) { throw 'The remote server returned an error: (503) Server Unavailable.' }
    return Get-StubTrimStatus $s
}
function Get-PnPLibraryFileVersionBatchDeleteJobStatus {
    [CmdletBinding()] param($Identity, $Connection)
    Write-StubCall 'Get-PnPLibraryFileVersionBatchDeleteJobStatus'
    return Get-StubTrimStatus (Read-StubState)
}
function New-PnPSiteFileVersionBatchDeleteJob {
    [CmdletBinding()]
    param($Connection, [switch]$Force, [switch]$Automatic, $DeleteBeforeDays, $MajorVersionLimit, $MajorWithMinorVersionsLimit)
    $s = Read-StubState
    $mode = if ($Automatic) { 'automatic' } elseif ($null -ne $DeleteBeforeDays) { 'delete_before_days' } else { 'count_limit' }
    Write-StubCall 'New-PnPSiteFileVersionBatchDeleteJob' @{ mode = $mode; days = $DeleteBeforeDays }
    $s.trim = @{ requestTime = [DateTime]::UtcNow.ToString('o'); workItemId = $null; mode = $mode; reads = 0; stopped = $false }
    Write-StubState $s
    if ($s.flags['failAfterSubmit']) { throw 'The operation has timed out.' }
    # Return value deliberately empty: PnP does not document one, so TenantOps must not need it.
}
function New-PnPLibraryFileVersionBatchDeleteJob {
    [CmdletBinding()]
    param($Identity, $Connection, [switch]$Force, [switch]$Automatic, $DeleteBeforeDays, $MajorVersionLimit, $MajorWithMinorVersionsLimit)
    New-PnPSiteFileVersionBatchDeleteJob -Connection $Connection -Force:$Force -Automatic:$Automatic -DeleteBeforeDays $DeleteBeforeDays -MajorVersionLimit $MajorVersionLimit -MajorWithMinorVersionsLimit $MajorWithMinorVersionsLimit
}
function Remove-PnPSiteFileVersionBatchDeleteJob {
    [CmdletBinding()] param([switch]$Force, $Connection)
    Write-StubCall 'Remove-PnPSiteFileVersionBatchDeleteJob'
    $s = Read-StubState
    if ($s.trim) { $s.trim.stopped = $true; Write-StubState $s }
}
function Remove-PnPLibraryFileVersionBatchDeleteJob {
    [CmdletBinding()] param($Identity, [switch]$Force, $Connection)
    Remove-PnPSiteFileVersionBatchDeleteJob -Force:$Force -Connection $Connection
}
function Get-PnPRecycleBinItem {
    [CmdletBinding()]
    param($Identity, [switch]$FirstStage, [switch]$SecondStage, $RowLimit, $Connection)
    Write-StubCall 'Get-PnPRecycleBinItem' @{ id = [string]$Identity }
    $s = Read-StubState
    if ($null -ne $Identity) {
        $it = $s.recycle[[string]$Identity]
        if ($null -eq $it) { throw 'Item does not exist. It may have been deleted by another user.' }
        return [pscustomobject]@{ Id = [guid][string]$Identity; ItemState = $it.itemState; DirName = $it.dirName; LeafName = $it.leafName }
    }
    return @()
}
function Clear-PnPRecycleBinItem {
    [CmdletBinding()]
    param($Identity, [switch]$Force, $Connection)
    $id = if ($Identity -is [guid]) { $Identity.ToString() } else { [string]$Identity }
    Write-StubCall 'Clear-PnPRecycleBinItem' @{ id = $id }
    $s = Read-StubState
    if ($s.flags['clearFails'] -and $s.flags['clearFails'] -contains $id) { throw 'The remote server returned an error: (500)' }
    $s.recycle.Remove($id)
    Write-StubState $s
}
