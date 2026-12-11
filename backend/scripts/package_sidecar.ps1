[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('x86_64-pc-windows-msvc', 'x86_64-unknown-linux-gnu')]
    [string]$TargetTriple,

    [string]$OutputDirectory = (Join-Path $PSScriptRoot '../../apps/desktop/src-tauri/binaries')
)

$ErrorActionPreference = 'Stop'
$backend = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$output = [System.IO.Path]::GetFullPath($OutputDirectory, (Get-Location).ProviderPath)
$nativeTarget = if ($IsWindows) { 'x86_64-pc-windows-msvc' } else { 'x86_64-unknown-linux-gnu' }
if ((!$IsWindows -and !$IsLinux) -or $TargetTriple -ne $nativeTarget -or
    [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
    throw "O empacotamento de $TargetTriple requer o sistema e a arquitetura do alvo."
}

$uv = Get-Command uv -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$uv) {
    throw 'Instale o uv para preparar o ambiente de empacotamento.'
}

$temporario = [System.IO.Directory]::CreateTempSubdirectory('marc-sidecar-')
try {
    if ($IsWindows) {
        # Extrai a versão oficial fixada sem executar o instalador do YAZ.
        $seteZip = Join-Path $env:ProgramFiles '7-Zip/7z.exe'
        if (!(Test-Path -LiteralPath $seteZip -PathType Leaf)) {
            throw 'Instale o 7-Zip para extrair o cliente YAZ no Windows.'
        }
        $arquivoYaz = Join-Path $temporario.FullName 'yaz_5.39.0.exe'
        $yaz = Join-Path $temporario.FullName 'yaz'
        Invoke-WebRequest -Uri 'https://download.indexdata.com/pub/yaz/win64/yaz_5.39.0.exe' `
            -OutFile $arquivoYaz -MaximumRetryCount 3 -RetryIntervalSec 2
        $sha256 = '5B2C183C9391C9AD31352FCC571921BC5EB97E7206E0F22A5030D899A2DF5B89'
        if ((Get-FileHash -LiteralPath $arquivoYaz -Algorithm SHA256).Hash -ne $sha256) {
            throw 'O arquivo baixado do YAZ não corresponde ao SHA-256 esperado.'
        }
        & $seteZip x $arquivoYaz "-o$yaz" 'bin\yaz-client.exe' 'bin\*.dll' 'LICENSE.txt' -y | Out-Host
        if ($LASTEXITCODE -ne 0) {
            throw "A extração do cliente YAZ falhou (código $LASTEXITCODE)."
        }
        $cliente = Join-Path $yaz 'bin/yaz-client.exe'
        $licenca = Join-Path $yaz 'LICENSE.txt'
        $nomeExecutavel = "backend-$TargetTriple.exe"
    } else {
        $yaz = Get-Command yaz-client -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if (!$yaz) {
            throw 'Instale o pacote yaz para disponibilizar yaz-client no Linux.'
        }
        $cliente = $yaz.Source
        $licenca = '/usr/share/doc/yaz/copyright'
        $nomeExecutavel = "backend-$TargetTriple"
    }

    $argumentosSpec = @('--target-triple', $TargetTriple, '--yaz-client', $cliente)
    if (Test-Path -LiteralPath $licenca -PathType Leaf) {
        $argumentosSpec += @('--yaz-license', $licenca)
    }
    $saidaBuild = Join-Path $temporario.FullName 'dist'
    $trabalhoBuild = Join-Path $temporario.FullName 'work'

    # Resolve o extra build e as dependências de visão sem reescrever o uv.lock.
    Push-Location -LiteralPath $backend
    try {
        & $uv.Source run --no-project --python 3.12 --with '.[build]' `
            --with 'rapidocr-onnxruntime==1.4.4' --with 'zxing-cpp>=2.2,<3' --with 'keyring>=25,<26' `
            python -m PyInstaller --noconfirm --distpath $saidaBuild --workpath $trabalhoBuild `
            pyinstaller.spec -- @argumentosSpec
        if ($LASTEXITCODE -ne 0) {
            throw "O PyInstaller falhou (código $LASTEXITCODE)."
        }
    } finally {
        Pop-Location
    }

    $null = [System.IO.Directory]::CreateDirectory($output)
    $destino = Join-Path $output $nomeExecutavel
    Move-Item -LiteralPath (Join-Path $saidaBuild $nomeExecutavel) -Destination $destino -Force
    Write-Output $destino
} finally {
    $pasta = Get-Item -LiteralPath $temporario.FullName
    $raizTemporaria = [System.IO.Path]::TrimEndingDirectorySeparator([System.IO.Path]::GetTempPath())
    if ($pasta.Parent.FullName -eq $raizTemporaria -and $pasta.Name.StartsWith('marc-sidecar-')) {
        Remove-Item -LiteralPath $pasta.FullName -Recurse -Force
    }
}
