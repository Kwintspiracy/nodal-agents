#!/usr/bin/env node
// expect-powershell-language-mode.mjs — the language mode a NEW Windows
// PowerShell starts in, checked before the tests that rely on it (#1217).
//
// The CI Windows job `constrained-language` sets PowerShell's constrained
// language mode for the machine, then runs the permission reader's and
// writer's tests. If the setting did not take, those tests would pass in full
// language and prove nothing: this step makes the job red instead.
//
// Usage: node scripts/expect-powershell-language-mode.mjs ConstrainedLanguage

import { execFileSync } from 'node:child_process';
import { win32 } from 'node:path';

const expected = process.argv[2];
if (!expected) {
  console.error('Usage: expect-powershell-language-mode.mjs <FullLanguage|ConstrainedLanguage>');
  process.exit(2);
}
const powershell = win32.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const mode = execFileSync(
  powershell,
  ['-NoProfile', '-NonInteractive', '-Command', '$ExecutionContext.SessionState.LanguageMode'],
  { encoding: 'utf8', windowsHide: true },
).trim();
console.log(`A new Windows PowerShell starts in: ${mode}`);
if (mode !== expected) {
  console.error(`Expected ${expected}: the tests that follow would prove nothing.`);
  process.exit(1);
}
