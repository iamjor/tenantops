#Requires -Version 7.4
#Requires -Modules @{ ModuleName = 'Pester'; ModuleVersion = '6.0.0' }
<#
  Pester tests for the TenantOps script catalog. PnP.PowerShell and ExchangeOnlineManagement
  cmdlets are replaced by mocks; nothing here contacts Microsoft 365.
#>

BeforeAll {
    $root = Split-Path -Parent $PSScriptRoot
    # Stubs so Mock can replace cmdlets even when the real modules are not loaded.
    foreach ($name in 'Connect-PnPOnline', 'Get-PnPTenantSite', 'Get-PnPList', 'Get-PnPSiteVersionPolicy', 'Get-PnPRecycleBinItem', 'Clear-PnPRecycleBinItem',
        'Get-PnPSiteFileVersionBatchDeleteJobStatus', 'Get-PnPLibraryFileVersionBatchDeleteJobStatus', 'New-PnPSiteFileVersionBatchDeleteJob', 'New-PnPLibraryFileVersionBatchDeleteJob',
        'Remove-PnPSiteFileVersionBatchDeleteJob', 'Remove-PnPLibraryFileVersionBatchDeleteJob', 'Get-PnPSiteFileVersionExpirationReportJobStatus', 'New-PnPSiteFileVersionExpirationReportJob',
        'Get-PnPLibraryFileVersionExpirationReportJobStatus', 'New-PnPLibraryFileVersionExpirationReportJob', 'Get-PnPFile',
        'Connect-ExchangeOnline', 'Connect-IPPSSession', 'Disconnect-ExchangeOnline', 'Get-EXOMailbox', 'Get-EXOMailboxStatistics', 'Get-EXOMailboxPermission', 'Get-RetentionCompliancePolicy', 'Get-CaseHoldPolicy') {
        if (-not (Get-Command $name -ErrorAction SilentlyContinue)) { New-Item -Path "function:global:$name" -Value { param() throw 'stub called without mock' } | Out-Null }
    }
    Import-Module (Join-Path $root 'lib/TenantOps.Common.psm1') -Force
    Import-Module (Join-Path $root 'lib/TenantOps.SharePoint.psm1') -Force
    Import-Module (Join-Path $root 'lib/TenantOps.Exchange.psm1') -Force

    $script:secretDir = Join-Path $TestDrive 'secrets'
    New-Item -ItemType Directory -Path $script:secretDir -Force | Out-Null
    $script:cert = Join-Path $script:secretDir 'read.pfx'
    # Synthetic self-signed PFX generated for this run (never registered anywhere).
    $script:newPfx = Join-Path (Split-Path -Parent $root) '../tests/powershell-stubs/New-TenantOpsSyntheticPfx.ps1'
    & $script:newPfx -Path $script:cert
    $env:TENANTOPS_SECRET_DIR = $script:secretDir

    function New-Input([hashtable]$extra = @{}) {
        $base = @{
            schemaVersion = 1
            correlationId = '00000000-0000-4000-8000-000000000001'
            connection    = @{ tenantId = '11111111-1111-4111-8111-111111111111'; clientId = '22222222-2222-4222-8222-222222222222'; sharepointHost = 'contoso.sharepoint.com'; certPath = $script:cert; organization = 'contoso.onmicrosoft.com' }
        }
        foreach ($k in $extra.Keys) { $base[$k] = $extra[$k] }
        return $base
    }
    function Invoke-Captured([scriptblock]$op, [string]$json) {
        $sw = [System.IO.StringWriter]::new()
        $orig = [Console]::Out
        [Console]::SetOut($sw)
        try { $code = Invoke-TenantOpsScript -Operation $op -InputJson $json } finally { [Console]::SetOut($orig) }
        $lines = $sw.ToString() -split "`n" | Where-Object { $_.Trim() }
        $result = $lines | ForEach-Object { $_ | ConvertFrom-Json -AsHashtable } | Where-Object { $_.type -eq 'result' } | Select-Object -Last 1
        return @{ code = $code; result = $result; lines = $lines }
    }
}

Describe 'Input contract' {
    It 'rejects empty, malformed and oversized input with the validation exit code' {
        (Invoke-Captured { param($In) @{} } '').code | Should -Be 20
        (Invoke-Captured { param($In) @{} } '{not json').code | Should -Be 20
        (Invoke-Captured { param($In) @{} } ('{"schemaVersion":1,"x":"' + ('a' * 1100000) + '"}')).code | Should -Be 20
    }
    It 'rejects an unsupported schema version' {
        $r = Invoke-Captured { param($In) @{} } '{"schemaVersion":2}'
        $r.code | Should -Be 20
        $r.result.data.error.reason | Should -Be 'unsupported_schema_version'
    }
    It 'rejects a JSON array or scalar' {
        (Invoke-Captured { param($In) @{} } '[1,2]').code | Should -Be 20
        (Invoke-Captured { param($In) @{} } '"x"').code | Should -Be 20
    }
    It 'returns ok and echoes a valid correlation id' {
        $r = Invoke-Captured { param($In) @{ outcome = 'ok'; data = @{ a = 1 } } } (New-Input | ConvertTo-Json -Depth 5)
        $r.code | Should -Be 0
        $r.result.correlationId | Should -Be '00000000-0000-4000-8000-000000000001'
    }
    It 'never prints raw exception messages' {
        $r = Invoke-Captured { param($In) throw 'secret token abc123 for user@contoso.com' } (New-Input | ConvertTo-Json -Depth 5)
        ($r.lines -join "`n") | Should -Not -Match 'abc123|user@contoso'
        $r.code | Should -Be 50
    }
    It 'classifies throttling and auth failures' {
        (Invoke-Captured { param($In) throw 'The remote server returned an error: (429) Too Many Requests.' } (New-Input | ConvertTo-Json -Depth 5)).code | Should -Be 40
        (Invoke-Captured { param($In) throw 'The remote server returned an error: (401) Unauthorized.' } (New-Input | ConvertTo-Json -Depth 5)).code | Should -Be 30
    }
}

