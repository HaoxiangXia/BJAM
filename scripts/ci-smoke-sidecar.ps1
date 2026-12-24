param(
    [Parameter(Mandatory = $true)]
    [string]$SidecarPath
)

$ErrorActionPreference = 'Stop'
$sidecar = (Resolve-Path -LiteralPath $SidecarPath).Path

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

function Write-SyntheticCuboidStep {
    param([Parameter(Mandatory = $true)][string]$Path)

    $content = @'
ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('BJAM synthetic cuboid'),'2;1');
FILE_NAME('synthetic-cuboid.step','2026-12-16T00:00:00',('BJAM'),('BJAM'),'','','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#10=APPLICATION_CONTEXT('automotive design');
#11=APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#10);
#12=PRODUCT_CONTEXT('',#10,'mechanical');
#13=PRODUCT('cuboid','cuboid','',(#12));
#14=PRODUCT_DEFINITION_FORMATION('','',#13);
#15=PRODUCT_DEFINITION_CONTEXT('part definition',#10,'design');
#16=PRODUCT_DEFINITION('design','',#14,#15);
#17=PRODUCT_DEFINITION_SHAPE('','',#16);
#20=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#21=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));
#22=(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT());
#23=UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-05),#20,'distance_accuracy_value','');
#24=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#23))GLOBAL_UNIT_ASSIGNED_CONTEXT((#20,#21,#22))REPRESENTATION_CONTEXT('Context3D','3D Context'));
#30=CARTESIAN_POINT('',(0.,0.,0.));
#31=DIRECTION('',(0.,0.,1.));
#32=DIRECTION('',(1.,0.,0.));
#33=AXIS2_PLACEMENT_3D('',#30,#31,#32);
#40=CARTESIAN_POINT('',(0.,0.,0.));
#41=CARTESIAN_POINT('',(20.,0.,0.));
#42=CARTESIAN_POINT('',(20.,15.,0.));
#43=CARTESIAN_POINT('',(0.,15.,0.));
#44=CARTESIAN_POINT('',(0.,0.,10.));
#45=CARTESIAN_POINT('',(20.,0.,10.));
#46=CARTESIAN_POINT('',(20.,15.,10.));
#47=CARTESIAN_POINT('',(0.,15.,10.));
#50=VERTEX_POINT('',#40);
#51=VERTEX_POINT('',#41);
#52=VERTEX_POINT('',#42);
#53=VERTEX_POINT('',#43);
#54=VERTEX_POINT('',#44);
#55=VERTEX_POINT('',#45);
#56=VERTEX_POINT('',#46);
#57=VERTEX_POINT('',#47);
#60=DIRECTION('',(1.,0.,0.));
#61=DIRECTION('',(0.,1.,0.));
#62=DIRECTION('',(-1.,0.,0.));
#63=DIRECTION('',(0.,-1.,0.));
#64=DIRECTION('',(0.,0.,1.));
#65=DIRECTION('',(0.,0.,-1.));
#70=VECTOR('',#60,1.);
#71=VECTOR('',#61,1.);
#72=VECTOR('',#62,1.);
#73=VECTOR('',#63,1.);
#74=VECTOR('',#64,1.);
#80=LINE('',#40,#70);
#81=LINE('',#41,#71);
#82=LINE('',#42,#72);
#83=LINE('',#43,#73);
#84=LINE('',#44,#70);
#85=LINE('',#45,#71);
#86=LINE('',#46,#72);
#87=LINE('',#47,#73);
#88=LINE('',#40,#74);
#89=LINE('',#41,#74);
#90=LINE('',#42,#74);
#91=LINE('',#43,#74);
#100=EDGE_CURVE('',#50,#51,#80,.T.);
#101=EDGE_CURVE('',#51,#52,#81,.T.);
#102=EDGE_CURVE('',#52,#53,#82,.T.);
#103=EDGE_CURVE('',#53,#50,#83,.T.);
#104=EDGE_CURVE('',#54,#55,#84,.T.);
#105=EDGE_CURVE('',#55,#56,#85,.T.);
#106=EDGE_CURVE('',#56,#57,#86,.T.);
#107=EDGE_CURVE('',#57,#54,#87,.T.);
#108=EDGE_CURVE('',#50,#54,#88,.T.);
#109=EDGE_CURVE('',#51,#55,#89,.T.);
#110=EDGE_CURVE('',#52,#56,#90,.T.);
#111=EDGE_CURVE('',#53,#57,#91,.T.);
#120=ORIENTED_EDGE('',*,*,#100,.F.);
#121=ORIENTED_EDGE('',*,*,#103,.F.);
#122=ORIENTED_EDGE('',*,*,#102,.F.);
#123=ORIENTED_EDGE('',*,*,#101,.F.);
#124=EDGE_LOOP('',(#120,#121,#122,#123));
#125=AXIS2_PLACEMENT_3D('',#40,#65,#60);
#126=PLANE('',#125);
#127=FACE_OUTER_BOUND('',#124,.T.);
#128=ADVANCED_FACE('',(#127),#126,.T.);
#130=ORIENTED_EDGE('',*,*,#104,.T.);
#131=ORIENTED_EDGE('',*,*,#105,.T.);
#132=ORIENTED_EDGE('',*,*,#106,.T.);
#133=ORIENTED_EDGE('',*,*,#107,.T.);
#134=EDGE_LOOP('',(#130,#131,#132,#133));
#135=AXIS2_PLACEMENT_3D('',#44,#64,#60);
#136=PLANE('',#135);
#137=FACE_OUTER_BOUND('',#134,.T.);
#138=ADVANCED_FACE('',(#137),#136,.T.);
#140=ORIENTED_EDGE('',*,*,#100,.T.);
#141=ORIENTED_EDGE('',*,*,#109,.T.);
#142=ORIENTED_EDGE('',*,*,#104,.F.);
#143=ORIENTED_EDGE('',*,*,#108,.F.);
#144=EDGE_LOOP('',(#140,#141,#142,#143));
#145=AXIS2_PLACEMENT_3D('',#40,#63,#60);
#146=PLANE('',#145);
#147=FACE_OUTER_BOUND('',#144,.T.);
#148=ADVANCED_FACE('',(#147),#146,.T.);
#150=ORIENTED_EDGE('',*,*,#101,.T.);
#151=ORIENTED_EDGE('',*,*,#110,.T.);
#152=ORIENTED_EDGE('',*,*,#105,.F.);
#153=ORIENTED_EDGE('',*,*,#109,.F.);
#154=EDGE_LOOP('',(#150,#151,#152,#153));
#155=AXIS2_PLACEMENT_3D('',#41,#60,#61);
#156=PLANE('',#155);
#157=FACE_OUTER_BOUND('',#154,.T.);
#158=ADVANCED_FACE('',(#157),#156,.T.);
#160=ORIENTED_EDGE('',*,*,#102,.T.);
#161=ORIENTED_EDGE('',*,*,#111,.T.);
#162=ORIENTED_EDGE('',*,*,#106,.F.);
#163=ORIENTED_EDGE('',*,*,#110,.F.);
#164=EDGE_LOOP('',(#160,#161,#162,#163));
#165=AXIS2_PLACEMENT_3D('',#42,#61,#62);
#166=PLANE('',#165);
#167=FACE_OUTER_BOUND('',#164,.T.);
#168=ADVANCED_FACE('',(#167),#166,.T.);
#170=ORIENTED_EDGE('',*,*,#103,.T.);
#171=ORIENTED_EDGE('',*,*,#108,.T.);
#172=ORIENTED_EDGE('',*,*,#107,.F.);
#173=ORIENTED_EDGE('',*,*,#111,.F.);
#174=EDGE_LOOP('',(#170,#171,#172,#173));
#175=AXIS2_PLACEMENT_3D('',#43,#62,#63);
#176=PLANE('',#175);
#177=FACE_OUTER_BOUND('',#174,.T.);
#178=ADVANCED_FACE('',(#177),#176,.T.);
#180=CLOSED_SHELL('',(#128,#138,#148,#158,#168,#178));
#181=MANIFOLD_SOLID_BREP('cuboid',#180);
#182=ADVANCED_BREP_SHAPE_REPRESENTATION('cuboid',(#181,#33),#24);
#183=SHAPE_DEFINITION_REPRESENTATION(#17,#182);
ENDSEC;
END-ISO-10303-21;
'@
    [System.IO.File]::WriteAllText($Path, $content, [System.Text.Encoding]::ASCII)
}

