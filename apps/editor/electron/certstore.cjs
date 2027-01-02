// Windows certificate store / smart-card signing for the desktop app (#9). The PowerShell script
// is the same as in packages/mcp/src/certstore.ts (test/watch.cjs checks they match).
const { execFile } = require('node:child_process');
const { powershell } = require('./sysexe.cjs');

const CERTSTORE_PS = String.raw`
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

function runPs(env, timeout) {
  return new Promise((resolve, reject) => {
    execFile(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(CERTSTORE_PS, 'utf16le').toString('base64')],
      { env: { ...process.env, ...env }, timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message).split('\n').find((l) => l.trim() && !/^\s*(At line|\+|CategoryInfo|FullyQualifiedErrorId)/.test(l))?.trim() ?? String(err.message);
          reject(new Error(/cancel/i.test(msg) ? 'signing was cancelled (PIN dialog closed)' : msg));
        } else resolve(stdout.trim());
      });
  });
}

function register(ipcMain, ask) {
  if (process.platform !== 'win32') return;
  let listed = []; // what the last listing showed: only these can sign, and the question names them
  ipcMain.handle('ustapdf:certstore-list', async () => {
    const json = await runPs({ USTAPDF_CS_OP: 'list' }, 60000);
    const arr = json ? [].concat(JSON.parse(json)) : [];
    listed = arr.map((c) => ({ id: String(c.id).toUpperCase(), subject: String(c.subject ?? '') }));
    return arr.map((c) => ({ id: c.id, subject: c.subject, issuer: c.issuer, notAfter: c.notAfter, der: c.der }));
  });
  ipcMain.handle('ustapdf:certstore-chain', async (_e, id) => {
    if (!/^[0-9A-F]{40}$/i.test(String(id))) throw new Error('bad certificate id');
    const json = await runPs({ USTAPDF_CS_OP: 'chain', USTAPDF_CS_ID: id }, 60000);
    return (json ? [].concat(JSON.parse(json)) : []).slice(1);
  });
  ipcMain.handle('ustapdf:certstore-sign', async (_e, id, digestB64) => {
    if (!/^[0-9A-F]{40}$/i.test(String(id)) || !/^[A-Za-z0-9+/=]{20,200}$/.test(String(digestB64))) throw new Error('bad signing request');
    // a digest is 32, 48 or 64 bytes (SHA-256/384/512): nothing else is signed
    if (![32, 48, 64].includes(Buffer.from(String(digestB64), 'base64').length)) throw new Error('bad signing request');
    const cert = listed.find((c) => c.id === String(id).toUpperCase());
    if (!cert) throw new Error('choose the certificate in the signing window first');
    // the person, not the page, says yes to each signature: asked by this side, naming the certificate
    if (ask && !(await ask(cert))) throw new Error('signing was cancelled');
    return runPs({ USTAPDF_CS_OP: 'sign', USTAPDF_CS_ID: id, USTAPDF_CS_DIGEST: digestB64 }, 300000);
  });
}

module.exports = { register, CERTSTORE_PS };
