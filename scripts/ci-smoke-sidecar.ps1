param(
    [Parameter(Mandatory = $true)]
    [string]$SidecarPath
)

$ErrorActionPreference = 'Stop'
$sidecar = (Resolve-Path -LiteralPath $SidecarPath).Path
$repoRoot = Split-Path -Parent $PSScriptRoot
$stepFixture = Join-Path $repoRoot 'scripts\fixtures\smoke-cuboid.step'
if (-not (Test-Path -LiteralPath $stepFixture -PathType Leaf)) {
    throw "Missing STEP smoke fixture: $stepFixture"
}

function Write-SyntheticCubeStl {
    param([Parameter(Mandatory = $true)][string]$Path)

    $vertices = @(
        [double[]]@(0, 0, 0),
        [double[]]@(20, 0, 0),
        [double[]]@(20, 15, 0),
        [double[]]@(0, 15, 0),
        [double[]]@(0, 0, 10),
        [double[]]@(20, 0, 10),
        [double[]]@(20, 15, 10),
        [double[]]@(0, 15, 10)
    )
    # Outward-facing triangles of a 20 x 15 x 10 mm cube.
    $faces = @(
        @(0, 2, 1), @(0, 3, 2),
        @(4, 5, 6), @(4, 6, 7),
        @(0, 1, 5), @(0, 5, 4),
        @(1, 2, 6), @(1, 6, 5),
        @(2, 3, 7), @(2, 7, 6),
        @(3, 0, 4), @(3, 4, 7)
    )

    $stream = [System.IO.File]::Create($Path)
    $writer = [System.IO.BinaryWriter]::new($stream)
    try {
        $header = [System.Text.Encoding]::ASCII.GetBytes('BJAM synthetic cube')
        $writer.Write($header)
        $writer.Write([byte[]]::new(80 - $header.Length))
        $writer.Write([uint32]$faces.Count)

        foreach ($face in $faces) {
            $a = $vertices[$face[0]]
            $b = $vertices[$face[1]]
            $c = $vertices[$face[2]]
            $ux = $b[0] - $a[0]; $uy = $b[1] - $a[1]; $uz = $b[2] - $a[2]
            $vx = $c[0] - $a[0]; $vy = $c[1] - $a[1]; $vz = $c[2] - $a[2]
            $nx = $uy * $vz - $uz * $vy
            $ny = $uz * $vx - $ux * $vz
            $nz = $ux * $vy - $uy * $vx
            $length = [Math]::Sqrt($nx * $nx + $ny * $ny + $nz * $nz)
            if ($length -le 0) { throw 'Degenerate synthetic STL triangle' }

            $writer.Write([single]($nx / $length))
            $writer.Write([single]($ny / $length))
            $writer.Write([single]($nz / $length))
            foreach ($vertex in @($a, $b, $c)) {
                $writer.Write([single]$vertex[0])
                $writer.Write([single]$vertex[1])
                $writer.Write([single]$vertex[2])
            }
            $writer.Write([uint16]0)
        }
    }
    finally {
        $writer.Dispose()
        $stream.Dispose()
    }
}