$workDir = Join-Path ([System.IO.Path]::GetTempPath()) ('bjam-sidecar-smoke-' + [guid]::NewGuid().ToString('N'))
$process = $null
$stderrTask = $null
try {
    New-Item -ItemType Directory -Path $workDir -Force | Out-Null
    $sidecarDir = Split-Path -Parent $sidecar
    $internalDir = Join-Path $sidecarDir '_internal'
    if (Test-Path -LiteralPath $internalDir -PathType Container) {
        $bundleDest = Join-Path $workDir 'bjam-backend'
        Copy-Item -LiteralPath $sidecarDir -Destination $bundleDest -Recurse -Force
        $exePath = Join-Path $bundleDest ([System.IO.Path]::GetFileName($sidecar))
    } else {
        $exePath = Join-Path $workDir ([System.IO.Path]::GetFileName($sidecar))
        Copy-Item -LiteralPath $sidecar -Destination $exePath
    }
    $stlPath = Join-Path $workDir 'synthetic-cube.stl'
    $stepPath = Join-Path $workDir 'synthetic-cuboid.step'
    Write-SyntheticCubeStl -Path $stlPath
    Write-SyntheticCuboidStep -Path $stepPath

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
        $exeDir = Split-Path -Parent $exePath
        $cachedGlb = Join-Path $exeDir ".cache\models\$($opened.model_id)\mesh.glb"
        $candidateJson = Join-Path $exeDir ".cache\models\$($opened.model_id)\candidate_faces.json"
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
            scale = @{ x = 1.0; y = 1.0; z = 1.0 }
            shrinkage = @{ x = 1.0; y = 1.0; z = 1.0 }
        }
        slice_params = @{
            layer_height_um = 500.0
            dpi = 300
            wall_thickness_mm = 0.8
            top_thickness_mm = 0.5
            bottom_thickness_mm = 0.5
            infill_density_pct = 30.0
            infill_pattern = 'gyroid'
            infill_line_width_mm = 0.4
        }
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

    $exportZipPath = Join-Path $workDir 'exported-slices.zip'
    $exportPayload = @{
        polarity = 'black_jet'
        mirror_x = $true
        mirror_y = $false
        output_path = $exportZipPath
    }
    $exportResult = Invoke-RestMethod -Method Post -Uri "$baseUrl/api/slice/jobs/$jobId/export" `
        -ContentType 'application/json' -Body ($exportPayload | ConvertTo-Json -Compress) -TimeoutSec 60
    if ($exportResult.exported -ne $true -or -not (Test-Path -LiteralPath $exportZipPath -PathType Leaf) -or (Get-Item -LiteralPath $exportZipPath).Length -le 0) {
        throw "Export smoke test failed: $($exportResult | ConvertTo-Json -Compress)"
    }
    Write-Host "Slice & export completed: layers=$($jobState.total_layers), layer_png=$((Get-Item -LiteralPath $layerPath).Length) bytes, zip=$((Get-Item -LiteralPath $exportZipPath).Length) bytes"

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
