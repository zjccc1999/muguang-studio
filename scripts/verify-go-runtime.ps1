#requires -Version 5.1
<#
.SYNOPSIS
  Repeatable QA verification for the Muguang Studio Go edition (embedded backend) 1.0.0.

.DESCRIPTION
  Runs offline by default against the repository that contains this script:
  locates Go, runs gofmt and go test, builds a native Windows amd64 binary
  in a temp directory, checks "version" and isolated "status --json", and
  cross-compiles the six release targets.

  No repository file is modified. Temp outputs are removed in finally.
  Exit code 0 = PASS, 1 = FAIL (including missing prerequisites).

  Optional environment switch:
    MUGUANG_VERIFY_ONLINE=1  Also run "check-update --json" against GitHub.
                             May need MUGUANG_GITHUB_TOKEN, GITHUB_TOKEN or
                             GH_TOKEN / gh auth. Token values are never printed.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$script:PassCount = 0
$script:FailCount = 0
$script:SkipCount = 0
$script:Failures = @()

function Add-Pass {
    param([string]$Name, [string]$Detail = '')
    $script:PassCount++
    if ($Detail) { Write-Output ("[PASS] " + $Name + ": " + $Detail) }
    else { Write-Output ("[PASS] " + $Name) }
}

function Add-Fail {
    param([string]$Name, [string]$Detail = '')
    $script:FailCount++
    if ($Detail) {
        $flat = ($Detail -replace "`r?`n", ' | ').Trim()
        $script:Failures += ($Name + ": " + $flat)
        Write-Output ("[FAIL] " + $Name + ": " + $flat)
    } else {
        $script:Failures += $Name
        Write-Output ("[FAIL] " + $Name)
    }
}

function Add-Skip {
    param([string]$Name, [string]$Detail = '')
    $script:SkipCount++
    if ($Detail) { Write-Output ("[SKIP] " + $Name + ": " + $Detail) }
    else { Write-Output ("[SKIP] " + $Name) }
}

function Write-Section {
    param([string]$Title)
    Write-Output ''
    Write-Output ("== " + $Title + " ==")
}

function Write-CommandOutput {
    param([object]$Result, [int]$MaxLines = 250)
    $lines = @($Result.Lines)
    $shown = 0
    foreach ($line in $lines) {
        if ($shown -ge $MaxLines) {
            Write-Output ("    ... output truncated (" + $lines.Count + " lines total) ...")
            break
        }
        Write-Output ("    " + $line)
        $shown++
    }
}

function Invoke-Native {
    # Merges stdout/stderr, preserves exit code, never throws on stderr or non-zero exit.
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$ArgList = @()
    )
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $lines = @()
    $code = 1
    try {
        $raw = & $FilePath @ArgList 2>&1
        $code = $LASTEXITCODE
        foreach ($item in @($raw)) {
            if ($null -ne $item) { $lines += [string]$item }
        }
    } catch {
        $lines += ("failed to start: " + $_.Exception.Message)
        $code = 127
    } finally {
        $ErrorActionPreference = $oldEap
    }
    return [pscustomobject]@{ ExitCode = [int]$code; Lines = [string[]]$lines }
}

function Invoke-NativeCaptureStdout {
    # Keeps stdout separate from stderr so machine-readable JSON can be parsed strictly.
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$ArgList = @(),
        [Parameter(Mandatory = $true)][string]$StdErrFile
    )
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $lines = @()
    $code = 1
    try {
        $raw = & $FilePath @ArgList 2>$StdErrFile
        $code = $LASTEXITCODE
        foreach ($item in @($raw)) {
            if ($null -ne $item) { $lines += [string]$item }
        }
    } catch {
        $lines += ("failed to start: " + $_.Exception.Message)
        $code = 127
    } finally {
        $ErrorActionPreference = $oldEap
    }
    $stderr = ''
    if (Test-Path -LiteralPath $StdErrFile -PathType Leaf) {
        $stderrRaw = Get-Content -LiteralPath $StdErrFile -Raw -ErrorAction SilentlyContinue
        if ($null -ne $stderrRaw) { $stderr = [string]$stderrRaw }
    }
    return [pscustomobject]@{
        ExitCode = [int]$code
        StdOut   = ($lines -join "`n")
        StdErr   = $stderr
    }
}

