/**
 * 把 `media/chat.js` 真的挂到一个 DOM 上（linkedom），用来**执行**界面行为。
 *
 * 为什么需要它：`media/chat.js` 是个 IIFE，内部函数拿不到；以前只能
 * 「读源码 + 正则断言」——源码改个写法就红、行为坏了却可能绿。
 * 这里按真机协议推 `{ type: 'state', state }`，然后直接读 DOM（class / 属性 / 文本）。
 *
 * 用法：
 * ```ts
 * const dom = await mountChatDom();
 * dom.push({ ...BASE, messages: [...] });
 * dom.document.querySelector('.message.user')...
 * ```
 */

import { readFileSync } from 'node:fs';
import { messageScriptTag } from '../../core/i18n';

const CHAT_JS = readFileSync('media/chat.js', 'utf8');

/**
 * 真机上「在 chat.js 之前加载」的那些纯函数脚本（顺序与 `chatPanel` 注入 HTML 时一致）。
 *
 * 为什么测试里也要真的加载它们：chat.js 对每一个都有 `globalThis.HWChatX || 兜底` 的退路，
 * 所以只跑 chat.js 时用到的是**兜底实现**——以前这里就踩过：兜底把每一行正文都当成代码块，
 * 而这类问题只有用真实实现才会暴露。
 */
const MEDIA_MODULES = [
  'code-block-meta.js',
  'todo-panel-state.js',
  'ui-icons.js',
  'callout-meta.js',
  'secret-scan.js',
  'toast-timing.js',
  'follow-up-format.js',
  'follow-up-section.js',
  'file-reference.js',
  'inline-append.js',
  'stream-repair.js',
];

let mediaModulesLoaded = false;

/**
 * 把这些脚本挂到 Node 的全局上（chat.js 里的 `globalThis` 就是它）。
 *
 * 只挂一次：每次用例重复执行既慢又会互相覆盖状态。
 */
function loadMediaModules(): void {
  if (mediaModulesLoaded) return;
  /*
   * 浏览器全局的补丁。真机上它们由 Chromium 提供；这里跑在 Node 里。
   *
   * 以前不会碰到：`chat.js` 里的 `flattenEmojiIcons()` 在 `ui-icons.js` 没加载时
   * 直接 return。现在真的加载了，它就会走 `document.createTreeWalker(..., NodeFilter.SHOW_TEXT)`。
   */
  const shared = globalThis as unknown as Record<string, unknown>;
  if (!shared.NodeFilter) {
    shared.NodeFilter = {
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
      FILTER_SKIP: 3,
      SHOW_ALL: 0xFFFFFFFF,
      SHOW_ELEMENT: 0x1,
      SHOW_ATTRIBUTE: 0x2,
      SHOW_TEXT: 0x4,
      SHOW_COMMENT: 0x80,
    };
  }
  for (const name of MEDIA_MODULES) {
    const source = readFileSync(`media/${name}`, 'utf8');
    new Function('globalThis', source)(globalThis);
  }
  mediaModulesLoaded = true;
}

/** chat.js 用一个 id 列表一次性取节点（`Object.fromEntries([...])`）。 */
export function elementIds(): string[] {
  const start = CHAT_JS.indexOf('const elements = Object.fromEntries([');
  if (start < 0) throw new Error('chat.js 里找不到元素清单');
  const end = CHAT_JS.indexOf('].map((id) => [id,', start);
  if (end <= start) throw new Error('元素清单缺少结束标记');
  return [...CHAT_JS.slice(start, end).matchAll(/'([A-Za-z0-9_-]+)'/g)].map((m) => String(m[1]));
}

function tagFor(id: string): string {
  if (id === 'promptInput' || id === 'messageEditorInput') return 'textarea';
  if (/Input$/.test(id)) return 'select';
  if (/Button$/.test(id)) return 'button';
  return 'div';
}

/** 不在元素清单里、但 chat.js 会用 `getElementById` 直接取的元素。 */
const EXTRA_IDS = ['teamTaskBar', 'teamTaskProject', 'teamTaskTitle', 'teamTaskStop'];

function buildMarkup(): string {
  const body = [...elementIds(), ...EXTRA_IDS]
    .map((id) => `<${tagFor(id)} id="${id}"></${tagFor(id)}>`)
    .join('');
  // 真机把翻译表作为 `<script id="hwchat-i18n">` 嵌进页面；用同一个生成器，
  // 否则 `t()` 只能拿到 key，断言就看不出提示文案到底写了什么。
  return `<!DOCTYPE html><html><head>${messageScriptTag('zh')}</head><body>${body}</body></html>`;
}

