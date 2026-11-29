#Requires -Version 7.4
<#
.SYNOPSIS
  SharePoint operations for TenantOps using PnP.PowerShell (tested with 3.5.0 on PowerShell 7.6 Linux).

.DESCRIPTION
  Every function takes a validated hashtable from the worker. Read and mutation functions are
  separate. Mutation functions require an explicit Execute flag plus approval context and support
  -WhatIf only for local argument validation (Microsoft offers no server-side dry run for purge).
  Each call opens its own PnP connection object and disconnects it; no global connection state.
#>
Set-StrictMode -Version 3.0

$script:PreservationHoldPattern = '(^|/)PreservationHoldLibrary(/|$)'

function Get-TenantOpsConnectionInfo {
    [CmdletBinding()]
    [OutputType([hashtable])]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    $c = $InputObject['connection']
    if ($c -isnot [hashtable]) { throw (New-TenantOpsValidationError 'missing_connection') }
    $tenantId = Assert-TenantOpsGuid -Value $c['tenantId'] -Name 'tenant_id'
    $clientId = Assert-TenantOpsGuid -Value $c['clientId'] -Name 'client_id'
    $spHost = Assert-TenantOpsSharePointHost -HostName $c['sharepointHost']
    $cert = Assert-TenantOpsCertificatePath -Path $c['certPath']
    # PnP.PowerShell 3.5.0 documents -Tenant as the tenant name (contoso.onmicrosoft.com or a
    # verified domain). Use the configured initial domain when present; the tenant GUID otherwise.
    $tenant = $tenantId.ToString()
    $org = ([string]$c['organization']).ToLowerInvariant()
    if ($org -match '^[a-z0-9][a-z0-9-]{0,62}\.onmicrosoft\.(com|us|de|cn)$') { $tenant = $org }
    return @{ tenantId = $tenantId.ToString(); tenant = $tenant; clientId = $clientId.ToString(); host = $spHost; certPath = $cert; adminUrl = (Get-TenantOpsAdminUrl -SharePointHost $spHost) }
}

function Connect-TenantOpsPnP {
    <# Returns an isolated PnP connection object for one URL (certificate app-only). #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$Info, [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$Url)
    $params = @{
        Url              = $Url
        ClientId         = $Info.clientId
        Tenant           = ($Info['tenant'] ?? $Info.tenantId)
        CertificatePath  = $Info.certPath
        ReturnConnection = $true
        ErrorAction      = 'Stop'
    }
    Set-TenantOpsStage -Stage certificate
    $pw = Get-TenantOpsCertificatePassword -CertificatePath $Info.certPath
    Test-TenantOpsCertificate -CertificatePath $Info.certPath -Password $pw
    if ($pw) { $params.CertificatePassword = $pw }
    Set-TenantOpsStage -Stage connect
    $conn = Connect-PnPOnline @params
    # PnP may acquire the token lazily on the first call; AADSTS markers still classify as token errors.
    Set-TenantOpsStage -Stage read
    return $conn
}

function Close-TenantOpsPnP {
    [CmdletBinding()]
    param([AllowNull()][object]$Connection)
    # PnP connection objects returned with -ReturnConnection are not global; release references.
    if ($null -ne $Connection) { $Connection = $null }
}

function Get-TenantOpsSiteUrls {
    [CmdletBinding()]
    [OutputType([string[]])]
    param([Parameter(Mandatory)][hashtable]$InputObject, [Parameter(Mandatory)][string]$HostName, [int]$Max = 50)
    $urls = @($InputObject['siteUrls'])
    if ($urls.Count -lt 1) { throw (New-TenantOpsValidationError 'missing_site_urls') }
    if ($urls.Count -gt $Max) { throw (New-TenantOpsValidationError 'too_many_sites') }
    $out = foreach ($u in $urls) { Assert-TenantOpsSiteUrl -Url $u -AllowedHost $HostName }
    return @($out | Select-Object -Unique)
}

# ----------------------------------------------------------------------------------------------
# Read operations
# ----------------------------------------------------------------------------------------------