function Get-JsonProperty {
    # Case-insensitive lookup that also works under Set-StrictMode on PS 5.1.
    param([object]$Object, [string]$Name)
    if ($null -eq $Object) { return $null }
    if ($Object -isnot [System.Management.Automation.PSCustomObject]) { return $null }
    foreach ($prop in $Object.PSObject.Properties) {
        if ($prop.Name -ieq $Name) { return $prop }
    }
    return $null
}

function Remove-TempTree {
    param([string]$Path)
    if ([string]::IsNullOrEmpty($Path)) { return $true }
    for ($attempt = 0; $attempt -lt 6; $attempt++) {
        if (-not (Test-Path -LiteralPath $Path)) { return $true }
        try {
            Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
        } catch {
            Start-Sleep -Milliseconds 250
        }
    }
    return (-not (Test-Path -LiteralPath $Path))
}

# ---------------------------------------------------------------------------
# Snapshot process state so an in-session invocation is left as it was found.
# ---------------------------------------------------------------------------
$repoRoot = Split-Path -Parent $PSScriptRoot
$envNames = @('GOROOT', 'GOPATH', 'GOCACHE', 'GOOS', 'GOARCH', 'CGO_ENABLED', 'GOTOOLCHAIN')
$origEnv = @{}
foreach ($n in $envNames) { $origEnv[$n] = [Environment]::GetEnvironmentVariable($n) }
$origConsoleEncoding = $null
$pushed = $false
$tempRoot = $null
$exitCode = 1

