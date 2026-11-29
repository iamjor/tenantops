#Requires -Version 7.4
<# Runs the Pester suite. Exit code is the number of failed tests (0 = success). #>
[CmdletBinding()]
param([string]$OutputPath)
$ErrorActionPreference = 'Stop'
Import-Module Pester -MinimumVersion 6.0.0
$config = New-PesterConfiguration
$config.Run.Path = $PSScriptRoot
$config.Run.PassThru = $true
$config.Output.Verbosity = 'Detailed'
if ($OutputPath) { $config.TestResult.Enabled = $true; $config.TestResult.OutputPath = $OutputPath; $config.TestResult.OutputFormat = 'NUnitXml' }
$result = Invoke-Pester -Configuration $config
exit $result.FailedCount