function Invoke-TenantOpsSiteInventory {
    <# Tenant-wide site list with storage metrics (Get-PnPTenantSite on the admin site). OneDrive excluded unless requested. #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    $info = Get-TenantOpsConnectionInfo -InputObject $InputObject
    $max = Assert-TenantOpsCount -Value ($InputObject['maxSites'] ?? 5000) -Name 'max_sites' -Max 20000
    $includeOneDrive = [bool]($InputObject['includeOneDrive'] ?? $false)
    $conn = Connect-TenantOpsPnP -Info $info -Url $info.adminUrl
    try {
        Write-TenantOpsProgress -Stage 'listing_sites'
        $sites = if ($includeOneDrive) { Get-PnPTenantSite -IncludeOneDriveSites -Connection $conn } else { Get-PnPTenantSite -Connection $conn }
        $items = [System.Collections.Generic.List[hashtable]]::new()
        foreach ($s in @($sites)) {
            if ($items.Count -ge $max) { break }
            $items.Add(@{
                    url                    = [string](Get-TenantOpsProp $s 'Url')
                    title                  = [string](Get-TenantOpsProp $s 'Title')
                    template               = [string](Get-TenantOpsProp $s 'Template')
                    storageUsedMB          = [double]((Get-TenantOpsProp $s 'StorageUsageCurrent') ?? 0)
                    storageQuotaMB         = [double]((Get-TenantOpsProp $s 'StorageQuota') ?? 0)
                    storageWarningMB       = [double]((Get-TenantOpsProp $s 'StorageQuotaWarningLevel') ?? 0)
                    lockState              = [string](Get-TenantOpsProp $s 'LockState')
                    groupId                = [string](Get-TenantOpsProp $s 'GroupId')
                    lastContentModifiedUtc = ConvertTo-TenantOpsUtc (Get-TenantOpsProp $s 'LastContentModifiedDate')
                    isTeamsConnected       = [bool]((Get-TenantOpsProp $s 'IsTeamsConnected') ?? $false)
                    isTeamsChannelConnected = [bool]((Get-TenantOpsProp $s 'IsTeamsChannelConnected') ?? $false)
                    teamsChannelType       = [string]((Get-TenantOpsProp $s 'TeamsChannelType') ?? '')
                })
        }
        return @{ outcome = 'ok'; data = @{ sites = $items; truncated = ($items.Count -ge $max); collectedAt = [DateTime]::UtcNow.ToString('o') } }
    } finally { Close-TenantOpsPnP $conn }
}

function Invoke-TenantOpsLibraryInventory {
    <# Document libraries and version settings for explicit sites, plus the site version policy. #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    $info = Get-TenantOpsConnectionInfo -InputObject $InputObject
    $urls = Get-TenantOpsSiteUrls -InputObject $InputObject -HostName $info.host
    $results = [System.Collections.Generic.List[hashtable]]::new()
    $failed = 0
    foreach ($url in $urls) {
        Write-TenantOpsProgress -Stage 'site' -Data @{ siteUrl = $url }
        $conn = $null
        try {
            $conn = Connect-TenantOpsPnP -Info $info -Url $url
            $lists = Get-PnPList -Connection $conn -Includes RootFolder, EnableVersioning, MajorVersionLimit, MajorWithMinorVersionsLimit, EnableMinorVersions, Hidden, BaseTemplate, ItemCount, LastItemModifiedDate
            $libs = foreach ($l in @($lists)) {
                if ([int](Get-TenantOpsProp $l 'BaseTemplate') -ne 101) { continue }
                $root = [string](Get-TenantOpsProp $l 'RootFolder').ServerRelativeUrl
                @{
                    id                          = [string](Get-TenantOpsProp $l 'Id')
                    title                       = [string](Get-TenantOpsProp $l 'Title')
                    serverRelativeUrl           = $root
                    itemCount                   = [int](Get-TenantOpsProp $l 'ItemCount')
                    hidden                      = [bool](Get-TenantOpsProp $l 'Hidden')
                    versioningEnabled           = [bool](Get-TenantOpsProp $l 'EnableVersioning')
                    minorVersionsEnabled        = [bool](Get-TenantOpsProp $l 'EnableMinorVersions')
                    majorVersionLimit           = [int](Get-TenantOpsProp $l 'MajorVersionLimit')
                    majorWithMinorVersionsLimit = [int](Get-TenantOpsProp $l 'MajorWithMinorVersionsLimit')
                    isPreservationHoldLibrary   = ($root -match $script:PreservationHoldPattern)
                    lastItemModifiedUtc         = ConvertTo-TenantOpsUtc (Get-TenantOpsProp $l 'LastItemModifiedDate')
                }
            }
            $policy = $null
            try {
                $p = Get-PnPSiteVersionPolicy -Connection $conn
                $policy = @{ raw = ($p | Select-Object * | ConvertTo-Json -Depth 3 -Compress) }
            } catch { $policy = @{ unavailable = $true } }
            $results.Add(@{ siteUrl = $url; status = 'ok'; libraries = @($libs); versionPolicy = $policy })
        } catch {
            $failed++
            $results.Add(@{ siteUrl = $url; status = 'failed'; error = (Get-TenantOpsSafeError -ErrorRecord $_) })
        } finally { Close-TenantOpsPnP $conn }
    }
    $outcome = if ($failed -eq 0) { 'ok' } elseif ($failed -lt $urls.Count) { 'partial' } else { 'remote' }
    return @{ outcome = $outcome; data = @{ sites = $results; collectedAt = [DateTime]::UtcNow.ToString('o') } }
}

