#Requires -Version 7.4
<#
.SYNOPSIS
  Exchange Online and Purview (Security & Compliance) read operations for TenantOps.
  Tested for import and command availability with ExchangeOnlineManagement 3.9.2 on Linux.
  Only metadata is collected: no message content, no mailbox search.
#>
Set-StrictMode -Version 3.0

function Get-TenantOpsExchangeConnectionInfo {
    [CmdletBinding()]
    [OutputType([hashtable])]
    param([Parameter(Mandatory)][hashtable]$InputObject)
    $c = $InputObject['connection']
    if ($c -isnot [hashtable]) { throw (New-TenantOpsValidationError 'missing_connection') }
    $clientId = Assert-TenantOpsGuid -Value $c['clientId'] -Name 'client_id'
    Assert-TenantOpsValue -Value $c['organization'] -Name 'organization'
    $org = ([string]$c['organization']).ToLowerInvariant()
    if ($org -notmatch '^[a-z0-9][a-z0-9-]{0,62}\.onmicrosoft\.(com|us|de|cn)$') { throw (New-TenantOpsValidationError 'invalid_organization') }
    $cert = Assert-TenantOpsCertificatePath -Path $c['certPath']
    return @{ clientId = $clientId.ToString(); organization = $org; certPath = $cert }
}

function Connect-TenantOpsExchange {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$Info, [switch]$Compliance)
    $p = @{ AppId = $Info.clientId; Organization = $Info.organization; CertificateFilePath = $Info.certPath; ShowBanner = $false; ErrorAction = 'Stop' }
    Set-TenantOpsStage -Stage certificate
    $pw = Get-TenantOpsCertificatePassword -CertificatePath $Info.certPath
    Test-TenantOpsCertificate -CertificatePath $Info.certPath -Password $pw
    if ($pw) { $p['CertificatePassword'] = $pw }
    Set-TenantOpsStage -Stage connect
    if ($Compliance) { Connect-IPPSSession @p | Out-Null } else { Connect-ExchangeOnline @p -SkipLoadingFormatData | Out-Null }
    # Exchange exposes only the cmdlets the assigned roles allow; a missing cmdlet after this point
    # is classified cmdlet_unavailable.
    Set-TenantOpsStage -Stage read
}

function ConvertFrom-TenantOpsByteQuantity {
    <#
    .SYNOPSIS
      Parses Exchange size strings such as "49.5 GB (53,150,220,288 bytes)" or "Unlimited".
      Returns @{ bytes = <long or $null>; unlimited = <bool> }. Missing or unparseable values are $null, not 0.
    #>
    [CmdletBinding()]
    [OutputType([hashtable])]
    param([AllowNull()][object]$Value)
    if ($null -eq $Value) { return @{ bytes = $null; unlimited = $false } }
    $s = [string]$Value
    if ($s -match '^\s*Unlimited\s*$') { return @{ bytes = $null; unlimited = $true } }
    if ($s -match '\(([\d,\.\s]+)\s*bytes\)') { return @{ bytes = [long](($Matches[1]) -replace '[^\d]', ''); unlimited = $false } }
    if ($s -match '^\s*\d+\s*$') { return @{ bytes = [long]$s; unlimited = $false } }
    return @{ bytes = $null; unlimited = $false }
}