$workDir = Join-Path ([System.IO.Path]::GetTempPath()) ('bjam-sidecar-smoke-' + [guid]::NewGuid().ToString('N'))
$process = $null
$stderrTask = $null
try {
    New-Item -ItemType Directory -Path $workDir -Force | Out-Null
    $exePath = Join-Path $workDir ([System.IO.Path]::GetFileName($sidecar))
    Copy-Item -LiteralPath $sidecar -Destination $exePath
    $stlPath = Join-Path $workDir 'synthetic-cube.stl'
    $stepPath = Join-Path $workDir 'synthetic-cuboid.step'
    Write-SyntheticCubeStl -Path $stlPath
    Copy-Item -LiteralPath $stepFixture -Destination $stepPath

    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $exePath
    $startInfo.Arguments = '--port 0'
    $startInfo.WorkingDirectory = $workDir
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true

    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $startInfo
    if (-not $process.Start()) { throw 'Failed to start sidecar process' }
    $stdoutTask = $process.StandardOutput.ReadLineAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()

    if (-not $stdoutTask.Wait(120000)) {
        throw 'Sidecar did not emit its handshake within 120 seconds'
    }
    $handshakeLine = $stdoutTask.Result
    if ([string]::IsNullOrWhiteSpace($handshakeLine)) {
        throw 'Sidecar exited before emitting the handshake line'
    }
    Write-Host "Handshake: $handshakeLine"
    $handshake = $handshakeLine | ConvertFrom-Json
    if ($handshake.ready -ne $true -or [int]$handshake.port -le 0 -or [int]$handshake.port -gt 65535) {
        throw "Invalid handshake payload: $handshakeLine"
    }
    $baseUrl = "http://127.0.0.1:$([int]$handshake.port)"

    $health = $null
    $lastHealthError = $null
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        try {
            $health = Invoke-RestMethod -Uri "$baseUrl/api/health" -TimeoutSec 10
            $lastHealthError = $null
            break
        }
        catch {
            $lastHealthError = $_
            Start-Sleep -Milliseconds 500
        }
    }
    if ($null -eq $health) {
        throw "Health endpoint did not become ready: $lastHealthError"
    }
    if ($health.status -ne 'ok') {
        throw "Unexpected health status: $($health.status | ConvertTo-Json -Compress)"
    }
    if ($health.cascadio_available -ne $true) {
        throw "cascadio_available was not true: $($health | ConvertTo-Json -Compress)"
    }
    Write-Host 'Health: status=ok, cascadio_available=true'

    $models = @(
        @{ Path = $stlPath; Format = 'stl'; Label = 'STL' },
        @{ Path = $stepPath; Format = 'step'; Label = 'STEP' }
    )
    $modelIds = @{}
    foreach ($model in $models) {
        $requestBody = @{ file_path = $model.Path } | ConvertTo-Json -Compress
        $opened = Invoke-RestMethod -Method Post -Uri "$baseUrl/api/models/open" `
            -ContentType 'application/json' -Body $requestBody -TimeoutSec 120
        if ([string]::IsNullOrWhiteSpace([string]$opened.model_id)) {
            throw "$($model.Label) smoke test did not return model_id"
        }
        $modelIds[$model.Format] = [string]$opened.model_id
        if ($opened.format -ne $model.Format) {
            throw "$($model.Label) smoke test returned format '$($opened.format)'"
        }
        if ([int]$opened.triangle_count -le 0) {
            throw "$($model.Label) smoke test returned no triangles"
        }
        if ($null -eq $opened.candidate_faces -or @($opened.candidate_faces).Count -le 0) {
            throw "$($model.Label) smoke test returned no candidate faces"
        }
        $cachedGlb = Join-Path $workDir ".cache\models\$($opened.model_id)\mesh.glb"
        $candidateJson = Join-Path $workDir ".cache\models\$($opened.model_id)\candidate_faces.json"
        if (-not (Test-Path -LiteralPath $cachedGlb -PathType Leaf)) {
            throw "$($model.Label) smoke test did not create the frozen-sidecar GLB cache"
        }
        if (-not (Test-Path -LiteralPath $candidateJson -PathType Leaf)) {
            throw "$($model.Label) smoke test did not create candidate_faces.json"
        }
        $downloadPath = Join-Path $workDir "$($model.Format)-mesh.glb"
        Invoke-WebRequest -Uri "$baseUrl$($opened.preview_mesh_url)" -OutFile $downloadPath -TimeoutSec 30
        if ((Get-Item -LiteralPath $downloadPath).Length -le 0) {
            throw "$($model.Label) preview mesh download was empty"
        }
        Write-Host "$($model.Label) opened: triangles=$($opened.triangle_count), candidates=$(@($opened.candidate_faces).Count), glb=$((Get-Item -LiteralPath $cachedGlb).Length) bytes"
    }

    $slicePayload = @{
        model_id = $modelIds['stl']
        bed_size_mm = @{ x = 50.0; y = 40.0; z = 20.0 }
        transform = @{
            position_mm = @{ x = 25.0; y = 20.0; z = 5.0 }
            rotation_deg = @{ x = 0.0; y = 0.0; z = 0.0 }
            uniform_scale = 1.0
            shrinkage = @{ x = 1.0; y = 1.0; z = 1.0 }
        }
        slice_params = @{ layer_height_um = 500.0; dpi = 300 }
    }
    $job = Invoke-RestMethod -Method Post -Uri "$baseUrl/api/slice/jobs" `
        -ContentType 'application/json' -Body ($slicePayload | ConvertTo-Json -Depth 8 -Compress) -TimeoutSec 30
    $jobId = [string]$job.job_id
    if ([string]::IsNullOrWhiteSpace($jobId)) {
        throw 'Slice smoke test did not return job_id'
    }

    $jobDeadline = (Get-Date).AddSeconds(180)
    do {
        Start-Sleep -Milliseconds 500
        $jobState = Invoke-RestMethod -Uri "$baseUrl/api/slice/jobs/$jobId" -TimeoutSec 30
    } while ($jobState.status -in @('queued', 'running') -and (Get-Date) -lt $jobDeadline)
    if ($jobState.status -ne 'completed') {
        throw "Slice smoke test did not complete: $($jobState | ConvertTo-Json -Compress)"
    }

    $layerPath = Join-Path $workDir 'slice-layer-0.png'
    Invoke-WebRequest -Uri "$baseUrl/api/slice/jobs/$jobId/layers/0" -OutFile $layerPath -TimeoutSec 30
    [byte[]]$pngHeader = [System.IO.File]::ReadAllBytes($layerPath) | Select-Object -First 8
    $pngSignature = [byte[]]@(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
    if ([System.BitConverter]::ToString($pngHeader) -ne [System.BitConverter]::ToString($pngSignature)) {
        throw 'Slice smoke test layer was not a PNG image'
    }
    Write-Host "Slice completed: layers=$($jobState.total_layers), layer_png=$((Get-Item -LiteralPath $layerPath).Length) bytes"

    Write-Host 'Sidecar portable smoke test passed'
}
catch {
    if ($null -ne $stderrTask) {
        try {
            if ($stderrTask.Wait(3000)) {
                Write-Host '--- sidecar stderr ---'
                Write-Host $stderrTask.Result
                Write-Host '----------------------'
            }
        }
        catch {
            # Preserve the original smoke-test failure.
        }
    }
    throw
}
finally {
    if ($null -ne $process) {
        try {
            if (-not $process.HasExited) {
                $process.Kill($true)
            }
            [void]$process.WaitForExit(10000)
        }
        catch {
            # Best-effort process cleanup.
        }
        finally {
            $process.Dispose()
        }
    }
    if (Test-Path -LiteralPath $workDir) {
        try {
            Remove-Item -LiteralPath $workDir -Recurse -Force
        }
        catch {
            Write-Warning "Could not remove smoke-test directory $workDir : $_"
        }
    }
}