try {
    try {
        $origConsoleEncoding = [Console]::OutputEncoding
        [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    } catch {
        $origConsoleEncoding = $null
    }

    Write-Output '== Muguang Studio Go edition 1.0.0 verification (Windows PowerShell) =='
    Write-Output ("[INFO] host PowerShell: " + $PSVersionTable.PSVersion.ToString())
    Write-Output ("[INFO] repo root: " + $repoRoot)

    if (-not (Test-Path -LiteralPath $repoRoot -PathType Container)) {
        Add-Fail 'repo layout' ("repository root not found: " + $repoRoot)
        throw [System.Exception]'__VERIFY_STOP__'
    }
    Push-Location -LiteralPath $repoRoot
    $pushed = $true

    # -----------------------------------------------------------------------
    # 1. Locate Go: env GOROOT first, then E:\rust+flutter\go, then PATH.
    # -----------------------------------------------------------------------
    Write-Section '1. Locate Go toolchain'
    $previousGoRoot = $env:GOROOT
    $goExe = $null
    $goRoot = $null
    $goSource = ''

    if (-not [string]::IsNullOrWhiteSpace($previousGoRoot)) {
        $candidate = Join-Path $previousGoRoot 'bin\go.exe'
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            $goExe = $candidate
            $goRoot = $previousGoRoot
            $goSource = 'environment GOROOT'
        }
    }
    if ($null -eq $goExe) {
        $fallback = 'E:\rust+flutter\go\bin\go.exe'
        if (Test-Path -LiteralPath $fallback -PathType Leaf) {
            $goExe = $fallback
            $goRoot = Split-Path -Parent (Split-Path -Parent $fallback)
            $goSource = 'configured fallback E:\rust+flutter\go'
        }
    }
    if ($null -eq $goExe) {
        $cmd = Get-Command 'go.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $cmd) {
            $goExe = $cmd.Source
            $goSource = 'PATH'
            $rootFromEnv = $env:GOROOT
            if (-not [string]::IsNullOrWhiteSpace($rootFromEnv) -and (Test-Path -LiteralPath $rootFromEnv -PathType Container)) {
                $goRoot = $rootFromEnv
            } else {
                # Broken/empty inherited GOROOT: ask go itself with GOROOT cleared.
                Remove-Item Env:GOROOT -ErrorAction SilentlyContinue
                $detect = Invoke-Native $goExe @('env', 'GOROOT')
                if ($detect.ExitCode -eq 0 -and $detect.Lines.Count -ge 1) {
                    $candidateRoot = $detect.Lines[0].Trim()
                    if ($candidateRoot -and (Test-Path -LiteralPath $candidateRoot -PathType Container)) {
                        $goRoot = $candidateRoot
                    }
                }
                if ($null -ne $rootFromEnv) { $env:GOROOT = $rootFromEnv }
            }
        }
    }

    if ($null -eq $goExe -or [string]::IsNullOrWhiteSpace($goRoot)) {
        Add-Fail 'locate go' 'go.exe not found via GOROOT, E:\rust+flutter\go\bin\go.exe, or PATH'
        $exitCode = 1
    } else {
        $env:GOROOT = $goRoot
        if ($null -eq $env:GOPATH -or [string]::IsNullOrWhiteSpace($env:GOPATH)) {
            $env:GOPATH = Join-Path $env:USERPROFILE 'go'
        }
        if ($null -eq $env:GOCACHE -or [string]::IsNullOrWhiteSpace($env:GOCACHE)) {
            $localAppData = $env:LOCALAPPDATA
            if ([string]::IsNullOrWhiteSpace($localAppData)) {
                $localAppData = Join-Path $env:USERPROFILE 'AppData\Local'
            }
            $env:GOCACHE = Join-Path $localAppData 'go-build'
        }
        $env:GOTOOLCHAIN = 'local'
        Remove-Item Env:GOOS -ErrorAction SilentlyContinue
        Remove-Item Env:GOARCH -ErrorAction SilentlyContinue

        Write-Output ("[INFO] go executable: " + $goExe + " (source: " + $goSource + ")")
        Write-Output ("[INFO] GOROOT=" + $env:GOROOT)
        Write-Output ("[INFO] GOPATH=" + $env:GOPATH)
        Write-Output ("[INFO] GOCACHE=" + $env:GOCACHE)
        Write-Output '[INFO] GOTOOLCHAIN=local'
        if (-not [string]::IsNullOrWhiteSpace($previousGoRoot) -and $previousGoRoot -ne $env:GOROOT) {
            if (-not (Test-Path -LiteralPath $previousGoRoot -PathType Container)) {
                Write-Output ("[INFO] override inherited GOROOT: " + $previousGoRoot + " (missing) -> " + $env:GOROOT)
            } else {
                Write-Output ("[INFO] override inherited GOROOT: " + $previousGoRoot + " -> " + $env:GOROOT)
            }
        }
        Add-Pass 'locate go' ($goExe + ' (GOROOT=' + $goRoot + ')')

        $verRes = Invoke-Native $goExe @('version')
        if ($verRes.ExitCode -eq 0 -and $verRes.Lines.Count -ge 1 -and $verRes.Lines[0] -match '^go version go') {
            Add-Pass 'go version' $verRes.Lines[0]
        } else {
            Write-CommandOutput $verRes 40
            Add-Fail 'go version' ("exit " + $verRes.ExitCode + "; output: " + ($verRes.Lines -join ' | '))
        }

        # -------------------------------------------------------------------
        # Source layout preflight for the repository-root Go application.
        # -------------------------------------------------------------------
        Write-Section '2. Source layout preflight'
        $missing = @()
        foreach ($rel in @('go.mod', 'go.sum', 'assets.go', 'webdist\placeholder.txt')) {
            if (-not (Test-Path -LiteralPath (Join-Path $repoRoot $rel) -PathType Leaf)) {
                $missing += $rel
            }
        }
        $requiredGoDirs = @('cmd\muguang', 'internal\backend', 'internal\version', 'internal\updater')
        foreach ($rel in $requiredGoDirs) {
            $dirPath = Join-Path $repoRoot $rel
            if (-not (Test-Path -LiteralPath $dirPath -PathType Container)) {
                $missing += ($rel + '/')
                continue
            }
            $goFiles = @(Get-ChildItem -LiteralPath $dirPath -Filter '*.go' -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -notlike '*_test.go' })
            if ($goFiles.Count -eq 0) {
                $missing += ($rel + '/*.go')
            }
        }
        foreach ($rel in @('webdist\skills-data', 'webdist\dist')) {
            if (-not (Test-Path -LiteralPath (Join-Path $repoRoot $rel) -PathType Container)) {
                $missing += ($rel + '/')
            }
        }

        if ($missing.Count -gt 0) {
            Add-Fail 'source layout' ("Go edition layout incomplete (run scripts/build-go-frontend.mjs first). Missing: " + ($missing -join ', '))
            Add-Skip 'gofmt, go test, go vet, native build, smoke, cross-build' 'blocked by incomplete Go edition layout'
        } else {
            Add-Pass 'source layout' 'go.mod, go.sum, assets.go, cmd/muguang, internal/backend, internal/version, internal/updater, webdist embed dirs present'

            # ---------------------------------------------------------------
            # 3. gofmt -l (list must be empty)
            # ---------------------------------------------------------------
            Write-Section '3. gofmt'
            $gofmtExe = Join-Path $goRoot 'bin\gofmt.exe'
            if (-not (Test-Path -LiteralPath $gofmtExe -PathType Leaf)) {
                $gofmtCmd = Get-Command 'gofmt.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($null -ne $gofmtCmd) { $gofmtExe = $gofmtCmd.Source } else { $gofmtExe = $null }
            }
            if ($null -eq $gofmtExe) {
                Add-Fail 'gofmt' 'gofmt.exe not found in GOROOT\bin or PATH'
            } else {
                $fmtRes = Invoke-Native $gofmtExe @('-l', 'cmd', 'internal')
                $fmtFiles = @($fmtRes.Lines | Where-Object { $_.Trim().Length -gt 0 })
                if ($fmtRes.ExitCode -ne 0) {
                    Write-CommandOutput $fmtRes 60
                    Add-Fail 'gofmt -l cmd internal' ("exit " + $fmtRes.ExitCode + "; output: " + ($fmtRes.Lines -join ' | '))
                } elseif ($fmtFiles.Count -gt 0) {
                    Add-Fail 'gofmt -l cmd internal' ('unformatted files: ' + ($fmtFiles -join ', '))
                } else {
                    Add-Pass 'gofmt -l cmd internal' 'clean (empty list)'
                }
            }

            # ---------------------------------------------------------------
            # 4. go test ./...
            # ---------------------------------------------------------------
            Write-Section '4. go test ./...'
            $testRes = Invoke-Native $goExe @('test', './...')
            Write-CommandOutput $testRes 300
            if ($testRes.ExitCode -eq 0) {
                Add-Pass 'go test ./...' ('exit 0; ' + $testRes.Lines.Count + ' output line(s)')
            } else {
                Add-Fail 'go test ./...' ('exit ' + $testRes.ExitCode)
            }

            # ---------------------------------------------------------------
            # 5. Build native Windows amd64 binary + version + isolated status
            # ---------------------------------------------------------------
            Write-Section '5. Native build and runtime smoke'
            $sysTemp = [System.IO.Path]::GetTempPath()
            $tempName = 'muguang-go-verify-' + $PID + '-' + ([guid]::NewGuid().ToString('N').Substring(0, 8))
            $tempRoot = Join-Path $sysTemp $tempName
            $tempReady = $false
            try {
                New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
                $tempReady = (Test-Path -LiteralPath $tempRoot -PathType Container)
            } catch {
                Add-Fail 'create temp dir' $_.Exception.Message
            }
            if ($tempReady) {
                Write-Output ("[INFO] temp dir: " + $tempRoot)
                $winExe = Join-Path $tempRoot 'muguang-go-windows-amd64.exe'
                $env:CGO_ENABLED = '0'
                $env:GOOS = 'windows'
                $env:GOARCH = 'amd64'
                $buildRes = Invoke-Native $goExe @('build', '-trimpath', '-buildvcs=false', '-o', $winExe, './cmd/muguang')
                $nativeOk = $false
                if ($buildRes.ExitCode -ne 0) {
                    Write-CommandOutput $buildRes 100
                    Add-Fail 'native build windows/amd64' ('exit ' + $buildRes.ExitCode)
                } elseif (-not (Test-Path -LiteralPath $winExe -PathType Leaf)) {
                    Add-Fail 'native build windows/amd64' ('exit 0 but output missing: ' + $winExe)
                } else {
                    $nativeLen = (Get-Item -LiteralPath $winExe).Length
                    if ($nativeLen -le 0) {
                        Add-Fail 'native build windows/amd64' 'output file is empty'
                    } else {
                        $nativeHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $winExe).Hash.ToLowerInvariant()
                        Add-Pass 'native build windows/amd64' ('muguang-go-windows-amd64.exe, ' + $nativeLen + ' bytes, sha256=' + $nativeHash)
                        $nativeOk = $true
                    }
                }

                if ($nativeOk) {
                    # 5a. version must contain 1.0.0 (built without ldflags on purpose).
                    $versionRes = Invoke-Native $winExe @('version')
                    $versionText = ($versionRes.Lines -join "`n")
                    if ($versionRes.ExitCode -eq 0 -and $versionText.Contains('1.0.0')) {
                        Add-Pass 'binary version' ($versionRes.Lines -join ' | ')
                    } else {
                        Add-Fail 'binary version' ("exit " + $versionRes.ExitCode + "; expected output containing 1.0.0; got: " + ($versionRes.Lines -join ' | '))
                    }

                    # 5b. isolated status --json on an empty portable root.
                    $emptyRoot = Join-Path $tempRoot 'empty-root'
                    New-Item -ItemType Directory -Path $emptyRoot -Force | Out-Null
                    $statusErr = Join-Path $tempRoot 'status.stderr.txt'
                    $statusRes = Invoke-NativeCaptureStdout $winExe @('status', '--json', '--root', $emptyRoot) $statusErr
                    Write-Output ("[INFO] status exit code: " + $statusRes.ExitCode + " (expected 1)")
                    if ($statusRes.StdOut.Trim().Length -gt 0) {
                        foreach ($l in ($statusRes.StdOut -split "`r?`n")) { Write-Output ("    stdout: " + $l) }
                    } else {
                        Write-Output '    stdout: <empty>'
                    }
                    if ($statusRes.StdErr.Trim().Length -gt 0) {
                        foreach ($l in ($statusRes.StdErr -split "`r?`n")) { Write-Output ("    stderr: " + $l) }
                    }

                    $statusProblems = @()
                    if ($statusRes.ExitCode -ne 1) {
                        $statusProblems += ("exit code " + $statusRes.ExitCode + ", expected 1")
                    }
                    $statusObj = $null
                    if ($statusRes.StdOut.Trim().Length -eq 0) {
                        $statusProblems += 'stdout is empty (expected JSON)'
                    } else {
                        try {
                            $statusObj = $statusRes.StdOut | ConvertFrom-Json -ErrorAction Stop
                        } catch {
                            $statusProblems += ('stdout is not valid JSON: ' + $_.Exception.Message)
                        }
                    }
                    if ($null -ne $statusObj) {
                        if ($statusObj -isnot [System.Management.Automation.PSCustomObject]) {
                            $statusProblems += 'stdout JSON is not an object'
                        } else {
                            $runningProp = Get-JsonProperty $statusObj 'running'
                            if ($null -eq $runningProp) {
                                $statusProblems += 'missing JSON field: running'
                            } elseif (-not ($runningProp.Value -is [bool])) {
                                $statusProblems += ('JSON field running is not a boolean: ' + $runningProp.Value)
                            } elseif ($runningProp.Value -ne $false) {
                                $statusProblems += 'JSON field running is true, expected false'
                            }
                            $verProp = Get-JsonProperty $statusObj 'launcherVersion'
                            if ($null -eq $verProp) {
                                $statusProblems += 'missing JSON field: launcherVersion'
                            } elseif (-not ($verProp.Value -is [string])) {
                                $statusProblems += ('JSON field launcherVersion is not a string: ' + $verProp.Value)
                            } elseif ($verProp.Value -ne '1.0.0') {
                                $statusProblems += ('JSON field launcherVersion=' + $verProp.Value + ', expected 1.0.0')
                            }
                        }
                    }
                    if ($statusProblems.Count -eq 0) {
                        Add-Pass 'status --json --root <empty>' 'exit 1, running=false, launcherVersion=1.0.0, valid JSON'
                    } else {
                        Add-Fail 'status --json --root <empty>' ($statusProblems -join '; ')
                    }
                } else {
                    Add-Skip 'binary version' 'native build failed'
                    Add-Skip 'status --json --root <empty>' 'native build failed'
                }

                # 5c. Optional online check only when explicitly requested.
                if (-not $nativeOk) {
                    Add-Skip 'check-update --json (online)' 'native build failed'
                } elseif ($env:MUGUANG_VERIFY_ONLINE -eq '1') {
                    Write-Section '6. Optional online check-update'
                    $updErr = Join-Path $tempRoot 'check-update.stderr.txt'
                    $updRes = Invoke-NativeCaptureStdout $winExe @('check-update', '--json') $updErr
                    $updText = $updRes.StdOut
                    if ($updText.Length -gt 2000) { $updText = $updText.Substring(0, 2000) + '...<truncated>' }
                    if ($updText.Trim().Length -gt 0) {
                        foreach ($l in ($updText -split "`r?`n")) { Write-Output ("    stdout: " + $l) }
                    }
                    if ($updRes.StdErr.Trim().Length -gt 0) {
                        $updErrText = $updRes.StdErr
                        if ($updErrText.Length -gt 1000) { $updErrText = $updErrText.Substring(0, 1000) + '...<truncated>' }
                        foreach ($l in ($updErrText -split "`r?`n")) { Write-Output ("    stderr: " + $l) }
                    }
                    $updOk = $false
                    $updWhy = ''
                    if ($updRes.ExitCode -ne 0) {
                        $updWhy = 'exit ' + $updRes.ExitCode
                    } elseif ($updRes.StdOut.Trim().Length -eq 0) {
                        $updWhy = 'stdout is empty'
                    } else {
                        try {
                            $null = $updRes.StdOut | ConvertFrom-Json -ErrorAction Stop
                            $updOk = $true
                        } catch {
                            $updWhy = 'stdout is not valid JSON: ' + $_.Exception.Message
                        }
                    }
                    if ($updOk) { Add-Pass 'check-update --json' 'exit 0, valid JSON' }
                    else { Add-Fail 'check-update --json' $updWhy }
                } else {
                    Add-Skip 'check-update --json (online)' 'set MUGUANG_VERIFY_ONLINE=1 to query GitHub Releases (may need GH_TOKEN/GITHUB_TOKEN/MUGUANG_GITHUB_TOKEN; values are never printed)'
                }

                # -----------------------------------------------------------
                # 7. Cross-compile six release targets, clean each output.
                # -----------------------------------------------------------
                Write-Section '7. Cross-compile matrix (CGO_ENABLED=0)'
                $crossDir = Join-Path $tempRoot 'cross'
                New-Item -ItemType Directory -Path $crossDir -Force | Out-Null
                $targets = @(
                    @{ OS = 'windows'; Arch = 'amd64'; Ext = '.exe' },
                    @{ OS = 'windows'; Arch = 'arm64'; Ext = '.exe' },
                    @{ OS = 'linux';   Arch = 'amd64'; Ext = '' },
                    @{ OS = 'linux';   Arch = 'arm64'; Ext = '' },
                    @{ OS = 'darwin';  Arch = 'amd64'; Ext = '' },
                    @{ OS = 'darwin';  Arch = 'arm64'; Ext = '' }
                )
                $crossOk = 0
                foreach ($t in $targets) {
                    $label = $t.OS + '/' + $t.Arch
                    $outName = 'muguang-go-' + $t.OS + '-' + $t.Arch + $t.Ext
                    $outPath = Join-Path $crossDir $outName
                    $env:CGO_ENABLED = '0'
                    $env:GOOS = $t.OS
                    $env:GOARCH = $t.Arch
                    $cRes = Invoke-Native $goExe @('build', '-trimpath', '-buildvcs=false', '-o', $outPath, './cmd/muguang')
                    if ($cRes.ExitCode -ne 0) {
                        Write-CommandOutput $cRes 80
                        Add-Fail ('cross build ' + $label) ('exit ' + $cRes.ExitCode + ': ' + ($cRes.Lines -join ' | '))
                        continue
                    }
                    if (-not (Test-Path -LiteralPath $outPath -PathType Leaf)) {
                        Add-Fail ('cross build ' + $label) ('exit 0 but output missing: ' + $outName)
                        continue
                    }
                    $cLen = (Get-Item -LiteralPath $outPath).Length
                    if ($cLen -le 0) {
                        Add-Fail ('cross build ' + $label) ('output is empty: ' + $outName)
                        Remove-Item -LiteralPath $outPath -Force -ErrorAction SilentlyContinue
                        continue
                    }
                    $cHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $outPath).Hash.ToLowerInvariant()
                    Remove-Item -LiteralPath $outPath -Force -ErrorAction SilentlyContinue
                    if (Test-Path -LiteralPath $outPath) {
                        Add-Fail ('cross build ' + $label) ('could not remove temp output: ' + $outName)
                    } else {
                        $crossOk++
                        Add-Pass ('cross build ' + $label) ($outName + ', ' + $cLen + ' bytes, sha256=' + $cHash.Substring(0, 16) + '...')
                    }
                }
                if ($crossOk -eq 6) {
                    Add-Pass 'cross-build matrix' '6/6 targets built non-empty and cleaned'
                } else {
                    Add-Fail 'cross-build matrix' ('' + $crossOk + '/6 targets built')
                }
            } else {
                Add-Skip 'native build, binary version, smoke, online, cross-build' 'temp directory unavailable'
            }
        }
    }
} catch {
    if ($_.Exception.Message -ne '__VERIFY_STOP__') {
        Add-Fail 'unexpected error' ($_.Exception.Message + ' @ ' + $_.InvocationInfo.PositionMessage)
    }
} finally {
    if ($pushed) { try { Pop-Location } catch { } }
    if (-not [string]::IsNullOrEmpty($tempRoot)) {
        $cleanOk = Remove-TempTree $tempRoot
        if ($cleanOk) {
            Add-Pass 'cleanup temp dir' 'removed'
        } else {
            Add-Fail 'cleanup temp dir' ('still present: ' + $tempRoot)
        }
    }
    foreach ($n in $envNames) {
        $v = $origEnv[$n]
        if ($null -eq $v) {
            Remove-Item ("Env:" + $n) -ErrorAction SilentlyContinue
        } else {
            Set-Item -Path ("Env:" + $n) -Value $v
        }
    }
    if ($null -ne $origConsoleEncoding) {
        try { [Console]::OutputEncoding = $origConsoleEncoding } catch { }
    }
}

Write-Output ''
Write-Output '==== SUMMARY (Windows PowerShell) ===='
Write-Output ("PASS=" + $script:PassCount + " FAIL=" + $script:FailCount + " SKIP=" + $script:SkipCount)
if ($script:Failures.Count -gt 0) {
    Write-Output 'Failed checks:'
    foreach ($f in $script:Failures) { Write-Output ("  - " + $f) }
}
if ($script:FailCount -eq 0 -and $script:PassCount -gt 0) {
    Write-Output 'RESULT: PASS'
    $exitCode = 0
} else {
    Write-Output 'RESULT: FAIL'
    $exitCode = 1
}
exit $exitCode
