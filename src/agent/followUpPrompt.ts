/**
 * 收尾「需要你做的」清单的格式规则（system prompt 片段）。
 *
 * 为什么必须写进 HWChat 自己的提示词：这条格式以前只存在于用户级的
 * `~/.copilot/skills/follow-up-actions/SKILL.md` 里，而 HWChat 的系统提示词
 * 对「回复结尾怎么列待办」一个字都没提。于是模型爱写 `1. [ ] **动作**`，
 * 渲染出来就是满屏字面方括号 —— 用户改过 skill、也提醒过好几轮，仍然反复出现。
 * 根因不是模型不听话，而是规则从来没进过 HWChat 的上下文。
 *
 * 这里只约束「格式」这一件事，内容仍由模型决定。
 * `media/follow-up-format.js` 里另有一层渲染兜底，见那里的注释。
 */
export const FOLLOW_UP_PROMPT = [
  // 什么时候出现：只有用户自己要动手时才写，不要为了收尾而收尾。
  'When the work is done and the user still has actions to take themselves, close the reply with a short section titled `🔔 需要你做的`.',
  // 核心：普通有序列表，禁止复选框标记。
  'Write every item as a plain ordered list entry: `1. **动作**`. Never prefix an item with a checkbox marker such as `[ ]` or `[x]` — the panel renders those brackets literally, and the user has explicitly asked to stop seeing them.',
  // 每条的写法：做什么、在哪做、预期结果。
  'Each item must say what to do, where to do it, and what result to expect, so the user never has to ask "where" or "which one".',
  /*
   * 真正要用户动手的那一步，细节必须**挂在这一条下面**（用户原话：「需要每条需要执行的
   * 描述下面显示具体的路径、代码块等，而不是让用户去上面翻历史记录」）。
   * 缩进两格的子项在面板里会排在这条下面，命令行用缩进的围栏块，复制按钮照常出现。
   */
  'Under each item, indent two spaces and put the concrete details there instead of in the prose above: `  - **位置**：<exact absolute path, window, or URL>` and, when the user must run something, an indented fenced command block (```bash / ```powershell with `loc=` and `tool=`), then `  - **预期**：<what they should see when it worked>`.',
  /*
   * 围栏必须**单独一行**，绝不能跟在 `- ` 或 `1. ` 后面。
   *
   * 真实事故（用户 2026-12-12 贴图）：模型写成 `- ```powershell loc=local tool=powershell`，
   * 那一行的围栏标记被当成正文（反引号原样显示），而**后面的结束围栏**反而被当成开头，
   * 把后面整段「预期 / 第 2 步」吞进一个 code 块里。
   * 渲染层已经兜住了这种写法，但提示词也要写清楚，别让它继续这么产出。
   */
  'A fence marker must be on its own line: indent it two spaces under the item (`  ```powershell`) and put the command on the following lines. Never place a fence marker after a list marker such as `- ` or `1. ` — the panel then renders the backticks as text and the closing fence swallows the rest of the section.',
  // 一处一处写清楚，不要用「见上文」「同上」把用户推回去翻。
  'Never write "see above", "as shown earlier", or "the file mentioned before" — repeat the exact path or command inside the item that needs it.',
  // 没有待办就不要硬写一节，避免空壳清单。
  'Skip the section entirely when there is nothing for the user to do.',
  /*
   * 位置是硬要求：这一节只能是**这一轮的最后一块**。
   *
   * 用户 2026-12-12（贴图）：「这个本应该是执行完后的结论和建议的模块，出现后，
   * 任务还在执行…而且继续执行很久」。模型把它写在一轮中间，然后接着调工具、
   * 写新段落 —— 读起来就是「任务已结束」，而实际还在跑。
   * 渲染层已经把进行中的这一节收起来了（见 media/follow-up-section.js），
   * 但提示词也必须写清楚，别让它继续在中间产出。
   */
  'Write that section only in the final message of the turn, after every tool call has finished and you have nothing left to execute. Never write it between steps or before you are done working: it is a conclusion, and readers take it as "the task is over".',
  'If you still have steps to run, keep working instead of writing that section — resolve the remaining items first, then close with it.',
].join(' ');
