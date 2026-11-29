#Requires -Version 7.4
<#
.SYNOPSIS
  Shared contract for TenantOps worker scripts.

.DESCRIPTION
  Input:  one JSON document on stdin, { schemaVersion: 1, correlationId, connection: {...}, ... }.
  Output: one JSON object per stdout line. {"type":"progress",...} while running and exactly one
          {"type":"result",...} at the end.
  Exit codes (mirrored in src/server/powershell/runner.ts):
    0 ok, 10 partial, 20 validation, 30 auth, 40 throttled, 50 remote, 60 uncertain, 1 unexpected.

  Scripts never prompt, never use Invoke-Expression, never accept script paths or free-text commands,
  and never write secrets to output.
#>
Set-StrictMode -Version 3.0

$script:ExitCodes = @{ ok = 0; partial = 10; validation = 20; auth = 30; throttled = 40; remote = 50; uncertain = 60; unexpected = 1 }
$script:SchemaVersion = 1
$script:MaxInputBytes = 1MB

class TenantOpsValidationException : System.Exception {
    TenantOpsValidationException([string]$message) : base($message) {}
}

# Raised by Test-TenantOpsCertificate with a fixed reason; never carries certificate data.
class TenantOpsCertificateException : System.Exception {
    TenantOpsCertificateException([string]$message) : base($message) {}
}

# Stage of the current operation (input, certificate, connect, read). Used only to classify errors.
$script:Stage = 'input'

function Set-TenantOpsStage {
    [CmdletBinding()]
    param([Parameter(Mandatory)][ValidateSet('input', 'certificate', 'connect', 'read')][string]$Stage)
    $script:Stage = $Stage
}

function Get-TenantOpsStage {
    [CmdletBinding()]
    [OutputType([string])]
    param()
    return $script:Stage
}

function New-TenantOpsValidationError {
    [CmdletBinding()]
    param([Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$Reason)
    return [TenantOpsValidationException]::new($Reason)
}

function Get-TenantOpsExitCode {
    [CmdletBinding()]
    [OutputType([int])]
    param([Parameter(Mandatory)][ValidateSet('ok', 'partial', 'validation', 'auth', 'throttled', 'remote', 'uncertain', 'unexpected')][string]$Outcome)
    return $script:ExitCodes[$Outcome]
}

function ConvertFrom-TenantOpsInput {
    <# Parses and validates the stdin JSON document. Rejects oversized or malformed input. #>
    [CmdletBinding()]
    [OutputType([hashtable])]
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Json)
    if ([string]::IsNullOrWhiteSpace($Json)) { throw (New-TenantOpsValidationError 'empty_input') }
    if ([System.Text.Encoding]::UTF8.GetByteCount($Json) -gt $script:MaxInputBytes) { throw (New-TenantOpsValidationError 'input_too_large') }
    try {
        $data = $Json | ConvertFrom-Json -AsHashtable -Depth 12 -ErrorAction Stop
    } catch {
        throw (New-TenantOpsValidationError 'invalid_json')
    }
    if ($data -isnot [hashtable]) { throw (New-TenantOpsValidationError 'input_not_object') }
    if (-not $data.ContainsKey('schemaVersion') -or $data.schemaVersion -ne $script:SchemaVersion) { throw (New-TenantOpsValidationError 'unsupported_schema_version') }
    return $data
}

function Write-TenantOpsProgress {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$Stage,
        [hashtable]$Data = @{}
    )
    $obj = [ordered]@{ type = 'progress'; stage = $Stage; at = [DateTime]::UtcNow.ToString('o') }
    foreach ($k in $Data.Keys) { $obj[$k] = $Data[$k] }
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Depth 8 -Compress))
}

function Write-TenantOpsResult {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][ValidateSet('ok', 'partial', 'validation', 'auth', 'throttled', 'remote', 'uncertain', 'unexpected')][string]$Outcome,
        [hashtable]$Data = @{},
        [string]$CorrelationId
    )
    $obj = [ordered]@{ type = 'result'; schemaVersion = $script:SchemaVersion; outcome = $Outcome; correlationId = $CorrelationId; data = $Data }
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Depth 10 -Compress))
}

function Get-TenantOpsErrorText {
    <# Exception messages and type names along the inner-exception chain, for local matching only. #>
    [CmdletBinding()]
    [OutputType([string])]
    param([Parameter(Mandatory)][System.Management.Automation.ErrorRecord]$ErrorRecord)
    $parts = [System.Collections.Generic.List[string]]::new()
    $e = $ErrorRecord.Exception
    $depth = 0
    while ($null -ne $e -and $depth -lt 6) {
        $parts.Add("$($e.GetType().FullName): $($e.Message)")
        $e = $e.InnerException
        $depth++
    }
    return ($parts -join ' | ')
}

