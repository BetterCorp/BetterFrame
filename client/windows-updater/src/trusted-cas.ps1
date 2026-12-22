# Embedded in the signed Windows updater service. Input and output paths are data, never executable text.
$ErrorActionPreference = 'Stop'
function Write-AtomicJson($Path, $Value) {
    $temporary = "$Path.$([Guid]::NewGuid().ToString('N')).tmp"
    try {
        [IO.File]::WriteAllText($temporary, (ConvertTo-Json -InputObject $Value -Depth 8 -Compress), [Text.UTF8Encoding]::new($false))
        if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) }
        else { [IO.File]::Move($temporary, $Path) }
    } finally { if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) } }
}
function Hash-Bytes([byte[]] $Bytes) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($hash.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant() }
    finally { $hash.Dispose() }
}
$report = @{ revision = (Hash-Bytes ([byte[]]@())); state = 'error'; message = '' }
$changed = $false
$store = $null
$ownershipLock = $null
try {
    $ownershipLock = [IO.File]::Open((Join-Path $env:BF_CA_STATE 'ownership.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    $cas = @((Get-Content -LiteralPath $env:BF_CA_REQUEST -Raw | ConvertFrom-Json).trusted_cas)
    if ($cas.Count -gt 32) { throw 'At most 32 CA certificates are supported' }
    $report.revision = Hash-Bytes ([Text.Encoding]::UTF8.GetBytes((@($cas | ForEach-Object { $_.fingerprint_sha256 } | Sort-Object -CaseSensitive) -join "`n")))
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BetterFrameCaSignature {
    [DllImport("crypt32.dll", SetLastError=true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool CryptVerifyCertificateSignatureEx(IntPtr provider, uint encoding, uint subjectType,
        IntPtr subject, uint issuerType, IntPtr issuer, uint flags, IntPtr extra);
}
'@
    $desired = @{}
    $seen = @{}
    $validityErrors = @()
    foreach ($ca in $cas) {
        $fp = [string]$ca.fingerprint_sha256
        $pem = [string]$ca.pem
        if ($fp -cnotmatch '^[0-9a-f]{64}$' -or $seen.ContainsKey($fp) -or [Text.Encoding]::UTF8.GetByteCount($pem) -gt 16384 -or
            $pem.Trim() -cnotmatch '^-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----$') { throw 'Invalid CA assignment' }
        $seen[$fp] = $true
        $der = [Convert]::FromBase64String(($pem -replace '-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----|\s', ''))
        $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($der)
        $basic = @($cert.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.19' })
        if ($basic.Count -ne 1 -or -not $basic[0].CertificateAuthority -or $cert.Subject -ne $cert.Issuer -or
            (Hash-Bytes $cert.RawData) -cne $fp -or
            -not [BetterFrameCaSignature]::CryptVerifyCertificateSignatureEx([IntPtr]::Zero, 1, 2, $cert.Handle, 2, $cert.Handle, 1, [IntPtr]::Zero)) { throw 'A valid, self-signed root CA is required' }
        if ($cert.NotBefore.ToUniversalTime() -gt [DateTime]::UtcNow -or $cert.NotAfter.ToUniversalTime() -le [DateTime]::UtcNow) {
            $validityErrors += ($fp + ': CA certificate is expired or not yet valid')
            continue
        }
        $desired[$fp] = $cert
    }
    $journal = Join-Path $env:BF_CA_STATE 'ownership.json'
    $owned = @{}
    $previous = @{}
    $missing = @()
    $withdrawn = @()
    if (Test-Path -LiteralPath $journal) {
        $saved = Get-Content -LiteralPath $journal -Raw | ConvertFrom-Json
        $changed = [bool]$saved.dirty
        foreach ($entry in $saved.owned.PSObject.Properties) { $owned[$entry.Name] = [string]$entry.Value }
        foreach ($entry in $saved.previous.PSObject.Properties) { $previous[$entry.Name] = [string]$entry.Value }
    }
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    $canWrite = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $store = [Security.Cryptography.X509Certificates.X509Store]::new('Root', 'LocalMachine')
    if ($canWrite) { $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite) }
    else { $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly) }
    foreach ($fp in @($owned.Keys)) {
        if ($fp -cnotmatch '^[0-9a-f]{64}$') { throw 'Corrupt CA ownership journal' }
        if ($desired.ContainsKey($fp)) { continue }
        $matching = @($store.Certificates | Where-Object { (Hash-Bytes $_.RawData) -ceq $fp })
        if (-not $canWrite -and $matching.Count) {
            $withdrawn += @($matching | ForEach-Object { $_.Thumbprint })
            continue
        }
        foreach ($cert in $matching) {
            Write-AtomicJson $journal @{ owned = $owned; previous = $previous; dirty = $true }
            $store.Remove($cert); $changed = $true
        }
        $owned.Remove($fp)
        Write-AtomicJson $journal @{ owned = $owned; previous = $previous; dirty = $true }
    }
    foreach ($fp in $desired.Keys) {
        $found = @($store.Certificates | Where-Object { (Hash-Bytes $_.RawData) -ceq $fp }).Count -gt 0
        if ($found) {
            if ($previous.ContainsKey($fp) -and $previous[$fp] -ne 'present') { $changed = $true; $previous[$fp] = 'present' }
            continue # Never claim ownership of a pre-existing root.
        }
        if (-not $canWrite) {
            if ($previous.ContainsKey($fp) -and $previous[$fp] -eq 'present') { $changed = $true }
            $previous[$fp] = 'missing'; $missing += $fp; continue
        }
        $owned[$fp] = $desired[$fp].Thumbprint
        Write-AtomicJson $journal @{ owned = $owned; previous = $previous; dirty = $true }
        $store.Add($desired[$fp]); $changed = $true
        if ($previous.ContainsKey($fp)) { $previous[$fp] = 'present' }
    }
    foreach ($fp in @($previous.Keys)) {
        if ($fp -cnotmatch '^[0-9a-f]{64}$') { throw 'Corrupt manual CA journal' }
        if ($desired.ContainsKey($fp)) { continue }
        $matching = @($store.Certificates | Where-Object { (Hash-Bytes $_.RawData) -ceq $fp })
        if ($matching.Count) {
            if ($previous[$fp] -ne 'present') { $changed = $true }
            $previous[$fp] = 'present'
            $withdrawn += @($matching | ForEach-Object { $_.Thumbprint })
        } else {
            if ($previous[$fp] -ne 'missing') { $changed = $true }
            $previous.Remove($fp)
        }
    }
    Write-AtomicJson $journal @{ owned = $owned; previous = $previous; dirty = $false }
    if ($validityErrors.Count) { $report.state = 'error'; $report.message = ($validityErrors -join '; '); if ($report.message.Length -gt 1024) { $report.message = $report.message.Substring(0, 1024) } }
    elseif ($missing.Count -or $withdrawn.Count) {
        $report.state = 'manual_action'
        $steps = @()
        if ($missing.Count) {
            $hashes = @($missing | Sort-Object -Unique)
            $message = 'Install the CA roots from Trusted CAs in Local Computer > Trusted Root Certification Authorities. Missing SHA-256: ' + (($hashes | Select-Object -First 5) -join ', ')
            if ($hashes.Count -gt 5) { $message += " and $($hashes.Count - 5) more" }
            $steps += $message
        }
        if ($withdrawn.Count) {
            $thumbprints = @($withdrawn | Sort-Object -Unique)
            $message = 'Remove the previously requested roots from certlm.msc. Windows thumbprint: ' + (($thumbprints | Select-Object -First 7) -join ', ')
            if ($thumbprints.Count -gt 7) { $message += " and $($thumbprints.Count - 7) more" }
            $steps += $message
        }
        $report.message = $steps -join '. '
    }
    else { $report.state = 'applied' }
} catch {
    if ($_.Exception -is [UnauthorizedAccessException]) { $report.state = 'manual_action' }
    $report.message = ([string]$_.Exception.Message).Substring(0, [Math]::Min(1024, ([string]$_.Exception.Message).Length))
} finally {
    if ($null -ne $store) { $store.Close() }
    if ($null -ne $ownershipLock) { $ownershipLock.Dispose() }
}
Write-AtomicJson $env:BF_CA_REPORT $report
if ($report.state -eq 'error') { if ($changed) { exit 11 }; exit 1 }
if ($changed) { exit 10 }
exit 0
