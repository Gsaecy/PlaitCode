/**
 * 把局域网同步接到 VS Code：读设置、拼本机身份、注册命令与状态栏、写账本文件。
 *
 * 设计目标（用户 2026-11-23）：「需要傻瓜式的简化使用」。
 * 所以对外的**唯一必点项**是一个状态栏按钮 / 一个命令：
 *
 *   点一下 → 附近有队友就直接连上（对方点一次「允许」）→ 没有队友就自己待命，
 *   另一台也点同一个按钮即可。
 *
 * 配对码、IP、主机/从机这些词都不再出现在正常流程里；它们只在「高级」命令里保留，
 * 给需要固定码或跨网段的用户用。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import * as vscode from 'vscode';
import { ALIGNMENT_FILE, type SyncPeer } from './lanProtocol';

/** 团队群记录文件（与对齐账本并列，一个记状态、一个记过程）。 */
const TRANSCRIPT_FILE = 'docs/TEAM-CHAT.md';
import { LanSyncService, defaultDeviceName, defaultDeviceSeed, defaultPlatform, lanAddresses, parseInviteText, peerIdFor, type LanSyncBridge } from './lanSync';
import { normalizeRepoUrl } from './projectRef';
import { GroupPanel } from '../views/groupPanel';
import { MobilePanel } from '../views/mobilePanel';
import { RelayPhonePanel } from '../views/relayPhonePanel';
import { RelayClient, enrollRelayDevice, notifyRelay } from './relayClient';
import { tt } from '../core/i18n';
import { buildPairingText, deriveKeys, newPairingSecret, parsePairingText } from './relayCrypto';
import { quickStart } from './collabSetup';
import { createHandoffKeyPair, type HandoffKeyPair } from './handoffCrypto';
import { handoffRound, registerHandoffKey } from './handoffClient';

export interface LanSetupOptions {
  context: vscode.ExtensionContext;
  output: vscode.LogOutputChannel;
  chat: {
    setLanSync(service: LanSyncService | undefined): void;
    /** 停掉当前正在跑的一轮（有更新的用户消息时用）。 */
    stop?(): void;
    runSyncRequirement(requirement: import('./lanProtocol').SyncRequirement, options?: { readOnly?: boolean }): Promise<boolean>;
    runSyncNote(note: import('./lanProtocol').SyncNote): Promise<boolean>;
    /**
     * 把对端的一条内容显示进「团队任务」对话（只显示，不跑模型）。
     *
     * 用户 2026-11-26：「macOS 的消息，团队窗口 Windows 显示已读，但团队任务对话框
     * 实际没有 macOS 的新消息进去。」根因是群发言与队友消息走了两条路，只有后者进对话。
     */
    appendPeerLine(line: import('./lanProtocol').PeerLine): Promise<void>;
    /** 群窗口里发一句话（需求或回答），由面板决定走哪条路径。 */
    sendGroupMessage(
      text: string,
      assignee?: { id: string; name: string },
      attachmentIds?: readonly string[],
      requirementId?: string,
    ): Promise<void>;
    /** 群窗口里的附件：按普通对话框的规则解析并暂存（图片 → 视觉内容）。 */
    stageGroupAttachment(file: { name: string; mimeType: string; dataBase64: string }): Promise<{
      ok: boolean;
      id?: string;
      name?: string;
      kind?: string;
      reason?: string;
    }>;
    /** 另一台在群里的问句：本机也答一句（群里两个 agent 各报各的）。 */
    answerRemoteGroupChat(body: string): Promise<void>;
    /** 中继上收到甲方需求：开跑但不再广播；跑没跑起来都要回执。 */
    runRelayedUserRequirement(
      text: string,
      onOutcome?: (outcome: { ok: boolean; reasonKey?: string; vars?: Record<string, string | number> }) => void,
      onFinished?: (result: { ok: boolean; summary: string; files: string[] }) => void,
    ): Promise<void>;
    /** 手机发来的远程控制（改权限档位 / 改步数 / 中止 / 查状态）。 */
    applyRemoteControl(input: {
      action: 'preset' | 'steps' | 'stop';
      preset?: import('./lanProtocol').RemotePreset;
      steps?: number;
    }): Promise<{ ok: boolean; message: string }>;
    /** 停掉「群里的那轮活」（团队任务对话），不受用户当前看的是哪条对话影响。 */
    stopTeamTask(): Promise<{ ok: boolean; message: string }>;
    /** 手机界面上要显示的「真实生效值」，不是手机自己猜的。 */
    remoteControlState(): Promise<{
      preset: import('./lanProtocol').RemotePreset;
      steps: number;
      running: boolean;
    }>;
    /**
     * 语音输入：开一个只给本机浏览器用的一次性页面，识别结果回填到对应面板。
     *
     * webview 没有麦克风权限（用户 2026-11-25：「语音输入失败: not-allowed」），
     * 所以语音识别必须放到真实浏览器里做。
     */
    startVoiceInput(target?: 'chat' | 'group'): Promise<void>;
    /** 群窗口怎么收语音文字（panel 之间不互相持有，靠这一条接线）。 */
    registerGroupVoiceSink(sink: (text: string, live: boolean) => void, focus?: () => void, state?: (active: boolean) => void, setup?: (phase: 'installing' | 'ready' | 'failed') => void): void;
  };
  version: string;
}

export interface LanSetupResult {
  service: LanSyncService;
  disposables: vscode.Disposable[];
}

/** 本机身份：同一台机器每次都得到同一个 id，换机才不同。 */
export function localPeer(input: {
  deviceName: string;
  version: string;
  project: string;
  /**
   * 下面这些以前**被这个工厂丢掉了**：调用方明明传了，函数签名里没有，
   * 于是对端永远收不到 `projects` / `projectRepos` / `login` ——
   * 表现就是「192.168.0.8 还没有上报它的项目列表」永远成立，
   * 「同一个 GitHub 账号」的判断也永远是空。
   */
  repo?: string;
  login?: string;
  projects?: readonly string[];
  projectRepos?: readonly string[];
}): SyncPeer {
  const platform = defaultPlatform();
  const custom = input.deviceName.trim();
  const name = custom || defaultDeviceName();
  return {
    // id 用**旧格式的种子**，升级不换身份；名字变了只是显示变了。
    id: peerIdFor(`${custom || defaultDeviceSeed()}:${platform}`),
    name,
    platform,
    project: input.project,
    version: input.version,
    ...(input.repo ? { repo: input.repo } : {}),
    ...(input.login ? { login: input.login } : {}),
    ...(input.projects?.length ? { projects: [...input.projects] } : {}),
    ...(input.projectRepos?.length ? { projectRepos: [...input.projectRepos] } : {}),
  };
}

function setting<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration('hwchat').get<T>(key, fallback);
}

/** 当前工作区目录（多根工作区取第一个，和「项目根」的口径一致）。 */
function workspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/**
 * 命令是否真的注册过。
 *
 * 「点了没反应」第一嫌疑就是命令不存在（装的是旧版本）。
 * VS Code 没有公开的「列已注册命令」API，所以用 getCommands 找一遍。
 */
async function hasCommand(id: string): Promise<boolean> {
  try {
    const all = await vscode.commands.getCommands(true);
    return all.includes(id);
  } catch {
    return false;
  }
}

