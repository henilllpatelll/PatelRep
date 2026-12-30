# Developer Harness V3 (doc 92 par. 5) - test tool of acceptance-pipe-accounts-windows.mjs, never used by a service. It makes
# named pipes with ANY access list, as the account that runs it: what a stranger, or a service account by mistake, could make.
# It writes nothing to a pipe and only counts the bytes a client sends. One JSON request per line on stdin, one JSON answer
# per line on stdout:
#   {op:make, id, name, sddl}      -> {error, sddl}                    error 0 = made; sddl = what Windows says it is
#   {op:tries, name, sddl, count}  -> {made, errors:{<number>:<n>}}    a pipe that was made is closed at once
#   {op:until, id, name, sddl, ms} -> {error, tries, errors, sddl}     tries again until the name is free
#   {op:bytes, id, ms}             -> {connected, bytes, ended}
#   {op:drop, id}                  -> {dropped}
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
Add-Type -Namespace Dh3 -Name Pipes -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct SA { public int n; public IntPtr sd; public int i; }
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateNamedPipeW(string n, uint o, uint m, uint x, uint a, uint b, uint t, ref SA sa);
[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint r, out IntPtr d, IntPtr z);
[DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
/* The same kind of pipe as the helper makes (duplex, overlapped, bytes, no remote client, 4 instances), without FIRST_PIPE_INSTANCE: on a free name it takes the name, on a live name it tries to add an instance. */
public static IntPtr Make(string name, string sddl, out int error) {
  IntPtr d; if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out d, IntPtr.Zero)) { error = -Marshal.GetLastWin32Error(); return new IntPtr(-1); }
  SA sa = new SA(); sa.n = Marshal.SizeOf(sa); sa.sd = d;
  IntPtr h = CreateNamedPipeW(name, 0x40000003, 8, 4, 65536, 65536, 0, ref sa); error = h == new IntPtr(-1) ? Marshal.GetLastWin32Error() : 0;
  LocalFree(d); return h;
}
'@
$pipes = @{}

function New-Pipe([string]$Name, [string]$Sddl) {
  $e = 0
  $h = [Dh3.Pipes]::Make($Name, $Sddl, [ref]$e)
  if ($e -ne 0) { return [pscustomobject]@{ Error = $e; Pipe = $null; Wait = $null } }
  $s = New-Object Microsoft.Win32.SafeHandles.SafePipeHandle($h, $true)
  $p = New-Object IO.Pipes.NamedPipeServerStream('InOut', $true, $false, $s)
  [pscustomobject]@{ Error = 0; Pipe = $p; Wait = $null }
}
# Keeps the pipe under an id and lets a client in.
function Add-Pipe([string]$Id, $Made) {
  if ($pipes.ContainsKey($Id)) { throw "id used twice: $Id" }
  $Made.Wait = $Made.Pipe.WaitForConnectionAsync()
  $pipes[$Id] = $Made
  try { $Made.Pipe.GetAccessControl().GetSecurityDescriptorSddlForm('Owner, Access') } catch { 'unreadable' }
}
function Read-Pipe($Made, [int]$Ms) {
  $r = [ordered]@{ connected = $false; bytes = 0; ended = $false }
  $end = [DateTime]::UtcNow.AddMilliseconds($Ms)
  try { $r.connected = $Made.Wait.Wait($Ms) } catch { return $r }
  if (-not $r.connected) { return $r }
  $b = New-Object byte[] 4096
  while ($true) {
    $left = [int][Math]::Max(1, ($end - [DateTime]::UtcNow).TotalMilliseconds)
    try {
      $t = $Made.Pipe.ReadAsync($b, 0, $b.Length)
      if (-not $t.Wait($left)) { return $r }
      $n = $t.Result
    } catch { $n = 0 }
    if ($n -le 0) { $r.ended = $true; return $r }
    $r.bytes += $n
  }
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $q = $line | ConvertFrom-Json
    $errors = [ordered]@{}
    if ($q.op -ceq 'make') {
      $m = New-Pipe $q.name $q.sddl
      $a = [ordered]@{ error = $m.Error; sddl = $null }
      if ($m.Error -eq 0) { $a.sddl = Add-Pipe $q.id $m }
    } elseif ($q.op -ceq 'tries') {
      $a = [ordered]@{ made = 0; errors = $errors }
      for ($i = 0; $i -lt $q.count; $i++) {
        $m = New-Pipe $q.name $q.sddl
        if ($m.Error -eq 0) { $a.made++; $m.Pipe.Dispose() } else { $errors["$($m.Error)"] = 1 + $(if ($errors.Contains("$($m.Error)")) { $errors["$($m.Error)"] } else { 0 }) }
      }
    } elseif ($q.op -ceq 'until') {
      $a = [ordered]@{ error = -1; tries = 0; errors = $errors; sddl = $null }
      $end = [DateTime]::UtcNow.AddMilliseconds($q.ms)
      while ([DateTime]::UtcNow -lt $end) {
        $m = New-Pipe $q.name $q.sddl
        $a.error = $m.Error
        if ($m.Error -eq 0) { $a.sddl = Add-Pipe $q.id $m; break }
        $a.tries++
        $errors["$($m.Error)"] = 1 + $(if ($errors.Contains("$($m.Error)")) { $errors["$($m.Error)"] } else { 0 })
        [Threading.Thread]::Sleep(10)
      }
    } elseif ($q.op -ceq 'bytes') {
      $a = Read-Pipe $pipes[$q.id] $q.ms
    } elseif ($q.op -ceq 'drop') {
      $pipes[$q.id].Pipe.Dispose()
      $pipes.Remove($q.id)
      $a = [ordered]@{ dropped = $true }
    } else { throw 'unknown request' }
  } catch { $a = [ordered]@{ failed = "$($_.Exception.Message)" } }
  [Console]::Out.WriteLine(($a | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}
