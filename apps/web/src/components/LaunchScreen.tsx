import { useState } from 'react';
import { motion } from 'motion/react';
import {
  BookOpen,
  FolderOpen,
  RefreshCw,
  Settings2,
  Sparkles,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { HealthResponse } from '@novel-agent/protocol';
import { isTauriRuntime, pickProjectFolder } from '../lib/bridge';

export interface LaunchScreenProps {
  sidecarUrl: string;
  health: HealthResponse | null;
  healthError: string | null;
  checkingHealth: boolean;
  opening: boolean;
  openError: string | null;
  onRetryHealth: () => Promise<void>;
  onOpenProject: (path: string) => Promise<void>;
  onOpenSettings: () => void;
  onEnterDemo: () => void;
}

const ENTRANCE_SPRING = {
  type: 'spring' as const,
  stiffness: 380,
  damping: 32,
  mass: 0.9,
};

export function LaunchScreen({
  sidecarUrl,
  health,
  healthError,
  checkingHealth,
  opening,
  openError,
  onRetryHealth,
  onOpenProject,
  onOpenSettings,
  onEnterDemo,
}: LaunchScreenProps) {
  const [folderPath, setFolderPath] = useState('');
  const [picking, setPicking] = useState(false);
  const inTauri = isTauriRuntime();

  const handlePickFolder = async () => {
    setPicking(true);
    try {
      const selected = await pickProjectFolder();
      if (selected) {
        setFolderPath(selected);
        await onOpenProject(selected);
      }
    } finally {
      setPicking(false);
    }
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = folderPath.trim();
    if (!trimmed) return;
    await onOpenProject(trimmed);
  };

  return (
    <div className="flex min-h-screen flex-col bg-[#F7F8FA] text-[#18202C]">
      <header className="flex h-14 items-center justify-between border-b border-[#DCE2EC] bg-white px-6">
        <div className="flex items-center gap-2.5">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#18202C] text-white">
            <BookOpen className="h-4 w-4" />
          </span>
          <span className="text-sm font-semibold tracking-tight">Novel Agent</span>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5 rounded-full border border-[#DCE2EC] bg-[#F7F8FA] px-3 py-1 text-xs">
            {health ? (
              <>
                <Wifi className="h-3.5 w-3.5 text-[#157F5E]" />
                <span className="text-[#18202C]">Sidecar 已连接</span>
                <span className="font-mono text-[11px] text-[#546175]">
                  v{health.version}
                </span>
              </>
            ) : (
              <>
                <WifiOff className="h-3.5 w-3.5 text-[#C23B3B]" />
                <span className="text-[#546175]">
                  {checkingHealth ? '正在连接 Sidecar…' : '未连接到 Sidecar'}
                </span>
                <button
                  type="button"
                  onClick={() => void onRetryHealth()}
                  disabled={checkingHealth}
                  aria-label="重新连接 Sidecar"
                  className="ml-1 rounded p-0.5 text-[#2B5CE6] transition-colors hover:bg-[#E8F0FE]"
                >
                  <RefreshCw
                    className={`h-3 w-3 ${checkingHealth ? 'animate-spin' : ''}`}
                  />
                </button>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#DCE2EC] bg-white px-3 py-1.5 text-xs font-medium text-[#18202C] transition-colors hover:bg-[#F7F8FA]"
          >
            <Settings2 className="h-3.5 w-3.5 text-[#546175]" />
            模型设置
          </button>
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center px-6 py-12">
        {/* Animated outer container only transforms y + opacity */}
        <motion.div
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={ENTRANCE_SPRING}
          className="w-full max-w-xl"
        >
          {/* Static elevation shadow isolated on non-animated inner panel */}
          <div className="rounded-2xl border border-[#DCE2EC] bg-white p-8 shadow-sm">
            <h1 className="font-serif text-2xl font-semibold tracking-tight text-[#18202C]">
              打开你的小说工作台
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-[#546175]">
              选择一个本地文件夹作为小说项目。正文章节、大纲与世界观均以标准 Markdown 存放，AI
              改稿需经你的内联审阅确认，设定更新支持一键回滚。
            </p>

            <div className="mt-7 space-y-4">
              {inTauri && (
                <button
                  type="button"
                  onClick={() => void handlePickFolder()}
                  disabled={picking || opening}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#2B5CE6] px-4 py-3 text-sm font-medium text-white transition-colors hover:bg-[#214BC4] disabled:opacity-50"
                >
                  <FolderOpen className="h-4 w-4" />
                  {picking || opening ? '正在打开文件夹…' : '选择本地小说文件夹'}
                </button>
              )}

              <form onSubmit={handleFormSubmit} className="space-y-2.5">
                <label
                  htmlFor="project-folder-path"
                  className="block text-xs font-medium text-[#18202C]"
                >
                  {inTauri ? '或直接输入项目路径' : '小说项目文件夹路径（浏览器开发模式）'}
                </label>
                <div className="flex gap-2">
                  <input
                    id="project-folder-path"
                    type="text"
                    value={folderPath}
                    onChange={(e) => setFolderPath(e.target.value)}
                    placeholder="例如 E:\novels\starlight-chronicle"
                    className="flex-1 rounded-lg border border-[#DCE2EC] bg-[#F7F8FA] px-3.5 py-2.5 font-mono text-xs text-[#18202C] placeholder:text-[#7B8798] focus:border-[#2B5CE6] focus:bg-white focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={opening || !folderPath.trim()}
                    className="rounded-lg bg-[#2B5CE6] px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-[#214BC4] disabled:opacity-50"
                  >
                    {opening ? '打开中…' : '打开项目'}
                  </button>
                </div>
                <p className="text-[11px] text-[#7B8798]">
                  若目录内尚无 <code className="font-mono">novel.json</code>，Sidecar 将自动初始化标准目录结构。
                </p>
              </form>

              {(openError || healthError) && (
                <div className="rounded-lg border border-[#F5C2C2] bg-[#FCECEC] px-3.5 py-2.5 text-xs text-[#C23B3B]">
                  {openError ??
                    `无法连接本地 Sidecar（${sidecarUrl}）：${healthError}`}
                </div>
              )}
            </div>

            <div className="mt-7 flex items-center justify-between border-t border-[#EEF1F5] pt-5">
              <span className="font-mono text-[11px] text-[#7B8798]">
                Endpoint {sidecarUrl}
              </span>
              <button
                type="button"
                onClick={onEnterDemo}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[#2B5CE6] transition-colors hover:bg-[#E8F0FE]"
              >
                <Sparkles className="h-3.5 w-3.5" />
                预览离线演示工作台
              </button>
            </div>
          </div>
        </motion.div>
      </main>
    </div>
  );
}