function Invoke-TenantOpsSharedMailboxInventory {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][hashtable]$InputObject,
        [switch]$SkipConnect
    )
    $max = Assert-TenantOpsCount -Value ($InputObject['maxMailboxes'] ?? 2000) -Name 'max_mailboxes' -Max 20000
    if (-not $SkipConnect) { Connect-TenantOpsExchange -Info (Get-TenantOpsExchangeConnectionInfo -InputObject $InputObject) }
    try {
        Write-TenantOpsProgress -Stage 'listing_mailboxes'
        $boxes = Get-EXOMailbox -RecipientTypeDetails SharedMailbox -ResultSize $max -Properties ProhibitSendQuota, ProhibitSendReceiveQuota, IssueWarningQuota, ArchiveStatus, ArchiveGuid, UseDatabaseQuotaDefaults, LitigationHoldEnabled, ExchangeGuid
        $out = [System.Collections.Generic.List[hashtable]]::new()
        $failed = 0
        foreach ($b in @($boxes)) {
            # Guard: an empty identity would make Get-EXOMailboxStatistics/-Permission act on every mailbox.
            $guid = [string](Get-TenantOpsProp $b 'ExchangeGuid')
            if ([string]::IsNullOrWhiteSpace($guid) -or $guid -eq [guid]::Empty.ToString()) { $failed++; continue }
            $row = @{
                exchangeGuid       = $guid
                externalObjectId   = [string](Get-TenantOpsProp $b 'ExternalDirectoryObjectId')
                displayName        = [string](Get-TenantOpsProp $b 'DisplayName')
                primarySmtpAddress = [string](Get-TenantOpsProp $b 'PrimarySmtpAddress')
                warningQuota       = ConvertFrom-TenantOpsByteQuantity (Get-TenantOpsProp $b 'IssueWarningQuota')
                sendQuota          = ConvertFrom-TenantOpsByteQuantity (Get-TenantOpsProp $b 'ProhibitSendQuota')
                sendReceiveQuota   = ConvertFrom-TenantOpsByteQuantity (Get-TenantOpsProp $b 'ProhibitSendReceiveQuota')
                usesDatabaseDefaults = [bool](Get-TenantOpsProp $b 'UseDatabaseQuotaDefaults')
                litigationHold     = [bool](Get-TenantOpsProp $b 'LitigationHoldEnabled')
                archiveStatus      = [string](Get-TenantOpsProp $b 'ArchiveStatus')
            }
            try {
                $st = Get-EXOMailboxStatistics -Identity $guid
                $row.totalItemSize = ConvertFrom-TenantOpsByteQuantity (Get-TenantOpsProp $st 'TotalItemSize')
                $row.itemCount = [long]((Get-TenantOpsProp $st 'ItemCount') ?? 0)
                if ($row.archiveStatus -eq 'Active') {
                    $ast = Get-EXOMailboxStatistics -Identity $guid -Archive
                    $row.archiveSize = ConvertFrom-TenantOpsByteQuantity (Get-TenantOpsProp $ast 'TotalItemSize')
                    $row.archiveItemCount = [long]((Get-TenantOpsProp $ast 'ItemCount') ?? 0)
                }
                $perms = Get-EXOMailboxPermission -Identity $guid
                $row.delegates = @($perms | Where-Object { -not (Get-TenantOpsProp $_ 'IsInherited') -and [string](Get-TenantOpsProp $_ 'User') -notmatch '^NT AUTHORITY\\' } | Select-Object -First 50 | ForEach-Object { @{ user = [string](Get-TenantOpsProp $_ 'User'); rights = @((Get-TenantOpsProp $_ 'AccessRights') | ForEach-Object { [string]$_ }) } })
                $row.statsStatus = 'ok'
            } catch {
                $failed++
                $row.statsStatus = 'failed'
                $row.statsError = (Get-TenantOpsSafeError -ErrorRecord $_)
            }
            $out.Add($row)
        }
        $outcome = if ($failed -eq 0) { 'ok' } else { 'partial' }
        return @{ outcome = $outcome; data = @{ mailboxes = $out; truncated = ($out.Count -ge $max); collectedAt = [DateTime]::UtcNow.ToString('o') } }
    } finally {
        if (-not $SkipConnect) { Disconnect-ExchangeOnline -Confirm:$false -ErrorAction SilentlyContinue | Out-Null }
    }
}

function ConvertTo-TenantOpsIdentityToken {
    <#
    .SYNOPSIS
      Canonicalizes one location identifier. Returns @{ type = guid | mail | url | all | other; value }.
      GUIDs are lower-case 8-4-4-4-12; mail is lower-case local@domain with one @ and a dot in the
      domain; URLs are lower-case https without a trailing slash. Anything else is "other" and is
      never used to exclude a site or group from protection.
    #>
    [CmdletBinding()]
    [OutputType([hashtable])]
    param([AllowNull()][object]$Value)
    $s = ([string]$Value).Trim()
    if ($s -eq '') { return @{ type = 'other'; value = '' } }
    if ($s -ieq 'all') { return @{ type = 'all'; value = 'all' } }
    $g = [guid]::Empty
    if ($s -match '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' -and [guid]::TryParse($s, [ref]$g)) { return @{ type = 'guid'; value = $g.ToString() } }
    if ($s -match '^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$') { return @{ type = 'mail'; value = $s.ToLowerInvariant() } }
    $u = $null
    if ([Uri]::TryCreate($s, [UriKind]::Absolute, [ref]$u) -and $u.Scheme -eq 'https') { return @{ type = 'url'; value = ("https://" + $u.Host + $u.AbsolutePath.TrimEnd('/')).ToLowerInvariant() } }
    return @{ type = 'other'; value = $s.ToLowerInvariant() }
}

