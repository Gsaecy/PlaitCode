import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConversationStorage } from '../core/storage';
import { ChatPanel } from '../views/chatPanel';
import { executedCommands, Uri } from './support/vscodeMock';

/**
 * 用户 2026-11-26（贴图）：「hwchat 界面又崩溃不显示了」——右侧对话框整片白，
 * 同一个扩展里的团队群窗口正常。
 *
 * 现场日志给出的关键事实：日志里有 `[sync] …进入阶段…`（说明扩展在跑、版本是新的），
 * 但**一条 `[webview] 开始解析…` 都没有** —— 也就是 VS Code 根本没有调
 * `resolveWebviewView`，屏幕上的视图是从上一次扩展宿主里留下来的一块空白。
 *
 * 这解释了两件事：
 *  1. 看门狗（armWebviewWatchdog）只在 `resolveWebviewView` 里装，所以它根本没生效；
 *  2. 「HWChat: 重新加载界面」在没有视图句柄时直接 return，唯一的自救命令也失效。
 *
 * 下面把这两条都钉在可执行层面：**没有视图句柄时，重载界面必须先去把视图叫出来**。
 */

async function makePanel(): Promise<{ panel: ChatPanel; dir: string; storage: ConversationStorage }> {
  const dir = await mkdtemp(join(tmpdir(), 'hwchat-webview-'));
  const storage = new ConversationStorage(dir);
  await storage.initialize();
  /*
   * SkillRegistry 的替身用 Proxy：这个用例只关心「HTML 有没有被赋上」，
   * 不该因为某个 skill 方法没实现就失败（那会把测试变成「替身完备性检查」）。
   */
  const skills = new Proxy({
    sharedActiveIds: () => [],
    list: () => [],
    hasScanned: true,
    onDidChangeSharedState: { event: () => ({ dispose() { /* noop */ } }) },
    onDidChangeSkills: { event: () => ({ dispose() { /* noop */ } }) },
  } as Record<string, unknown>, {
    get(target, key: string) {
      if (key in target) return target[key];
      // 数组型返回值也常见（技能清单 / 路由 id），一律给空数组更安全。
      return () => [];
    },
  });
  /** 工具执行器的替身：只为让 resolve 流程跑通，不真正执行任何工具。 */
  const toolExecutor = new Proxy({
    definitions: () => [],
    dispose: () => undefined,
    isWorkspaceTrusted: () => true,
  } as Record<string, unknown>, {
    get(target, key: string) {
      if (key in target) return target[key];
      return () => undefined;
    },
  }) as never;

  const extensionUri = Uri.file(join(process.cwd(), 'extension-root'));
  const secrets = {
    async get() { return undefined; },
    async store() { return undefined; },
    async delete() { return undefined; },
    onDidChange: () => ({ dispose() { /* noop */ } }),
  };
  const panel = new ChatPanel(
    extensionUri as never,
    Uri.file(join(dir, 'attachments')) as never,
    storage as never,
    {} as never,
    secrets as never,
    skills as never,
    toolExecutor as never,
    {} as never,
  );
  return { panel, dir, storage };
}