function Invoke-TenantOpsRecycleInventory {
    <# First- and second-stage recycle bin items for explicit sites, bounded by RowLimit per stage. #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    $info = Get-TenantOpsConnectionInfo -InputObject $InputObject
    $urls = Get-TenantOpsSiteUrls -InputObject $InputObject -HostName $info.host
    $rowLimit = Assert-TenantOpsCount -Value ($InputObject['rowLimit'] ?? 5000) -Name 'row_limit' -Max 50000
    $results = [System.Collections.Generic.List[hashtable]]::new()
    $failed = 0
    foreach ($url in $urls) {
        Write-TenantOpsProgress -Stage 'site' -Data @{ siteUrl = $url }
        $conn = $null
        try {
            $conn = Connect-TenantOpsPnP -Info $info -Url $url
            $stages = @{}
            foreach ($stage in 'first', 'second') {
                $raw = if ($stage -eq 'first') { Get-PnPRecycleBinItem -FirstStage -RowLimit $rowLimit -Connection $conn } else { Get-PnPRecycleBinItem -SecondStage -RowLimit $rowLimit -Connection $conn }
                $items = foreach ($i in @($raw)) {
                    @{
                        id            = [string](Get-TenantOpsProp $i 'Id')
                        title         = [string](Get-TenantOpsProp $i 'Title')
                        leafName      = [string](Get-TenantOpsProp $i 'LeafName')
                        dirName       = [string](Get-TenantOpsProp $i 'DirName')
                        itemType      = [string](Get-TenantOpsProp $i 'ItemType')
                        itemState     = [string](Get-TenantOpsProp $i 'ItemState')
                        size          = [long](Get-TenantOpsProp $i 'Size')
                        deletedUtc    = ConvertTo-TenantOpsUtc (Get-TenantOpsProp $i 'DeletedDate')
                        deletedByName = [string](Get-TenantOpsProp $i 'DeletedByName')
                        fromPreservationHold = ([string](Get-TenantOpsProp $i 'DirName') -match $script:PreservationHoldPattern)
                    }
                }
                $stages[$stage] = @{ items = @($items); truncated = (@($items).Count -ge $rowLimit) }
            }
            $results.Add(@{ siteUrl = $url; status = 'ok'; first = $stages.first; second = $stages.second })
        } catch {
            $failed++
            $results.Add(@{ siteUrl = $url; status = 'failed'; error = (Get-TenantOpsSafeError -ErrorRecord $_) })
        } finally { Close-TenantOpsPnP $conn }
    }
    $outcome = if ($failed -eq 0) { 'ok' } elseif ($failed -lt $urls.Count) { 'partial' } else { 'remote' }
    return @{ outcome = $outcome; data = @{ sites = $results; collectedAt = [DateTime]::UtcNow.ToString('o') } }
}

# ----------------------------------------------------------------------------------------------
# Version storage report (non-destructive; Microsoft writes a CSV into the configured library)
# ----------------------------------------------------------------------------------------------

function Assert-TenantOpsReportUrl {
    [CmdletBinding()]
    [OutputType([string])]
    param([AllowNull()][object]$ReportUrl, [Parameter(Mandatory)][string]$AllowedHost, [AllowNull()][object]$ReportLocation)
    Assert-TenantOpsValue -Value $ReportUrl -Name 'report_url'
    Assert-TenantOpsValue -Value $ReportLocation -Name 'report_location'
    $u = [string]$ReportUrl
    $loc = ([string]$ReportLocation).TrimEnd('/')
    if ($u -match '[\*\?%<>"\s\\]' -or $u.Contains('..')) { throw (New-TenantOpsValidationError 'invalid_report_url') }
    if (-not $u.StartsWith("$loc/", [StringComparison]::OrdinalIgnoreCase)) { throw (New-TenantOpsValidationError 'report_outside_location') }
    $uri = [Uri]$u
    if ($uri.Scheme -ne 'https' -or $uri.Host.ToLowerInvariant() -ne $AllowedHost) { throw (New-TenantOpsValidationError 'report_url_host_mismatch') }
    if ($uri.AbsolutePath -notmatch '/TenantOps-[A-Za-z0-9-]{8,80}\.csv$') { throw (New-TenantOpsValidationError 'invalid_report_name') }
    return $u
}

function ConvertTo-TenantOpsReportStatus {
    [CmdletBinding()]
    param([AllowNull()][object]$Status)
    if ($null -eq $Status) { return @{ status = 'unknown' } }
    $s = ([string](Get-TenantOpsProp $Status 'Status')).ToLowerInvariant()
    $norm = switch -regex ($s) {
        '^completed?$' { 'completed' }
        '^in_?progress$' { 'in_progress' }
        '^no_?report_?found$' { 'no_report_found' }
        '^failed$' { 'failed' }
        default { 'unknown' }
    }
    return @{ status = $norm; rawStatus = $s; hasError = -not [string]::IsNullOrEmpty([string](Get-TenantOpsProp $Status 'ErrorMessage')) }
}

function Invoke-TenantOpsVersionReportSubmit {
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    $info = Get-TenantOpsConnectionInfo -InputObject $InputObject
    $site = Assert-TenantOpsSiteUrl -Url $InputObject['siteUrl'] -AllowedHost $info.host
    $report = Assert-TenantOpsReportUrl -ReportUrl $InputObject['reportUrl'] -AllowedHost $info.host -ReportLocation $InputObject['reportLocation']
    $libraryId = $null
    if ($InputObject['libraryId']) { $libraryId = Assert-TenantOpsGuid -Value $InputObject['libraryId'] -Name 'library_id' }
    $conn = Connect-TenantOpsPnP -Info $info -Url $site
    try {
        # Reconcile first: never submit a duplicate report job for the same report file.
        $existing = if ($libraryId) { Get-PnPLibraryFileVersionExpirationReportJobStatus -Identity $libraryId -ReportUrl $report -Connection $conn } else { Get-PnPSiteFileVersionExpirationReportJobStatus -ReportUrl $report -Connection $conn }
        $state = ConvertTo-TenantOpsReportStatus $existing
        if ($state.status -in 'in_progress', 'completed') {
            return @{ outcome = 'ok'; data = @{ reconciled = $true; status = $state } }
        }
        if ($PSCmdlet.ShouldProcess($report, 'Create version storage report')) {
            if ($libraryId) { New-PnPLibraryFileVersionExpirationReportJob -Identity $libraryId -ReportUrl $report -Connection $conn | Out-Null }
            else { New-PnPSiteFileVersionExpirationReportJob -ReportUrl $report -Connection $conn | Out-Null }
        }
        return @{ outcome = 'ok'; data = @{ reconciled = $false; submitted = $true } }
    } finally { Close-TenantOpsPnP $conn }
}