function Get-TenantOpsErrorCategory {
    <#
    .SYNOPSIS
      Maps an error to a controlled category using the exception type, the operation stage and
      well-known markers. Returns 'unknown' when the evidence does not support a category.
    .DESCRIPTION
      Categories: configuration, certificate, token_acquisition, service_authorization,
      cmdlet_unavailable, module_unavailable, platform_unsupported, throttled, timeout, unknown.
      A 401/403 is service_authorization (the service refused an authenticated call); it does not
      say which permission or role is missing. AADSTS codes come from the Entra token endpoint.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param([Parameter(Mandatory)][System.Management.Automation.ErrorRecord]$ErrorRecord, [string]$Stage = $script:Stage)
    $ex = $ErrorRecord.Exception
    if ($ex -is [TenantOpsCertificateException]) { return 'certificate' }
    if ($ex -is [TenantOpsValidationException]) {
        if ($ex.Message -like 'certificate_*') { return 'certificate' }
        return 'configuration'
    }
    $text = Get-TenantOpsErrorText -ErrorRecord $ErrorRecord
    if ($text -match 'PlatformNotSupportedException') { return 'platform_unsupported' }
    if ($ex -is [System.Management.Automation.CommandNotFoundException] -or $text -match 'CommandNotFoundException') {
        # After connecting, a missing cmdlet means the session did not expose it (Exchange exposes only
        # the cmdlets the assigned roles allow). Before that, the module itself is missing.
        if ($Stage -eq 'read') { return 'cmdlet_unavailable' }
        return 'module_unavailable'
    }
    if ($text -match 'AADSTS\d{5,7}') { return 'token_acquisition' }
    if ($text -match '\(429\)|throttl|TooManyRequests|\(503\)|ServerBusy') { return 'throttled' }
    if ($text -match 'CryptographicException' -and $Stage -in @('certificate', 'connect')) { return 'certificate' }
    if ($text -match '\(401\)|\(403\)|Unauthorized|Access denied|AccessDenied|Forbidden|insufficient privileges') { return 'service_authorization' }
    if ($text -match 'timed out|timeout|TaskCanceledException') { return 'timeout' }
    return 'unknown'
}

function Get-TenantOpsErrorClass {
    <# Maps an exception to an outcome (exit code family) without exposing raw service messages. #>
    [CmdletBinding()]
    [OutputType([string])]
    param([Parameter(Mandatory)][System.Management.Automation.ErrorRecord]$ErrorRecord)
    switch (Get-TenantOpsErrorCategory -ErrorRecord $ErrorRecord) {
        'configuration' { return 'validation' }
        'certificate' { return 'validation' }
        'token_acquisition' { return 'auth' }
        'service_authorization' { return 'auth' }
        'cmdlet_unavailable' { return 'auth' }
        'throttled' { return 'throttled' }
        'timeout' { return 'uncertain' }
        'module_unavailable' { return 'unexpected' }
        'platform_unsupported' { return 'unexpected' }
        default { return 'remote' }
    }
}

function Get-TenantOpsSafeError {
    <#
    .SYNOPSIS
      Bounded error description: outcome class, category, stage, a fixed reason, the HTTP status and
      AADSTS code digits when present, and the exception type name. Never the raw message, which can
      contain identifiers, URLs, claims or paths.
    #>
    [CmdletBinding()]
    [OutputType([hashtable])]
    param([Parameter(Mandatory)][System.Management.Automation.ErrorRecord]$ErrorRecord)
    $category = Get-TenantOpsErrorCategory -ErrorRecord $ErrorRecord
    $class = Get-TenantOpsErrorClass -ErrorRecord $ErrorRecord
    $ex = $ErrorRecord.Exception
    $reason = if ($ex -is [TenantOpsValidationException] -or $ex -is [TenantOpsCertificateException]) { $ex.Message } else { $category }
    $text = Get-TenantOpsErrorText -ErrorRecord $ErrorRecord
    $status = $null
    if ($text -match '\((\d{3})\)') { $status = [int]$Matches[1] }
    $aadsts = $null
    if ($text -match 'AADSTS(\d{5,7})') { $aadsts = $Matches[1] }
    $type = $ex.GetType().Name
    if ($type -notmatch '^[A-Za-z][A-Za-z0-9_]{0,79}$') { $type = 'Exception' }
    return @{ class = $class; category = $category; stage = $script:Stage; reason = $reason; httpStatus = $status; aadsts = $aadsts; errorType = $type }
}