function Get-TenantOpsLocationEntries {
    <#
    .SYNOPSIS
      Normalizes a policy location list. Each entry keeps its raw identifier strings (provenance)
      and their canonical tokens. Property names read are Name, DisplayName, ImmutableIdentity,
      Identity and PrimarySmtpAddress; which of them Microsoft populates in DistributionDetail
      output is not documented, so no single property is assumed.
    #>
    [CmdletBinding()]
    param([AllowNull()][object]$Locations)
    $out = [System.Collections.Generic.List[object]]::new()
    foreach ($e in @($Locations)) {
        if ($null -eq $e) { continue }
        $raw = [System.Collections.Generic.List[string]]::new()
        $display = $null
        if ($e -is [string]) { $raw.Add($e) }
        else {
            foreach ($n in 'Name', 'ImmutableIdentity', 'Identity', 'PrimarySmtpAddress') {
                $v = Get-TenantOpsProp $e $n
                if ($null -ne $v -and "$v" -ne '') { $raw.Add([string]$v) }
            }
            $dv = Get-TenantOpsProp $e 'DisplayName'
            if ($null -ne $dv -and "$dv" -ne '') { $display = ([string]$dv).Trim().ToLowerInvariant() }
            if ($raw.Count -eq 0 -and -not $display) { $raw.Add([string]$e) }
        }
        $tokens = @($raw | ForEach-Object { ConvertTo-TenantOpsIdentityToken $_ })
        $out.Add(@{ raw = @($raw | Select-Object -First 5); tokens = $tokens; display = $display })
    }
    return , $out.ToArray()
}

function Resolve-TenantOpsGroupEntry {
    <#
    .SYNOPSIS
      Resolves one group location entry to known groups by GUID or mail only.
      Returns @{ match = 'self' | 'other' | 'ambiguous' | 'unresolved'; all = $bool }.
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$Entry, [AllowNull()][hashtable]$Self, [AllowNull()][hashtable]$Directory)
    if (@($Entry.tokens | Where-Object { $_.type -eq 'all' }).Count -gt 0) { return @{ match = 'all' } }
    $hits = [System.Collections.Generic.HashSet[string]]::new()
    foreach ($t in @($Entry.tokens)) {
        if ($t.type -notin 'guid', 'mail') { continue }
        if ($null -ne $Directory -and $Directory.ContainsKey("$($t.type):$($t.value)")) { foreach ($g in @($Directory["$($t.type):$($t.value)"])) { [void]$hits.Add([string]$g) } }
    }
    if ($hits.Count -gt 1) { return @{ match = 'ambiguous' } }
    if ($hits.Count -eq 1) { return @{ match = if ($null -ne $Self -and $hits.Contains([string]$Self.id)) { 'self' } else { 'other' } } }
    return @{ match = 'unresolved' }
}

