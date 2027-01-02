import path from 'node:path';
/*
 * Windows certificate store signing (#9): smart cards and USB tokens (e-imza, e.g. AKİS) whose
 * minidriver puts their certificates in the user's store. The private key never leaves the card:
 * UstaPDF hands Windows a SHA-256 digest and gets the signature back; Windows / the card driver
 * shows the PIN dialog. Runs through Windows PowerShell (.NET), so no native module is needed.
 * The same script is used by the desktop app (apps/editor/electron/certstore.cjs).
 */
import { execFile } from 'node:child_process';
import type { CertStore, StoreCertificate } from '@ustapdf/core';

export const CERTSTORE_PS = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Security
$X = 'System.Security.Cryptography.X509Certificates'
function Open-My { $s = New-Object "$X.X509Store" ('My', 'CurrentUser'); $s.Open('ReadOnly'); return $s }
function Get-Cert {
  if ($env:USTAPDF_CS_PFX) { return New-Object "$X.X509Certificate2" ($env:USTAPDF_CS_PFX, $env:USTAPDF_CS_PFXPW) }
  $c = (Open-My).Certificates | Where-Object { $_.Thumbprint -eq $env:USTAPDF_CS_ID } | Select-Object -First 1
  if (-not $c) { throw 'certificate not found in the store' }
  return $c
}
switch ($env:USTAPDF_CS_OP) {
  'list' {
    $certs = if ($env:USTAPDF_CS_PFX) { @(Get-Cert) } else { @((Open-My).Certificates) }
    $out = @(foreach ($c in $certs) {
      if (-not $c.HasPrivateKey) { continue }
      [pscustomobject]@{ id = $c.Thumbprint; subject = $c.GetNameInfo('SimpleName', $false); issuer = $c.GetNameInfo('SimpleName', $true); notAfter = $c.NotAfter.ToUniversalTime().ToString('o'); der = [Convert]::ToBase64String($c.RawData) }
    })
    ConvertTo-Json -InputObject $out -Compress -Depth 3
  }
  'chain' {
    $c = Get-Cert
    $ch = New-Object "$X.X509Chain"
    $ch.ChainPolicy.RevocationMode = 'NoCheck'
    $ch.ChainPolicy.VerificationFlags = 'AllFlags'
    [void]$ch.Build($c)
    $list = @($ch.ChainElements | ForEach-Object { [Convert]::ToBase64String($_.Certificate.RawData) })
    ConvertTo-Json -InputObject $list -Compress
  }
  'sign' {
    $c = Get-Cert
    $k = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($c)
    $d = [Convert]::FromBase64String($env:USTAPDF_CS_DIGEST)
    if ($k) {
      if ($d.Length -ne 32) { throw 'an RSA key signs a SHA-256 digest here' }
      $sig = $k.SignHash($d, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
    } else {
      $e = [System.Security.Cryptography.X509Certificates.ECDsaCertificateExtensions]::GetECDsaPrivateKey($c)
      if (-not $e) { throw 'the certificate has no RSA or ECDSA private key' }
      $sig = $e.SignHash($d)
    }
    [Convert]::ToBase64String($sig)
  }
}
`;

function runPs(env: Record<string, string>, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // -EncodedCommand: the whole script at once (stdin would be read line by line)
    execFile(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(CERTSTORE_PS, 'utf16le').toString('base64')],
      { env: { ...process.env, ...env }, timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message).split('\n').find((l) => l.trim() && !/^\s*(At line|\+|CategoryInfo|FullyQualifiedErrorId)/.test(l))?.trim() ?? String(err.message);
          reject(new Error(/cancel/i.test(msg) ? 'signing was cancelled (PIN dialog closed)' : msg));
        } else resolve(stdout.trim());
      });
  });
}

/** `pfx` reads one .pfx file through the same .NET path instead of the store (tests). */
export function windowsCertStore(o: { pfx?: { path: string; password: string } } = {}): CertStore {
  const base: Record<string, string> = o.pfx ? { USTAPDF_CS_PFX: o.pfx.path, USTAPDF_CS_PFXPW: o.pfx.password } : {};
  return {
    name: o.pfx ? 'Certificate file' : 'Windows certificate store',
    async list(): Promise<StoreCertificate[]> {
      const json = await runPs({ ...base, USTAPDF_CS_OP: 'list' }, 60_000);
      const arr: any[] = json ? JSON.parse(json) : [];
      return (Array.isArray(arr) ? arr : [arr]).map((c) => ({ id: c.id, subject: c.subject, issuer: c.issuer, notAfter: c.notAfter, smartCard: false, certificate: new Uint8Array(Buffer.from(c.der, 'base64')) }));
    },
    async chain(id) {
      const json = await runPs({ ...base, USTAPDF_CS_OP: 'chain', USTAPDF_CS_ID: id }, 60_000);
      const arr: string[] = json ? [].concat(JSON.parse(json)) : [];
      return arr.slice(1).map((b) => new Uint8Array(Buffer.from(b, 'base64')));
    },
    async signHash(id, digest) {
      // generous timeout: the user types the PIN
      const b64 = await runPs({ ...base, USTAPDF_CS_OP: 'sign', USTAPDF_CS_ID: id, USTAPDF_CS_DIGEST: Buffer.from(digest).toString('base64') }, 300_000);
      return new Uint8Array(Buffer.from(b64, 'base64'));
    },
  };
}