function Invoke-TenantOpsScript {
    <#
    .SYNOPSIS
      Standard entry point: reads stdin, runs the operation, writes one result, exits with the contract code.
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][scriptblock]$Operation, [string]$InputJson)
    $correlationId = $null
    $script:Stage = 'input'
    try {
        $raw = if ($PSBoundParameters.ContainsKey('InputJson')) { $InputJson } else { [Console]::In.ReadToEnd() }
        $in = ConvertFrom-TenantOpsInput -Json $raw
        if ($in.ContainsKey('correlationId') -and $in.correlationId -is [string] -and $in.correlationId -match '^[0-9a-fA-F-]{36}$') { $correlationId = $in.correlationId }
        $out = & $Operation $in
        $outcome = if ($out -is [hashtable] -and $out.ContainsKey('outcome')) { $out.outcome } else { 'ok' }
        $data = if ($out -is [hashtable] -and $out.ContainsKey('data')) { $out.data } else { @{} }
        Write-TenantOpsResult -Outcome $outcome -Data $data -CorrelationId $correlationId
        return (Get-TenantOpsExitCode -Outcome $outcome)
    } catch {
        $safe = Get-TenantOpsSafeError -ErrorRecord $_
        Write-TenantOpsResult -Outcome $safe.class -Data @{ error = $safe } -CorrelationId $correlationId
        return (Get-TenantOpsExitCode -Outcome $safe.class)
    }
}

# ----------------------------------------------------------------------------------------------
# Validation helpers
# ----------------------------------------------------------------------------------------------

function Assert-TenantOpsValue {
    [CmdletBinding()]
    param([AllowNull()][object]$Value, [Parameter(Mandatory)][string]$Name)
    if ($null -eq $Value -or ($Value -is [string] -and [string]::IsNullOrWhiteSpace($Value))) { throw (New-TenantOpsValidationError "missing_$Name") }
}

function Assert-TenantOpsGuid {
    [CmdletBinding()]
    [OutputType([guid])]
    param([AllowNull()][object]$Value, [Parameter(Mandatory)][string]$Name)
    Assert-TenantOpsValue -Value $Value -Name $Name
    $g = [guid]::Empty
    if (-not [guid]::TryParse([string]$Value, [ref]$g) -or $g -eq [guid]::Empty) { throw (New-TenantOpsValidationError "invalid_$Name") }
    return $g
}

function Assert-TenantOpsSharePointHost {
    [CmdletBinding()]
    [OutputType([string])]
    param([AllowNull()][object]$HostName)
    Assert-TenantOpsValue -Value $HostName -Name 'sharepoint_host'
    $h = ([string]$HostName).ToLowerInvariant()
    if ($h -notmatch '^[a-z0-9][a-z0-9-]{0,62}\.sharepoint\.(com|us|de|cn)$') { throw (New-TenantOpsValidationError 'invalid_sharepoint_host') }
    return $h
}

function Assert-TenantOpsSiteUrl {
    <#
    .SYNOPSIS
      Validates an explicit site URL against the connection's SharePoint host.
      Rejects wildcards, other hosts (cross-tenant), traversal, queries, admin and OneDrive hosts.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param([AllowNull()][object]$Url, [Parameter(Mandatory)][string]$AllowedHost)
    Assert-TenantOpsValue -Value $Url -Name 'site_url'
    $s = [string]$Url
    if ($s.Length -gt 400 -or $s -match '[\*\?%<>"\s\\]' -or $s.Contains('..')) { throw (New-TenantOpsValidationError 'invalid_site_url') }
    $uri = $null
    if (-not [Uri]::TryCreate($s, [UriKind]::Absolute, [ref]$uri)) { throw (New-TenantOpsValidationError 'invalid_site_url') }
    if ($uri.Scheme -ne 'https' -or $uri.Query -or $uri.Fragment -or $uri.UserInfo -or -not $uri.IsDefaultPort) { throw (New-TenantOpsValidationError 'invalid_site_url') }
    if ($uri.Host.ToLowerInvariant() -ne $AllowedHost) { throw (New-TenantOpsValidationError 'site_url_host_mismatch') }
    $path = $uri.AbsolutePath.TrimEnd('/')
    if ($path -ne '' -and $path -notmatch '^/(sites|teams)/[A-Za-z0-9_.\-]{1,120}$') { throw (New-TenantOpsValidationError 'invalid_site_path') }
    return "https://$AllowedHost$path"
}

