import { basename, join, resolve } from 'node:path';

/**
 * `cd <目录>` 失败时，判断「是不是已经在那个目录里了」。
 *
 * 现场（用户 2026-11-04）：
 *
 *     cd "Personal Workstation OS" && grep -n … package.json
 *     → /bin/sh: line 0: cd: Personal Workstation OS: No such file or directory
 *
 * 这条命令的 cwd 本来就是 `…/Personal Workstation OS`（本次对话的项目根），
 * 于是 `cd` 去找它**下面**的同名子目录，当然不存在。宿主比模型更清楚当前 cwd，
 * 直接把「你已经在这里了」说出来，比让它换个写法再猜一次便宜。
 */
export function selfNestedCdHint(command: string, cwd: string | undefined, output: string): string | undefined {
  if (!cwd) return undefined;
  const segments = command.split(/&&|\|\||[;|\n]/);
  const own = basename(resolve(cwd));
  if (!own) return undefined;
  for (const segment of segments) {
    const match = /^\s*cd\s+(?:'([^']+)'|"([^"]+)"|([^\s&;|]+))\s*$/.exec(segment);
    if (!match) continue;
    const target = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!target) continue;
    const last = target.replace(/[/\\]+$/, '').split(/[/\\]/).pop();
    if (last !== own) continue;
    // 只有「真的因为这个 cd 失败了」才算：避免把无关的失败也解释成路径问题。
    if (!output.includes(`cd: ${target}:`) && !output.includes(`cd: ${own}:`)) continue;
    return own;
  }
  return undefined;
}

export interface StrippedCd {
  /** 去掉多余 `cd` 之后真正要执行的命令。 */
  command: string;
  /** 被去掉的那段 `cd <目标>`；没去掉时为 undefined。 */
  removed?: string;
}

/**
 * 去掉「`cd` 到自己所在目录」这种多余前缀。
 *
 * 现场（用户 2026-11-04，第二次贴回同一条失败）：
 *
 *     cd "Personal Workstation OS" && grep -n … package.json
 *     → /bin/sh: line 0: cd: Personal Workstation OS: No such file or directory
 *
 * 这条命令的 cwd 本来就是 `…/Personal Workstation OS`，模型的意图就是「在这个项目里执行」，
 * 那个 `cd` 是纯粹的噪声。只提示不处理的话，模型要再跑一轮；直接执行原命令又必然失败。
 * 所以：**只在能百分百确定它是噪声时**把它去掉 ——
 *   1. 命令以 `cd <单个参数>` 开头，且后面还有别的命令（`&& rest`）；
 *   2. 该参数按 cwd 解析**不存在**（真的没有这个子目录）；
 *   3. 该参数的最后一段 == cwd 的 basename（即「想进的就是当前目录」）。
 * 三条缺一不可；被去掉什么会写进工具结果，不偷偷改。
 */
