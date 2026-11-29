@{
    # Test-only stand-in for the PnP.PowerShell cmdlets TenantOps calls. Loaded only by the
    # handler-to-PowerShell contract test through PSModulePath; never shipped or used at runtime.
    RootModule        = 'TenantOpsPnPStub.psm1'
    ModuleVersion     = '0.0.1'
    GUID              = '0b6f6d8e-2f0a-4c1e-9b7d-3a1f5e2c7d90'
    Author            = 'TenantOps tests'
    Description       = 'Synthetic PnP cmdlet stubs for TenantOps contract tests.'
    PowerShellVersion = '7.4'
    FunctionsToExport = @(
        'Connect-PnPOnline',
        'Get-PnPSiteFileVersionBatchDeleteJobStatus',
        'Get-PnPLibraryFileVersionBatchDeleteJobStatus',
        'New-PnPSiteFileVersionBatchDeleteJob',
        'New-PnPLibraryFileVersionBatchDeleteJob',
        'Remove-PnPSiteFileVersionBatchDeleteJob',
        'Remove-PnPLibraryFileVersionBatchDeleteJob',
        'Get-PnPRecycleBinItem',
        'Clear-PnPRecycleBinItem'
    )
    CmdletsToExport   = @()
    AliasesToExport   = @()
    VariablesToExport = @()
}