Describe 'Authentication diagnostics' {
    BeforeAll {
        function Invoke-Classified([scriptblock]$op) {
            $r = Invoke-Captured $op (New-Input | ConvertTo-Json -Depth 5)
            return @{ code = $r.code; error = $r.result.data.error; text = ($r.lines -join "`n") }
        }
    }
    It 'classifies a missing organization as configuration at the input stage' {
        $in = New-Input; $in.connection.Remove('organization')
        $r = Invoke-Captured { param($In) Invoke-TenantOpsExchangeTest -InputObject $In } ($in | ConvertTo-Json -Depth 5)
        $r.code | Should -Be 20
        $r.result.data.error.category | Should -Be 'configuration'
        $r.result.data.error.stage | Should -Be 'input'
        $r.result.data.error.reason | Should -Be 'missing_organization'
    }
    It 'classifies an unreadable certificate before any connection' {
        $bad = Join-Path $script:secretDir 'broken.pfx'
        Set-Content -LiteralPath $bad -Value 'not-a-real-certificate'
        Mock -ModuleName TenantOps.SharePoint Connect-PnPOnline { throw 'must not connect' }
        $in = New-Input; $in.connection.certPath = $bad
        $r = Invoke-Captured { param($In) Invoke-TenantOpsSiteInventory -InputObject $In } ($in | ConvertTo-Json -Depth 5)
        $r.code | Should -Be 20
        $r.result.data.error.category | Should -Be 'certificate'
        $r.result.data.error.stage | Should -Be 'certificate'
        $r.result.data.error.reason | Should -Be 'certificate_unreadable'
        Should -Invoke -ModuleName TenantOps.SharePoint Connect-PnPOnline -Times 0
    }
    It 'classifies an expired certificate and a wrong PFX password' {
        $exp = Join-Path $script:secretDir 'expired.pfx'
        & $script:newPfx -Path $exp -Expired
        $in = New-Input; $in.connection.certPath = $exp
        $r = Invoke-Captured { param($In) Invoke-TenantOpsSiteInventory -InputObject $In } ($in | ConvertTo-Json -Depth 5)
        $r.result.data.error.reason | Should -Be 'certificate_expired'
        $pw = Join-Path $script:secretDir 'pw.pfx'
        & $script:newPfx -Path $pw -Password 'synthetic-correct'
        Set-Content -LiteralPath (Join-Path $script:secretDir 'pw.pfx.password') -Value 'synthetic-wrong' -NoNewline
        $in.connection.certPath = $pw
        $r = Invoke-Captured { param($In) Invoke-TenantOpsSiteInventory -InputObject $In } ($in | ConvertTo-Json -Depth 5)
        $r.result.data.error.reason | Should -Be 'certificate_unreadable'
        $r.text | Should -Not -Match 'synthetic-wrong|synthetic-correct'
    }
    It 'passes the password file and the documented tenant name to Connect-PnPOnline' {
        $pw = Join-Path $script:secretDir 'ok.pfx'
        & $script:newPfx -Path $pw -Password 'synthetic-ok'
        Mock -ModuleName TenantOps.SharePoint Connect-PnPOnline { $script:pnpArgs = @{ Tenant = $Tenant; Url = $Url; HasPassword = ($null -ne $CertificatePassword); Path = $CertificatePath }; $null }
        Mock -ModuleName TenantOps.SharePoint Get-PnPTenantSite { @() }
        $in = New-Input; $in.connection.certPath = $pw
        (Invoke-TenantOpsSiteInventory -InputObject $in).outcome | Should -Be 'ok'
        $script:pnpArgs.Tenant | Should -Be 'contoso.onmicrosoft.com'
        $script:pnpArgs.Url | Should -Be 'https://contoso-admin.sharepoint.com'
        $script:pnpArgs.HasPassword | Should -BeTrue
        $in.connection.Remove('organization')
        $null = Invoke-TenantOpsSiteInventory -InputObject $in
        $script:pnpArgs.Tenant | Should -Be '11111111-1111-4111-8111-111111111111'
    }
    It 'classifies <case>' -ForEach @(
        @{ case = 'an AADSTS token error'; msg = 'AADSTS700027: Client assertion contains an invalid signature. Trace ID: 1234 secret=abc'; category = 'token_acquisition'; code = 30; aadsts = '700027' }
        @{ case = 'a 403 after connecting'; msg = 'The remote server returned an error: (403) Forbidden.'; category = 'service_authorization'; code = 30; aadsts = $null }
        @{ case = 'an access denied message'; msg = 'Attempted to perform an unauthorized operation. Access denied.'; category = 'service_authorization'; code = 30; aadsts = $null }
        @{ case = 'an unrecognized error as unknown'; msg = 'Something odd happened at https://contoso.sharepoint.com/sites/x?token=abc'; category = 'unknown'; code = 50; aadsts = $null }
    ) {
        $m = $msg
        $r = Invoke-Classified { param($In) Set-TenantOpsStage -Stage read; throw $m }.GetNewClosure()
        $r.code | Should -Be $code
        $r.error.category | Should -Be $category
        $r.error.aadsts | Should -Be $aadsts
        $r.text | Should -Not -Match 'secret=abc|token=abc|Trace ID|contoso\.sharepoint'
    }
    It 'separates a missing cmdlet after connect from a missing module' {
        $r = Invoke-Classified { param($In) Set-TenantOpsStage -Stage read; Get-TenantOpsNoSuchCmdlet }
        $r.error.category | Should -Be 'cmdlet_unavailable'
        $r.code | Should -Be 30
        $r = Invoke-Classified { param($In) Set-TenantOpsStage -Stage connect; Get-TenantOpsNoSuchCmdlet }
        $r.error.category | Should -Be 'module_unavailable'
        $r.code | Should -Be 1
    }
    It 'classifies an unsupported platform' {
        $r = Invoke-Classified { param($In) Set-TenantOpsStage -Stage connect; throw [System.PlatformNotSupportedException]::new('nope') }
        $r.error.category | Should -Be 'platform_unsupported'
    }
    It 'reaches the Exchange read stage only after a successful connect' {
        Mock -ModuleName TenantOps.Exchange Connect-ExchangeOnline { throw 'The remote server returned an error: (401) Unauthorized.' }
        Mock -ModuleName TenantOps.Exchange Disconnect-ExchangeOnline { }
        $r = Invoke-Captured { param($In) Invoke-TenantOpsExchangeTest -InputObject $In } (New-Input | ConvertTo-Json -Depth 5)
        $r.result.data.error.stage | Should -Be 'connect'
        $r.result.data.error.category | Should -Be 'service_authorization'
    }
}

