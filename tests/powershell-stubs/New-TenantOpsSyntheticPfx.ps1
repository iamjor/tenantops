#Requires -Version 7.4
<#
.SYNOPSIS
  Test helper: writes a synthetic self-signed PFX (CN=TenantOps Synthetic Test, RSA 2048) so the
  certificate pre-check in TenantOps.Common.psm1 can run without a real tenant certificate.
.DESCRIPTION
  The key is generated in memory for the test run and is never registered anywhere. With -Expired
  the certificate validity ended yesterday. -Password writes a sibling .pfx.password file, the
  same convention the worker uses. Used by Pester and tests/integration/powershell-contract.test.ts.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Path,
    [string]$Password,
    [switch]$Expired,
    [switch]$NoPrivateKey
)
$ErrorActionPreference = 'Stop'
$rsa = [System.Security.Cryptography.RSA]::Create(2048)
try {
    $req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
        'CN=TenantOps Synthetic Test', $rsa,
        [System.Security.Cryptography.HashAlgorithmName]::SHA256,
        [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $now = [DateTimeOffset]::UtcNow
    $from = if ($Expired) { $now.AddDays(-3) } else { $now.AddMinutes(-5) }
    $to = if ($Expired) { $now.AddDays(-1) } else { $now.AddDays(1) }
    $cert = $req.CreateSelfSigned($from, $to)
    try {
        $bytes = if ($NoPrivateKey) {
            $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)
        } elseif ($Password) {
            $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $Password)
        } else {
            $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx)
        }
        [System.IO.File]::WriteAllBytes($Path, $bytes)
        if ($Password) {
            $pwFile = [regex]::Replace($Path, '\.(pfx|p12)$', '.pfx.password')
            Set-Content -LiteralPath $pwFile -Value $Password -NoNewline
        }
    } finally { $cert.Dispose() }
} finally { $rsa.Dispose() }
