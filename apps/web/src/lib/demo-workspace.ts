import type {
  AuditEntry,
  ChapterDoc,
  ChapterSuggestion,
  OutlineDoc,
  ProjectInfo,
  WikiDoc,
} from '@novel-agent/protocol';
import type { UiChatMessage } from '../components/ChatPane';

const NOW = new Date().toISOString();

export const DEMO_PROJECT: ProjectInfo = {
  id: 'demo-starlight',
  title: '雨夜钟楼记',
  rootPath: 'E:\\novels\\rain-clocktower',
  author: '大宫茉莉',
  chapters: [
    {
      id: '001-chapter',
      title: '第一章 雨落青石巷',
      filename: '001-chapter.md',
      order: 0,
      wordCount: 312,
      updatedAt: NOW,
    },
    {
      id: '002-chapter',
      title: '第二章 停摆的钟针',
      filename: '002-chapter.md',
      order: 1,
      wordCount: 248,
      updatedAt: NOW,
    },
  ],
  createdAt: NOW,
  updatedAt: NOW,
};

export const DEMO_CHAPTER_DOCS: Record<string, ChapterDoc> = {
  '001-chapter': {
    meta: DEMO_PROJECT.chapters[0]!,
    content: `# 第一章 雨落青石巷

十月的雨总是在钟声敲过九下之后落下来。林砚合上怀表，抬头看了一眼街角那座爬满常春藤的旧钟楼，屋檐垂下的水线在路灯下泛着冷白的光。

他走进青石巷深处，手里提着一盏没点亮的铜灯。鞋底踩在积水里发出很轻的响声，像是有人在暗处跟着他的脚步节拍数数。

巷尾那扇漆皮剥落的木门虚掩着。门缝里透出一点松节油和旧纸页混杂的气味，正是三天前失踪的修表匠留下的线索。`,
  },
  '002-chapter': {
    meta: DEMO_PROJECT.chapters[1]!,
    content: `# 第二章 停摆的钟针

修表匠的工作台整洁得反常。十二只黄铜齿轮按大小排成一列，唯独少了最核心的那枚擒纵轮。

林砚把铜灯放在桌面，光线扫过墙上泛黄的蓝图——钟楼顶层的机械结构被人用红墨水重新标注过。`,
  },
};

export const DEMO_OUTLINE: OutlineDoc = {
  content: `# 全书大纲：雨夜钟楼记

## 第一卷 失声的齿轮
- 第一章：林砚循着修表匠失踪前寄出的匿名信，在雨夜进入青石巷。
- 第二章：在旧作坊发现被红墨水改写的钟楼蓝图，引出十年前的钟声停摆事件。`,
  updatedAt: NOW,
};

export const DEMO_WIKI: WikiDoc[] = [
  {
    path: 'characters/lin-yan.md',
    category: 'characters',
    title: '林砚（主角）',
    content: '# 林砚\n\n前任报社调查记者，随身携带一枚从父亲那里继承的旧怀表，对机械声响极其敏感。',
    updatedAt: NOW,
  },
];

export const DEMO_SUGGESTION: ChapterSuggestion = {
  id: 'sug-demo-1',
  chapterId: '001-chapter',
  originalText: '鞋底踩在积水里发出很轻的响声，像是有人在暗处跟着他的脚步节拍数数。',
  proposedText: '鞋底碾过浅洼时带起细碎水声，在窄巷石壁间反复回荡，宛如暗处有人正贴着他的步频默数。',
  rationale: '增强听觉画面感与狭窄雨巷的悬疑压迫感，避免「很轻的响声」略显平淡。',
  status: 'pending',
  createdAt: NOW,
};

export const DEMO_MESSAGES: UiChatMessage[] = [
  {
    id: 'msg-demo-u1',
    role: 'user',
    content: '帮我检查第一章第二段的氛围描写，让雨夜跟踪的紧张感更强一些，并同步补充大纲备注。',
    createdAt: NOW,
  },
  {
    id: 'msg-demo-a1',
    role: 'assistant',
    reasoning:
      '先检索人物设定确认林砚对声响敏感的特征，再读取第一章第二段定位节奏偏平的句子。正文修改必须走 propose_chapter_edit 提议，由作者在画布内审阅确认。',
    toolCalls: [
      {
        toolCallId: 'tc-demo-1',
        toolName: 'search_book',
        args: { query: '林砚 声响' },
        result: [{ path: 'wiki/characters/lin-yan.md', snippet: '对机械声响极其敏感' }],
      },
      {
        toolCallId: 'tc-demo-2',
        toolName: 'propose_chapter_edit',
        args: { chapterId: '001-chapter' },
        result: { suggestionId: 'sug-demo-1', status: 'pending' },
      },
    ],
    content:
      '我结合设定里林砚「对声响敏锐」的特征，为第一章第二段生成了一条改稿建议，已在右侧正文中标出对应句子，你可以直接点选接受或拒绝。',
    suggestions: [DEMO_SUGGESTION],
    createdAt: NOW,
  },
];

export const DEMO_AUDIT: AuditEntry[] = [
  {
    id: 'audit-demo-1',
    timestamp: NOW,
    provider: 'openai-compatible',
    model: 'gpt-4o-mini',
    requestMessages: [
      {
        id: 'm1',
        role: 'user',
        content: '帮我检查第一章第二段的氛围描写，让雨夜跟踪的紧张感更强一些。',
      },
    ],
    toolCalls: [
      {
        toolCallId: 'tc-demo-1',
        toolName: 'search_book',
        args: { query: '林砚 声响' },
        result: [{ path: 'wiki/characters/lin-yan.md' }],
      },
      {
        toolCallId: 'tc-demo-2',
        toolName: 'propose_chapter_edit',
        args: { chapterId: '001-chapter' },
        result: { suggestionId: 'sug-demo-1' },
      },
    ],
    usage: {
      promptTokens: 1240,
      completionTokens: 318,
      totalTokens: 1558,
    },
    latencyMs: 1420,
  },
];