Describe 'Site URL validation' {
    It 'accepts explicit sites on the connection host' {
        Assert-TenantOpsSiteUrl -Url 'https://contoso.sharepoint.com/sites/Finance' -AllowedHost 'contoso.sharepoint.com' | Should -Be 'https://contoso.sharepoint.com/sites/Finance'
        Assert-TenantOpsSiteUrl -Url 'https://contoso.sharepoint.com/' -AllowedHost 'contoso.sharepoint.com' | Should -Be 'https://contoso.sharepoint.com'
    }
    It 'rejects <case>' -ForEach @(
        @{ case = 'null'; url = $null }
        @{ case = 'empty'; url = '' }
        @{ case = 'wildcard'; url = 'https://contoso.sharepoint.com/sites/*' }
        @{ case = 'other tenant'; url = 'https://fabrikam.sharepoint.com/sites/x' }
        @{ case = 'lookalike host'; url = 'https://contoso.sharepoint.com.evil.example/sites/x' }
        @{ case = 'traversal'; url = 'https://contoso.sharepoint.com/sites/x/../y' }
        @{ case = 'query'; url = 'https://contoso.sharepoint.com/sites/x?a=1' }
        @{ case = 'http'; url = 'http://contoso.sharepoint.com/sites/x' }
        @{ case = 'admin host'; url = 'https://contoso-admin.sharepoint.com/' }
        @{ case = 'onedrive'; url = 'https://contoso-my.sharepoint.com/personal/a' }
        @{ case = 'nested path'; url = 'https://contoso.sharepoint.com/sites/x/subsite' }
        @{ case = 'credentials'; url = 'https://user:pw@contoso.sharepoint.com/sites/x' }
    ) {
        { Assert-TenantOpsSiteUrl -Url $url -AllowedHost 'contoso.sharepoint.com' } | Should -Throw
    }
    It 'rejects a certificate outside the secret directory' {
        { Assert-TenantOpsCertificatePath -Path '/etc/passwd' } | Should -Throw
        { Assert-TenantOpsCertificatePath -Path (Join-Path $script:secretDir '../../outside.pfx') } | Should -Throw
    }
}

