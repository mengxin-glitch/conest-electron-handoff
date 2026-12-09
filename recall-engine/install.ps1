param([switch]$ReinstallDependencies)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$engine = $PSScriptRoot
$manifest = Get-Content -Raw -LiteralPath (Join-Path $engine 'model-manifest.json') | ConvertFrom-Json
$modelDir = Join-Path $engine 'model'
[void](New-Item -ItemType Directory -Force -Path $modelDir)

foreach ($name in @('model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json')) {
    $asset = $manifest.files.$name
    $file = Join-Path $modelDir $name
    if (Test-Path -LiteralPath $file -PathType Leaf) {
        $actual = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
        if ((Get-Item -LiteralPath $file).Length -ne $asset.size -or $actual -ine $asset.sha256) {
            throw "本地 $name 指纹不匹配，请移除该损坏文件后再运行。"
        }
        Write-Output "校验通过，沿用本地 $name"
        continue
    }
    $source = "$($manifest.conversionRepository)/resolve/$($manifest.conversionRevision)/$($asset.sourcePath)"
    $part = "$file.$PID.part"
    try {
        & curl.exe --silent --show-error --fail --location --proto '=https' --proto-redir '=https' `
            --connect-timeout 5 --max-time 40 --retry 0 --max-filesize "$($asset.size)" --output $part $source
        if ($LASTEXITCODE) { throw "下载 $name 失败 (curl $LASTEXITCODE)，本次停止。" }
        $actual = (Get-FileHash -LiteralPath $part -Algorithm SHA256).Hash
        if ((Get-Item -LiteralPath $part).Length -ne $asset.size -or $actual -ine $asset.sha256) {
            throw "下载的 $name 指纹不匹配，本次停止。"
        }
        Move-Item -LiteralPath $part -Destination $file
        Write-Output "已校验 $name"
    } finally {
        if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
    }
}

$pinned = Get-Content -Raw -LiteralPath (Join-Path $engine 'package.json') | ConvertFrom-Json
$installed = $true
foreach ($dep in $pinned.dependencies.PSObject.Properties) {
    $localPackage = Join-Path $engine "node_modules/$($dep.Name)/package.json"
    if (!(Test-Path -LiteralPath $localPackage -PathType Leaf)) { $installed = $false; break }
    $local = Get-Content -Raw -LiteralPath $localPackage | ConvertFrom-Json
    if ($local.version -cne $dep.Value) { $installed = $false; break }
}
if ($installed -and !$ReinstallDependencies) {
    Write-Output '沿用本地固定版本的依赖'
} else {
    $tmp = Join-Path $engine '.tmp'
    $envPrevTemp = $env:TEMP
    $envPrevTmp = $env:TMP
    [void](New-Item -ItemType Directory -Force -Path $tmp)
    Push-Location -LiteralPath $engine
    try {
        $env:TEMP = $tmp
        $env:TMP = $tmp
        $cache = Join-Path $engine '.npm-cache'
        $userConfig = Join-Path $engine '.npmrc-user'
        $globalConfig = Join-Path $engine '.npmrc-global'
        & npm.cmd ci --no-global --ignore-scripts --no-audit --no-fund --no-update-notifier `
            --fetch-retries=0 --fetch-timeout=45000 --registry=https://registry.npmjs.org `
            "--cache=$cache" "--userconfig=$userConfig" "--globalconfig=$globalConfig"
        if ($LASTEXITCODE) { throw "npm ci 失败 (npm $LASTEXITCODE)，本次停止。" }
    } finally {
        Pop-Location
        $env:TEMP = $envPrevTemp
        $env:TMP = $envPrevTmp
    }
}
