/**
 * 路径隔离的两条真实误报（用户 2026-12-12 连续贴出的两条命令）。
 *
 * 1. `cmd /c "findstr /C:\"X\" C:\Windows\INF\*.inf 2>nul"`
 *    —— 拦是对的（C:\Windows 在工作区外），但**报出来的路径**是
 *    `C:\Windows\INF\*.inf 2>nul`：重定向被粘进了路径，说明扫描器把 `\"` 当成了字符串结束。
 * 2. 同一台机器上 `cmd /c fix-reader.cmd` 明明文件就在 cwd 里却提示「不是内部或外部命令」，
 *    因为 VS Code 给扩展宿主设了 `NoDefaultCurrentDirectoryInExePath`，要有 `.\` 才能找到。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { absoluteScriptCommand } from '../agent/commandHints';
import { commandPathViolation } from '../agent/commandPaths';
import { pathRewriteSuggestion } from '../agent/toolExecutor';

const roots = [process.platform === 'win32' ? 'C:\\repo\\app' : '/repo/app'];

test('ssh 的远端命令不算本地路径（`~` / `/var/www` 不再被拦）', () => {
  /*
   * 用户 2026-12-12 连贴三次的现场：
   *   ssh … root@8.148.82.87 "pwd; ls -la ~ | head -40"        → 拦成「引用 HOME」
   *   ssh … "find /var/www/bio-zhiyan.com -name '*.conf'"      → 拦成「路径不在工作区」
   * 这两处都在**远端**执行，跟本机隔离无关。
   */
  const home = 'ssh -i "tmp\\dongle\\keys\\bio-zhiyan" -o StrictHostKeyChecking=no root@8.148.82.87 "pwd; ls -la ~ | head -40"';
  assert.equal(commandPathViolation(home, roots, roots[0]), undefined, `远端 ~ 不该被拦：${home}`);

  const remote = String.raw`ssh root@host "find /var/www/bio-zhiyan.com -maxdepth 2 -name '*.conf'"`;
  assert.equal(commandPathViolation(remote, roots, roots[0]), undefined, '远端 /var/www 不该被拦');

  // 但 `-i` 指向的私钥是**本地**文件，照旧校验。
  const keyOutside = String.raw`ssh -i "C:\Users\me\.ssh\id_ed25519" root@host "ls"`;
  assert.ok(commandPathViolation(keyOutside, roots, roots[0]), '本地私钥仍在工作区外时仍要拦');
});

test('改写建议不碰远端命令里的路径（否则会把远端路径改成本机路径）', () => {
  const command = 'ssh root@host "ls -la ~; cat /tmp/x.log"';
  const suggestion = pathRewriteSuggestion(command, roots, roots[0]);
  assert.doesNotMatch(suggestion, /tmp\\x\.log|tmp\/x\.log/, `不能把远端 /tmp 改成本机 tmp（实际：${suggestion}）`);
  assert.equal(suggestion.includes(roots[0]!), false, '建议里不该出现工作区路径');
});

test('kubectl / docker 的 `--` 之后也是远端命令', () => {
  assert.equal(commandPathViolation('kubectl exec pod -- cat /etc/hosts', roots, roots[0]), undefined);
  assert.equal(commandPathViolation('docker exec box -- ls -la /var/log', roots, roots[0]), undefined);
  // `kubectl cp` 的本地一侧仍要校验
  assert.ok(commandPathViolation(process.platform === 'win32' ? 'kubectl cp C:\\Windows\\win.ini pod:/tmp/win.ini' : 'kubectl cp /etc/passwd pod:/tmp/x', roots, roots[0]));
});

test('scp 只放行 `host:` 之后的那一段', () => {
  const remoteOnly = String.raw`scp -i key root@host:/var/www/x.txt .`;
  assert.equal(commandPathViolation(remoteOnly, roots, roots[0]), undefined, '远端一侧的 /var/www 不该被拦');
  const localOutside = String.raw`scp -i key /etc/passwd root@host:/tmp/x`;
  assert.ok(commandPathViolation(localOutside, roots, roots[0]), '本地一侧仍在工作区外时要拦');
});

test('ssh 的无值开关不能把 host 当成选项值（否则远端区间算错）', () => {
  /*
   * 真实风险：`-v` / `-q` / `-t` 这类开关**不跟值**。如果把它们当成「需要值」，
   * 目标主机会被当成本选项的值，远端命令区间就从错的位置开始，`~` 又会被拦。
   */
  const verbose = 'ssh -v root@host "ls -la ~"';
  assert.equal(commandPathViolation(verbose, roots, roots[0]), undefined, '`-v` 之后仍是 host');
  const quiet = 'ssh -q -T root@host "cat /etc/hosts"';
  assert.equal(commandPathViolation(quiet, roots, roots[0]), undefined, '`-q`/`-T` 都是开关');
  // `-p 2222` 这种真带值的仍要跳过它的值
  const port = 'ssh -p 2222 root@host "ls ~"';
  assert.equal(commandPathViolation(port, roots, roots[0]), undefined, '`-p 2222` 的 2222 不是 host');
});

test('scp 远端一侧带引号时也按正确位置遮罩', () => {
  // 引号会让 token 的原文长度与去引号后的文本长度不同，早先按文本长度算偏移会错位。
  const command = `scp -i key root@host:"/var/www/x.txt" ./x.txt`;
  assert.equal(commandPathViolation(command, roots, roots[0]), undefined, '带引号的远端路径不该被拦');
});

test('cmd /c 里的转义引号：报出来的路径不带重定向', () => {
  const command = String.raw`cmd /c "findstr /S /I /M /C:\"SmcCx0102\" C:\Windows\INF\*.inf 2>nul"`;
  const violation = commandPathViolation(command, roots, roots[0]);
  assert.ok(violation, '工作区外的系统目录仍要拦');
  assert.match(violation!, /C:\\Windows\\INF\\\*\.inf/);
  assert.doesNotMatch(violation!, /2>nul/, `重定向不能粘进路径（实际：${violation}）`);
});

test('转义引号不会让工作区内的路径被误拦', () => {
  const inner = roots[0];
  const command = String.raw`cmd /c "findstr /C:\"needle\" ${inner}\docs\a.txt 2>nul"`;
  assert.equal(commandPathViolation(command, roots, inner), undefined);
});

test('cmd 找不到当前目录里的脚本：改写成 .\\name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hwchat-cmd-'));
  writeFileSync(join(dir, 'fix-reader.cmd'), '@echo off\r\necho ok\r\n', 'utf8');
  const fixed = absoluteScriptCommand('cmd /c fix-reader.cmd 2>&1', dir, (p) => p.endsWith('fix-reader.cmd'));
  assert.ok(fixed, '要能认出「当前目录里确实有这个脚本」');
  assert.equal(fixed!.command.trim(), 'cmd /c .\\fix-reader.cmd 2>&1');
  assert.equal(fixed!.replaced, 'fix-reader.cmd');
});

test('不是当前目录里的文件就不改（不能瞎修）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hwchat-cmd2-'));
  assert.equal(absoluteScriptCommand('cmd /c nothing-here.cmd', dir, () => false), undefined);
});

test('已经带 .\\ 或绝对路径的不再重复改', () => {
  const onlyCmd = (p: string): boolean => p.endsWith('.cmd');
  assert.equal(absoluteScriptCommand('cmd /c .\\fix-reader.cmd', 'C:\\x', onlyCmd), undefined);
  assert.equal(absoluteScriptCommand('cmd /c "C:\\x\\fix-reader.cmd"', 'C:\\x', onlyCmd), undefined);
});