Describe 'Recycle bin purge' {
    BeforeEach {
        $script:deleted = [System.Collections.Generic.List[string]]::new()
        Mock -ModuleName TenantOps.SharePoint Connect-PnPOnline { $null }
        $script:store = @{
            'aaaaaaaa-0000-4000-8000-000000000001' = [pscustomobject]@{ Id = [guid]'aaaaaaaa-0000-4000-8000-000000000001'; ItemState = 'SecondStageRecycleBin'; DirName = 'sites/x/Shared Documents' }
            'aaaaaaaa-0000-4000-8000-000000000002' = [pscustomobject]@{ Id = [guid]'aaaaaaaa-0000-4000-8000-000000000002'; ItemState = 'FirstStageRecycleBin'; DirName = 'sites/x/Shared Documents' }
            'aaaaaaaa-0000-4000-8000-000000000003' = [pscustomobject]@{ Id = [guid]'aaaaaaaa-0000-4000-8000-000000000003'; ItemState = 'SecondStageRecycleBin'; DirName = 'sites/x/PreservationHoldLibrary' }
        }
        Mock -ModuleName TenantOps.SharePoint Get-PnPRecycleBinItem { $script:store[[string]$Identity] }
        Mock -ModuleName TenantOps.SharePoint Clear-PnPRecycleBinItem { $script:deleted.Add([string]$Identity.Id); $script:store.Remove([string]$Identity.Id) }
    }
    It 'requires the execute flag and approval context' {
        $in = New-Input @{ siteUrl = 'https://contoso.sharepoint.com/sites/x'; items = @(@{ id = 'aaaaaaaa-0000-4000-8000-000000000001'; stage = 'second' }) }
        { Invoke-TenantOpsRecycleBinPurge -InputObject $in } | Should -Throw
        $in.execute = $true; $in.approvalId = '33333333-3333-4333-8333-333333333333'; $in.previewHash = ('a' * 64)
        (Invoke-TenantOpsRecycleBinPurge -InputObject $in).outcome | Should -Be 'ok'
    }
    It 'deletes only explicit ids, skips preservation hold and stage changes, reconciles missing items' {
        $in = New-Input @{
            siteUrl = 'https://contoso.sharepoint.com/sites/x'; execute = $true; approvalId = '33333333-3333-4333-8333-333333333333'; previewHash = ('b' * 64)
            items = @(
                @{ id = 'aaaaaaaa-0000-4000-8000-000000000001'; stage = 'second' }
                @{ id = 'aaaaaaaa-0000-4000-8000-000000000002'; stage = 'second' }
                @{ id = 'aaaaaaaa-0000-4000-8000-000000000003'; stage = 'second' }
                @{ id = 'aaaaaaaa-0000-4000-8000-000000000009'; stage = 'second' }
            )
        }
        $r = Invoke-TenantOpsRecycleBinPurge -InputObject $in
        $states = @{}; foreach ($i in $r.data.items) { $states[$i.id] = $i.state }
        $states['aaaaaaaa-0000-4000-8000-000000000001'] | Should -Be 'deleted'
        $states['aaaaaaaa-0000-4000-8000-000000000002'] | Should -Be 'skipped_stage_changed'
        $states['aaaaaaaa-0000-4000-8000-000000000003'] | Should -Be 'skipped_preservation_hold'
        $states['aaaaaaaa-0000-4000-8000-000000000009'] | Should -Be 'not_found'
        $script:deleted | Should -Be @('aaaaaaaa-0000-4000-8000-000000000001')
        Should -Invoke -ModuleName TenantOps.SharePoint Clear-PnPRecycleBinItem -Times 1 -Exactly
    }
    It 'reports partial failure when one item fails' {
        Mock -ModuleName TenantOps.SharePoint Clear-PnPRecycleBinItem { if ([string]$Identity.Id -like '*0001') { throw 'The remote server returned an error: (500)' } }
        $script:store['aaaaaaaa-0000-4000-8000-000000000004'] = [pscustomobject]@{ Id = [guid]'aaaaaaaa-0000-4000-8000-000000000004'; ItemState = 'SecondStageRecycleBin'; DirName = 'sites/x/Docs' }
        Mock -ModuleName TenantOps.SharePoint Get-PnPRecycleBinItem { if ([string]$Identity -like '*0004') { $null } else { $script:store[[string]$Identity] } } -ParameterFilter { $true }
        $in = New-Input @{ siteUrl = 'https://contoso.sharepoint.com/sites/x'; execute = $true; approvalId = '33333333-3333-4333-8333-333333333333'; previewHash = ('c' * 64)
            items = @(@{ id = 'aaaaaaaa-0000-4000-8000-000000000001'; stage = 'second' }, @{ id = 'aaaaaaaa-0000-4000-8000-000000000004'; stage = 'second' }) }
        $r = Invoke-TenantOpsRecycleBinPurge -InputObject $in
        $r.outcome | Should -Be 'partial'
    }
    It 're-reads after a failed clear: gone is deleted, present is failed, unreadable is uncertain' {
        $script:store['aaaaaaaa-0000-4000-8000-000000000005'] = [pscustomobject]@{ Id = [guid]'aaaaaaaa-0000-4000-8000-000000000005'; ItemState = 'SecondStageRecycleBin'; DirName = 'sites/x/Docs' }
        $script:store['aaaaaaaa-0000-4000-8000-000000000006'] = [pscustomobject]@{ Id = [guid]'aaaaaaaa-0000-4000-8000-000000000006'; ItemState = 'SecondStageRecycleBin'; DirName = 'sites/x/Docs' }
        $script:unreadable = $false
        # 0001: the server applied the delete but the response failed. 0005: rejected, item stays.
        # 0006: rejected and the follow-up read also fails.
        Mock -ModuleName TenantOps.SharePoint Clear-PnPRecycleBinItem {
            $id = [string]$Identity.Id
            if ($id -like '*0001') { $script:store.Remove($id); throw 'The operation has timed out.' }
            if ($id -like '*0006') { $script:unreadable = $true }
            throw 'The remote server returned an error: (500)'
        }
        Mock -ModuleName TenantOps.SharePoint Get-PnPRecycleBinItem {
            if ($script:unreadable -and [string]$Identity -like '*0006') { throw 'The remote server returned an error: (503)' }
            $script:store[[string]$Identity]
        }
        $in = New-Input @{ siteUrl = 'https://contoso.sharepoint.com/sites/x'; execute = $true; approvalId = '33333333-3333-4333-8333-333333333333'; previewHash = ('f' * 64)
            items = @(@{ id = 'aaaaaaaa-0000-4000-8000-000000000001'; stage = 'second' }, @{ id = 'aaaaaaaa-0000-4000-8000-000000000005'; stage = 'second' }, @{ id = 'aaaaaaaa-0000-4000-8000-000000000006'; stage = 'second' }) }
        $r = Invoke-TenantOpsRecycleBinPurge -InputObject $in
        $states = @{}; foreach ($i in $r.data.items) { $states[$i.id] = $i.state }
        $states['aaaaaaaa-0000-4000-8000-000000000001'] | Should -Be 'deleted'
        $states['aaaaaaaa-0000-4000-8000-000000000005'] | Should -Be 'failed'
        $states['aaaaaaaa-0000-4000-8000-000000000006'] | Should -Be 'uncertain'
    }
    It 'rejects non-guid ids, wildcard sites and too many items' {
        $base = @{ siteUrl = 'https://contoso.sharepoint.com/sites/x'; execute = $true; approvalId = '33333333-3333-4333-8333-333333333333'; previewHash = ('d' * 64) }
        { Invoke-TenantOpsRecycleBinPurge -InputObject (New-Input ($base + @{ items = @(@{ id = '*'; stage = 'second' }) })) } | Should -Throw
        { Invoke-TenantOpsRecycleBinPurge -InputObject (New-Input ($base + @{ items = @() })) } | Should -Throw
        $many = 1..501 | ForEach-Object { @{ id = [guid]::NewGuid().ToString(); stage = 'second' } }
        { Invoke-TenantOpsRecycleBinPurge -InputObject (New-Input ($base + @{ items = $many })) } | Should -Throw
        { Invoke-TenantOpsRecycleBinPurge -InputObject (New-Input (@{ siteUrl = 'https://contoso.sharepoint.com/sites/*'; execute = $true; approvalId = '33333333-3333-4333-8333-333333333333'; previewHash = ('d' * 64); items = @(@{ id = [guid]::NewGuid().ToString(); stage = 'second' }) })) } | Should -Throw
    }
}