export interface MountedChatDom {
  document: any;
  window: any;
  /** chat.js 挂载期或运行期抛出的错误（应当为空）。 */
  errors: string[];
  /** 发给扩展的消息（`vscode.postMessage`）。 */
  posted: Array<Record<string, unknown>>;
  /** 推一条 `{ type: 'state', state }` 给界面。 */
  push: (state: Record<string, unknown>, streamingConversationId?: string | null) => void;
  /** 推任意消息（附件字节回包、语音状态等）。 */
  send: (data: Record<string, unknown>) => void;
}

export async function mountChatDom(): Promise<MountedChatDom> {
  const { parseHTML } = await import('linkedom');
  const { window, document } = parseHTML(buildMarkup()) as any;
  const errors: string[] = [];
  const posted: Array<Record<string, unknown>> = [];
  window.acquireVsCodeApi = () => ({
    postMessage: (message: Record<string, unknown>) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  });
  window.addEventListener('error', (event: any) => {
    errors.push(String(event?.error?.message ?? event?.message ?? event));
  });
  window.matchMedia = window.matchMedia
    ?? (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
  window.requestAnimationFrame = window.requestAnimationFrame ?? ((cb: () => void) => setTimeout(cb, 0));
  /*
   * `window.getSelection` 在 linkedom 里没有。
   *
   * 界面重画前会检查「用户是不是正选着消息里的文字」（有选区就不动 DOM，免得把选区
   * 弄丢）。以前只有单次推送的用例，走不到这条路径；现在有「流式继续写」的用例，
   * 第一次重画就会调用它 —— 补一个「没有选区」的最小实现。
   */
  window.getSelection = window.getSelection ?? (() => ({
    rangeCount: 0,
    anchorNode: null,
    focusNode: null,
    toString: () => '',
    getRangeAt: () => null,
    removeAllRanges: () => undefined,
    addRange: () => undefined,
  }));
  window.ResizeObserver = window.ResizeObserver ?? class { observe() {} unobserve() {} disconnect() {} };
  /*
   * chat.js 复制图片时会用 `FileReader` 把 Blob 转成 data URL（HTML 里内联图片用）。
   * linkedom 没有它，缺了就会在「复制」路径上抛 ReferenceError —— 补一个最小实现。
   */
  if (!window.FileReader) {
    window.FileReader = class {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      async readAsDataURL(blob: any): Promise<void> {
        try {
          const bytes = Buffer.from(await blob.arrayBuffer());
          this.result = `data:${blob.type || 'application/octet-stream'};base64,${bytes.toString('base64')}`;
          this.onload?.();
        } catch {
          this.onerror?.();
        }
      }
    };
  }
  // chat.js 会读 `<select>` 的 selectedOptions / options，linkedom 没有。
  for (const element of document.querySelectorAll('select')) {
    if (element.selectedOptions === undefined) {
      Object.defineProperty(element, 'selectedOptions', { value: [], configurable: true });
    }
    if (element.options === undefined) {
      Object.defineProperty(element, 'options', { value: [], configurable: true });
    }
  }

  try {
    loadMediaModules();
    const run = new Function('window', 'document', 'acquireVsCodeApi', CHAT_JS);
    run(window, document, window.acquireVsCodeApi);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  const send = (data: Record<string, unknown>): void => {
    const event = new window.Event('message');
    (event as any).data = data;
    window.dispatchEvent(event);
  };
  const push = (state: Record<string, unknown>, streamingConversationId: string | null = null): void => {
    send({ type: 'state', state: { ...state }, streamingConversationId });
  };
  return { document, window, errors, posted, push, send };
}

/** 一份够用的基础状态（每个用例只覆盖自己关心的字段）。 */
export const BASE_STATE = {
  conversation: { id: 'c1', title: '对话', archived: false },
  messages: [] as unknown[],
  tasks: [],
  settings: { sendOnEnter: true },
  streaming: false,
  runningConversationIds: [] as string[],
};

/** 造一条用户消息（可带附件）。 */
export function userMessage(content: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const at = new Date('2026-11-25T12:00:00Z').getTime();
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content,
    status: 'complete',
    at,
    createdAt: at,
    ...extra,
  };
}
