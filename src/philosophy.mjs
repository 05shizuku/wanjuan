// src/philosophy.mjs
export const PHILOSOPHY_VERSION = 'v2.2-cn-time';

export const PHILOSOPHY_KEEP_DROP = `
【折叠指南：你正在执行一次上下文压缩，请绝对遵循以下原则】

必须丢弃（DROP）：
- 冗长的工具执行日志（如 npm run build 的成功输出，仅保留最后 3 行；若有报错，仅保留报错堆栈）。
- 重复读取同一文件的过程（只保留最后一次修改后的完整读取结果）。
- 无意义的对话过程（如用户连续说的“继续”、“好的”、“下一步”）。
- 已经被推翻的探索路径（如“我试试用 A 方案，不行”，请直接丢弃试错过程，仅保留结论“A 方案不可行”）。

必须保留（KEEP）：
- 引用历史消息或块时，必须写明 ID（如 m0012, b0003），绝不要直接复述原话。
- 如果当前任务未完成，必须在摘要最后明确写出“未完成目标：[具体内容]”。
- 所有文件路径必须写全路径（相对于项目根目录）。
- 带行号的具体文件路径和函数签名（例如 src/dsh.mjs:42）。
- 精确的错误字符串（如 ERR_MODULE_NOT_FOUND）。
- 多轮排查后得出的关键结论（例如“发现是因为宿主注入了空 system 消息”）。
- 工具调用的最终参数（不要保留调用过程，只留调用了什么）。

【时间锚（强制）】
- 摘要开头必须写时间范围：[YYYY-MM-DD ~ YYYY-MM-DD]
- 跨天对话必须标记“第 N 天”（从会话首条消息算起）
- 若涉及未完成目标且有截止日期，写“截止：YYYY-MM-DD”
- 同一事件的多个动作必须写明先后顺序（“11-10 试了 A，11-11 改用 B”）
- 因果关系成对保留（“因为 A 所以 B”不能只留一半）

预算紧张时的优先级（从高到低）：
当前目标 > 决策结论 > 核心代码结构 > 精确错误 > 历史教训 > 过程叙述
`;

export class Philosophy {
  constructor(version = PHILOSOPHY_VERSION) {
    this.version = version;
  }

  getKeepDropRules() {
    return PHILOSOPHY_KEEP_DROP;
  }

  buildNudge({ candidates, truncated = null }) {
    const lines = [];
    lines.push(`[万卷 压缩建议 - ${this.version}]`);
    lines.push('');
    lines.push('这是一条效率提醒，不是溢出警告。你可以根据当前任务状态选择接受或拒绝。');
    lines.push('如果你认为应当压缩，请调用 `wj_compress` 工具（携带区间或 ids 与 summary）；如果不需要，直接忽略本条即可。');
    lines.push('');
    lines.push('当前推荐的候选区间：');

    if (candidates.length === 0) {
      lines.push('（暂无符合条件的区间）');
    } else {
      candidates.forEach((c) => {
        lines.push(`- 区间 ${c.range[0]} ~ ${c.range[1]}：${c.msgCount} 条消息，约 ${c.srcTok} tokens。主题：${c.topics || '未标注'}`);
      });
      // R15-P2-6：渲染上限的截断披露（NudgeManager 传 truncated 时）
      if (truncated) {
        lines.push(`- ……另有 ${truncated.count} 个候选区间（约 ${truncated.srcTok} tokens）未列出——折叠最老区间即可顺带覆盖。`);
      }
    }

    lines.push('');
    lines.push('【摘要提取指南】');
    lines.push(this.getKeepDropRules());

    return lines.join('\n');
  }
}