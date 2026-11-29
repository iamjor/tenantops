#Requires -Version 7.4
<#
.SYNOPSIS
  Verifies a PowerShell back end (pnp, exchange, ipps) with one minimal read.
.DESCRIPTION
  TenantOps worker script. Reads one JSON document from stdin and writes JSON lines to stdout.
  See lib/TenantOps.Common.psm1 for the input/output contract and exit codes.
  Invoked only by the TenantOps worker from its versioned script catalog.
#>
[CmdletBinding()]
param()
Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ConfirmPreference = 'None'
Import-Module (Join-Path $PSScriptRoot 'lib/TenantOps.Common.psm1') -Force
Import-Module (Join-Path $PSScriptRoot 'lib/TenantOps.SharePoint.psm1') -Force
Import-Module (Join-Path $PSScriptRoot 'lib/TenantOps.Exchange.psm1') -Force
exit (Invoke-TenantOpsScript -Operation { param($In) switch ([string]$In.service) { "pnp" { $info = Get-TenantOpsConnectionInfo -InputObject $In; $c = Connect-TenantOpsPnP -Info $info -Url $info.adminUrl; $null = Get-PnPTenantSite -Identity ("https://" + $info.host) -Connection $c; @{ outcome = "ok"; data = @{ service = "pnp"; reachable = $true } } } "exchange" { Invoke-TenantOpsExchangeTest -InputObject $In } "ipps" { Invoke-TenantOpsExchangeTest -InputObject $In -Compliance } default { throw (New-TenantOpsValidationError "invalid_service") } } })
