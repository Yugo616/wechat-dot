import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { windowsCloseBrowserScript } from '../src/dot/browser';

test('Windows browser exit tolerates a vanished process but reports one that remains alive', { skip: process.platform !== 'win32' }, async () => {
  const fixture = `
    function Get-CimInstance { [pscustomobject]@{ CommandLine = '--user-data-dir=' + $env:WECHAT_DOT_BROWSER_PROFILE; ProcessId = 123 } }
    function Get-Process {
      if ($script:stopped -and !$script:remains) { return }
      $p = [pscustomobject]@{ HasExited = $false }
      $p | Add-Member ScriptMethod CloseMainWindow { return $false }
      $p | Add-Member ScriptMethod Refresh {}
      $p | Add-Member ScriptMethod Dispose {}
      return $p
    }
    function taskkill { $script:stopped = $true; $global:LASTEXITCODE = 128 }
  `;
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath')), WECHAT_DOT_BROWSER_PROFILE: 'fixture profile' };
  const run = (remains: boolean) => promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$script:remains = $${remains}; ${fixture}\n${windowsCloseBrowserScript}`], { env, windowsHide: true });
  await run(false);
  await assert.rejects(run(true), /Dedicated browser is still running/);
});