export function stripRedundantLeadingCd(
  command: string,
  cwd: string,
  exists: (candidate: string) => boolean,
): StrippedCd {
  const match = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s&;|]+))\s*(?:&&|;|\n)\s*([\s\S]+)$/.exec(command);
  if (!match) return { command };
  const target = (match[1] ?? match[2] ?? match[3] ?? '').trim();
  const rest = match[4] ?? '';
  if (!target || !rest.trim()) return { command };
  // 变量、命令替换、通配符：静态算不出目标，一律不碰。
  if (/[$`*?]/.test(target)) return { command };
  if (exists(resolve(cwd, target))) return { command };
  const last = target.replace(/[/\\]+$/, '').split(/[/\\]/).pop();
  if (!last || last !== basename(resolve(cwd))) return { command };
  return { command: rest.trim(), removed: target };
}

/**
 * 环境类失败的确定性提示：**命令没错，环境缺东西**。
 *
 * 现场（用户 2026-11-05，连着两条）：
 *
 *     /bin/sh: timeout: command not found          （macOS 自带没有 GNU timeout）
 *     screencapture: capture error 这项操作无法完成  （屏幕录制没有授权）
 *
 * 这两条都不是「命令写错了」，但工具只把 stderr 原样还回去，模型只能换个写法再撞一次。
 * 环境事实是静态可判的，直接说出来能省掉好几轮。
 */
export interface EnvironmentHint {
  /** i18n 键，只描述**事实与做法**。 */
  key: string;
  values?: Record<string, string | number>;
}

/**
 * Windows 的 cmd 不认识 PowerShell cmdlet 时的提示。
 *
 * `'Out-String' 不是内部或外部命令` / `'Out-String' is not recognized as an internal
 * or external command`：说明这条命令用了 cmdlet，但整条仍被 cmd 解析。
 * 最常见的两种成因：① 与 cmd 专属串联（`&` / `&&` / `||`）混写 —— 那种写法 cmd 和
 * PowerShell 都不可能全对；② 依赖 `%VAR%` 展开（PowerShell 不认），只能留在 cmd。
 * 两种情况都给出做法，别只报事实。
 */
const POWER_SHELL_CMDLET_NAME = /^(?:Get|Set|New|Remove|Add|Copy|Move|Rename|Start|Stop|Select|Where|ForEach|Sort|Group|Measure|Test|Join|Split|Resolve|Invoke|ConvertTo|ConvertFrom|Out|Write|Clear|Wait|Update|Enable|Disable|Import|Export|Install|Uninstall|Push|Pop|Format|Tee|Compare|Expand)-[A-Za-z]/;

function powerShellCmdletInCmd(output: string, platform: string): string | undefined {
  if (platform !== 'win32') return undefined;
  const match = /'([A-Za-z][\w-]*)'\s*(?:不是内部或外部命令|is not recognized as an internal or external command)/i.exec(output);
  const name = match?.[1];
  return name && POWER_SHELL_CMDLET_NAME.test(name) ? name : undefined;
}

/** macOS / Linux 的 `timeout` 存在性差异（只看命令文本，不探测系统路径）。 */
export function commandEnvironmentHint(command: string, output: string, platform: string = process.platform): EnvironmentHint | undefined {
  const text = `${command}\n${output}`;
  // `timeout: command not found` / `timeout：未找到命令`：GNU coreutils 在 macOS 上默认不存在。
  if (/(?:^|\s)timeout[:：]\s*(?:command not found|未找到命令|not found)/i.test(text)
    || /\btimeout: command not found\b/i.test(text)) {
    if (platform === 'darwin') return { key: 'tool.runCommand.noTimeoutMac' };
    return { key: 'tool.runCommand.noTimeout' };
  }
  /*
   * `screencapture -v` 失败几乎只有一个原因：运行它的进程没有「屏幕录制」权限。
   * 实测（2026-11-05，macOS 15）未授权时输出 `screencapture: capture error 这项操作无法完成`，
   * 而且**不会**自动弹权限请求 —— 必须手动到「系统设置 → 隐私与安全性 → 屏幕录制」勾选。
   */
  if (/screencapture\b/.test(command) && /capture error|无法完成|could not create image/i.test(output)) {
    return { key: 'tool.runCommand.screenCapturePermission' };
  }
  const cmdlet = powerShellCmdletInCmd(output, platform);
  if (cmdlet) return { key: 'tool.runCommand.powerShellCmdlet', values: { name: cmdlet } };
  /*
   * `pnpm` 在 Windows 上是 `pnpm.ps1` → corepack → `node_modules/corepack/dist/pnpm.js`。
   * Node 安装时没勾选 corepack（或用 nvm 换过版本）就会出现
   * `Cannot find module 'C:\Program Files\nodejs\node_modules\corepack\dist\pnpm.js'`。
   * 这不是项目的问题，换 `npm run <script>`、`npx pnpm …` 都行 —— 直接说出来。
   */
  if (/corepack[\\/]dist[\\/]pnpm\.js/i.test(output) && /Cannot find module/i.test(output)) {
    return { key: 'tool.runCommand.corepackMissing' };
  }
  return undefined;
}

/**
 * cmd 找不到「当前目录里的脚本」——把它改写成 `.\name`。
 *
 * 实测（用户实况 2026-12-12，审计日志原文）：
 *
 *   14:09:5x  write_file  → 创建 www.bio-zhiyan.com/tmp/dongle/fix-reader.cmd   ✔
 *   14:09:5x  run_command → `cmd /c fix-reader.cmd 2>&1`  → 退出码 1：「不是内部或外部命令」
 *   14:09:5x  run_command → `cmd /c ".\fix-reader.cmd" 2>&1` → 退出码 0（同一个 cwd）
 *
 * 文件确实在 cwd 里、cwd 也确实对，差别只有一个 `.\`。原因是 VS Code 给扩展宿主设了
 * `NoDefaultCurrentDirectoryInExePath`（避免从当前目录误执行同名程序），于是 cmd.exe
 * **不再搜索当前目录**：裸名字必然找不到，写成 `.\name` 才行。
 *
 * 模型连撞两轮才想明白。宿主比它清楚这件事，直接把命令改对再跑一次，
 * 并在结果里说明为什么这么改了。
 *
 * 只改**命令位置**上的裸名字（行首 / `&&` / `||` / `&` / `|` / `cmd /c` / `call` 之后），
 * 且必须确认 cwd 里真有这个文件（`.cmd` / `.bat` / `.exe` / `.com`），不猜。
 */
export function absoluteScriptCommand(
  command: string,
  cwd: string,
  exists: (path: string) => boolean,
  platform: string = process.platform,
): { command: string; replaced: string } | undefined {
  if (platform !== 'win32') return undefined;
  const source = String(command ?? '');
  if (!source.trim()) return undefined;
  let replaced = '';
  /**
   * 把一段命令（`&&` / `||` / `|` / `;` 之间的一段）的**命令位置**改成 `.\name`。
   *
   * 只认「这一段开头、可选地再往里看一层 `cmd /c` / `call`」的那个名字：
   * 带路径分隔符（`.\x`、`C:\x`、`/x`）的一律不动，免得把已经正确的命令改坏。
   */
  const fixSegment = (segment: string): string => {
    const leading = segment.match(/^\s*/)?.[0] ?? '';
    const body = segment.slice(leading.length);
    const nested = body.match(/^(cmd(?:\.exe)?\s+\/[a-z]\s+|call\s+)/i);
    const prefix = nested ? nested[1]! : '';
    const rest = nested ? body.slice(prefix.length) : body;
    const head = rest.match(/^([^\s&|;]+)/)?.[1] ?? '';
    if (!head) return segment;
    if (/[\\/:]/.test(head)) return segment;
    if (SHELL_KEYWORDS.has(head.toLowerCase())) return segment;
    const candidates = /\.[a-z0-9]+$/i.test(head)
      ? [head]
      : [`${head}.cmd`, `${head}.bat`, `${head}.exe`, `${head}.com`];
    const hit = candidates.find((name) => {
      try {
        return exists(join(cwd, name));
      } catch {
        return false;
      }
    });
    if (!hit) return segment;
    replaced = hit;
    return `${leading}${prefix}.\\${rest}`;
  };
  // 只按 `&&` / `||` / `|` / `;` 切：单字符 `&` 会切坏 `2>&1` 这类重定向。
  const next = source
    .split(/(&&|\|\||\||;)/)
    .map((piece, index) => (index % 2 === 1 ? piece : fixSegment(piece)))
    .join('');
  if (!replaced) return undefined;
  return { command: next, replaced };
}

/** 这些是 shell 自己的关键字 / 内建命令，永远不该被补成 `.\x`。 */
const SHELL_KEYWORDS = new Set([
  'cmd', 'call', 'start', 'echo', 'cd', 'chdir', 'set', 'setlocal', 'if', 'for', 'goto', 'exit',
  'type', 'dir', 'copy', 'move', 'del', 'ren', 'mkdir', 'md', 'rd', 'rmdir', 'cls', 'pause',
  'powershell', 'pwsh', 'rem', 'title', 'pushd', 'popd', 'where', 'find', 'findstr',
]);
