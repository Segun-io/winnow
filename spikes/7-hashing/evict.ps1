# Windows: drops the files of a benchmark dataset from the file cache without administrator rights.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File evict.ps1 <dir>
#
# Opening a file with FILE_FLAG_NO_BUFFERING makes Windows discard the pages it had cached for that file
# (when no other handle or mapping holds them). Nothing is read through the handle.
param([Parameter(Mandatory = $true)][string]$Dir)
$ErrorActionPreference = 'Stop'
$noBuffering = [System.IO.FileOptions]0x20000000
$count = 0
foreach ($file in [System.IO.Directory]::EnumerateFiles($Dir, '*', [System.IO.SearchOption]::AllDirectories)) {
  if ($file.EndsWith('manifest.json')) { continue }
  $stream = New-Object System.IO.FileStream($file, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite, 4096, $noBuffering)
  $stream.Close()
  $count++
}
[Console]::Error.WriteLine("$count files opened without buffering")