function Resolve-TenantOpsRetentionForSite {
    <#
    .SYNOPSIS
      Conservative evaluation of retention and hold applicability for one site.
    .DESCRIPTION
      State is 'retention_or_hold_present', 'unknown' or 'none_found'. Rules:
      - SharePointLocation: 'All' or the canonical site URL covers the site; an exception excludes
        it only by exact canonical URL. Unrecognized entries make the result unknown.
      - ModernGroupLocation (group-connected sites): an entry covers the site when it resolves,
        by GUID or mail through the known-group directory, to the site's group, or when its display
        name equals the group's (inclusion only, never exclusion). Exceptions exclude only on a
        unique GUID or mail match to the site's group. Entries that resolve to no known group or to
        several are unknown unless already covering.
      - Adaptive scopes, incomplete distribution, an unknown group connection or identity, and a
        missing hold listing are unknown. Disabled and test-mode policies are treated as applying.
      - Coverage that cannot be proven here is reported and keeps the state unknown: case-hold
        visibility (a successful Get-CaseHoldPolicy can be limited to the cases the caller may see)
        and retention labels already applied to items (label policies do not prove item state).
        Both are 'unverified' unless the caller supplies verified coverage, which the production
        collector never does in this release.
    #>
    [CmdletBinding()]
    [OutputType([hashtable])]
    param(
        [Parameter(Mandatory)][string]$SiteUrl,
        [AllowNull()][hashtable]$Group,
        [object[]]$RetentionPolicies = @(),
        [AllowNull()][object[]]$HoldPolicies = @(),
        [AllowNull()][hashtable]$Directory = @{},
        [ValidateSet('unverified', 'verified')][string]$HoldVisibility = 'unverified',
        [ValidateSet('unverified', 'verified')][string]$ItemLabelCoverage = 'unverified'
    )
    $site = (ConvertTo-TenantOpsIdentityToken $SiteUrl).value
    $g = ConvertTo-TenantOpsSiteGroup $Group
    $self = if ($g.status -eq 'connected' -and $g.id) { @{ id = $g.id; mail = $g.mail; name = $g.name } } else { $null }
    $applies = [System.Collections.Generic.List[string]]::new()
    $unknown = [System.Collections.Generic.List[string]]::new()
    $provenance = [System.Collections.Generic.List[object]]::new()
    $holdsAvailable = $null -ne $HoldPolicies
    $policies = @($RetentionPolicies) + @(if ($holdsAvailable) { $HoldPolicies })
    foreach ($p in $policies) {
        if ($null -eq $p) { continue }
        $name = [string](Get-TenantOpsProp $p 'Name')
        if ($p.PSObject.Properties['AdaptiveScopeLocation'] -and @((Get-TenantOpsProp $p 'AdaptiveScopeLocation') | Where-Object { $_ }).Count -gt 0) {
            $unknown.Add("adaptive_scope:$name"); continue
        }
        $sp = Get-TenantOpsLocationEntries (Get-TenantOpsProp $p 'SharePointLocation')
        $spEx = Get-TenantOpsLocationEntries (Get-TenantOpsProp $p 'SharePointLocationException')
        $mg = Get-TenantOpsLocationEntries (Get-TenantOpsProp $p 'ModernGroupLocation')
        $mgEx = Get-TenantOpsLocationEntries (Get-TenantOpsProp $p 'ModernGroupLocationException')
        $inScope = $false
        $uncertain = $null
        # SharePoint location
        $spAll = $false; $spSite = $false; $spOther = $false
        foreach ($e in $sp) {
            $types = @($e.tokens | ForEach-Object { $_.type })
            if ($types -contains 'all') { $spAll = $true }
            elseif (@($e.tokens | Where-Object { $_.type -eq 'url' -and $_.value -eq $site }).Count) { $spSite = $true }
            elseif ($types -notcontains 'url') { $spOther = $true }
        }
        $spExcepted = @($spEx | Where-Object { @($_.tokens | Where-Object { $_.type -eq 'url' -and $_.value -eq $site }).Count }).Count -gt 0
        if (($spAll -and -not $spExcepted) -or $spSite) { $inScope = $true }
        elseif ($spOther) { $uncertain = "sharepoint_location_unrecognized:$name" }
        # Microsoft 365 Group location
        if (-not $inScope -and $mg.Count -gt 0) {
            if ($g.status -eq 'unknown') { $uncertain = "group_connection_unknown:$name" }
            elseif ($g.status -eq 'connected') {
                if (-not $g.identityComplete) { $uncertain = "group_identity_incomplete:$name" }
                else {
                    $hasAll = $false; $covers = $false; $unres = $false
                    foreach ($e in $mg) {
                        $r = Resolve-TenantOpsGroupEntry -Entry $e -Self $self -Directory $Directory
                        if ($r.match -eq 'all') { $hasAll = $true }
                        elseif ($r.match -eq 'self') { $covers = $true }
                        elseif ($r.match -in 'ambiguous', 'unresolved') {
                            # A display name equal to the group's protects (never excludes).
                            if ($self.name -and $e.display -eq $self.name) { $covers = $true } else { $unres = $true }
                        }
                    }
                    if ($hasAll) {
                        $excepted = $false
                        foreach ($e in $mgEx) { if ((Resolve-TenantOpsGroupEntry -Entry $e -Self $self -Directory $Directory).match -eq 'self') { $excepted = $true } }
                        if (-not $excepted) { $covers = $true }
                    }
                    if ($covers) { $inScope = $true }
                    elseif ($unres) { $uncertain = "group_location_unrecognized:$name" }
                }
            }
        }
        $dist = [string](Get-TenantOpsProp $p 'DistributionStatus')
        if (-not $inScope -and -not $uncertain -and $dist -and $dist -ne 'Success') { $uncertain = "distribution_$($dist.ToLowerInvariant()):$name" }
        if ($inScope) { $applies.Add($name) } elseif ($uncertain) { $unknown.Add($uncertain) }
        if ($provenance.Count -lt 20 -and ($mg.Count -or $mgEx.Count)) {
            $provenance.Add(@{ policy = $name; groupLocations = @($mg | Select-Object -First 5 | ForEach-Object { $_.raw }); groupExceptions = @($mgEx | Select-Object -First 5 | ForEach-Object { $_.raw }) })
        }
    }
    if (-not $holdsAvailable) { $unknown.Add('hold_policies_unavailable') }
    if ($HoldVisibility -ne 'verified') { $unknown.Add('hold_visibility_unverified') }
    if ($ItemLabelCoverage -ne 'verified') { $unknown.Add('item_label_coverage_unverified') }
    $state = if ($applies.Count -gt 0) { 'retention_or_hold_present' } elseif ($unknown.Count -gt 0) { 'unknown' } else { 'none_found' }
    $coverage = @{
        complete           = ($state -eq 'none_found')
        retentionPolicies  = @($RetentionPolicies | Where-Object { $null -ne $_ }).Count
        holdPolicies       = if ($holdsAvailable) { @($HoldPolicies | Where-Object { $null -ne $_ }).Count } else { $null }
        holdVisibility     = $HoldVisibility
        itemLabels         = $ItemLabelCoverage
        groupConnection    = $g.status
        groupIdentity      = if ($g.identityComplete) { 'complete' } else { 'incomplete' }
        locationsEvaluated = @('SharePointLocation', 'SharePointLocationException', 'ModernGroupLocation', 'ModernGroupLocationException', 'AdaptiveScopeLocation', 'DistributionStatus')
    }
    $result = @{ state = $state; policies = @($applies | Select-Object -First 20); unknownReasons = @($unknown | Select-Object -First 20); coverage = $coverage; provenance = @($provenance) }
    if ($state -eq 'unknown') { $result.reason = [string]($unknown[0] -split ':')[0] }
    return $result
}

