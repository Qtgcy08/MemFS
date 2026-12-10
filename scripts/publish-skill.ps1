#Requires -Version 5.1
<#
.SYNOPSIS
    Publish this MemFS workspace as a DSH skill.

.DESCRIPTION
    Copies the workspace into <skills>/<name>, leaving behind dependency
    trees, test leftovers and export artifacts, then records the source
    commit in .skill-version so a published copy can always be traced.

    node_modules is a junction into the workspace rather than a copy: one
    dependency tree serves both the development state and the published
    state, so an npm upgrade never leaves two versions behind.

.PARAMETER Source
    Workspace root. Defaults to the parent directory of this script.

.PARAMETER SkillRoot
    Directory holding DSH skills. Defaults to $env:USERPROFILE\.dsh\skills.

.PARAMETER Name
    Skill directory name; must match the name field in SKILL.md.

.PARAMETER SkipLink
    Do not create or refresh the node_modules junction.

.EXAMPLE
    .\publish-skill.ps1 -WhatIfRun

.EXAMPLE
    .\publish-skill.ps1 -Name memfs-best-practices -SkillRoot D:\skills
#>
[CmdletBinding()]
param(
    [string] $Source = (Split-Path -Parent $PSScriptRoot),
    [string] $SkillRoot = (Join-Path $env:USERPROFILE '.dsh\skills'),
    [string] $Name = 'memfs-best-practices',
    [switch] $SkipLink
)

$ErrorActionPreference = 'Stop'

$Source = (Resolve-Path -LiteralPath $Source).Path
$Target = Join-Path $SkillRoot $Name

if (-not (Test-Path -LiteralPath (Join-Path $Source 'SKILL.md'))) {
    throw "No SKILL.md under $Source - is -Source the workspace root?"
}

if (-not (Test-Path -LiteralPath $SkillRoot)) {
    New-Item -ItemType Directory -Path $SkillRoot -Force | Out-Null
}

# Excluded by name at any depth. node_modules is here because it is linked,
# not copied, in the step further down.
# 'memory' is excluded because the published copy owns its data: robocopy /E
# never deletes, so the directory survives a publish untouched, and leaving it
# out of the copy means a workspace that happens to have a memory/ cannot
# overwrite what the skill has accumulated.
$excludeDirs = @(
    'node_modules', '.git', 'test_cache', 'temp', 'export_coversation',
    '.memfs', 'private_test_usages', 'memory_20260227', '.uv-cache', '.memory', 'memory',
    # 工作区里的沙盒实例也是代码副本；它自己带着 memory 和 .git，
    # 一起复制过去会让 skill 的体积翻倍且毫无用处。
    'test-instance'
)
$excludeFiles = @('*.docx', '*.log', '*.sqlite', '*.sqlite-wal', '*.sqlite-shm')

$robocopyArgs = @($Source, $Target, '/E', '/XD') + $excludeDirs + @('/XF') + $excludeFiles +
    @('/NFL', '/NDL', '/NJH', '/NJS', '/NP')

& robocopy @robocopyArgs | Out-Null
$code = $LASTEXITCODE
# robocopy reports "files copied" as 1; anything below 8 is success.
if ($code -ge 8) {
    throw "robocopy failed with exit code $code"
}

# robocopy cannot express a wildcard for directory names, so the dot-prefixed
# test scratch directories it just copied are removed here.
Get-ChildItem -LiteralPath $Target -Recurse -Directory -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like '.test_*' } |
    Sort-Object { $_.FullName.Length } -Descending |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

$exportsDir = Join-Path $Target 'core\exports'
if (Test-Path -LiteralPath $exportsDir) {
    Remove-Item -LiteralPath $exportsDir -Recurse -Force
}

Get-ChildItem -LiteralPath $Target -Recurse -File -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like '*.sqlite*' } |
    Remove-Item -Force -ErrorAction SilentlyContinue

if (-not $SkipLink) {
    $modSource = Join-Path $Source 'node_modules'
    $modTarget = Join-Path $Target 'node_modules'

    if (Test-Path -LiteralPath $modSource) {
        if (Test-Path -LiteralPath $modTarget) {
            $entry = Get-Item -LiteralPath $modTarget -Force
            if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                # Removing a junction with -Recurse would delete the real tree
                # behind it. rmdir unlinks the pointer and leaves the target.
                cmd /c rmdir "$modTarget" | Out-Null
            } else {
                Remove-Item -LiteralPath $modTarget -Recurse -Force
            }
        }
        cmd /c mklink /J "$modTarget" "$modSource" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "mklink failed with $LASTEXITCODE" }
    }
}

# Report the size of what was published, not what the target happens to hold:
# node_modules is a junction and memory is the skill's own data, so counting
# either turns a ~1 MB code drop into a 75 MB number.
$files = @(Get-ChildItem -LiteralPath $Target -Recurse -File -Force -ErrorAction SilentlyContinue |
    Where-Object {
        $_.FullName -notlike '*\node_modules\*' -and
        $_.FullName -notlike '*\memory\*' -and
        $_.FullName -notlike '*\test-instance\*'
    })
$bytes = ($files | Measure-Object -Property Length -Sum).Sum

$commit = (& git -C $Source rev-parse --short HEAD 2>$null)
$branch = (& git -C $Source rev-parse --abbrev-ref HEAD 2>$null)
$dirtyCount = @(& git -C $Source status --porcelain 2>$null).Count

$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'
$version = @(
    "commit: $commit"
    "branch: $branch"
    "uncommitted: $dirtyCount files"
    "published: $stamp"
    "source: $Source"
    "files: $($files.Count)"
    "bytes: $bytes"
)
Set-Content -LiteralPath (Join-Path $Target '.skill-version') -Value $version -Encoding UTF8

$kb = [math]::Round($bytes / 1KB, 1)
Write-Host ''
Write-Host "published  $Target"
Write-Host "from       $Source ($branch @ $commit, $dirtyCount uncommitted)"
Write-Host "size       $kb KB / $($files.Count) files"
if ($dirtyCount -gt 0) {
    Write-Host 'warning    this copy contains uncommitted work' -ForegroundColor Yellow
}