Describe 'Version trim submission' {
    BeforeEach {
        Mock -ModuleName TenantOps.SharePoint Connect-PnPOnline { $null }
        Mock -ModuleName TenantOps.SharePoint New-PnPSiteFileVersionBatchDeleteJob { }
        $script:base = @{ siteUrl = 'https://contoso.sharepoint.com/sites/x'; execute = $true; approvalId = '33333333-3333-4333-8333-333333333333'; previewHash = ('e' * 64); submittedAfter = '2026-11-18T10:00:00Z' }
    }
    It 'never adopts an existing job, even one requested after submittedAfter' {
        Mock -ModuleName TenantOps.SharePoint Get-PnPSiteFileVersionBatchDeleteJobStatus { [pscustomobject]@{ Status = 'InProgress'; RequestTimeInUTC = '2026-11-18T10:05:00Z'; WorkItemId = 'w1' } }
        $r = Invoke-TenantOpsVersionTrimSubmit -InputObject (New-Input ($script:base + @{ policy = @{ mode = 'automatic' } }))
        $r.outcome | Should -Be 'validation'
        $r.data.phase | Should -Be 'pre_submit'
        $r.data.ContainsKey('reconciled') | Should -BeFalse
        Should -Invoke -ModuleName TenantOps.SharePoint New-PnPSiteFileVersionBatchDeleteJob -Times 0 -Exactly
    }
    It 'refuses to submit while the current status is not recognized' {
        Mock -ModuleName TenantOps.SharePoint Get-PnPSiteFileVersionBatchDeleteJobStatus { [pscustomobject]@{ Status = 'SomethingNew'; RequestTimeInUTC = '2026-11-01T10:05:00Z' } }
        $r = Invoke-TenantOpsVersionTrimSubmit -InputObject (New-Input ($script:base + @{ policy = @{ mode = 'automatic' } }))
        $r.outcome | Should -Be 'validation'
        $r.data.error.reason | Should -Be 'trim_status_unrecognized'
        Should -Invoke -ModuleName TenantOps.SharePoint New-PnPSiteFileVersionBatchDeleteJob -Times 0 -Exactly
    }
    It 'refuses when another job is already in progress, as a typed pre-submit failure' {
        Mock -ModuleName TenantOps.SharePoint Get-PnPSiteFileVersionBatchDeleteJobStatus { [pscustomobject]@{ Status = 'InProgress'; RequestTimeInUTC = '2026-11-01T10:05:00Z' } }
        $r = Invoke-TenantOpsVersionTrimSubmit -InputObject (New-Input ($script:base + @{ policy = @{ mode = 'automatic' } }))
        $r.outcome | Should -Be 'validation'
        $r.data.phase | Should -Be 'pre_submit'
        $r.data.error.reason | Should -Be 'other_trim_job_in_progress'
        Should -Invoke -ModuleName TenantOps.SharePoint New-PnPSiteFileVersionBatchDeleteJob -Times 0 -Exactly
    }
    It 'reports validation and pre-check read failures as pre_submit with nothing submitted' {
        $r = Invoke-TenantOpsVersionTrimSubmit -InputObject (New-Input ($script:base + @{ policy = @{ mode = 'everything' } }))
        $r.outcome | Should -Be 'validation'
        $r.data.phase | Should -Be 'pre_submit'
        Mock -ModuleName TenantOps.SharePoint Get-PnPSiteFileVersionBatchDeleteJobStatus { throw 'The remote server returned an error: (403) Forbidden.' }
        $r = Invoke-TenantOpsVersionTrimSubmit -InputObject (New-Input ($script:base + @{ policy = @{ mode = 'automatic' } }))
        $r.outcome | Should -Be 'auth'
        $r.data.phase | Should -Be 'pre_submit'
        Should -Invoke -ModuleName TenantOps.SharePoint New-PnPSiteFileVersionBatchDeleteJob -Times 0 -Exactly
    }
    It 'treats any error from the submit call itself as uncertain, never as a definite failure' {
        Mock -ModuleName TenantOps.SharePoint Get-PnPSiteFileVersionBatchDeleteJobStatus { [pscustomobject]@{ Status = 'NoRequestFound' } }
        foreach ($msg in 'The remote server returned an error: (500) Internal Server Error.', 'The remote server returned an error: (400) Bad Request.', 'The operation has timed out.') {
            Mock -ModuleName TenantOps.SharePoint New-PnPSiteFileVersionBatchDeleteJob { throw $msg }.GetNewClosure()
            $r = Invoke-TenantOpsVersionTrimSubmit -InputObject (New-Input ($script:base + @{ policy = @{ mode = 'automatic' } }))
            $r.outcome | Should -Be 'uncertain'
            $r.data.phase | Should -Be 'submit_call'
        }
    }
    It 'keeps an accepted submission accepted when the follow-up status read fails' {
        $script:statusCalls = 0
        Mock -ModuleName TenantOps.SharePoint Get-PnPSiteFileVersionBatchDeleteJobStatus {
            $script:statusCalls++
            if ($script:statusCalls -eq 1) { [pscustomobject]@{ Status = 'NoRequestFound' } } else { throw 'The remote server returned an error: (429) Too Many Requests.' }
        }
        Mock -ModuleName TenantOps.SharePoint New-PnPSiteFileVersionBatchDeleteJob { [pscustomobject]@{ WorkItemId = 'w-accepted' } }
        $r = Invoke-TenantOpsVersionTrimSubmit -InputObject (New-Input ($script:base + @{ policy = @{ mode = 'automatic' } }))
        $r.outcome | Should -Be 'ok'
        $r.data.phase | Should -Be 'accepted'
        $r.data.submitted | Should -BeTrue
        $r.data.workItemId | Should -Be 'w-accepted'
        $r.data.status | Should -BeNullOrEmpty
        $r.data.statusError.class | Should -Be 'throttled'
    }
    It 'maps typed results to the contract exit codes' {
        Mock -ModuleName TenantOps.SharePoint Get-PnPSiteFileVersionBatchDeleteJobStatus { [pscustomobject]@{ Status = 'NoRequestFound' } }
        Mock -ModuleName TenantOps.SharePoint New-PnPSiteFileVersionBatchDeleteJob { throw 'The remote server returned an error: (502) Bad Gateway.' }
        $json = (New-Input ($script:base + @{ policy = @{ mode = 'automatic' } })) | ConvertTo-Json -Depth 6
        $c = Invoke-Captured { param($In) Invoke-TenantOpsVersionTrimSubmit -InputObject $In } $json
        $c.code | Should -Be 60
        $c.result.data.phase | Should -Be 'submit_call'
    }
    It 'submits with the validated policy parameters' {
        Mock -ModuleName TenantOps.SharePoint Get-PnPSiteFileVersionBatchDeleteJobStatus { [pscustomobject]@{ Status = 'NoRequestFound' } }
        $r = Invoke-TenantOpsVersionTrimSubmit -InputObject (New-Input ($script:base + @{ policy = @{ mode = 'delete_before_days'; days = 365 } }))
        $r.data.submitted | Should -BeTrue
        Should -Invoke -ModuleName TenantOps.SharePoint New-PnPSiteFileVersionBatchDeleteJob -Times 1 -Exactly -ParameterFilter { $DeleteBeforeDays -eq 365 -and $Force }
    }
    It 'rejects policies Microsoft does not support' {
        { Assert-TenantOpsTrimPolicy -Policy @{ mode = 'delete_before_days'; days = 10 } } | Should -Throw
        { Assert-TenantOpsTrimPolicy -Policy @{ mode = 'delete_before_days'; days = 5000 } -Now ([datetime]'2026-11-18') } | Should -Throw
        { Assert-TenantOpsTrimPolicy -Policy @{ mode = 'count_limit'; majorVersionLimit = 5; majorWithMinorVersionsLimit = 10 } } | Should -Throw
        { Assert-TenantOpsTrimPolicy -Policy @{ mode = 'everything' } } | Should -Throw
        (Assert-TenantOpsTrimPolicy -Policy @{ mode = 'count_limit'; majorVersionLimit = 100; majorWithMinorVersionsLimit = 10 }).majorVersionLimit | Should -Be 100
    }
    It 'normalizes trim status values' {
        (ConvertTo-TenantOpsTrimStatus ([pscustomobject]@{ Status = 'CompleteSuccess'; VersionsDeleted = '12'; StorageReleasedInBytes = '2048' })).status | Should -Be 'completed'
        (ConvertTo-TenantOpsTrimStatus ([pscustomobject]@{ Status = 'SomethingNew' })).status | Should -Be 'unknown'
        (ConvertTo-TenantOpsTrimStatus $null).status | Should -Be 'none'
        (ConvertTo-TenantOpsTrimStatus ([pscustomobject]@{ Status = 'InProgress'; VersionsDeleted = 'n/a' })).versionsDeleted | Should -BeNullOrEmpty
    }
}