function ConvertTo-TenantOpsSiteGroup {
    <#
    .SYNOPSIS
      Validates the worker-supplied group connection for one site. The identity is complete only
      with a valid group GUID, a valid mail and the worker's confirmation that the group was found
      in collected groups inventory. Anything malformed is 'unknown'.
    #>
    [CmdletBinding()]
    [OutputType([hashtable])]
    param([AllowNull()][object]$Value)
    $unknown = @{ status = 'unknown'; id = $null; mail = $null; name = $null; identityComplete = $false }
    if ($Value -isnot [hashtable]) { return $unknown }
    $status = [string]$Value['status']
    if ($status -eq 'not_connected') { return @{ status = 'not_connected'; id = $null; mail = $null; name = $null; identityComplete = $false } }
    if ($status -ne 'connected') { return $unknown }
    $id = ConvertTo-TenantOpsIdentityToken $Value['groupId']
    $mail = ConvertTo-TenantOpsIdentityToken $Value['mail']
    $name = if ($Value['name'] -is [string] -and $Value['name'].Length -le 256) { $Value['name'].Trim().ToLowerInvariant() } else { $null }
    $complete = $id.type -eq 'guid' -and $mail.type -eq 'mail' -and $Value['inInventory'] -eq $true
    return @{ status = 'connected'; id = if ($id.type -eq 'guid') { $id.value } else { $null }; mail = if ($mail.type -eq 'mail') { $mail.value } else { $null }; name = $name; identityComplete = $complete }
}

