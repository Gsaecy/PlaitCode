/**
 * 「需要你做的」这一节的识别（纯函数，webview 与单测共用）。
 *
 * 用户 2026-12-12（贴图）：「为什么『需要你做的』这个本应该是 agent 执行完后的结论和
 * 建议的模块，出现后，任务还在执行？不应该执行完才出现吗？」
 *
 * 他说得对，而且这轮**又跑了很久**才结束。这一节在提示词里的定位是收尾，但模型会在
 * 一轮中间写出来，后面还有工具调用与新段落 —— 界面照实渲染，读起来就像「任务已经
 * 结束了」，实际它还在跑。
 *
 * 这里只负责「认出标题」与「这一节到哪结束」，展示方式交给渲染层
 * （进行中 → 收起并标注「阶段性结论」；已结束 → 正常展开）。
 * 不改动消息原文：复制按钮复制的仍是模型写的全文。
 */
(function () {
  /**
   * 标题的规范化比对。
   *
   * 认：`需要你做的`、`🔔 需要你做的`、`**需要你做的**`、`需要你做的（共 3 步）`、
   * `What you need to do`。
   * 不认：正文里顺口提到「需要你做的」这半句 —— 要求整段就是这个标题
   * （去掉标点、表情、加粗符号之后完全一致，或只多一个括号说明）。
   */
  const TITLE = /^(?:需要你做的|需要你执行|你要做的|what you (?:need|have) to do)\s*(?:[（(][^）)]{0,40}[）)])?\s*[:：。.!！]?$/iu;

  /** 去掉标题里的装饰：`#`、`>`、表情、加粗、行内代码、标点。 */
  function normalizeTitle(text) {
    return String(text == null ? '' : text)
      .replace(/^\s*(?:#{1,6}|>+)\s*/, '')
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]/gu, '')
      .replace(/[*_`~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** 这一段文字是不是「需要你做的」标题。 */
  function isFollowUpTitle(text) {
    const value = normalizeTitle(text);
    if (!value) return false;
    return TITLE.test(value);
  }

  /**
   * 从文本里找**最后**一个这样的标题行，返回它的行下标；找不到返回 -1。
   *
   * 为什么取最后一个：同一轮里模型可能先写一段、被工具打断、再写结论，
   * 用户真正要看的是最后那份。
   */
  function findFollowUpLine(text) {
    const lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n');
    let found = -1;
    for (let index = 0; index < lines.length; index += 1) {
      if (isFollowUpTitle(lines[index])) found = index;
    }
    return found;
  }

  /**
   * 把正文切成三段：`before`（这一节之前）、`section`（这一节本身）、`after`（之后）。
   *
   * 这一节的结尾 = 下一个标题行（`#` 开头）之前。这样「结论之后模型又接着干活」的
   * 那部分内容落在 `after` 里，仍然照常显示，只把结论那一块标成阶段性。
   */
  function splitFollowUpSection(text) {
    const source = String(text == null ? '' : text).replace(/\r\n/g, '\n');
    const startLine = findFollowUpLine(source);
    if (startLine < 0) return { before: source, section: '', after: '' };
    const lines = source.split('\n');
    let endLine = lines.length;
    for (let index = startLine + 1; index < lines.length; index += 1) {
      if (/^\s{0,3}#{1,6}\s/.test(lines[index])) { endLine = index; break; }
    }
    return {
      before: lines.slice(0, startLine).join('\n'),
      section: lines.slice(startLine, endLine).join('\n'),
      after: lines.slice(endLine).join('\n'),
    };
  }

  globalThis.HWChatFollowUpSection = { isFollowUpTitle, findFollowUpLine, splitFollowUpSection, normalizeTitle };
})();