export async function setupLanSync(options: LanSetupOptions): Promise<LanSetupResult> {
  const { context, output, chat } = options;
  let deviceName = setting('lanSync.deviceName', '');
  /** 跨网中继客户端（没加入频道时是 undefined）。 */
  let relay: RelayClient | undefined;
  /** 频道密钥：SecretStorage 是异步的，这里缓存一份，供同步拼手机链接用。 */
  let relayKey = '';
  const relaySecretKey = 'hwchat.relay.secret';
  /** 企业身份模式下的设备令牌（SecretStorage，不进 settings.json）。 */
  let relayDeviceToken = '';
  const relayDeviceTokenKey = 'hwchat.relay.deviceToken';
  /** 频道密钥交接用的本机密钥对（私钥只在 SecretStorage 里）。 */
  const relayHandoffKeyKey = 'hwchat.relay.handoffKey';
  let handoffKeys: HandoffKeyPair | undefined;
  /**
   * 本机 GitHub 登录名。
   *
   * 用 VS Code 自带的 GitHub 登录（不需要我们自己的服务器），
   * 拿不到就留空 —— 只是少了「同账号」这一层判断，不阻塞协作。
   */
  let githubLogin = '';
  /** 本机选中的协作项目（空=用工作区文件夹名）。 */
  let collabProjectName = '';
  /** 本机所有工作区文件夹名。 */
  const projects = (): string[] => (vscode.workspace.workspaceFolders ?? [])
    .map((folder) => basename(folder.uri.fsPath))
    .filter(Boolean);

  /*
   * 读项目的 GitHub 仓库地址 —— 这是**项目唯一 ID**。
   *
   * 直接解析 `.git/config`，不起子进程：子进程只能由命令执行器派生
   * （审批与审计都在那里）。读不到就返回空串，调用方退回按文件夹名比较。
   */
  const repoOfFolder = (folderPath: string): string => {
    try {
      const dotGit = join(folderPath, '.git');
      let gitDir = dotGit;
      // worktree / 子模块里 `.git` 是一个文件，内容是 `gitdir: <路径>`。
      if (existsSync(dotGit) && !statSync(dotGit).isDirectory()) {
        const pointer = readFileSync(dotGit, 'utf8').trim();
        const match = pointer.match(/^gitdir:\s*(.+)$/i);
        if (!match?.[1]) return '';
        gitDir = isAbsolute(match[1]) ? match[1] : join(folderPath, match[1]);
      }
      const config = readFileSync(join(gitDir, 'config'), 'utf8');
      // 只取 [remote "origin"] 段里的 url。
      const section = config.split(/^\[/m).find((chunk) => /^remote\s+"origin"\]/i.test(chunk));
      if (!section) return '';
      const url = section.match(/^\s*url\s*=\s*(.+)$/im)?.[1]?.trim() ?? '';
      return normalizeRepoUrl(url);
    } catch {
      return '';
    }
  };
  /**
   * 默认协作项目：**当前正在编辑的文件所在文件夹**。
   *
   * 多根工作区里 `workspaceFolders[0]` 往往是列表里的第一个，
   * 和用户「我正在做哪个项目」没关系 —— 那正是两台默认到不同项目的原因。
   */
  const activeFolder = (): { name: string; path: string } | undefined => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) return undefined;
    const active = vscode.window.activeTextEditor?.document.uri.fsPath;
    if (active) {
      const hit = folders.find((folder) => active.startsWith(folder.uri.fsPath));
      if (hit) return { name: basename(hit.uri.fsPath), path: hit.uri.fsPath };
    }
    const first = folders[0];
    return first ? { name: basename(first.uri.fsPath), path: first.uri.fsPath } : undefined;
  };
  /** 本机每个项目的仓库地址（与 projects() 同序）。 */
  const projectRepos = (): string[] => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders.map((folder) => repoOfFolder(folder.uri.fsPath));
  };

  const bridge: LanSyncBridge = {
    peer: () => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      const picked = collabProjectName
        ? folders.find((item) => basename(item.uri.fsPath) === collabProjectName)
        : undefined;
      // 没手动选就报「当前正在编辑的项目」，两台才不会默认各指向列表第一个。
      const name = picked ? basename(picked.uri.fsPath) : collabProjectName || activeFolder()?.name;
      /*
       * 选中的协作项目不在本窗口里时，**宁可不说仓库，也不能报成当前活动文件夹的仓库**。
       *
       * 用户实况（2026-11-25）：明明两台做的都是同一个项目，对端却判定「项目不一致」，
       * 于是那一轮降成只读 —— agent 只能汇报「没有写文件那一项」。
       * 报错仓库比不报仓库更糟：对端会拿着一个错的项目 ID 去做硬比较。
       */
      const repoNow = picked
        ? repoOfFolder(picked.uri.fsPath)
        : collabProjectName ? '' : repoOfFolder(activeFolder()?.path ?? '');
      return localPeer({
        deviceName,
        version: options.version,
        project: name || 'workspace',
        ...(repoNow ? { repo: repoNow } : {}),
        ...(githubLogin ? { login: githubLogin } : {}),
        ...(projects().length ? { projects: projects() } : {}),
        ...(projectRepos().filter(Boolean).length ? { projectRepos: projectRepos().filter(Boolean) } : {}),
      });
    },
    runRequirement: (requirement, runOptions) => chat.runSyncRequirement(requirement, runOptions),    runNote: (note) => chat.runSyncNote(note),
    /**
     * 陌生设备想连进来：一个弹窗、两个按钮，这就是全部的「安全确认」。
     *
     * 用 `modal: true` 让它足够显眼（不会像普通通知一样被忽略），也是这个功能里
     * 唯一的信任决策点。点过「允许」之后会被记住，以后自动重连不再问。
     */
    approvePeer: async (peer) => {
      const answer = await vscode.window.showInformationMessage(
        `「${peer.name}」想连接这台设备，一起开发同一个 app 的另一个平台版本。允许吗？`,
        { modal: true, detail: `项目：${peer.project || '（未命名）'}\n允许后会记住，下次不再询问。` },
        '允许',
        '拒绝',
      );
      return answer === '允许';
    },
    async writeLedger(markdown: string): Promise<void> {
      const root = workspaceRoot();
      if (!root) return;
      const target = join(root, ALIGNMENT_FILE);
      try {
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, markdown, 'utf8');
      } catch (error) {
        output.warn(`[sync] 写账本失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
    /** 团队群记录：与账本一样进仓库，人和模型都能读。 */
    async writeTranscript(markdown: string): Promise<void> {
      const root = workspaceRoot();
      if (!root) return;
      const target = join(root, TRANSCRIPT_FILE);
      try {
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, markdown, 'utf8');
      } catch (error) {
        output.warn(`[sync] 写群记录失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
    /**
     * 群里有新发言：刷新团队群窗口。
     *
     * **不再往主对话里追加消息** —— 那是「信息繁杂」的来源。主对话只放本机 agent
     * 自己的工作过程；群的事在群窗口里看（一行一条、可展开），全过程另有
     * `docs/TEAM-CHAT.md`。
     */
    async onPeerLine(line) {
      /*
       * 对端的每一条发言都进「团队任务」对话（只显示、不开跑）。
       *
       * 与 `onGroupMessage` 分开：那个是「刷新群窗口 + 弹提示」，这个是「进对话存档」。
       * 失败绝不能影响同步本身 —— 群记录已经写好了，界面上至少还有团队群窗口可看。
       */
      await chat.appendPeerLine(line).catch(() => undefined);
      await groupPanel?.refresh().catch(() => undefined);
    },
    async onGroupMessage(message) {
      await groupPanel?.refresh().catch(() => undefined);
      if (message.author === 'agent' && message.phase === 'question') {
        void vscode.window
          .showInformationMessage(`乙方在等你确认需求：${message.body.slice(0, 120)}`, '打开团队群')
          .then(async (choice) => {
            if (choice) await vscode.commands.executeCommand('hwchat.lanSync.openGroup');
          });
      }
    },
    /**
     * 有人读到了群消息：把「已读」画到对应气泡下面。
     *
     * 回执不是发言，**不追加气泡、不写群记录**，只刷新面板。
     */
    async onGroupRead() {
      await groupPanel?.refresh().catch(() => undefined);
    },
    /** 对端发来的附件收齐了：把「正在接收」换成真图。 */
    async onAssetReady() {
      await groupPanel?.refresh().catch(() => undefined);
    },
    /** 有设备的 agent 状态变了：重画指示灯。 */
    async onAgentState() {
      await groupPanel?.refresh().catch(() => undefined);
    },
    /** 刚输入、还没判定完的那句话：先画出来，不等模型。 */
    onGroupPending: () => {
      void groupPanel?.refresh().catch(() => undefined);
    },
    /**
     * 另一台在群里问了一句（不是派活）：本机 agent 也要答。
     *
     * 群里两个 agent，甲方说「报数」，两台各自报自己的情况才算都在场。
     */
    onRemoteGroupChat: async (message) => {
      await chat.answerRemoteGroupChat(message.body);
    },
    /** 本机工作区里的项目名：面板用来展示和选择。 */
    localProjects: () => projects(),
    localProjectRepos: () => projectRepos(),
    localRepo: () => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      const picked = collabProjectName
        ? folders.find((folder) => basename(folder.uri.fsPath) === collabProjectName)
        : undefined;
      // 没手动选就用「当前正在编辑的项目」，而不是列表里的第一个。
      const target = picked ? picked.uri.fsPath : activeFolder()?.path;
      return target ? repoOfFolder(target) : '';
    },
    /** 本机 GitHub 登录名（拿不到就是空串，不阻塞协作）。 */
    localLogin: () => githubLogin,
    /**
     * 项目不一致：**先追问，不执行**。
     *
     * 同账号只是本机还没这个项目 → 提示去拉取/新建；
     * 不同账号 → 让用户确认要不要继续。
     */
    onProjectMismatch: (info) => {
      const lines = [
        `对方（${info.from}）在项目「${info.required}」上发来了需求，`,
        `而这台电脑当前协作的项目是「${info.local}」。`,
        '',
        info.sameAccount
          ? '两边是同一个 GitHub 账号，所以本机把这个项目拉下来就能一起做。'
          : '两边的 GitHub 账号不同，先确认一下是不是同一个项目。',
      ];
      output.warn(`[sync] ${lines.join(' ')}`);
      void vscode.window
        .showWarningMessage(
          lines.join('\n'),
          '切换到这个项目',
          info.sameAccount ? '告诉我怎么拉取' : '就当同一个项目继续',
        )
        .then(async (choice) => {
          if (choice === '切换到这个项目') {
            // 传仓库地址；`setCollabProject` 会换成本机对应的文件夹名（不认就直接拒绝）。
            await service.setCollabProject(info.required);
            void vscode.window.showInformationMessage(`已按「${info.required}」处理。请让对方重发一次需求。`);
          } else if (choice === '告诉我怎么拉取') {
            const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
            void vscode.window.showInformationMessage(
              `在本机打开 <项目根>，执行 git clone 把「${info.required}」拉下来${folder ? `（当前工作区：${folder}）` : ''}，然后重新点「启动群聊」。`,
            );
          } else if (choice) {
            // 用户认定是同一个项目：按本机项目继续，不再反复询问。
            await service.setCollabProject(info.local);
            void vscode.window.showInformationMessage('已按「同一个项目」处理，请让对方重发一次需求。');
          }
        });
    },
    /**
     * 有更新的用户消息：立刻停掉正在跑的那条。
     *
     * 多台设备、多位用户在同一个项目下发命令冲突时，只执行最新的那条。
     * 不打断旧的，两个 agent 会各做一半、改动互相覆盖。
     */
    onSuperseded: (info) => {
      output.info(`[sync] 有更新的消息（来自 ${info.from}），停止正在执行的需求 ${info.stopped}`);
      /*
       * 停的是**团队任务那一轮**，不是「用户此刻正在看的对话」。
       *
       * `chat.stop()` 只作用于当前视图里的 run —— 用户翻着别的对话时，
       * 群里那一轮根本没停，于是「新消息顶掉旧任务」实际上没发生。
       */
      void chat.stopTeamTask?.().catch((error: unknown) => {
        output.warn(`[sync] 停止旧需求失败：${error instanceof Error ? error.message : String(error)}`);
      });
      void groupPanel?.refresh().catch(() => undefined);
      refreshStatus();
    },
    /**
     * 主机没了：立刻告诉用户，别让界面继续显示「已连接」。
     *
     * 之前没有这条，主机重启或改 IP 之后，另一台会永远停在「已连接 + 旧群记录」，
     * 两台看到的群完全不一样。
     */
    onHostLost: (address) => {
      refreshStatus();
      void groupPanel?.refresh().catch(() => undefined);
      void vscode.window
        .showWarningMessage(`${address} 的连接断了。如果对方重启过 VS Code，请让对方重新点「启动群聊」，再把新的邀请码复制过来。`, '重新加入')
        .then(async (choice) => {
          if (choice === '重新加入') await vscode.commands.executeCommand('hwchat.lanSync.joinGroup');
        });
    },
    log: (line, level) => {
      if (level === 'warn') output.warn(line);
      else output.info(line);
    },
    /**
     * 手机发来的一句话：**走和群窗口完全相同的入口**。
     *
     * 判断「回答追问还是新需求」、广播、本机开跑，全都复用 `sendGroupMessage()`。
     * 如果这里另写一套，手机和电脑迟早会得出不同结论 —— 那正是最难查的一类 bug。
     */
    async onMobileMessage(text: string) {
      try {
        await chat.sendGroupMessage(text);
        output.info(`[mobile] 已转发到团队群：${text.slice(0, 80)}`);
        return { ok: true, message: '已发到团队群' };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        output.warn(`[mobile] 发送失败：${message}`);
        return { ok: false, message: `本机现在没法执行：${message}` };
      }
    },
    /** 手机上能否批准工具授权（用户可在「手机遥控」窗口里一键关掉）。 */
    canApproveFromPhone: () => setting('mobile.allowApproval', false),
    /** 自主迭代模式：谈定就开工，不等甲方确认（设置里可关）。 */
    autonomousMode: () => setting('team.autonomous', false),
    /**
     * 本机产生的每条消息 → 加密后送去中继。
     *
     * 只在「本机产生」时触发；收到对端的消息走 `ingestRelayMessage`，不会回环。
     */
    onOutgoing: async (message) => {
      /*
       * 需要批准时推一条飞书：人可能已经离开电脑，只有推送能把他叫回来。
       * 只发标题与摘要（元数据），不发命令全文。
       */
      if (message.kind === 'approval' && message.phase === 'request' && relayDeviceToken) {
        const url = relayUrl();
        if (url) {
          void notifyRelay(url, relayDeviceToken, {
            kind: 'approval',
            title: message.title,
            summary: message.summary,
            source: `${bridge.peer().name} · ${bridge.peer().project}`,
          }).then((sent) => {
            if (!sent.ok) output.warn(`[relay] 飞书通知没发出去：${sent.message}`);
          });
        }
      }
      /*
       * 没连中继时**必须如实返回失败**。
       *
       * 以前这里是 `if (!relay) return;`：消息静默消失，调用方拿不到任何信号，
       * agent 于是照着「本机已记录」回一句「已同步」—— 用户就再也没法判断谁说的是真的。
       */
      if (!relay) return { ok: false, message: '没连中继（跨网同步不可用）' };
      const result = await relay.send(message);
      if (!result.ok) output.warn(`[relay] ${result.message}`);
      return result;
    },
    /**
     * 手机发来的远程控制：改权限档位 / 改步数 / 中止当前任务。
     *
     * 手机上必须能改这些，否则 agent 一卡在"要不要允许这条命令"，
     * 用户还是得跑到电脑前点一次，"用手机指挥"就失去意义。
     */
    onRemoteControl: async (control) => {
      if (control.action === 'state') {
        service.broadcastControl(await chat.remoteControlState());
        return { ok: true, message: '已把当前设置同步给手机' };
      }
      /*
       * 另一台设备让我切项目。
       *
       * `setCollabProject` 自己会校验（本机没有这个项目就拒绝）并往群里回执，
       * 所以发起方一定能看到结果。
       */
      if (control.action === 'project') {
        if (!control.project) return { ok: false, message: '没有说明要切到哪个项目' };
        const before = service.activeProjectName();
        await service.setCollabProject(control.project, control.repo ?? '');
        const after = service.activeProjectName();
        output.info(`[sync] 远程切项目：${before || '（默认）'} → ${after || '（默认）'}`);
        return after && after !== before
          ? { ok: true, message: `已切到「${after}」` }
          : { ok: false, message: `没有切换（本机没有「${control.project}」这个项目）` };
      }
      /*
       * 甲方在团队群点了「停止执行」：本机这一轮立刻停。
       *
       * 只停**群里的那轮活**（团队任务对话），不动用户自己开的其它对话 ——
       * 群窗口那颗按钮的语义是「群里的任务停」，不是「把我所有对话都掐掉」。
       */
      if (control.action === 'stopGroup') return chat.stopTeamTask();
      const result = await chat.applyRemoteControl({
        action: control.action,
        ...(control.preset ? { preset: control.preset } : {}),
        ...(control.steps !== undefined ? { steps: control.steps } : {}),
      });
      if (result.ok) service.broadcastControl(await chat.remoteControlState());
      return result;
    },
    /**
     * 手机在群里发的需求（经中继到达）：本机开跑。
     * 不再广播 —— 中继已经发给所有设备了。
     *
     * 无论跑没跑起来，都往群里回一条 —— 手机那边看不到电脑上的弹窗，
     * 没有回执就只能盯着自己那条消息，不知道是排队中还是被拦下了。
     */
    onRelayUserMessage: (text) => chat.runRelayedUserRequirement(text, (outcome) => {
      const project = bridge.peer().project;
      const body = outcome.ok
        ? tt('notice.relayStarted', { project })
        : tt('notice.relayBlocked', {
          reason: outcome.reasonKey ? tt(outcome.reasonKey, outcome.vars ?? {}) : tt('notice.relayUnknownReason'),
        });
      output.info(`[relay] 甲方需求${outcome.ok ? '已开跑' : '未开跑'}：${body}`);
      // 失败用 blocked 而不是 result：result 会让看板把任务标成"已完成"，
      // 用户看到的却是"根本没跑"，那是假信息。
      void service.postGroup({ author: 'agent', phase: outcome.ok ? 'progress' : 'blocked', body })
        .catch((error: unknown) => output.warn(`[relay] 回执发送失败：${error instanceof Error ? error.message : String(error)}`));
    }, (result) => {
      /*
       * 跑完了：把结论送回群里。
       *
       * 手机看不到电脑屏幕，没有这一条它永远停在"已在 X 开始处理"。
       * 结论太长会刷屏，截断到 800 字；改了哪些文件单独列一行。
       */
      const head = result.ok
        ? tt('notice.relayFinished', { project: bridge.peer().project })
        : tt('notice.relayInterrupted');
      const body = [
        head,
        result.summary ? result.summary.slice(0, 800) : '',
        result.files.length ? `改动 ${result.files.length} 个文件：${result.files.slice(0, 8).join('、')}` : '',
      ].filter(Boolean).join('\n\n');
      output.info(`[relay] 甲方需求${result.ok ? '已完成' : '未完成'}：${result.files.length} 个文件`);
      void service.postGroup({ author: 'agent', phase: result.ok ? 'result' : 'blocked', body })
        .catch((error: unknown) => output.warn(`[relay] 结果回传失败：${error instanceof Error ? error.message : String(error)}`));
      /* 跑完了也推一条：用户不用一直盯着手机。 */
      const notifyUrl = relayUrl();
      if (notifyUrl && relayDeviceToken) {
        void notifyRelay(notifyUrl, relayDeviceToken, {
          kind: result.ok ? 'done' : 'blocked',
          title: text.split('\n')[0]?.slice(0, 80) ?? '',
          summary: result.summary ? result.summary.replace(/\s+/g, ' ').slice(0, 200) : '',
          source: `${bridge.peer().name} · ${bridge.peer().project}`,
        }).then((sent) => {
          if (!sent.ok) output.warn(`[relay] 飞书通知没发出去：${sent.message}`);
        });
      }
    }),
  };

  const service = new LanSyncService(join(context.globalStorageUri.fsPath, 'lan-sync.json'), bridge);
  await service.load();
  /*
   * 读一次 GitHub 登录名（静默，不弹登录框）。
   * 用来判断「多台设备是不是同一个人在协作」—— 不同账号就不该直接往同一项目里写。
   */
  try {
    const session = await vscode.authentication.getSession('github', ['read:user'], { silent: true });
    githubLogin = session?.account.label ?? '';
    if (githubLogin) output.info(`[sync] GitHub 账号：${githubLogin}`);
  } catch {
    githubLogin = '';
  }
  /*
   * 把服务交给对话面板 —— **这一步以前漏了**。
   *
   * `chatPanel.lanSync` 一直是 undefined，于是团队群窗口里发的话根本没进群记录、
   * 也没广播出去，只有本机主对话照常跑一轮：用户看到「群里没有发言」，
   * 而 agent 在右侧说他是一个人在干活。
   */
  chat.setLanSync(service);
  /*
   * 启动时**不自动恢复开群**。
   *
   * 以前会把上次的邀请码恢复成群主，结果两台各自开机后都成了群主、
   * 谁也加入不了谁 —— 表现就是「群聊已开 · 等对方加入」一直不变。
   * 现在每次协作都从一次明确操作开始：一台「启动群聊」，另一台「加入群聊」。
   * 旧的邀请码作废（另一台连过来会明确报「对方没在等」）。
   */
  void service.clearStaleInvite();
  /*
   * 团队群窗口：独立面板，不进主对话。
   *
   * 发消息复用 `chat.send()` —— 它已经知道「这是回答追问还是新需求」，
   * 群窗口不重复实现那套判断。
   */
  /**
   * 团队群窗口的「停止执行」：**群里所有 agent 一起停**。
   *
   * 用户的要求：「团队群界面的停止执行，需要应用到群里的所有 agent，
   * 而不是只应用到本设备的团队任务对话框」。
   *
   * 顺序：先停本机（按下去立刻有反应），再广播 `stopGroup`；
   * 对端收到各自停手，并在群里回一句「已收到停止执行」，
   * 甲方据此知道哪台真停了，不用猜。
   */
  async function groupStopAll(): Promise<{ ok: boolean; message: string }> {
    const local = await chat.stopTeamTask();
    const fan = await service.broadcastStop();
    const message = `${local.ok ? '本机已停' : local.message}；${fan.message}`;
    // 群窗口是 webview，日志在输出面板里看不见 —— 用状态栏给一次即时确认。
    vscode.window.setStatusBarMessage(`停止执行：${message}`, 5_000);
    return { ok: local.ok || fan.ok, message };
  }

  const groupPanel = new GroupPanel(context.extensionUri, service, {
    send: (text, assignee, attachmentIds, requirementId) => (
      chat.sendGroupMessage(text, assignee, attachmentIds, requirementId)
    ),
    /**
     * 群窗口的附件走普通对话框那一套（图片 → 视觉，文本 → 正文）。
     *
     * 不在群窗口里自己写临时文件：那样模型只拿到一行路径，图片根本读不到。
     */
    attach: (file) => chat.stageGroupAttachment(file),
    log: (line) => output.info(line),
    control: () => groupStopAll(),
    // 语音：群窗口的 webview 没有麦克风权限，交给主面板用「系统浏览器 + 一次性本机页面」。
    voice: () => chat.startVoiceInput('group'),
    relay: () => {
      const state = relay?.status();
      return state
        ? { connected: state.connected, peers: state.peers, url: state.url, devices: relay?.devices() ?? [] }
        : undefined;
    },
  });
  // 群窗口的语音结果回传给群输入框（两个面板互不持有，靠这一条接线）。
  chat.registerGroupVoiceSink(
    (text, live) => { void groupPanel.insertVoiceText(text, live); },
    () => { void groupPanel.focusComposer(); },
    (active) => { void groupPanel.setVoiceActive(active); },
    (phase) => { void groupPanel.setVoiceSetup(phase); },
  );
  /*
   * 「手机遥控」窗口：电脑上显示二维码 + 6 位码。
   *
   * 和群窗口分开：群窗口是「看过程」，这个窗口只在配手机时用一次，
   * 之后手机上就能看到同样的群。
   */
  const mobilePanel = new MobilePanel(context.extensionUri, service, {
    rotate: () => service.rotateMobileCode(),
    getApprove: () => setting('mobile.allowApproval', false),
    setApprove: async (value) => {
      await vscode.workspace.getConfiguration('hwchat').update('mobile.allowApproval', value, vscode.ConfigurationTarget.Global);
      output.info(`[mobile] 手机批准工具授权：${value ? '已允许' : '已禁止'}`);
    },
  });

  /*
   * 跨网中继：把本机产生的消息加密后送到中转，再把收到的密文解回团队群。
   *
   * 与局域网是**两条独立通道**，可以同时开着：同一 WiFi 走直连更快，外网走中继。
   * 密钥存在 SecretStorage（不进 settings.json），中转只见到密文。
   */
  /**
   * 默认中继地址。
   *
   * 普通用户不该知道也不需要填服务器地址 —— 他要的只是"能用"。
   * 自托管的人把它改成自己的域名就行；想彻底关掉托管（企业内网）可以把设置里的
   * `hwchat.relay.url` 显式填成自己的地址，这里只作为缺省值。
   */
  const DEFAULT_RELAY_URL = 'https://plaitcode.com';
  const relayUrl = (): string => (setting('relay.url', '') || DEFAULT_RELAY_URL).trim();
  /**
   * 写中继地址。失败不往命令层抛（会变成「命令导致错误」的红色弹窗），
   * 而是明确说清是哪一步坏了——0.7.2 就因为配置项没声明，用户只看到一句英文式报错。
   */
  const saveRelayUrl = async (url: string): Promise<boolean> => {
    try {
      await vscode.workspace.getConfiguration('hwchat').update('relay.url', url, vscode.ConfigurationTarget.Global);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      output.warn(`[relay] 保存中继地址失败：${message}`);
      void vscode.window.showWarningMessage(`没能保存中继地址（${message}）。频道当次可用，但重启后不会自动恢复。`);
      return false;
    }
  };
  /** 手机要打开的地址：密钥放在 fragment，不会进服务器日志。 */
  const relayPhoneLink = (): string | undefined => {
    const url = relayUrl();
    if (!url || !relayKey) return undefined;
    return `${url.replace(/\/+$/, '')}/m#k=${encodeURIComponent(relayKey)}`;
  };
  const relayPhonePanel = new RelayPhonePanel(context.extensionUri, { link: relayPhoneLink });
  const startRelay = (url: string, secret: string): void => {
    relay?.stop();
    relayKey = secret;
    relay = new RelayClient({
      url,
      secret,
      device: bridge.peer(),
      ...(relayDeviceToken ? { deviceToken: relayDeviceToken } : {}),
      onMessage: async (message) => {
        await service.ingestRelayMessage(message);
        await groupPanel.refresh().catch(() => undefined);
      },
      onStatus: () => refreshStatus(),
      log: (line, level) => {
        if (level === 'warn') output.warn(line);
        else output.info(line);
      },
    });
    relay.start();
    output.info(`[relay] 已连接 ${url}（频道 ${relay.status().channel.slice(0, 8)}…，${relayDeviceToken ? '设备令牌' : '频道密钥'}鉴权）`);
  };

  /**
   * 交接心跳：每 30 秒一轮。
   *
   * 必须常驻：第二台电脑登录后会卡在「等密钥」，而只有**已授权的老设备**在跑这个心跳时
   * 才能发现有人在等、把密钥加密送过去。心跳一停，新设备就永远等不到。
   */
  let handoffTimer: ReturnType<typeof setInterval> | undefined;
  const startHandoffHeartbeat = (): void => {
    if (handoffTimer) return;
    const tick = async (): Promise<void> => {
      const url = relayUrl();
      if (!url || !relayDeviceToken || !handoffKeys) return;
      const secret = relayKey || (await context.secrets.get(relaySecretKey)) || '';
      const round = await handoffRound({
        url,
        token: relayDeviceToken,
        keyPair: handoffKeys,
        ...(secret ? { local: { url, secret } } : {}),
        log: (line) => output.info(line),
      });
      if (round.error) output.warn(`[handoff] ${round.error}`);
      if (round.adopted && round.adopted.secret !== relayKey) {
        await context.secrets.store(relaySecretKey, round.adopted.secret);
        await saveRelayUrl(round.adopted.url);
        startRelay(round.adopted.url, round.adopted.secret);
        void vscode.window.showInformationMessage('已通过另一台设备自动接入频道，团队群可以直接用。');
      }
    };
    handoffTimer = setInterval(() => { void tick(); }, 30_000);
    void tick();
  };
  // 设置里填了固定配对码就以设置为准（高级用法；正常流程根本不需要）。
  const configuredCode = setting('lanSync.pairingCode', '').trim();
  if (configuredCode) await service.setPairingCode(configuredCode);

  /*
   * 状态栏**始终可见** —— 这就是「傻瓜式」的入口。
   * 没连接时写着「连接另一台设备」，点一下开始找；连上后显示设备数与待对齐项。
   */
  const status = vscode.window.createStatusBarItem('hwchat.lanSync', vscode.StatusBarAlignment.Right, 90);
  const refreshStatus = (): void => {
    const relayState = relay?.status();
    const state = service.state();
    /*
     * 局域网连上就以它为主 —— 那是此刻唯一确定能送达的通道。
     * 中继状态放进 tooltip，不抢位置。
     */
    if (state.role !== 'off') {
      /*
       * 「N台」必须是**连到的对方台数**，不能把本机算进去。
       *
       * 以前这里是 `peers.size + 1`（含本机），于是「一台都没连上」显示成「1台」，
       * 用户以为成功了 —— 而实际上两台各自都是主机，谁也没连谁。
       */
      const others = service.remotePeers().length;
      const invite = service.currentInviteCode();
      /*
       * 只说「群聊」和台数 —— 「主机/从机」是实现细节，不该出现在界面上。
       * 群是用户的，两台电脑上的 agent 都只是成员。
       */
      if (others > 0) {
        status.text = invite
          ? `$(broadcast) 群聊 ${invite} · ${others + 1} 台`
          : `$(broadcast) 群聊中 · ${others + 1} 台`;
      } else if (state.role === 'hub' && invite) {
        // 开了群还没人进来：把邀请码摆在状态栏，用户不用翻通知。
        status.text = `$(broadcast) 群聊 ${invite} · 等加入`;
      } else {
        status.text = '$(broadcast) 群聊中 · 等对方';
      }
      const relayLine = relayState
        ? `\n\n中继：${relayState.connected ? '已连接' : `连不上${relayState.lastError ? `（${relayState.lastError}）` : ''}`}`
        : '';
      if (state.role === 'peer' || others > 0) {
        status.tooltip = `${state.text}\n点击查看详情 / 打开对齐账本。${relayLine}`;
      } else if (invite) {
        status.tooltip = [
          `邀请码：${invite}`,
          `邀请串：${service.currentInviteText()}`,
          `本机地址：${lanAddresses().join(' / ') || '未发现局域网地址'}`,
          '',
          '到另一台点「加入群聊」，把邀请串整段粘进去即可（不依赖广播）。',
          state.text,
        ].join('\n');
      } else {
        status.tooltip = '点这里开一个群聊，会生成 6 位邀请码；另一台填码就能进来。';
      }
      status.command = 'hwchat.lanSync.status';
      status.show();
      return;
    }
    if (relayState) {
      /*
       * 连不上就直说「连不上」。
       *
       * 以前这里写「中继重连中」，看起来像正在恢复，实际可能是一台已经不存在的服务器 ——
       * 用户会以为发出去的消息对方迟早能收到，然后两边各说各的。
       */
      status.text = relayState.connected
        ? `$(globe) 中继已连接 · ${relayState.peers + 1}台`
        : '$(warning) 中继连不上';
      status.tooltip = [
        relayState.url,
        `频道 ${relayState.channel.slice(0, 8)}…`,
        `服务器确认送达 ${relayState.sent} 条，发不出去 ${relayState.failed} 条，收到 ${relayState.received} 条`,
        ...(relayState.lastError ? [relayState.lastError] : []),
        '',
        relayState.connected ? '点击查看详情。' : '跨网同步现在不可用。两台在同一 WiFi 时，各点一次「连接另一台设备」就能连上。',
      ].join('\n');
      status.command = relayState.connected ? 'hwchat.relay.status' : 'hwchat.sync.check';
      status.show();
      return;
    }
    if (state.role === 'off') {
      // 单机 + 手机遥控：状态栏直接说清楚「手机那端能连」，不然用户会以为没生效。
      if (service.mobileAllowed()) {
        status.text = '$(device-mobile) 手机遥控已开';
        status.tooltip = `手机打开 ${service.mobileUrl()}（或用二维码）。点这里看二维码 / 换验证码。`;
        status.command = 'hwchat.mobile.open';
        status.show();
        return;
      }
      status.text = '$(broadcast) 启动群聊';
      status.tooltip = '点这里开一个群聊，会生成 6 位邀请码；另一台点「加入群聊」填这个码就能进来。';
      status.command = 'hwchat.lanSync.startGroup';
      status.show();
    }
  };
  /*
   * 状态变了就顺手刷新群窗口。
   *
   * 群窗口的成员数、项目、邀请码都是状态的一部分：只在收到消息时刷新，
   * 就会出现「对方已加入，主机端还写着等对方加入」。窗口没开时 refresh 直接返回。
   */
  bridge.onState = () => {
    refreshStatus();
    void groupPanel.refresh().catch(() => undefined);
  };

  /**
   * 「同步核对」：把这一台设备看到的真相列成一屏。
   *
   * 用户遇到的困境不是同步坏了，而是**没法判断哪一边说的是真的**：
   * 一边说已同步、一边说没收到。所以这里只列可核对的事实 —— 连上了谁、
   * **对方跑的是哪个版本**、几条被服务器确认、几条发不出去、最后一条错误是什么。
   *
   * 「版本」这一栏是后来补的：两台跑不同版本时行为必然不同，
   * 之前只能靠猜「是不是没更新」，现在直接问出来。
   */
  const syncCheckReport = async (): Promise<string[]> => {
    const now = new Date();
    const pad = (value: number): string => String(value).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const state = service.state();
    const ports = service.ports();
    const peers = service.remotePeers();
    const relayState = relay?.status();
    const lines: string[] = [
      '===== HWChat 同步核对 =====',
      `时间：${stamp}`,
      `本机：${deviceName || bridge.peer().name} · ${lanAddresses().join(' / ') || '（未发现局域网地址）'}`,
      `本机版本：${options.version}`,
      '',
      '[局域网]',
    ];
    if (state.role === 'off') lines.push('状态：未启用（还没有和另一台设备连过）');
    else if (state.role === 'hub') lines.push('状态：主机，正在等另一台加入');
    else lines.push(`状态：已加入 ${state.address || '（未知主机）'}`);
    lines.push(`监听端口：${ports.listen}（发现端口 ${ports.discovery}）`);
    const invite = service.currentInviteCode();
    if (invite) lines.push(`邀请码：${invite} · 邀请串 ${service.currentInviteText()}`);
    lines.push(`对端设备：${peers.length} 台`);
    for (const item of peers) lines.push(`  - ${item.name} · ${item.platform}${item.address ? ` · ${item.address}` : ''}`);

    /*
     * 现场问一遍对方：你是谁、跑哪个版本、多久回。
     * 这一栏能直接终结「是不是没更新」这类争论。
     */
    lines.push('', '[对方此刻在跑什么]（现场探测，不是缓存）');
    if (!peers.length) {
      lines.push('  （没有对端可探测）');
    } else {
      const probes = await service.probePeers().catch(() => []);
      if (!probes.length) lines.push('  （对方没有登记地址，无法探测）');
      for (const probe of probes) {
        if (!probe.ok) {
          lines.push(`  ✗ ${probe.name} · ${probe.address} 连不上（${probe.error ?? '无响应'}）`);
          continue;
        }
        const same = probe.version === options.version;
        lines.push(
          `  ${same ? '✓' : '⚠'} ${probe.name} · 版本 ${probe.version} · 协议 v${probe.protocol} · ${probe.ms}ms${same ? '' : ' ← 和本机版本不同'}`,
        );
      }
    }

    lines.push('', '[最近处置]（每条群消息到底被谁怎么处理了，最新在下）');
    const traces = service.recentTraces(20);
    if (!traces.length) lines.push('  （还没有记录：在群里发一句话再看）');
    for (const line of traces) lines.push(`  ${line}`);

    lines.push('', '[中继]（跨网才需要）');
    if (!relayState) {
      lines.push('状态：没有连接');
    } else {
      lines.push(`地址：${relayState.url}`);
      lines.push(`状态：${relayState.connected ? '已连接' : '连不上'}`);
      lines.push(`服务器确认送达：${relayState.sent} 条`);
      lines.push(`发不出去：${relayState.failed} 条`);
      lines.push(`收到：${relayState.received} 条 · 在线设备 ${relayState.peers} 台`);
      if (relayState.lastError) lines.push(`最后错误：${relayState.lastError}`);
    }
    lines.push('', '[判定]');
    const lanUsable = state.role !== 'off' && peers.length > 0;
    const relayUsable = relayState?.connected === true;
    lines.push(lanUsable ? '- 局域网：可用，另一台能收到' : '- 局域网：不可用（还没连上另一台）');
    lines.push(relayUsable ? '- 跨网：可用' : '- 跨网：不可用，消息只留在本机，对方收不到');
    if (!lanUsable && !relayUsable) {
      lines.push('- 结论：现在发出去的内容**没有任何设备会收到**。');
      lines.push('  两台在同一 WiFi 时，各点一次状态栏的「连接另一台设备」即可。');
    }
    lines.push('===========================');
    return lines;
  };

  const announce = async (role: 'hub' | 'peer' | 'off', message: string): Promise<void> => {
    refreshStatus();
    if (role === 'off') {
      void vscode.window.showWarningMessage(message);
      return;
    }
    const hint = role === 'hub'
      ? '这台已就绪。请在同一 WiFi 的其它设备上点状态栏的「连接另一台设备」。'
      : '已连上。频道里的设备都会收到同一条需求，并各自更新 docs/PLATFORM-ALIGNMENT.md。';
    void vscode.window.showInformationMessage(`${message}\n${hint}`, '知道了');
  };

  /**
   * 项目还没有 GitHub 仓库时提醒。
   *
   * 项目唯一 ID 就是仓库地址；新项目还没建仓库，两台设备就没有共同身份可对齐。
   * 所以先提醒用户去建仓库并推送，而不是让他靠文件夹名"碰运气"。
   */
  const remindRepoIfMissing = async (): Promise<boolean> => {
    if (service.currentRepo()) return true;
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
    if (!folder) return true;
    const choice = await vscode.window.showWarningMessage(
      [
        '这个项目还没有 GitHub 仓库，所以两台设备没法确认「是同一个项目」。',
        '',
        '项目靠仓库地址认身份（文件夹名不算数）。建议先建仓库并推送：',
        '  git init && git add . && git commit -m init',
        '  gh repo create <仓库名> --private --source=. --push',
        '',
        '（没有 gh 命令就到 GitHub 网页新建空仓库，再执行 git remote add origin <地址> && git push -u origin main）',
      ].join('\n'),
      { modal: true },
      '复制命令',
      '仍然继续',
    );
    if (choice === '复制命令') {
      await vscode.env.clipboard.writeText(
        'git init && git add . && git commit -m init\ngh repo create --private --source=. --push',
      );
      void vscode.window.showInformationMessage('命令已复制。执行完再点「启动群聊 / 加入群聊」。');
      return false;
    }
    return choice === '仍然继续';
  };

  const disposables: vscode.Disposable[] = [
    status,
    service,
    // 面板不能继续持有已经 dispose 的服务，否则关掉协作后发消息还会去碰死掉的 socket。
    { dispose: () => chat.setLanSync(undefined) },
    { dispose: () => { if (handoffTimer) clearInterval(handoffTimer); } },
    /*
     * 启动群聊：生成邀请码，把码显示出来给用户抄。
     *
     * 这是唯一的开群入口 —— 不自动找设备、不互相比谁让位，谁开群谁当主机。
     */
    vscode.commands.registerCommand('hwchat.lanSync.startGroup', async () => {
      /*
       * 启动群聊**不再要求先选项目**（用户 2026-11-24 反馈：那一步太不方便）。
       * 默认用当前打开的项目；进群后在群窗口里能看到并切换。
       */
      const result = await service.startGroup(setting('lanSync.port', 47821));
      refreshStatus();
      if (!result.ok) {
        void vscode.window.showWarningMessage(result.message);
        return;
      }
      /*
       * 邀请串直接放进剪贴板 —— 用户不用抄、不用记 IP。
       * 广播在开着代理 TUN 的环境里会完全失效，粘贴整串是唯一稳的路。
       */
      try {
        await vscode.env.clipboard.writeText(result.text ?? result.code ?? '');
      } catch { /* 剪贴板不可用时仍然显示在下面 */ }
      await groupPanel.open();
      const choice = await vscode.window.showInformationMessage(
        [
          `群聊已开。邀请码：${result.code}`,
          '',
          '已复制到剪贴板。到另一台电脑点「加入群聊」，直接粘贴即可（里面带了地址，不依赖广播）。',
          `手动填写也可以：${result.text ?? result.code}`,
        ].join('\n'),
        '再复制一次',
        '打开团队群',
      );
      if (choice === '再复制一次') {
        await vscode.env.clipboard.writeText(result.text ?? result.code ?? '');
      } else if (choice === '打开团队群') {
        await groupPanel.open();
      }
    }),
    /*
     * 加入群聊：只让用户填一个 6 位码。
     * 地址、端口、配对全部自动 —— 用户不需要知道对方的 IP。
     */
    vscode.commands.registerCommand('hwchat.lanSync.joinGroup', async () => {
      const typed = await vscode.window.showInputBox({
        title: '加入群聊',
        prompt: '粘贴对方「复制邀请码」复制的那一整串（形如 192.168.0.3:47821#K7M2QX）——也可以只填 6 位邀请码',
        placeHolder: '直接 Ctrl+V 粘贴，或填 6 位邀请码',
        ignoreFocusOut: true,
        validateInput: (value) => (parseInviteText(value).code ? undefined : '没看出邀请码，请粘贴对方复制的那一整串'),
      });
      if (!typed) {
        output.info('[sync] 加入群聊：用户取消了输入');
        return;
      }
      output.info(`[sync] 加入群聊：开始，邀请码 ${typed.trim().slice(0, 12)}`);
      /*
       * 整条路径包住：任何异常都必须变成用户看得见的一句话。
       *
       * 「点了没反应」是这条命令以前最糟的失败方式 —— 命令 handler 抛异常时
       * VS Code 只在后台记录，界面上什么都没有，用户无法判断是在等、还是已经失败。
       */
      try {
        const attempt = async (force: boolean) => vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'HWChat 加入群聊', cancellable: false },
          async (progress) => {
            progress.report({ message: '正在连接对方的群聊…' });
            return service.joinGroup(typed, setting('lanSync.port', 47821), undefined, {
              ...(force ? { allowWhileHosting: true } : {}),
            });
          },
        );
        let result = await attempt(false);
        /*
         * 自己也在当群主时：**直接切过去，不弹模态确认**。
         *
         * 用户点了「加入群聊」并填了对方的码 —— 这本身就是明确意图。
         * 之前这里弹了一个模态框，一旦没注意到（或按了 Esc），就什么都不发生，
         * 表现正好是「两台都在等对方加入」。用一句普通提示告知即可。
         */
        if (!result.ok && result.needsSwitch) {
          output.info('[sync] 加入群聊：本机也在开群，按用户意图切到对方的群');
          service.stop();
          refreshStatus();
          result = await attempt(true);
          if (result.ok) {
            void vscode.window.showInformationMessage('已退出自己开的群，加入对方的群。');
          }
        }
        output.info(`[sync] 加入群聊：${result.ok ? '成功' : '失败'} — ${result.message}`);
        refreshStatus();
        if (!result.ok) {
          const choice = await vscode.window.showErrorMessage(result.message, '查看日志', '重新输入');
          if (choice === '查看日志') output.show(true);
          if (choice === '重新输入') await vscode.commands.executeCommand('hwchat.lanSync.joinGroup');
          return;
        }
        /*
         * 先报成功，再开窗口。
         *
         * 顺序反了的话，打开群窗口一旦抛异常，用户看到的是「出错」，
         * 而实际上已经进群了 —— 那种误导比失败更糟。
         */
        void vscode.window.showInformationMessage(result.message);
        try {
          await groupPanel.open();
        } catch (error) {
          output.warn(`[sync] 已进群，但打开团队群失败：${error instanceof Error ? error.message : String(error)}`);
        }
      } catch (error) {
        const detail = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
        output.error(`[sync] 加入群聊异常：${detail}`);
        const choice = await vscode.window.showErrorMessage(
          `加入群聊时出错：${error instanceof Error ? error.message : String(error)}`,
          '查看日志',
        );
        if (choice === '查看日志') output.show(true);
      }
    }),
    /*
     * 诊断：什么都不用猜，一条命令列出它到底看到了什么。
     * 遇到「点了没反应」时先跑这个，能立刻区分「命令没注册」和「网络没通」。
     */
    vscode.commands.registerCommand('hwchat.lanSync.diagnose', async () => {
      const state = service.state();
      const ports = service.ports();
      const lines = [
        '===== HWChat 协作诊断 =====',
        `扩展版本：${options.version}`,
        `本机设备：${deviceName || bridge.peer().name}（id ${bridge.peer().id.slice(0, 12)}）`,
        `本机地址：${lanAddresses().join(' / ') || '（未发现局域网地址）'}`,
        '',
        `角色：${state.role}`,
        `邀请码：${service.currentInviteCode() || '（没有，说明这台不是群主）'}`,
        `邀请串：${service.currentInviteText() || '（无）'}`,
        `HTTP 端口：${ports.listen} · 发现端口：${ports.discovery}`,
        `对端设备：${service.remotePeers().length} 台`,
        ...service.remotePeers().map((peer) => `  - ${peer.name} · ${peer.platform} · ${peer.address}`),
        '',
        '命令是否已注册（都应为 true）：',
        `  启动群聊：${await hasCommand('hwchat.lanSync.startGroup')}`,
        `  加入群聊：${await hasCommand('hwchat.lanSync.joinGroup')}`,
        `  打开团队群：${await hasCommand('hwchat.lanSync.openGroup')}`,
        '==========================',
      ];
      for (const line of lines) output.info(line);
      output.show(true);
      try {
        await vscode.env.clipboard.writeText(lines.join('\n'));
        void vscode.window.showInformationMessage(`协作诊断已复制到剪贴板（版本 ${options.version}）。`);
      } catch {
        void vscode.window.showInformationMessage(`协作诊断已输出到 HWChat 日志面板（版本 ${options.version}）。`);
      }
    }),
    vscode.commands.registerCommand('hwchat.lanSync.connect', async () => {
      // 兼容旧入口：等同于「启动群聊」。
      await vscode.commands.executeCommand('hwchat.lanSync.startGroup');
    }),
    vscode.commands.registerCommand('hwchat.lanSync.disconnect', async () => {
      service.stop();
      refreshStatus();
      void vscode.window.showInformationMessage('已断开。随时可以再点状态栏的「连接另一台设备」。');
    }),
    vscode.commands.registerCommand('hwchat.lanSync.status', async () => {
      const state = service.state();
      const requirements = service.requirementTitles(6);
      const notes = service.recentNotes(6);
      for (const line of [
        state.text,
        `本机地址：${lanAddresses().join(' / ') || '（未发现局域网地址）'}`,
        '',
        requirements.length ? `最近需求：\n${requirements.join('\n')}` : '最近需求：（无）',
        '',
        notes.length ? `最近队友消息：\n${notes.map((note) => `${note.from.name}：${note.body.slice(0, 120)}`).join('\n')}` : '最近队友消息：（无）',
      ]) output.info(line);
      const choice = await vscode.window.showInformationMessage(state.text, '打开对齐账本', '断开连接');
      if (choice === '打开对齐账本') await vscode.commands.executeCommand('hwchat.lanSync.openLedger');
      if (choice === '断开连接') await vscode.commands.executeCommand('hwchat.lanSync.disconnect');
    }),
    vscode.commands.registerCommand('hwchat.sync.check', async () => {
      const lines = await syncCheckReport();
      for (const line of lines) output.info(line);
      output.show(true);
      try {
        await vscode.env.clipboard.writeText(lines.join('\n'));
        void vscode.window.showInformationMessage('同步核对已复制到剪贴板：把那一段贴给另一台设备，就能对着看谁说的对。');
      } catch {
        void vscode.window.showInformationMessage('同步核对已输出到 HWChat 日志面板。');
      }
    }),
    /*
     * 选择本机参与协作的项目。
     *
     * 每台设备各自选一个；两台选到**同名项目**才会一起做同一件事。
     */
    vscode.commands.registerCommand('hwchat.lanSync.pickProject', async () => {
      const folders = projects();
      if (!folders.length) {
        void vscode.window.showWarningMessage('当前没有打开任何文件夹。请先打开要协作的项目，再执行这个命令。');
        return;
      }
      const current = service.currentProject() || folders[0];
      const repos = projectRepos();
      const picked = await vscode.window.showQuickPick(
        folders.map((name, index) => {
          const repo = repos[index] ?? '';
          return {
            label: name,
            description: repo || '未绑定 GitHub 仓库',
            detail: repo
              ? `项目 ID：${repo}${name === current ? '（当前）' : ''}`
              : '两台设备靠仓库地址认项目。新项目建议先新建仓库并推送，否则只能按文件夹名对齐。',
          };
        }),
        { title: '选择要参与协作的项目', placeHolder: '两台设备选同一个仓库，就一定协作的是同一个项目' },
      );
      if (!picked) return;
      const index = folders.indexOf(picked.label);
      await service.setCollabProject(picked.label, index >= 0 ? (repos[index] ?? '') : '');
      refreshStatus();
      void vscode.window.showInformationMessage(
        `已把「${picked.label}」设为协作项目。请让对方也选同一个仓库。`,
      );
    }),
    /*
     * 让**某一台**设备切项目（包括对方那台）。
     *
     * 用户的需求：「我需要每个设备都能切换项目，而不是只能切换本设备的项目」。
     * 先选设备，再选那台设备自己的项目（列表来自它广播的 projects/projectRepos）。
     */
    vscode.commands.registerCommand('hwchat.lanSync.switchPeerProject', async () => {
      const peers = service.remotePeers();
      const localName = service.activeProjectName() || '本机';
      const targets = [
        { id: 'local', name: `${localName}（本机）`, isLocal: true, projects: service.localProjects(), repos: service.localProjectRepos() },
        ...peers.map((peer) => ({ id: peer.id, name: peer.name, isLocal: false, projects: peer.projects ?? [], repos: peer.projectRepos ?? [] })),
      ];
      const device = targets.length > 1
        ? await vscode.window.showQuickPick(
          targets.map((item) => ({
            label: item.name,
            description: item.isLocal ? '改这一台' : '远程让那台切换',
            detail: item.projects.length ? item.projects.join('、') : '（对方还没有上报项目列表）',
            target: item,
          })),
          { title: '切换哪台设备的项目', placeHolder: '可以改本机，也可以改另一台' },
        )
        : { target: targets[0] };
      if (!device?.target) return;
      const target = device.target;
      if (!target.projects.length) {
        void vscode.window.showWarningMessage(
          target.isLocal
            ? '本机没有打开任何项目文件夹。'
            : `「${target.name}」还没有上报它的项目列表（可能是旧版本，或刚连上）。让它那台重载一次 VS Code 再试。`,
        );
        return;
      }
      const projectItems = target.projects.map((name: string, index: number) => {
        const repo: string = target.repos[index] ?? '';
        return { label: name, description: repo || '未绑定 GitHub 仓库', repo };
      });
      const picked = await vscode.window.showQuickPick(projectItems, {
        title: `让「${target.name}」切到哪个项目`,
        placeHolder: '选它自己的一个项目',
      });
      if (!picked) return;
      if (target.isLocal) {
        await service.setCollabProject(picked.label, picked.repo ?? '');
        return;
      }
      const result = await service.requestProjectSwitch(target.id, picked.label, picked.repo ?? '');
      if (result.ok) void vscode.window.showInformationMessage(result.message);
      else void vscode.window.showWarningMessage(result.message);
    }),
    vscode.commands.registerCommand('hwchat.lanSync.openGroup', async () => {
      await groupPanel.open();
    }),
    /*
     * 手机遥控：一个命令开窗，一个命令开关。
     *
     * 打开时**顺手把监听起起来** —— 单机（没连第二台电脑）也要能用手机指挥，
     * 所以不能依赖 `lanSync.enabled`。
     */
    vscode.commands.registerCommand('hwchat.mobile.open', async () => {
      if (!service.mobileAllowed()) {
        const started = await service.setMobileControl(true, setting('lanSync.port', 47821));
        if (!started.ok) {
          void vscode.window.showWarningMessage(started.message);
          return;
        }
        await vscode.workspace.getConfiguration('hwchat').update('mobile.enabled', true, vscode.ConfigurationTarget.Global);
      }
      await mobilePanel.open();
    }),
    vscode.commands.registerCommand('hwchat.mobile.toggle', async () => {
      const next = !service.mobileAllowed();
      const result = await service.setMobileControl(next, setting('lanSync.port', 47821));
      await vscode.workspace.getConfiguration('hwchat').update('mobile.enabled', next, vscode.ConfigurationTarget.Global);
      refreshStatus();
      if (!result.ok) {
        void vscode.window.showWarningMessage(result.message);
        return;
      }
      void vscode.window.showInformationMessage(result.message);
      if (next) await mobilePanel.open();
    }),
    /*
     * 跨网中继：新建 / 加入 / 分享配对 / 状态 / 退出。
     *
     * 配对信息只有一行 `hwchat://join?u=…&s=…`：里面同时含中继地址和频道密钥，
     * 所以它等于"进入这个频道的钥匙"——别发到公开的群里。
     */
    vscode.commands.registerCommand('hwchat.relay.create', async () => {
      const url = (await vscode.window.showInputBox({
        title: '新建跨网频道 · 中继地址',
        prompt: '你服务器的地址，例如 https://hwchat.example.com（不带路径）',
        value: relayUrl(),
        ignoreFocusOut: true,
        validateInput: (value) => (/^https?:\/\/[^\s]+$/.test(value.trim()) ? undefined : '要写成 https://域名 的形式'),
      }))?.trim();
      if (!url) return;
      const secret = newPairingSecret();
      // 先把地址落盘再存密钥：任一步失败都不会留下"有密钥没地址"的半截状态
      await saveRelayUrl(url);
      await context.secrets.store(relaySecretKey, secret);
      startRelay(url, secret);
      refreshStatus();
      await vscode.env.clipboard.writeText(buildPairingText(url, secret));
      const channel = deriveKeys(secret).channel;
      void vscode.window.showInformationMessage(
        `频道已创建：${channel}\n（授权设备时用这个频道 ID）\n配对信息已复制到剪贴板，另一台设备用「HWChat: 加入跨网频道」粘贴它。`,
        '知道了',
      );
    }),
    /**
     * 给另一台设备发配对信息：一次粘贴就能同时拿到频道密钥和设备令牌，
     * 不用再去服务器手工发令牌。这是"我自己的第二台电脑"最常见的操作。
     */
    vscode.commands.registerCommand('hwchat.relay.invite', async () => {
      const url = relayUrl();
      const secret = await context.secrets.get(relaySecretKey);
      if (!url || !secret) {
        void vscode.window.showWarningMessage('还没有加入频道。先「新建跨网频道」或「加入跨网频道」。');
        return;
      }
      if (!relayDeviceToken) {
        void vscode.window.showWarningMessage(
          '本机还没有设备令牌。企业身份模式下需要先用「登记本机设备令牌」登记这台电脑，之后才能给别的设备签发。',
        );
        return;
      }
      const name = await vscode.window.showInputBox({
        title: '给另一台设备发配对信息',
        prompt: '这台新设备叫什么（方便你在看板上区分）',
        value: `另一台电脑 · ${defaultPlatform()}`,
        ignoreFocusOut: true,
      });
      if (!name) return;
      const result = await enrollRelayDevice(url, relayDeviceToken, { name: name.trim(), platform: defaultPlatform() });
      if (!result.ok || !result.token) {
        void vscode.window.showWarningMessage(result.message);
        return;
      }
      const text = buildPairingText(url, secret, result.token);
      await vscode.env.clipboard.writeText(text);
      void vscode.window.showInformationMessage(
        `已为「${name.trim()}」签发令牌，配对信息已复制。\n`
        + '在那台电脑上装好 HWChat，执行「HWChat: 加入跨网频道」粘贴这一行即可，不需要再发令牌。',
        '知道了',
      );
    }),
    /**
     * 切换中继地址，**频道密钥不变**。
     *
     * 从香港换到内地节点时不需要重新建频道：频道 ID 由密钥派生，
     * 密钥不变就还是同一个频道；把服务器的 channels 目录一起搬过去，
     * 历史消息也就接上了。
     */
    vscode.commands.registerCommand('hwchat.relay.move', async () => {
      const secret = await context.secrets.get(relaySecretKey);
      if (!secret) {
        void vscode.window.showWarningMessage('还没有加入频道。先「新建跨网频道」或「加入跨网频道」。');
        return;
      }
      const url = (await vscode.window.showInputBox({
        title: '切换中继地址（频道密钥不变）',
        prompt: '新的中继地址，例如 https://pc.honor-world.com（不带路径）',
        value: relayUrl(),
        ignoreFocusOut: true,
        validateInput: (value) => (/^https?:\/\/[^\s]+$/.test(value.trim()) ? undefined : '要写成 https://域名 的形式'),
      }))?.trim();
      if (!url) return;
      const current = relayUrl();
      if (url === current) {
        void vscode.window.showInformationMessage('地址没变。');
        return;
      }
      await saveRelayUrl(url);
      startRelay(url, secret);
      refreshStatus();
      void vscode.window.showInformationMessage(
        `已切换到 ${url}。\n频道 ${deriveKeys(secret).channel} 保持不变。\n`
        + '其它设备需要执行同一个命令切到新地址（或重新粘一次配对信息）。',
        '知道了',
      );
    }),
    vscode.commands.registerCommand('hwchat.relay.join', async () => {
      const text = await vscode.window.showInputBox({
        title: '加入跨网频道',
        placeHolder: 'hwchat://join?u=https://…&s=…',
        ignoreFocusOut: true,
      });
      if (!text) return;
      const parsed = parsePairingText(text);
      if (!parsed) {
        void vscode.window.showWarningMessage('这段配对信息看不懂：应以 hwchat://join 开头，并包含 u= 与 s=。');
        return;
      }
      await saveRelayUrl(parsed.url);
      await context.secrets.store(relaySecretKey, parsed.secret);
      // 配对信息里带了设备令牌就一并存下：新设备一次粘贴即可，不用再手工发令牌
      if (parsed.deviceToken) {
        await context.secrets.store(relayDeviceTokenKey, parsed.deviceToken);
        relayDeviceToken = parsed.deviceToken;
      }
      startRelay(parsed.url, parsed.secret);
      refreshStatus();
      void vscode.window.showInformationMessage(
        `已加入频道 ${deriveKeys(parsed.secret).channel}（${parsed.url}）`
        + `${parsed.deviceToken ? '，并已登记本机设备令牌' : ''}。这台设备产生的需求会加密同步给频道内的其它设备。`,
      );
    }),
    vscode.commands.registerCommand('hwchat.relay.share', async () => {
      const secret = await context.secrets.get(relaySecretKey);
      const url = relayUrl();
      if (!secret || !url) {
        void vscode.window.showWarningMessage('还没有加入跨网频道。先「新建跨网频道」或「加入跨网频道」。');
        return;
      }
      await vscode.env.clipboard.writeText(buildPairingText(url, secret));
      void vscode.window.showInformationMessage('配对信息已复制。频道内所有设备共用这一条，直接发给另一台设备粘贴。');
    }),
    /**
     * 打开网页控制台：设备、通道、审计。
     *
     * 没有登录态时控制台会自己跳到飞书登录再回来，所以这里只负责"把浏览器打开到正确地址"。
     */
    vscode.commands.registerCommand('hwchat.relay.console', async () => {
      const url = relayUrl();
      if (!url) {
        void vscode.window.showWarningMessage('还没有设置中继地址。先「新建跨网频道」或「加入跨网频道」。');
        return;
      }
      const target = `${url.replace(/\/+$/, '')}/console`;
      await vscode.env.openExternal(vscode.Uri.parse(target));
    }),
    vscode.commands.registerCommand('hwchat.relay.status', async () => {
      const state = relay?.status();
      if (!state) {
        // 没有活动连接时，只要存过密钥就还能报出频道 ID —— 授权设备正需要它
        const secret = await context.secrets.get(relaySecretKey);
        const channel = secret ? deriveKeys(secret).channel : '';
        void vscode.window.showInformationMessage(
          channel
            ? `中继未连接。频道 ${channel}（授权设备时用这个 ID）\n地址：${relayUrl() || '（没保存）'}\n用「新建 / 加入跨网频道」重新连接。`
            : '还没有连接中继。用「HWChat: 新建跨网频道」开始。',
        );
        return;
      }
      void vscode.window.showInformationMessage(
        `跨网中继：${state.connected ? '已连接' : '未连接'}${state.lastError ? `（${state.lastError}）` : ''}\n`
        + `${state.url}\n频道 ${state.channel}（授权设备时用这个 ID）\n`
        + `在线设备 ${state.peers + 1} 台 · 收到 ${state.received} 条 / 发出 ${state.sent} 条 · ${relayDeviceToken ? '设备令牌鉴权' : '频道密钥鉴权'}`,
      );
    }),
    /**
     * 登记设备令牌：开了身份模式的中转只认设备令牌（手机走登录 Cookie）。
     * 令牌由管理员在服务器上生成、只显示一次，这里存进 SecretStorage。
     */
    vscode.commands.registerCommand('hwchat.relay.device', async () => {
      const secret = await context.secrets.get(relaySecretKey);
      const channel = secret ? deriveKeys(secret).channel : '';
      const token = await vscode.window.showInputBox({
        title: '登记本机设备令牌',
        prompt: channel ? `频道 ID：${channel}　（管理员给这台设备授权时要用它）` : '还没加入频道：先「新建跨网频道」或「加入跨网频道」',
        placeHolder: '粘贴管理员生成的一次性设备令牌；留空表示清除',
        password: true,
        ignoreFocusOut: true,
      });
      if (token === undefined) return;
      const trimmed = token.trim();
      if (trimmed) await context.secrets.store(relayDeviceTokenKey, trimmed);
      else await context.secrets.delete(relayDeviceTokenKey);
      relayDeviceToken = trimmed;
      const url = relayUrl();
      if (url && secret) startRelay(url, secret);
      refreshStatus();
      void vscode.window.showInformationMessage(trimmed ? '设备令牌已保存，正用新令牌重连中继。' : '已清除设备令牌，改回频道密钥鉴权。');
    }),
    vscode.commands.registerCommand('hwchat.relay.leave', async () => {
      relay?.stop();
      relay = undefined;
      relayKey = '';
      await context.secrets.delete(relaySecretKey);
      refreshStatus();
      void vscode.window.showInformationMessage('已退出跨网频道。');
    }),
    /** 手机加入：显示二维码（密钥在 fragment 里，扫码即进）。 */
    vscode.commands.registerCommand('hwchat.relay.phone', async () => {
      await relayPhonePanel.open();
    }),
    /**
     * 一键开始协作：GitHub 登录 → 建/继承频道 → 自动拿到密钥。
     *
     * 用户视角只有三步：点命令 → 浏览器登录 → 授权。
     * 不问服务器地址（有缺省值）、不要配对码、不要二维码密钥串。
     */
    vscode.commands.registerCommand('hwchat.collab.start', async () => {
      const url = relayUrl();
      const firstTime = !context.globalState.get<boolean>('hwchat.collab.powerHintShown');
      const storedSecret = (await context.secrets.get(relaySecretKey)) ?? '';
      const storedToken = relayDeviceToken || (await context.secrets.get(relayDeviceTokenKey)) || '';

      /*
       * 第一次协作时先说清「需要 GitHub 账号」。
       *
       * 不假设人人都有：没有的人要能立刻知道去哪注册（免费、不用付费版），
       * 有的人一键跳过。提示只出现一次，不反复打扰。
       */
      if (!storedToken && !context.globalState.get<boolean>('hwchat.collab.accountHintShown')) {
        const choice = await vscode.window.showInformationMessage(
          '协作要用 GitHub 账号确认「这是你本人」，免费账号就行（不需要付费版）。',
          '继续登录',
          '去注册 GitHub',
        );
        await context.globalState.update('hwchat.collab.accountHintShown', true);
        if (choice === '去注册 GitHub') {
          await vscode.env.openExternal(vscode.Uri.parse('https://github.com/signup'));
          void vscode.window.showInformationMessage('注册好之后，再执行一次「HWChat: 开始协作」就行。');
          return;
        }
        if (choice !== '继续登录') return;
      }

      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'HWChat 开始协作', cancellable: false },
        async (progress) => quickStart({
          relayUrl: url,
          deviceName: bridge.peer().name,
          platform: defaultPlatform(),
          ...(storedSecret ? { existingSecret: storedSecret } : {}),
          ...(storedToken ? { existingToken: storedToken } : {}),
          ...(handoffKeys ? { keyPair: handoffKeys } : {}),
          onProgress: (message) => progress.report({ message }),
          openUrl: async (target) => { await vscode.env.openExternal(vscode.Uri.parse(target)); },
        }),
      );

      if (result.keyPair) {
        handoffKeys = result.keyPair;
        await context.secrets.store(relayHandoffKeyKey, JSON.stringify(result.keyPair));
      }
      if (result.token) {
        relayDeviceToken = result.token;
        await context.secrets.store(relayDeviceTokenKey, result.token);
      }

      if (!result.ok) {
        if (result.waitingForKey) {
          const choice = await vscode.window.showWarningMessage(
            result.error ?? '还在等另一台设备递频道密钥。',
            '重新等待',
            '取消',
          );
          if (choice === '重新等待') await vscode.commands.executeCommand('hwchat.collab.start');
          return;
        }
        void vscode.window.showErrorMessage(result.error ?? '没能开始协作。');
        return;
      }

      if (result.secret) {
        await context.secrets.store(relaySecretKey, result.secret);
        startRelay(url, result.secret);
      }
      startHandoffHeartbeat();
      refreshStatus();
      await groupPanel.open();
      void vscode.window.showInformationMessage(
        `已开始协作${result.memberName ? `（${result.memberName}）` : ''}。`
        + '手机端扫码即可一起看，另一台电脑执行同一个命令就会自动加入同一频道。',
      );

      /*
       * 只在第一次提醒电源设置。
       *
       * 电脑一睡，agent 就停了、手机也发不进来 —— 这是最常见的"用着用着不动了"。
       * 但系统设置各版本不一样，直接替用户改太危险，给一条能复制的命令最稳。
       */
      if (firstTime) {
        await context.globalState.update('hwchat.collab.powerHintShown', true);
        const pick = await vscode.window.showInformationMessage(
          '还有一件事：这台电脑要一直开着才能接需求（显示器可以关，系统不能睡）。需要关闭睡眠吗？',
          '复制卸载休眠的命令',
          '我自己设置',
        );
        if (pick === '复制卸载休眠的命令') {
          const command = defaultPlatform() === 'darwin'
            ? 'sudo pmset -a sleep 0 disksleep 0 displaysleep 10'
            : 'powercfg /change standby-timeout-ac 0';
          await vscode.env.clipboard.writeText(command);
          void vscode.window.showInformationMessage(
            `已复制：${command}（在终端里执行一次即可；笔记本还要把"合盖时"设为不睡眠）`,
          );
        }
      }
    }),
    relayPhonePanel,
    { dispose: () => relay?.stop() },
    groupPanel,
    mobilePanel,
    vscode.commands.registerCommand('hwchat.lanSync.openLedger', async () => {
      const root = workspaceRoot();
      if (!root) {
        void vscode.window.showWarningMessage('当前没有打开工作区，无法定位对齐账本。');
        return;
      }
      await service.syncLedger();
      const target = vscode.Uri.file(join(root, ALIGNMENT_FILE));
      try {
        await vscode.workspace.fs.stat(target);
      } catch {
        void vscode.window.showInformationMessage('还没有跨平台需求。发第一条需求后账本会自动生成。');
        return;
      }
      await vscode.window.showTextDocument(target, { preview: true });
    }),
    // 高级：手动地址 / 固定配对码 / 固定主机。正常流程用不到，保留给跨网段或固定码场景。
    vscode.commands.registerCommand('hwchat.lanSync.advanced', async () => {
      const choice = await vscode.window.showQuickPick([
        { label: '手动填写对方 IP', description: '自动找不到时用（同一 WiFi 通常不需要）', target: 'address' },
        { label: '设置固定配对码', description: '多台设备共用同一个配对码时用', target: 'code' },
        { label: '启动为固定主机', description: '这台总是作为主机等待别人加入', target: 'hub' },
      ], { title: '局域网同步 · 高级设置' });
      if (!choice) return;
      if (choice.target === 'address') {
        const address = await vscode.window.showInputBox({ title: '对方 IP', placeHolder: '192.168.1.20', ignoreFocusOut: true });
        if (!address) return;
        const joined = await service.joinHub(address.trim(), setting('lanSync.port', 47821));
        await announce(joined.ok ? 'peer' : 'off', joined.message);
        return;
      }
      if (choice.target === 'code') {
        const code = await vscode.window.showInputBox({ title: '固定配对码', value: service.pairingCode(), ignoreFocusOut: true });
        if (!code) return;
        await service.setPairingCode(code);
        void vscode.window.showInformationMessage('已设置。所有设备填同一个值即可自动互通。');
        return;
      }
      const started = await service.startHub(setting('lanSync.port', 47821));
      await announce(started.ok ? 'hub' : 'off', started.message);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('hwchat.lanSync')) {
        deviceName = setting('lanSync.deviceName', '');
      }
      // 只认「开关本身」的变化：改「允许手机批准」不该把验证码和会话重置一遍。
      if (event.affectsConfiguration('hwchat.mobile.enabled')) {
        void service.setMobileControl(setting('mobile.enabled', false), setting('lanSync.port', 47821)).then((result) => {
          refreshStatus();
          if (!result.ok) output.warn(`[mobile] ${result.message}`);
        });
      }
    }),
  ];

  refreshStatus();
  /*
   * 首次提示：只弹一次。
   *
   * 用户 2026-11-23 的反馈是「按钮在哪里」—— 说明状态栏那个入口太隐蔽。
   * 与其写一堆说明，不如在升级后第一次打开时直接给一个带按钮的提示，
   * 用户点一次就懂了；之后再也不会打扰。
   */
  const hintedKey = 'hwchat.lanSync.hinted.v1';
  if (!context.globalState.get<boolean>(hintedKey) && !setting('lanSync.enabled', false)) {
    void context.globalState.update(hintedKey, true);
    void vscode.window
      .showInformationMessage(
        'HWChat 新功能：同一 WiFi 下的多台设备可以一起开发同一个项目（各管一个平台也行）。要现在连一台试试吗？',
        '连接另一台设备',
        '以后再说',
      )
      .then(async (choice) => {
        if (choice === '连接另一台设备') await vscode.commands.executeCommand('hwchat.lanSync.connect');
      });
  }
  /*
   * 自动恢复：用户上次连过，这次开窗口就不用再点一次。
   * 上次是主机就继续待命；上次加入了某台就继续连那台，连不上退回待命 ——
   * 绝不会卡在一个永远连不上的按钮上。
   */
  if (setting('lanSync.enabled', false)) {
    const resumed = await service.resume(setting('lanSync.port', 47821));
    if (!resumed.ok) output.warn(`[sync] 自动恢复失败：${resumed.message}`);
    refreshStatus();
  }
  /*
   * 手机遥控同样自动恢复：上次开着，这次打开窗口就直接可用。
   * 它不依赖 `lanSync.enabled` —— 只有一台电脑也能用手机指挥。
   */
  if (setting('mobile.enabled', false)) {
    const mobile = await service.setMobileControl(true, setting('lanSync.port', 47821));
    if (!mobile.ok) output.warn(`[mobile] ${mobile.message}`);
    refreshStatus();
  }
  /*
   * 中继自动恢复：上次加入过频道就继续连着，打开窗口即可跨网络收发。
   */
  const storedDeviceToken = await context.secrets.get(relayDeviceTokenKey);
  if (storedDeviceToken) relayDeviceToken = storedDeviceToken;
  // 交接密钥对：没有就现在生成一把并保存，之后所有轮换都用它
  const storedHandoff = await context.secrets.get(relayHandoffKeyKey);
  if (storedHandoff) {
    try {
      const parsed = JSON.parse(storedHandoff) as HandoffKeyPair;
      if (parsed?.privateKey && parsed?.publicKey) handoffKeys = parsed;
    } catch {
      output.warn('[handoff] 本机密钥对损坏，将重新生成');
    }
  }
  if (!handoffKeys) {
    handoffKeys = createHandoffKeyPair();
    await context.secrets.store(relayHandoffKeyKey, JSON.stringify(handoffKeys));
  }
  const storedRelaySecret = await context.secrets.get(relaySecretKey);
  if (storedRelaySecret && relayUrl()) startRelay(relayUrl(), storedRelaySecret);
  relayKey = storedRelaySecret ?? '';
  // 有设备令牌就常驻交接心跳：新设备要靠这个心跳才能被递到密钥
  if (relayDeviceToken) startHandoffHeartbeat();

  return { service, disposables };
}
