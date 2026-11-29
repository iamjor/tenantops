#Requires -Version 7.4
<#
.SYNOPSIS
  Submits a version storage report job (writes a CSV into the configured report library).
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
exit (Invoke-TenantOpsScript -Operation { param($In) Invoke-TenantOpsVersionReportSubmit -InputObject $In })