test('没有视图句柄时，「重新加载界面」必须先聚焦视图把它叫出来', async () => {
  const { panel, dir } = await makePanel();
  try {
    assert.equal(panel.hasWebview(), false, '一开始确实没有视图句柄（这就是白屏那种状态）');
    const before = executedCommands.length;
    panel.reloadWebview('manual');
    // 聚焦是异步发起的，给它一拍。
    await new Promise((resolve) => setTimeout(resolve, 120));
    const issued = executedCommands.slice(before).map((item) => item.id);
    assert.ok(issued.includes('workbench.view.extension.hwchat'), `要聚焦 HWChat 容器（实际：${issued.join(',')}）`);
    assert.ok(
      issued.some((id) => id.endsWith('.focus')),
      '还要聚焦具体视图 —— 只有聚焦才会让 VS Code 重新调 resolveWebviewView',
    );
    // 叫不出来时也要有明确回执（不能静默失败，用户否则只能重载窗口）。
    assert.equal(await panel.waitForWebview(300), false);
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('视图解析后：HTML 真的被赋上，且带「界面没加载成功」的兜底层', async () => {
  const { panel, dir } = await makePanel();
  try {
    const html: string[] = [];
    const fakeView = {
      visible: true,
      onDidDispose: () => ({ dispose() { /* noop */ } }),
      onDidChangeVisibility: () => ({ dispose() { /* noop */ } }),
      webview: {
        options: {} as never,
        cspSource: 'vscode-resource:',
        asWebviewUri: (uri: { toString(): string }) => uri,
        onDidReceiveMessage: () => ({ dispose() { /* noop */ } }),
        set html(value: string) { html.push(value); },
        get html() { return html.at(-1) ?? ''; },
      },
    };
    panel.resolveWebviewView(fakeView as never);
    assert.equal(panel.hasWebview(), true, '解析后要拿到句柄');
    assert.ok(html.length > 0, '必须真的把 HTML 赋给 webview（否则就是白屏）');
    const assigned = html.at(-1)!;
    assert.ok(assigned.length > 10_000, '界面 HTML 不该是空的');
    /*
     * 兜底层：脚本没起来时屏幕上要有**可读的说明**，而不是纯白。
     * 它必须不依赖任何外部脚本，并且明确告诉用户运行哪条命令。
     */
    assert.match(assigned, /id="bootFallback"/, '要带静态兜底层');
    assert.match(assigned, /HWChat: 重新加载界面/, '要告诉用户运行哪条命令');
    assert.match(assigned, /chat\.js/, '正常启动时由 chat.js 移除兜底层');
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * 用户 2026-12-12（贴图）：右侧那块 HWChat 面板是**均匀的浅灰** —— 没有文字、
 * 连兜底卡片都没有。这说明 `webview.html` 根本没赋上（赋过的话至少能看到兜底文案）。
 *
 * 两个具体成因，都在这里钉住：
 *  1. 视图第一次可见时 `htmlSetAt === 0`（从没赋过），旧代码只推状态不赋 HTML ——
 *     往一个空文档里发消息，界面就是白的；
 *  2. 「快速重建额度用尽」被当成停止（`clearInterval` 之后再不管），
 *     于是白屏以后一直白，只能重载窗口。
 */
test('生成 HTML 抛异常时，面板仍要拿到一份自包含的可读页面（白屏在物理上不可能）', async () => {
  const { emergencyHtml } = await import('../views/chatPanel.js');
  const html = emergencyHtml('boom <script>alert(1)</script>');
  assert.match(html, /HWChat 界面没能生成/, '要说明发生了什么');
  assert.match(html, /HWChat: 重新加载界面/, '要告诉用户下一步做什么');
  assert.match(html, /boom &lt;script&gt;alert\(1\)&lt;\/script&gt;/, '错误原文要转义后展示，不能当 HTML 执行');
  assert.doesNotMatch(html, /<script/i, '兜底页不能依赖脚本');
  assert.doesNotMatch(html, /<link/i, '兜底页不能依赖外部样式（生成失败的原因可能就是资源 URI 算不出来）');

  // 接线：`assignWebviewHtml` 里必须真的 catch 住并改用兜底页。
  const { readFileSync } = await import('node:fs');
  const source = readFileSync('src/views/chatPanel.ts', 'utf8');
  const start = source.indexOf('private assignWebviewHtml');
  const body = source.slice(start, source.indexOf('private armWebviewWatchdog', start));
  assert.match(body, /try \{[\s\S]*?this\.html\(this\.view\.webview\)[\s\S]*?\} catch \(error\)/, '生成 HTML 要包在 try/catch 里');
  assert.match(body, /html = emergencyHtml\(detail\)/, '失败时要赋兜底页');
});

test('心跳额度用尽不是「停止」：要退到慢速重建，永远不放弃', async () => {
  const { heartbeatAction, WEBVIEW_HEARTBEAT_MAX_RECOVERIES, WEBVIEW_HEARTBEAT_SLOW_MS } = await import('../views/webviewHealth.js');
  assert.equal(heartbeatAction('ok'), 'wait');
  assert.equal(heartbeatAction('waiting'), 'wait');
  assert.equal(heartbeatAction('rebuild'), 'rebuild');
  assert.equal(heartbeatAction('give-up'), 'rebuild-slow', '额度用完仍要重建 —— 只是放慢');
  assert.ok(WEBVIEW_HEARTBEAT_MAX_RECOVERIES > 0);
  assert.ok(WEBVIEW_HEARTBEAT_SLOW_MS >= 30_000, '慢速档要足够慢，别刷日志/抢资源');

  // 接线：不能再用 clearInterval 关掉看门狗。
  const { readFileSync } = await import('node:fs');
  const source = readFileSync('src/views/chatPanel.ts', 'utf8');
  const start = source.indexOf('private armHeartbeatWatch');
  const body = source.slice(start, source.indexOf('webviewHeartbeatState', start));
  assert.match(body, /heartbeatAction\(verdict\)/, '要用 heartbeatAction 决定动作');
  assert.doesNotMatch(body, /clearInterval\s*\(/, '不得因为额度用尽就停掉心跳看门狗');
  assert.match(body, /heartbeatSlow = true/, '要进入慢速档');
});

test('chat.js 启动成功时会把兜底层收起来（否则正常界面会被它盖住）', async () => {
  const { readFileSync } = await import('node:fs');
  const js = readFileSync('media/chat.js', 'utf8');
  const boot = js.indexOf("post('ready')");
  assert.ok(boot > 0, 'chat.js 要在启动完成时报 ready');
  const snippet = js.slice(Math.max(0, boot - 700), boot);
  assert.match(snippet, /getElementById\('bootFallback'\)/, '启动成功要移除兜底层');
});

test('切回视图时如果界面还没就绪，要重赋 HTML（只推状态等于往空文档里发消息）', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync('src/views/chatPanel.ts', 'utf8');
  const start = source.indexOf('onDidChangeVisibility?.(');
  assert.ok(start > 0);
  const body = source.slice(start, start + 900);
  assert.match(body, /webviewHealthVerdict/, '要用健康度判定「还没就绪」');
  assert.match(body, /assignWebviewHtml\('visible-again'\)/, '未就绪时重赋 HTML，而不是只补推状态');
});

/**
 * 用户 2026-11-26 亲口纠正：「我装完 0.4.32 刚开始界面是好的、正常的，后面才变成空白的。」
 *
 * 她说得对。日志时间线：09:04:01 宿主 A → 09:04:07 终止 → 09:04:08 宿主 B →
 * 09:04:27 `HWChat activated.`，而宿主 B 里**没有任何 `[webview] 开始解析`**。
 * 也就是说那块「看起来正常」的面板是**宿主 A 留下的 iframe**：
 * 渲染还在，但已经和新宿主断开（状态永远停在旧画面）；等 VS Code 回收掉它，就只剩空白。
 */
test('宿主重启后视图是残留的：要在激活后主动重新解析（用户不会知道去点命令）', async () => {
  const { shouldHealStaleView, STALE_VIEW_CHECK_DELAY_MS, STALE_VIEW_MAX_HEALS } = await import('../views/webviewHealth.js');
  // 上次打开过、这次没句柄 → 必须自救，直到用完额度。
  assert.equal(shouldHealStaleView({ wasOpen: true, hasView: false, attempts: 0 }), true);
  assert.equal(shouldHealStaleView({ wasOpen: true, hasView: false, attempts: STALE_VIEW_MAX_HEALS - 1 }), true);
  assert.equal(shouldHealStaleView({ wasOpen: true, hasView: false, attempts: STALE_VIEW_MAX_HEALS }), false, '额度用完就停，别反复抢焦点');
  // 这次已经拿到句柄（VS Code 正常解析了）→ 不动它，绝不能平白重载界面。
  assert.equal(shouldHealStaleView({ wasOpen: true, hasView: true, attempts: 0 }), false);
  // 上次根本没打开过 → 不要凭空把面板拉出来。
  assert.equal(shouldHealStaleView({ wasOpen: false, hasView: false, attempts: 0 }), false);
  assert.ok(STALE_VIEW_CHECK_DELAY_MS > 0 && STALE_VIEW_CHECK_DELAY_MS < 10_000);

  // 接线要在：激活时记标记、检查后调 reloadWebview。
  const { readFileSync } = await import('node:fs');
  const ext = readFileSync('src/extension.ts', 'utf8');
  assert.match(ext, /workspaceState\.update\(VIEW_OPENED_KEY, true\)/, '解析时要记住「打开过」');
  assert.match(ext, /shouldHealStaleView\(\{[\s\S]{0,200}hasView: chat\.hasWebview\(\)/s, '检查要真的看这次有没有句柄');
  assert.match(ext, /chat\.reloadWebview\('stale-after-restart'\)/, '没有句柄就主动重新解析 + 重赋 HTML');
});

/**
 * 用户 2026-12-20：「HWCHAT 的对话框里面的内容，有时候会消失，重载后又出现」。
 *
 * 根因：`pushedMessagesKey`（决定要不要带消息正文）在 iframe 重建 / 视图切回重载 /
 * 收到 ready 时**没有重置**。新文档里 JS 状态是空的，宿主却按旧签名判成「消息没变」，
 * 只发 `messagesUnchanged: true` + 空列表 → 对话内容整块消失；重载窗口重新解析视图
 * （webviewGeneration +1）才会再推一次全量。
 */
test('界面文档重建后（ready / 重载界面）必须重推全量消息，不能只发「消息没变」', async () => {
  const { panel, dir, storage } = await makePanel();
  try {
    const conversation = await storage.createConversation('消失测试');
    await storage.appendMessage(conversation.id, { role: 'user', content: '这条消息不能消失' });
    const internals = panel as unknown as {
      setActiveConversation: (id: string) => void;
      sendState: () => Promise<void>;
    };
    internals.setActiveConversation(conversation.id);

    const posted: Array<Record<string, unknown>> = [];
    let receive: ((message: unknown) => void) | undefined;
    let html = '';
    const fakeView = {
      visible: true,
      onDidDispose: () => ({ dispose() { /* noop */ } }),
      onDidChangeVisibility: () => ({ dispose() { /* noop */ } }),
      webview: {
        options: {} as never,
        cspSource: 'vscode-resource:',
        asWebviewUri: (uri: { toString(): string }) => uri,
        onDidReceiveMessage: (handler: (message: unknown) => void) => {
          receive = handler;
          return { dispose() { /* noop */ } };
        },
        async postMessage(message: Record<string, unknown>) {
          posted.push(message);
          return true;
        },
        set html(value: string) { html = value; },
        get html() { return html; },
      },
    };
    panel.resolveWebviewView(fakeView as never);
    assert.ok(receive, '要捕获 webview 的入站消息处理器');

    await internals.sendState();
    const first = posted.filter((m) => m.type === 'state')
      .map((m) => m as unknown as { state: { messages: unknown[]; messagesUnchanged?: boolean } })
      .find((m) => m.state.messages.length === 1 && m.state.messagesUnchanged !== true);
    assert.ok(first, '首次解析后要真的把消息推过去一次');

    // 模拟 VS Code 在视图切回时重新加载了之前的 HTML（不经过 resolveWebviewView）：
    // 新文档会重新报 ready。
    const beforeReady = posted.length;
    receive({ type: 'ready' });
    let afterReady: { state: { messages: unknown[]; messagesUnchanged?: boolean } } | undefined;
    for (let attempt = 0; attempt < 50 && !afterReady; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      afterReady = posted.slice(beforeReady).reverse().find((m) => m.type === 'state') as typeof afterReady;
    }
    assert.ok(afterReady, 'ready 之后要重新推状态');
    assert.notEqual(afterReady.state.messagesUnchanged, true, '新文档不能收到「消息没变」');
    assert.equal(afterReady.state.messages.length, 1, '重建后的界面必须重新拿到消息列表');

    // 手动「重新加载界面」同样要重推全量。
    const beforeReload = posted.length;
    panel.reloadWebview('manual');
    let afterReload: { state: { messages: unknown[]; messagesUnchanged?: boolean } } | undefined;
    for (let attempt = 0; attempt < 50 && !afterReload; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      afterReload = posted.slice(beforeReload).reverse().find((m) => m.type === 'state') as typeof afterReload;
    }
    assert.ok(afterReload, '重载界面后要推状态');
    assert.notEqual(afterReload.state.messagesUnchanged, true);
    assert.equal(afterReload.state.messages.length, 1);
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('状态推送被 webview 丢弃时不能记下签名：下一次必须重发消息（否则永远空白）', async () => {
  const { panel, dir, storage } = await makePanel();
  try {
    const conversation = await storage.createConversation('丢包测试');
    await storage.appendMessage(conversation.id, { role: 'user', content: '掉了一次推送也要回来' });
    const internals = panel as unknown as {
      setActiveConversation: (id: string) => void;
      sendState: () => Promise<void>;
    };
    internals.setActiveConversation(conversation.id);

    const posted: Array<Record<string, unknown>> = [];
    let deliver = false;
    let html = '';
    const fakeView = {
      visible: true,
      onDidDispose: () => ({ dispose() { /* noop */ } }),
      onDidChangeVisibility: () => ({ dispose() { /* noop */ } }),
      webview: {
        options: {} as never,
        cspSource: 'vscode-resource:',
        asWebviewUri: (uri: { toString(): string }) => uri,
        onDidReceiveMessage: () => ({ dispose() { /* noop */ } }),
        async postMessage(message: Record<string, unknown>) {
          posted.push(message);
          return deliver;
        },
        set html(value: string) { html = value; },
        get html() { return html; },
      },
    };
    panel.resolveWebviewView(fakeView as never);

    // webview 暂时不可用：推送被丢弃。
    await internals.sendState();
    // 恢复后即使消息内容一个字没变，下一次推送也必须重新带上消息列表。
    deliver = true;
    const before = posted.length;
    await internals.sendState();
    const recovered = posted.slice(before).reverse().find((m) => m.type === 'state') as {
      state: { messages: unknown[]; messagesUnchanged?: boolean };
    };
    assert.ok(recovered, '恢复后要有状态推送');
    assert.notEqual(recovered.state.messagesUnchanged, true, '丢弃过的那次不能算已送达');
    assert.equal(recovered.state.messages.length, 1, '恢复后必须把消息重新发出去');
  } finally {
    panel.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('界面端兜底：新文档收到「消息没变」时向宿主请求全量，而不是空白到底', async () => {
  const { readFileSync } = await import('node:fs');
  const js = readFileSync('media/chat.js', 'utf8');
  assert.match(js, /incoming\.messagesUnchanged === true && switchedConversation[\s\S]{0,240}requestFullState/, '新文档收到「消息没变」要请求全量');
  const panel = readFileSync('src/views/chatPanel.ts', 'utf8');
  assert.match(panel, /case 'requestFullState':[\s\S]{0,120}markWebviewDocumentFresh\(\)/, '宿主收到请求要重置签名');
});