Describe 'Version report analysis' {
    It 'expands compact columns, excludes preservation hold versions and estimates by age' {
        $csv = Join-Path $TestDrive 'r.csv'
        @(
            'WebId.Compact,DocId.Compact,MajorVersion,MinorVersion,WebUrl.Compact,FileUrl.Compact,Size,SnapshotDate,CurrentExpirationDate,AutomaticPolicyExpirationDate,TargetExpirationDate'
            'w1,d1,1,0,https://contoso.sharepoint.com,Docs/a.docx,100,2024-01-01T00:00:00Z,,,'
            ',,2,0,,,200,2026-11-10T00:00:00Z,,,'
            'w1,d2,1,0,,PreservationHoldLibrary/b.docx,1000,2023-06-01T00:00:00Z,,,'
        ) | Set-Content -LiteralPath $csv
        $r = Measure-TenantOpsVersionReport -Path $csv -Policy @{ mode = 'delete_before_days'; days = 365 } -Now ([DateTime]::SpecifyKind([datetime]'2026-11-18', 'Utc'))
        $r.totalVersions | Should -Be 3
        $r.preservationHoldVersions | Should -Be 1
        $r.estimatedTrimVersions | Should -Be 1
        $r.estimatedTrimBytes | Should -Be 100
        $r.isEstimate | Should -BeTrue
    }
    It 'rejects a report missing required columns' {
        $csv = Join-Path $TestDrive 'bad.csv'
        'Foo,Bar' , '1,2' | Set-Content -LiteralPath $csv
        { Measure-TenantOpsVersionReport -Path $csv -Policy @{ mode = 'automatic' } } | Should -Throw
    }
    It 'restricts report URLs to the configured location and naming pattern' {
        $loc = 'https://contoso.sharepoint.com/sites/it/Reports'
        Assert-TenantOpsReportUrl -ReportUrl "$loc/TenantOps-abcdef12-3456.csv" -AllowedHost 'contoso.sharepoint.com' -ReportLocation $loc | Should -Match 'TenantOps-'
        { Assert-TenantOpsReportUrl -ReportUrl 'https://contoso.sharepoint.com/sites/other/TenantOps-abcdef12.csv' -AllowedHost 'contoso.sharepoint.com' -ReportLocation $loc } | Should -Throw
        { Assert-TenantOpsReportUrl -ReportUrl "$loc/evil.csv" -AllowedHost 'contoso.sharepoint.com' -ReportLocation $loc } | Should -Throw
    }
}

