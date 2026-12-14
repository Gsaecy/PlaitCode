/**
 * 工作区之外的「额外可访问目录」（`hwchat.extraRoots`）。
 *
 * 现场（用户 2026-12-12）：agent 要读 `C:\Users\11427\ssh-key-launcher\usbkey-watcher.ps1`
 * 和 `C:\Windows\INF\*.inf`，被路径隔离直接拒掉，而这两类目录本来就不该搬进仓库。
 * 用户只能把整个目录加成工作区文件夹，那会把无关文件塞进每个对话的上下文。
 *
 * 现在有一个显式设置：默认空（仍然严格工作区内），填了就与工作区根同等对待。
 * 归一化在这里执行，直接验证「错的值不会悄悄把权限开到别处」。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeRootList } from '../core/settings';

const win = process.platform === 'win32';

test('extraRoots：只收绝对路径，相对路径一律丢掉', () => {
  const roots = normalizeRootList(win
    ? ['C:\\Users\\me\\scripts', 'relative/path', '.\\again', 'C:relative']
    : ['/home/me/scripts', 'relative/path', './again']);
  assert.equal(roots.length, win ? 1 : 1);
  assert.ok(roots[0]!.includes('scripts'));
});

test('extraRoots：去重、去尾部分隔符、去引号', () => {
  const value = win
    ? ['"C:\\Users\\me\\scripts\\"', 'c:/users/me/scripts', 'C:\\Users\\me\\scripts']
    : ['"/home/me/scripts/"', '/home/me/scripts', '/home/me/scripts/'];
  const roots = normalizeRootList(value);
  assert.equal(roots.length, 1, `同一个目录只能算一处（实际：${roots.join('|')}）`);
});

test('extraRoots：拒绝整个盘 / 根目录（那是「全放开」，不是「加一个目录」）', () => {
  // 盘根 / 文件系统根一律不生效；网络共享目录是个具体目录，允许（由用户显式添加）。
  assert.deepEqual(normalizeRootList(win ? ['C:\\', '/'] : ['/', 'C:\\']), []);
});

test('extraRoots：字符串写法也认（逗号 / 换行分隔）', () => {
  const raw = win ? 'C:\\a\\b\nC:\\c\\d' : '/a/b\n/c/d';
  assert.equal(normalizeRootList(raw).length, 2);
});

test('extraRoots：空值与异常输入不会抛', () => {
  assert.deepEqual(normalizeRootList(undefined), []);
  assert.deepEqual(normalizeRootList(null), []);
  assert.deepEqual(normalizeRootList([null, 42, {}, '']), []);
});

test('接线：路径解析与命令守卫都从同一个根目录列表取（否则会出现「能读不能跑」）', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync('src/agent/toolExecutor.ts', 'utf8');

  // 唯一的根目录列表要并入额外目录。
  const helper = source.slice(source.indexOf('function workspaceRoots('), source.indexOf('function directoryRank('));
  assert.match(helper, /readSettings\(\)\.extraRoots/, 'workspaceRoots 必须并入 hwchat.extraRoots');
  assert.match(helper, /existsSync\(extra\)/, '不存在的目录不能生效');

  // 路径解析必须走这个列表，不能再自己读一遍 workspaceFolders —— 那正是
  // 「额外目录对命令有效、对读文件无效」的成因。
  const resolvePath = source.slice(source.indexOf('private async resolvePath('), source.indexOf('private async sensitiveGuard('));
  assert.match(resolvePath, /workspaceRoots\(\)/, 'resolvePath 必须用共享的根目录列表');
  const resolveCode = resolvePath.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(resolveCode, /vscode\.workspace\.workspaceFolders/, '代码里不得再自己取一遍（注释里提到可以）');

  // 「我能去哪」也要列出来，否则模型会一直以为那里越界。
  const listRoots = source.slice(source.indexOf('private async listWorkspaceRoots('), source.indexOf('private async listDirectory('));
  assert.match(listRoots, /workspaceRoots\(\)/);
  assert.match(listRoots, /workspaceRootExtraTag/, '额外目录要有标记');
});