function Invoke-TenantOpsVersionReportStatus {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    $info = Get-TenantOpsConnectionInfo -InputObject $InputObject
    $site = Assert-TenantOpsSiteUrl -Url $InputObject['siteUrl'] -AllowedHost $info.host
    $report = Assert-TenantOpsReportUrl -ReportUrl $InputObject['reportUrl'] -AllowedHost $info.host -ReportLocation $InputObject['reportLocation']
    $conn = Connect-TenantOpsPnP -Info $info -Url $site
    try {
        $st = if ($InputObject['libraryId']) { Get-PnPLibraryFileVersionExpirationReportJobStatus -Identity (Assert-TenantOpsGuid -Value $InputObject['libraryId'] -Name 'library_id') -ReportUrl $report -Connection $conn } else { Get-PnPSiteFileVersionExpirationReportJobStatus -ReportUrl $report -Connection $conn }
        return @{ outcome = 'ok'; data = @{ status = (ConvertTo-TenantOpsReportStatus $st) } }
    } finally { Close-TenantOpsPnP $conn }
}

function Measure-TenantOpsVersionReport {
    <#
    .SYNOPSIS
      Streams a version expiration report CSV and estimates impact of a trim policy.
    .DESCRIPTION
      Compact columns (*.Compact) repeat the last non-empty value. Versions in the Preservation Hold
      Library are counted separately and never included in reclaim estimates. Output is an estimate
      from a point-in-time report; the native trim job evaluates data again after submission.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][hashtable]$Policy,
        [DateTime]$Now = [DateTime]::UtcNow,
        [int]$MaxRows = 5000000
    )
    $parser = [Microsoft.VisualBasic.FileIO.TextFieldParser]::new($Path)
    try {
        $parser.TextFieldType = [Microsoft.VisualBasic.FileIO.FieldType]::Delimited
        $parser.SetDelimiters(',')
        $parser.HasFieldsEnclosedInQuotes = $true
        $header = $parser.ReadFields()
        if (-not $header) { throw (New-TenantOpsValidationError 'empty_report') }
        $idx = @{}
        for ($i = 0; $i -lt $header.Length; $i++) { $idx[$header[$i].Trim()] = $i }
        foreach ($required in 'WebId.Compact', 'DocId.Compact', 'MajorVersion', 'FileUrl.Compact', 'Size', 'SnapshotDate') {
            if (-not $idx.ContainsKey($required)) { throw (New-TenantOpsValidationError "report_column_missing:$required") }
        }
        $last = @{}
        $totalVersions = 0L; $totalBytes = 0L; $phlVersions = 0L; $phlBytes = 0L
        $estVersions = 0L; $estBytes = 0L; $expiredVersions = 0L; $expiredBytes = 0L
        $perFile = @{}
        $perLibrary = @{}
        $mode = [string]$Policy['mode']
        $cutoff = if ($mode -eq 'delete_before_days') { $Now.AddDays(-[int]$Policy['days']) } else { $null }
        $rows = 0
        while (-not $parser.EndOfData) {
            $f = $parser.ReadFields()
            $rows++
            if ($rows -gt $MaxRows) { throw (New-TenantOpsValidationError 'report_too_large') }
            $get = {
                param($name)
                if (-not $idx.ContainsKey($name)) { return $null }
                $v = $f[$idx[$name]]
                if ($name.EndsWith('.Compact')) {
                    if ([string]::IsNullOrEmpty($v)) { return $last[$name] }
                    $last[$name] = $v
                }
                return $v
            }
            $fileUrl = & $get 'FileUrl.Compact'
            $key = "$(& $get 'WebId.Compact')|$(& $get 'DocId.Compact')"
            $size = 0L; [void][long]::TryParse((& $get 'Size'), [ref]$size)
            $major = 0; [void][int]::TryParse((& $get 'MajorVersion'), [ref]$major)
            $snap = [DateTime]::MinValue
            $hasSnap = [DateTime]::TryParse((& $get 'SnapshotDate'), [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]'AssumeUniversal,AdjustToUniversal', [ref]$snap)
            $totalVersions++; $totalBytes += $size
            $library = ([string]$fileUrl).Split('/')[0]
            if (-not $perLibrary.ContainsKey($library)) { $perLibrary[$library] = @{ versions = 0L; bytes = 0L; estVersions = 0L; estBytes = 0L } }
            $perLibrary[$library].versions++; $perLibrary[$library].bytes += $size
            if ([string]$fileUrl -match $script:PreservationHoldPattern) { $phlVersions++; $phlBytes += $size; continue }
            $cur = & $get 'CurrentExpirationDate'
            $curDate = [DateTime]::MinValue
            if ($cur -and [DateTime]::TryParse($cur, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]'AssumeUniversal,AdjustToUniversal', [ref]$curDate) -and $curDate -le $Now) { $expiredVersions++; $expiredBytes += $size }
            switch ($mode) {
                'delete_before_days' {
                    if ($hasSnap -and $snap -lt $cutoff) { $estVersions++; $estBytes += $size; $perLibrary[$library].estVersions++; $perLibrary[$library].estBytes += $size }
                }
                'count_limit' {
                    if (-not $perFile.ContainsKey($key)) { $perFile[$key] = [System.Collections.Generic.List[object]]::new() }
                    $perFile[$key].Add(@($major, $size, $library))
                }
                'automatic' {
                    $auto = & $get 'AutomaticPolicyExpirationDate'
                    $autoDate = [DateTime]::MinValue
                    if ($auto -and [DateTime]::TryParse($auto, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]'AssumeUniversal,AdjustToUniversal', [ref]$autoDate) -and $autoDate -le $Now) { $estVersions++; $estBytes += $size; $perLibrary[$library].estVersions++; $perLibrary[$library].estBytes += $size }
                }
            }
        }
        if ($mode -eq 'count_limit') {
            $limit = [int]$Policy['majorVersionLimit']
            foreach ($versions in $perFile.Values) {
                $majors = @($versions | ForEach-Object { $_[0] } | Sort-Object -Unique -Descending)
                if ($majors.Count -le $limit) { continue }
                $keep = [System.Collections.Generic.HashSet[int]]::new([int[]]@($majors | Select-Object -First $limit))
                foreach ($v in $versions) { if (-not $keep.Contains([int]$v[0])) { $estVersions++; $estBytes += $v[1]; $perLibrary[$v[2]].estVersions++; $perLibrary[$v[2]].estBytes += $v[1] } }
            }
        }
        $libs = @($perLibrary.GetEnumerator() | Sort-Object { $_.Value.bytes } -Descending | Select-Object -First 50 | ForEach-Object { @{ library = $_.Key; versions = $_.Value.versions; bytes = $_.Value.bytes; estimatedTrimVersions = $_.Value.estVersions; estimatedTrimBytes = $_.Value.estBytes } })
        return @{
            rows = $rows; totalVersions = $totalVersions; totalBytes = $totalBytes
            preservationHoldVersions = $phlVersions; preservationHoldBytes = $phlBytes
            alreadyExpiredVersions = $expiredVersions; alreadyExpiredBytes = $expiredBytes
            estimatedTrimVersions = $estVersions; estimatedTrimBytes = $estBytes
            policy = $Policy; libraries = $libs; isEstimate = $true
        }
    } finally { $parser.Close() }
}