Describe 'Exchange shared mailboxes' {
    BeforeEach {
        Mock -ModuleName TenantOps.Exchange Get-EXOMailbox {
            @(
                [pscustomobject]@{ ExchangeGuid = 'bbbbbbbb-0000-4000-8000-000000000001'; DisplayName = 'Support'; PrimarySmtpAddress = 'support@contoso.example'; ProhibitSendQuota = '49.5 GB (53,150,220,288 bytes)'; ProhibitSendReceiveQuota = '50 GB (53,687,091,200 bytes)'; IssueWarningQuota = 'Unlimited'; ArchiveStatus = 'None'; UseDatabaseQuotaDefaults = $true; LitigationHoldEnabled = $false; ExternalDirectoryObjectId = 'x' }
                [pscustomobject]@{ ExchangeGuid = ''; DisplayName = 'Broken'; PrimarySmtpAddress = 'broken@contoso.example' }
            )
        }
        Mock -ModuleName TenantOps.Exchange Get-EXOMailboxStatistics { [pscustomobject]@{ TotalItemSize = '1.5 GB (1,610,612,736 bytes)'; ItemCount = 1200 } }
        Mock -ModuleName TenantOps.Exchange Get-EXOMailboxPermission { @([pscustomobject]@{ User = 'helpdesk@contoso.example'; AccessRights = @('FullAccess'); IsInherited = $false }, [pscustomobject]@{ User = 'NT AUTHORITY\SELF'; AccessRights = @('FullAccess'); IsInherited = $false }) }
    }
    It 'never queries statistics or permissions with an empty identity' {
        $r = Invoke-TenantOpsSharedMailboxInventory -InputObject (New-Input) -SkipConnect
        Should -Invoke -ModuleName TenantOps.Exchange Get-EXOMailboxStatistics -Times 1 -Exactly -ParameterFilter { -not [string]::IsNullOrWhiteSpace($Identity) }
        Should -Invoke -ModuleName TenantOps.Exchange Get-EXOMailboxPermission -Times 0 -Exactly -ParameterFilter { [string]::IsNullOrWhiteSpace($Identity) }
        $r.outcome | Should -Be 'partial'
        $r.data.mailboxes.Count | Should -Be 1
    }
    It 'parses actual quotas and keeps Unlimited distinct from zero' {
        $m = (Invoke-TenantOpsSharedMailboxInventory -InputObject (New-Input) -SkipConnect).data.mailboxes[0]
        $m.sendQuota.bytes | Should -Be 53150220288
        $m.warningQuota.unlimited | Should -BeTrue
        $m.warningQuota.bytes | Should -BeNullOrEmpty
        $m.totalItemSize.bytes | Should -Be 1610612736
        $m.delegates.Count | Should -Be 1
    }
    It 'returns null bytes for missing or unknown quota strings' {
        (ConvertFrom-TenantOpsByteQuantity $null).bytes | Should -BeNullOrEmpty
        (ConvertFrom-TenantOpsByteQuantity 'weird').bytes | Should -BeNullOrEmpty
    }
}