function ConvertTo-TenantOpsGroupDirectory {
    <# Builds the guid:/mail: lookup from worker-supplied known groups. Invalid rows are skipped. #>
    [CmdletBinding()]
    [OutputType([hashtable])]
    param([AllowNull()][object[]]$Groups)
    $dir = @{}
    foreach ($row in @($Groups | Select-Object -First 50000)) {
        if ($row -isnot [hashtable]) { continue }
        $id = ConvertTo-TenantOpsIdentityToken $row['id']
        if ($id.type -ne 'guid') { continue }
        foreach ($t in @($id, (ConvertTo-TenantOpsIdentityToken $row['mail']))) {
            if ($t.type -notin 'guid', 'mail') { continue }
            $k = "$($t.type):$($t.value)"
            if (-not $dir.ContainsKey($k)) { $dir[$k] = [System.Collections.Generic.List[string]]::new() }
            if (-not $dir[$k].Contains($id.value)) { $dir[$k].Add($id.value) }
        }
    }
    return $dir
}

function Invoke-TenantOpsRetentionEvidence {
    <#
    .SYNOPSIS
      Collects retention and hold applicability for explicit sites (read-only).
    .DESCRIPTION
      Hold visibility and applied item-label coverage are always reported 'unverified': a
      successful Get-CaseHoldPolicy does not prove the caller can see every eDiscovery case, and
      no supported read here proves that no item carries an applied retention label. Proving
      either would need separately authorized live-read validation (see
      docs/known-limitations.md); until then every site stays 'unknown' or 'present'.
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$InputObject, [switch]$SkipConnect)
    $hostName = Assert-TenantOpsSharePointHost -HostName $InputObject['sharepointHost']
    $urls = @($InputObject['siteUrls'])
    if ($urls.Count -lt 1 -or $urls.Count -gt 200) { throw (New-TenantOpsValidationError 'invalid_site_urls') }
    $sites = foreach ($u in $urls) { Assert-TenantOpsSiteUrl -Url $u -AllowedHost $hostName }
    $groups = if ($InputObject['siteGroups'] -is [hashtable]) { $InputObject['siteGroups'] } else { @{} }
    $directory = ConvertTo-TenantOpsGroupDirectory @($InputObject['knownGroups'])
    if (-not $SkipConnect) { Connect-TenantOpsExchange -Info (Get-TenantOpsExchangeConnectionInfo -InputObject $InputObject) -Compliance }
    try {
        Write-TenantOpsProgress -Stage 'reading_policies'
        # -DistributionDetail is required for accurate *Location and DistributionStatus values.
        $ret = @(Get-RetentionCompliancePolicy -DistributionDetail)
        $holds = $null
        try { $holds = @(Get-CaseHoldPolicy -DistributionDetail) } catch { $holds = $null }
        $results = foreach ($s in $sites) {
            @{ siteUrl = $s; evaluation = (Resolve-TenantOpsRetentionForSite -SiteUrl $s -Group $groups[$s] -RetentionPolicies $ret -HoldPolicies $holds -Directory $directory) }
        }
        return @{ outcome = 'ok'; data = @{ sites = @($results); policyCount = $ret.Count; holdPolicyCount = if ($null -eq $holds) { $null } else { $holds.Count }; collectedAt = [DateTime]::UtcNow.ToString('o') } }
    } finally {
        if (-not $SkipConnect) { Disconnect-ExchangeOnline -Confirm:$false -ErrorAction SilentlyContinue | Out-Null }
    }
}

function Invoke-TenantOpsExchangeTest {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$InputObject, [switch]$Compliance)
    Connect-TenantOpsExchange -Info (Get-TenantOpsExchangeConnectionInfo -InputObject $InputObject) -Compliance:$Compliance
    try {
        if ($Compliance) { $null = Get-RetentionCompliancePolicy | Select-Object -First 1 } else { $null = Get-EXOMailbox -ResultSize 1 }
        return @{ outcome = 'ok'; data = @{ service = if ($Compliance) { 'ipps' } else { 'exchange' }; reachable = $true } }
    } finally { Disconnect-ExchangeOnline -Confirm:$false -ErrorAction SilentlyContinue | Out-Null }
}

Export-ModuleMember -Function Get-TenantOpsExchangeConnectionInfo, ConvertFrom-TenantOpsByteQuantity, Invoke-TenantOpsSharedMailboxInventory, ConvertTo-TenantOpsIdentityToken, Get-TenantOpsLocationEntries, Resolve-TenantOpsGroupEntry, Resolve-TenantOpsRetentionForSite, ConvertTo-TenantOpsSiteGroup, ConvertTo-TenantOpsGroupDirectory, Invoke-TenantOpsRetentionEvidence, Invoke-TenantOpsExchangeTest