function Assert-TenantOpsTrimPolicy {
    [CmdletBinding()]
    [OutputType([hashtable])]
    param([AllowNull()][object]$Policy, [DateTime]$Now = [DateTime]::UtcNow)
    if ($Policy -isnot [hashtable]) { throw (New-TenantOpsValidationError 'missing_policy') }
    switch ([string]$Policy['mode']) {
        'automatic' { return @{ mode = 'automatic' } }
        'delete_before_days' {
            $days = Assert-TenantOpsCount -Value $Policy['days'] -Name 'days' -Min 30 -Max 36500
            # Microsoft: manual expiration cannot be under 30 days and always deletes versions before 2023-01-01.
            if ($Now.AddDays(-$days) -lt [DateTime]::new(2023, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)) { throw (New-TenantOpsValidationError 'days_before_2023_not_supported') }
            return @{ mode = 'delete_before_days'; days = $days }
        }
        'count_limit' {
            $major = Assert-TenantOpsCount -Value $Policy['majorVersionLimit'] -Name 'major_version_limit' -Min 1 -Max 50000
            $minor = Assert-TenantOpsCount -Value ($Policy['majorWithMinorVersionsLimit'] ?? 0) -Name 'major_with_minor_limit' -Min 0 -Max 50000
            if ($minor -gt $major) { throw (New-TenantOpsValidationError 'minor_limit_exceeds_major') }
            return @{ mode = 'count_limit'; majorVersionLimit = $major; majorWithMinorVersionsLimit = $minor }
        }
        default { throw (New-TenantOpsValidationError 'invalid_policy_mode') }
    }
}