function Get-TenantOpsAdminUrl {
    [CmdletBinding()]
    [OutputType([string])]
    param([Parameter(Mandatory)][string]$SharePointHost)
    $tenant = $SharePointHost.Split('.')[0]
    $suffix = $SharePointHost.Substring($tenant.Length)
    return "https://$tenant-admin$suffix"
}

function Assert-TenantOpsCertificatePath {
    <# Certificate files must exist inside the mounted secret directory. #>
    [CmdletBinding()]
    [OutputType([string])]
    param([AllowNull()][object]$Path, [string]$SecretRoot = $env:TENANTOPS_SECRET_DIR)
    Assert-TenantOpsValue -Value $Path -Name 'certificate_path'
    $full = [System.IO.Path]::GetFullPath([string]$Path)
    if ($SecretRoot) {
        $root = [System.IO.Path]::GetFullPath($SecretRoot).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
        if (-not $full.StartsWith($root, [StringComparison]::Ordinal)) { throw (New-TenantOpsValidationError 'certificate_outside_secret_dir') }
    }
    if ($full -notmatch '\.(pfx|p12)$') { throw (New-TenantOpsValidationError 'certificate_type') }
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw (New-TenantOpsValidationError 'certificate_missing') }
    return $full
}

function Test-TenantOpsCertificate {
    <#
    .SYNOPSIS
      Loads the PFX once to check it locally before any connection: readable with the configured
      password, has a private key and is inside its validity period. Throws a
      TenantOpsCertificateException with a fixed reason. No certificate data is returned or written.
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$CertificatePath, [AllowNull()][securestring]$Password)
    $cert = $null
    try {
        try {
            $flags = [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
            $cert = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($CertificatePath, $Password, $flags)
        } catch {
            throw [TenantOpsCertificateException]::new('certificate_unreadable')
        }
        if (-not $cert.HasPrivateKey) { throw [TenantOpsCertificateException]::new('certificate_no_private_key') }
        $now = [DateTime]::UtcNow
        if ($cert.NotAfter.ToUniversalTime() -lt $now) { throw [TenantOpsCertificateException]::new('certificate_expired') }
        if ($cert.NotBefore.ToUniversalTime() -gt $now) { throw [TenantOpsCertificateException]::new('certificate_not_yet_valid') }
    } finally {
        if ($null -ne $cert) { $cert.Dispose() }
    }
}

function Get-TenantOpsCertificatePassword {
    [CmdletBinding()]
    [OutputType([securestring])]
    param([Parameter(Mandatory)][string]$CertificatePath)
    $pwFile = [regex]::Replace($CertificatePath, '\.(pfx|p12)$', '.pfx.password')
    if (Test-Path -LiteralPath $pwFile -PathType Leaf) {
        return (ConvertTo-SecureString -String ((Get-Content -LiteralPath $pwFile -Raw).Trim()) -AsPlainText -Force)
    }
    return $null
}

function Assert-TenantOpsCount {
    [CmdletBinding()]
    param([AllowNull()][object]$Value, [Parameter(Mandatory)][string]$Name, [int]$Min = 1, [int]$Max = 5000)
    Assert-TenantOpsValue -Value $Value -Name $Name
    $n = 0
    if (-not [int]::TryParse([string]$Value, [ref]$n) -or $n -lt $Min -or $n -gt $Max) { throw (New-TenantOpsValidationError "invalid_$Name") }
    return $n
}

function Get-TenantOpsProp {
    <# Strict-mode safe property read for objects returned by Microsoft modules (absent property => $null). #>
    [CmdletBinding()]
    param([AllowNull()][object]$Object, [Parameter(Mandatory)][string]$Name)
    if ($null -eq $Object) { return $null }
    if ($Object -is [System.Collections.IDictionary]) { return $Object[$Name] }
    $p = $Object.PSObject.Properties[$Name]
    if ($p) { return $p.Value }
    return $null
}

function ConvertTo-TenantOpsUtc {
    [CmdletBinding()]
    param([AllowNull()][object]$Value)
    if ($null -eq $Value -or "$Value" -eq '') { return $null }
    if ($Value -is [DateTime]) { return $Value.ToUniversalTime().ToString('o') }
    $d = [DateTime]::MinValue
    if ([DateTime]::TryParse([string]$Value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]'AssumeUniversal,AdjustToUniversal', [ref]$d)) {
        if ($d.Year -lt 2000) { return $null }
        return $d.ToString('o')
    }
    return $null
}

Export-ModuleMember -Function *-TenantOps*