Describe 'Retention evidence evaluation' {
    BeforeAll {
        $script:site = 'https://contoso.sharepoint.com/sites/team'
        $script:teamId = '44444444-4444-4444-8444-444444444444'
        $script:otherId = '55555555-5555-4555-8555-555555555555'
        $script:dir = ConvertTo-TenantOpsGroupDirectory @(
            @{ id = $script:teamId; mail = 'team@contoso.example' },
            @{ id = $script:otherId; mail = 'other@contoso.example' }
        )
        $script:grp = @{ status = 'connected'; groupId = $script:teamId; mail = 'team@contoso.example'; name = 'Team'; inInventory = $true }
        # Verified coverage is only ever supplied by tests; the production collector cannot.
        $script:proven = @{ HoldVisibility = 'verified'; ItemLabelCoverage = 'verified'; Directory = $script:dir }
        function script:Eval([object[]]$Ret = @(), [AllowNull()][object[]]$Holds = @(), [AllowNull()][hashtable]$Group = $script:grp, [string]$Site = $script:site, [hashtable]$Extra = $script:proven) {
            Resolve-TenantOpsRetentionForSite -SiteUrl $Site -Group $Group -RetentionPolicies $Ret -HoldPolicies $Holds @Extra
        }
    }
    It 'is never none_found by default: hold visibility and applied item labels are unverified' {
        $r = Resolve-TenantOpsRetentionForSite -SiteUrl $script:site -Group @{ status = 'not_connected' } -RetentionPolicies @() -HoldPolicies @()
        $r.state | Should -Be 'unknown'
        $r.unknownReasons | Should -Contain 'hold_visibility_unverified'
        $r.unknownReasons | Should -Contain 'item_label_coverage_unverified'
        $r.coverage.complete | Should -BeFalse
        $r.coverage.holdVisibility | Should -Be 'unverified'
    }
    It 'treats a successful but possibly restricted hold listing as unknown' {
        Mock -ModuleName TenantOps.Exchange Get-RetentionCompliancePolicy { @() }
        Mock -ModuleName TenantOps.Exchange Get-CaseHoldPolicy { @() }
        $in = New-Input @{ sharepointHost = 'contoso.sharepoint.com'; siteUrls = @('https://contoso.sharepoint.com/sites/x'); siteGroups = @{ 'https://contoso.sharepoint.com/sites/x' = @{ status = 'not_connected' } } }
        $r = Invoke-TenantOpsRetentionEvidence -InputObject $in -SkipConnect
        $r.data.sites[0].evaluation.state | Should -Be 'unknown'
        $r.data.sites[0].evaluation.unknownReasons | Should -Contain 'hold_visibility_unverified'
        $r.data.holdPolicyCount | Should -Be 0
    }
    It 'marks hold-listing failures unknown' {
        Mock -ModuleName TenantOps.Exchange Get-RetentionCompliancePolicy { @() }
        Mock -ModuleName TenantOps.Exchange Get-CaseHoldPolicy { throw 'The remote server returned an error: (403)' }
        $in = New-Input @{ sharepointHost = 'contoso.sharepoint.com'; siteUrls = @('https://contoso.sharepoint.com/sites/x') }
        $r = Invoke-TenantOpsRetentionEvidence -InputObject $in -SkipConnect
        $r.data.sites[0].evaluation.unknownReasons | Should -Contain 'hold_policies_unavailable'
        $r.data.holdPolicyCount | Should -BeNullOrEmpty
        # The global stub has no parameters, so -DistributionDetail cannot be asserted through a filter here.
        Should -Invoke -ModuleName TenantOps.Exchange Get-RetentionCompliancePolicy -Times 1 -Exactly
    }
    It 'detects org-wide and site-specific SharePoint policies; exceptions only by exact URL' {
        $all = [pscustomobject]@{ Name = 'Org 7y'; SharePointLocation = @([pscustomobject]@{ Name = 'All' }); SharePointLocationException = @('https://contoso.sharepoint.com/sites/x/') }
        (Eval -Ret @($all) -Group @{ status = 'not_connected' } -Site 'https://contoso.sharepoint.com/sites/x').state | Should -Be 'none_found'
        (Eval -Ret @($all) -Group @{ status = 'not_connected' } -Site 'https://contoso.sharepoint.com/sites/y').state | Should -Be 'retention_or_hold_present'
        $odd = [pscustomobject]@{ Name = 'Odd'; SharePointLocation = @([pscustomobject]@{ Name = 'Finance sites' }) }
        $r = Eval -Ret @($odd) -Group @{ status = 'not_connected' } -Site 'https://contoso.sharepoint.com/sites/x'
        $r.state | Should -Be 'unknown'
        $r.reason | Should -Be 'sharepoint_location_unrecognized'
    }
    It 'covers the group by GUID or mail and conservatively by display name' {
        foreach ($entry in @($script:teamId, 'TEAM@contoso.example', [pscustomobject]@{ Name = 'opaque-dn'; DisplayName = 'Team' })) {
            $p = [pscustomobject]@{ Name = 'Groups'; ModernGroupLocation = @($entry) }
            (Eval -Ret @($p)).state | Should -Be 'retention_or_hold_present'
        }
    }
    It 'never excludes the group by display name; exclusions need a unique GUID or mail match' {
        $byName = [pscustomobject]@{ Name = 'All but Team'; ModernGroupLocation = @('All'); ModernGroupLocationException = @([pscustomobject]@{ Name = 'opaque'; DisplayName = 'Team' }) }
        (Eval -Ret @($byName)).state | Should -Be 'retention_or_hold_present'
        $byMail = [pscustomobject]@{ Name = 'All but Team'; ModernGroupLocation = @('All'); ModernGroupLocationException = @('team@contoso.example') }
        $r = Eval -Ret @($byMail)
        $r.state | Should -Be 'none_found'
        $r.coverage.complete | Should -BeTrue
        $otherExcept = [pscustomobject]@{ Name = 'All but other'; ModernGroupLocation = @('All'); ModernGroupLocationException = @($script:otherId) }
        (Eval -Ret @($otherExcept)).state | Should -Be 'retention_or_hold_present'
    }
    It 'returns unknown for specific group entries that resolve to no known group or to several' {
        $unres = [pscustomobject]@{ Name = 'Unknown entry'; ModernGroupLocation = @([pscustomobject]@{ Name = 'CN=x,OU=y' }) }
        $r = Eval -Ret @($unres)
        $r.state | Should -Be 'unknown'
        $r.reason | Should -Be 'group_location_unrecognized'
        $ambDir = ConvertTo-TenantOpsGroupDirectory @(@{ id = $script:teamId; mail = 'shared@contoso.example' }, @{ id = $script:otherId; mail = 'shared@contoso.example' })
        $amb = [pscustomobject]@{ Name = 'Ambiguous'; ModernGroupLocation = @('shared@contoso.example') }
        (Eval -Ret @($amb) -Extra @{ HoldVisibility = 'verified'; ItemLabelCoverage = 'verified'; Directory = $ambDir }).state | Should -Be 'unknown'
        $other = [pscustomobject]@{ Name = 'Other group'; ModernGroupLocation = @('other@contoso.example') }
        (Eval -Ret @($other)).state | Should -Be 'none_found'
    }
    It 'requires a complete, inventory-backed group identity' {
        $p = [pscustomobject]@{ Name = 'Other group'; ModernGroupLocation = @('other@contoso.example') }
        foreach ($g in @(
                @{ status = 'connected'; groupId = $script:teamId; mail = 'team@contoso.example'; inInventory = $false },
                @{ status = 'connected'; groupId = 'not-a-guid'; mail = 'team@contoso.example'; inInventory = $true },
                @{ status = 'connected'; groupId = $script:teamId; mail = 'no-at-sign'; inInventory = $true },
                @{ status = 'connected'; groupId = $script:teamId; inInventory = $true }
            )) {
            $r = Eval -Ret @($p) -Group $g
            $r.state | Should -Be 'unknown'
            $r.reason | Should -Be 'group_identity_incomplete'
        }
        (Eval -Ret @($p) -Group $null).reason | Should -Be 'group_connection_unknown'
        (Eval -Ret @($p) -Group @{ status = 'not_connected' }).state | Should -Be 'none_found'
    }
    It 'treats adaptive scopes, incomplete distribution and missing hold listings as unknown' {
        $adaptive = [pscustomobject]@{ Name = 'Adaptive'; SharePointLocation = @(); AdaptiveScopeLocation = @('scope1') }
        (Eval -Ret @($adaptive) -Group @{ status = 'not_connected' }).state | Should -Be 'unknown'
        $pending = [pscustomobject]@{ Name = 'New'; SharePointLocation = @('https://contoso.sharepoint.com/sites/y'); DistributionStatus = 'Pending' }
        (Eval -Ret @($pending) -Group @{ status = 'not_connected' }).state | Should -Be 'unknown'
        (Eval -Holds $null -Group @{ status = 'not_connected' }).unknownReasons | Should -Contain 'hold_policies_unavailable'
    }
    It 'detects eDiscovery holds on the site and treats disabled policies as applying' {
        $hold = [pscustomobject]@{ Name = 'Case 42'; SharePointLocation = @('https://contoso.sharepoint.com/sites/team/') }
        (Eval -Holds @($hold)).state | Should -Be 'retention_or_hold_present'
        $disabled = [pscustomobject]@{ Name = 'Off'; Enabled = $false; SharePointLocation = @('All') }
        (Eval -Ret @($disabled)).state | Should -Be 'retention_or_hold_present'
    }
    It 'keeps raw location provenance and canonicalizes identifiers' {
        $p = [pscustomobject]@{ Name = 'Groups'; ModernGroupLocation = @([pscustomobject]@{ Name = 'Team@Contoso.Example'; DisplayName = 'Team' }) }
        $r = Eval -Ret @($p)
        $r.provenance[0].groupLocations[0] | Should -Contain 'Team@Contoso.Example'
        (ConvertTo-TenantOpsIdentityToken '  44444444-4444-4444-8444-444444444444 ').type | Should -Be 'guid'
        (ConvertTo-TenantOpsIdentityToken 'ALL').type | Should -Be 'all'
        (ConvertTo-TenantOpsIdentityToken 'Team').type | Should -Be 'other'
        (ConvertTo-TenantOpsIdentityToken 'https://Contoso.sharepoint.com/sites/A/').value | Should -Be 'https://contoso.sharepoint.com/sites/a'
    }
}