function Invoke-TenantOpsVersionReportAnalysis {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    $info = Get-TenantOpsConnectionInfo -InputObject $InputObject
    $site = Assert-TenantOpsSiteUrl -Url $InputObject['siteUrl'] -AllowedHost $info.host
    $report = Assert-TenantOpsReportUrl -ReportUrl $InputObject['reportUrl'] -AllowedHost $info.host -ReportLocation $InputObject['reportLocation']
    $policy = Assert-TenantOpsTrimPolicy -Policy $InputObject['policy']
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("tenantops-report-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    $conn = Connect-TenantOpsPnP -Info $info -Url $site
    try {
        $serverRelative = ([Uri]$report).AbsolutePath
        Write-TenantOpsProgress -Stage 'downloading_report'
        Get-PnPFile -Url $serverRelative -Path $tmp -Filename 'report.csv' -AsFile -Force -Connection $conn | Out-Null
        Write-TenantOpsProgress -Stage 'analyzing_report'
        $summary = Measure-TenantOpsVersionReport -Path (Join-Path $tmp 'report.csv') -Policy $policy
        return @{ outcome = 'ok'; data = @{ siteUrl = $site; analysis = $summary; analyzedAt = [DateTime]::UtcNow.ToString('o') } }
    } finally {
        Close-TenantOpsPnP $conn
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# ----------------------------------------------------------------------------------------------
# Mutations (approval-bound; invoked only by the worker after server-side approval checks)
# ----------------------------------------------------------------------------------------------

function Assert-TenantOpsExecutionContext {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    if ($InputObject['execute'] -ne $true) { throw (New-TenantOpsValidationError 'execute_flag_required') }
    $null = Assert-TenantOpsGuid -Value $InputObject['approvalId'] -Name 'approval_id'
    if ([string]$InputObject['previewHash'] -notmatch '^[0-9a-f]{64}$') { throw (New-TenantOpsValidationError 'invalid_preview_hash') }
}

function Get-TenantOpsRecycleItem {
    <# Returns the recycle bin item or $null when it no longer exists (not-found is not an error here). #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][guid]$Id, [Parameter(Mandatory)][AllowNull()]$Connection)
    try {
        return Get-PnPRecycleBinItem -Identity $Id -Connection $Connection
    } catch {
        if ("$($_.Exception.Message)" -match "not found|does not exist|cannot be found") { return $null }
        throw
    }
}

function Invoke-TenantOpsRecycleBinPurge {
    <#
    .SYNOPSIS
      Purges explicit recycle-bin item identities on one site. Never "all", never wildcard.
    .DESCRIPTION
      For each id: re-read the item; skip if gone (reconciled), if its stage differs from the
      preview, or if it originated in the Preservation Hold Library; otherwise clear it and re-read
      to verify. Clear-PnPRecycleBinItem -Identity deletes permanently from either stage (PnP
      documentation). A failed clear is re-read: gone means deleted, present means failed, an
      unreadable state is uncertain. A first-stage item seen in the second stage afterwards is
      reported as such (defensive; not the documented behavior).
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    Assert-TenantOpsExecutionContext -InputObject $InputObject
    $info = Get-TenantOpsConnectionInfo -InputObject $InputObject
    $site = Assert-TenantOpsSiteUrl -Url $InputObject['siteUrl'] -AllowedHost $info.host
    $items = @($InputObject['items'])
    if ($items.Count -lt 1) { throw (New-TenantOpsValidationError 'missing_items') }
    if ($items.Count -gt 500) { throw (New-TenantOpsValidationError 'too_many_items') }
    $validated = foreach ($it in $items) {
        if ($it -isnot [hashtable]) { throw (New-TenantOpsValidationError 'invalid_item') }
        $g = Assert-TenantOpsGuid -Value $it['id'] -Name 'item_id'
        if ($it['stage'] -notin 'first', 'second') { throw (New-TenantOpsValidationError 'invalid_item_stage') }
        @{ id = $g; stage = [string]$it['stage'] }
    }
    $conn = Connect-TenantOpsPnP -Info $info -Url $site
    $results = [System.Collections.Generic.List[hashtable]]::new()
    try {
        foreach ($it in $validated) {
            $r = @{ id = $it['id'].ToString(); expectedStage = $it['stage'] }
            try {
                $current = Get-TenantOpsRecycleItem -Id $it['id'] -Connection $conn
                if ($null -eq $current) { $r.state = 'not_found'; $results.Add($r); continue }
                $stage = if ([string](Get-TenantOpsProp $current 'ItemState') -match 'Second') { 'second' } else { 'first' }
                if ($stage -ne $it['stage']) { $r.state = 'skipped_stage_changed'; $r.actualStage = $stage; $results.Add($r); continue }
                if ([string](Get-TenantOpsProp $current 'DirName') -match $script:PreservationHoldPattern) { $r.state = 'skipped_preservation_hold'; $results.Add($r); continue }
                if ($PSCmdlet.ShouldProcess($it['id'].ToString(), 'Clear recycle bin item')) {
                    try { Clear-PnPRecycleBinItem -Identity $it['id'] -Force -Connection $conn }
                    catch {
                        # The request may have been applied even though it failed: re-read before deciding.
                        $r.error = Get-TenantOpsSafeError -ErrorRecord $_
                        $check = $null
                        try { $check = @{ item = (Get-TenantOpsRecycleItem -Id $it['id'] -Connection $conn) } } catch { $check = $null }
                        $r.state = if ($null -eq $check) { 'uncertain' } elseif ($null -eq $check.item) { 'deleted' } else { 'failed' }
                        $results.Add($r)
                        Write-TenantOpsProgress -Stage 'item' -Data @{ id = $r.id; state = $r.state }
                        continue
                    }
                    $after = Get-TenantOpsRecycleItem -Id $it['id'] -Connection $conn
                    if ($null -eq $after) { $r.state = 'deleted' }
                    elseif ([string](Get-TenantOpsProp $after 'ItemState') -match 'Second') { $r.state = 'moved_to_second_stage' }
                    else { $r.state = 'unverified' }
                } else { $r.state = 'whatif' }
            } catch {
                $err = Get-TenantOpsSafeError -ErrorRecord $_
                $r.state = if ($err.class -eq 'uncertain') { 'uncertain' } else { 'failed' }
                $r.error = $err
            }
            $results.Add($r)
            Write-TenantOpsProgress -Stage 'item' -Data @{ id = $r.id; state = $r.state }
        }
    } finally { Close-TenantOpsPnP $conn }
    $bad = @($results | Where-Object { $_.state -in 'failed', 'uncertain', 'unverified' }).Count
    $outcome = if ($bad -eq 0) { 'ok' } elseif ($bad -lt $results.Count) { 'partial' } elseif (@($results | Where-Object state -eq 'uncertain').Count -gt 0) { 'uncertain' } else { 'remote' }
    return @{ outcome = $outcome; data = @{ siteUrl = $site; items = $results } }
}

function ConvertTo-TenantOpsTrimStatus {
    [CmdletBinding()]
    param([AllowNull()][object]$Status)
    if ($null -eq $Status) { return @{ status = 'none' } }
    $raw = ([string](Get-TenantOpsProp $Status 'Status')).ToLowerInvariant()
    $norm = switch -regex ($raw) {
        '^(completesuccess|completed?|success)$' { 'completed' }
        '^(inprogress|in_progress|notstarted|not_started|queued|pending)$' { 'in_progress' }
        '^(failed|completefailure|error)$' { 'failed' }
        '^(norequestfound|no_request_found|none|)$' { 'none' }
        default { 'unknown' }
    }
    $num = { param($v) $n = 0L; if ([long]::TryParse([string]$v, [ref]$n)) { $n } else { $null } }
    return @{
        status                 = $norm
        rawStatus              = $raw
        workItemId             = [string](Get-TenantOpsProp $Status 'WorkItemId')
        requestTimeUtc         = ConvertTo-TenantOpsUtc (Get-TenantOpsProp $Status 'RequestTimeInUTC')
        lastProcessTimeUtc     = ConvertTo-TenantOpsUtc (Get-TenantOpsProp $Status 'LastProcessTimeInUTC')
        completeTimeUtc        = ConvertTo-TenantOpsUtc (Get-TenantOpsProp $Status 'CompleteTimeInUTC')
        batchDeleteMode        = [string](Get-TenantOpsProp $Status 'BatchDeleteMode')
        filesProcessed         = & $num (Get-TenantOpsProp $Status 'FilesProcessed')
        versionsProcessed      = & $num (Get-TenantOpsProp $Status 'VersionsProcessed')
        versionsDeleted        = & $num (Get-TenantOpsProp $Status 'VersionsDeleted')
        versionsFailed         = & $num (Get-TenantOpsProp $Status 'VersionsFailed')
        storageReleasedInBytes = & $num (Get-TenantOpsProp $Status 'StorageReleasedInBytes')
        hasError               = -not [string]::IsNullOrEmpty([string](Get-TenantOpsProp $Status 'ErrorMessage'))
    }
}

function Get-TenantOpsTrimStatusRaw {
    [CmdletBinding()]
    param([Parameter(Mandatory)][AllowNull()]$Connection, [AllowNull()][object]$LibraryId)
    if ($LibraryId) { return Get-PnPLibraryFileVersionBatchDeleteJobStatus -Identity $LibraryId -Connection $Connection }
    return Get-PnPSiteFileVersionBatchDeleteJobStatus -Connection $Connection
}

function Invoke-TenantOpsVersionTrimSubmit {
    <#
    .SYNOPSIS
      Submits a native version trim job for one explicit site or library. Called at most once per
      approved TenantOps job; later attempts reconcile read-only through the status script.
    .DESCRIPTION
      Every result carries data.phase so the worker can tell a definite pre-submit failure from an
      uncertain remote outcome:
        pre_submit   - validation, connection or the pre-check status read failed; nothing was
                       submitted (outcome is the error class: validation, auth, throttled, remote).
        submit_call  - the submit cmdlet itself failed; Microsoft may or may not have accepted the
                       job (outcome 'uncertain', never a definite failure).
        accepted     - the submit cmdlet returned; a failed follow-up status read does not change
                       that (outcome 'ok', status may be null with statusError).
      An existing job is never adopted. If a job is in progress or the status is not recognized,
      the submission is refused before the submit call (pre_submit validation failure).
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    $phase = 'pre_submit'
    $conn = $null
    try {
        Assert-TenantOpsExecutionContext -InputObject $InputObject
        $info = Get-TenantOpsConnectionInfo -InputObject $InputObject
        $site = Assert-TenantOpsSiteUrl -Url $InputObject['siteUrl'] -AllowedHost $info.host
        $policy = Assert-TenantOpsTrimPolicy -Policy $InputObject['policy']
        $libraryId = $null
        if ($InputObject['libraryId']) { $libraryId = Assert-TenantOpsGuid -Value $InputObject['libraryId'] -Name 'library_id' }
        $after = [DateTime]::MinValue
        if (-not [DateTime]::TryParse([string]$InputObject['submittedAfter'], [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]'AssumeUniversal,AdjustToUniversal', [ref]$after)) { throw (New-TenantOpsValidationError 'invalid_submitted_after') }
        $conn = Connect-TenantOpsPnP -Info $info -Url $site
        $existing = ConvertTo-TenantOpsTrimStatus (Get-TenantOpsTrimStatusRaw -Connection $conn -LibraryId $libraryId)
        # Never adopt an existing job here: correlation is the worker's job, with its own evidence.
        # Submit only when the current status is recognized and not running; an unrecognized
        # status could be a job that is still active.
        if ($existing.status -eq 'in_progress') { throw (New-TenantOpsValidationError 'other_trim_job_in_progress') }
        if ($existing.status -notin 'none', 'completed', 'failed') { throw (New-TenantOpsValidationError 'trim_status_unrecognized') }
        if (-not $PSCmdlet.ShouldProcess($site, "Submit version trim ($($policy.mode))")) {
            return @{ outcome = 'ok'; data = @{ phase = 'pre_submit'; whatIf = $true; submitted = $false } }
        }
        $p = @{ Connection = $conn; Force = $true }
        switch ($policy.mode) {
            'automatic' { $p['Automatic'] = $true }
            'delete_before_days' { $p['DeleteBeforeDays'] = $policy.days }
            'count_limit' { $p['MajorVersionLimit'] = $policy.majorVersionLimit; $p['MajorWithMinorVersionsLimit'] = $policy.majorWithMinorVersionsLimit }
        }
        $phase = 'submit_call'
        $resp = if ($libraryId) { New-PnPLibraryFileVersionBatchDeleteJob -Identity $libraryId @p } else { New-PnPSiteFileVersionBatchDeleteJob @p }
        $phase = 'accepted'
        $workItemId = [string](Get-TenantOpsProp $resp 'WorkItemId')
        $now = $null
        $statusError = $null
        try { $now = ConvertTo-TenantOpsTrimStatus (Get-TenantOpsTrimStatusRaw -Connection $conn -LibraryId $libraryId) }
        catch { $statusError = Get-TenantOpsSafeError -ErrorRecord $_ }
        return @{ outcome = 'ok'; data = @{ phase = 'accepted'; reconciled = $false; submitted = $true; workItemId = $workItemId; status = $now; statusError = $statusError } }
    } catch {
        $safe = Get-TenantOpsSafeError -ErrorRecord $_
        # Once the submit call may have reached Microsoft, the outcome is uncertain, whatever the error.
        if ($phase -ne 'pre_submit') { return @{ outcome = 'uncertain'; data = @{ phase = $phase; error = $safe } } }
        return @{ outcome = $safe.class; data = @{ phase = 'pre_submit'; error = $safe } }
    } finally { if ($null -ne $conn) { Close-TenantOpsPnP $conn } }
}

function Invoke-TenantOpsVersionTrimStatus {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    $info = Get-TenantOpsConnectionInfo -InputObject $InputObject
    $site = Assert-TenantOpsSiteUrl -Url $InputObject['siteUrl'] -AllowedHost $info.host
    $libraryId = if ($InputObject['libraryId']) { Assert-TenantOpsGuid -Value $InputObject['libraryId'] -Name 'library_id' } else { $null }
    $conn = Connect-TenantOpsPnP -Info $info -Url $site
    try {
        return @{ outcome = 'ok'; data = @{ siteUrl = $site; status = (ConvertTo-TenantOpsTrimStatus (Get-TenantOpsTrimStatusRaw -Connection $conn -LibraryId $libraryId)) } }
    } finally { Close-TenantOpsPnP $conn }
}

function Invoke-TenantOpsVersionTrimStop {
    <# Stops further processing. Versions already deleted are not restored. #>
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    Assert-TenantOpsExecutionContext -InputObject $InputObject
    $info = Get-TenantOpsConnectionInfo -InputObject $InputObject
    $site = Assert-TenantOpsSiteUrl -Url $InputObject['siteUrl'] -AllowedHost $info.host
    $libraryId = if ($InputObject['libraryId']) { Assert-TenantOpsGuid -Value $InputObject['libraryId'] -Name 'library_id' } else { $null }
    $conn = Connect-TenantOpsPnP -Info $info -Url $site
    try {
        if ($PSCmdlet.ShouldProcess($site, 'Stop version trim job')) {
            if ($libraryId) { Remove-PnPLibraryFileVersionBatchDeleteJob -Identity $libraryId -Force -Connection $conn | Out-Null } else { Remove-PnPSiteFileVersionBatchDeleteJob -Force -Connection $conn | Out-Null }
        }
        return @{ outcome = 'ok'; data = @{ stopped = $true; status = (ConvertTo-TenantOpsTrimStatus (Get-TenantOpsTrimStatusRaw -Connection $conn -LibraryId $libraryId)) } }
    } finally { Close-TenantOpsPnP $conn }
}

Export-ModuleMember -Function Get-TenantOpsConnectionInfo, Connect-TenantOpsPnP, Get-TenantOpsSiteUrls, Invoke-TenantOps*, Measure-TenantOpsVersionReport, Assert-TenantOpsTrimPolicy, Assert-TenantOpsReportUrl, ConvertTo-TenantOpsTrimStatus, ConvertTo-TenantOpsReportStatus, Assert-TenantOpsExecutionContext
