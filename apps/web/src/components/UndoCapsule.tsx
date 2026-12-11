import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { RotateCcw, X, FileCheck2 } from 'lucide-react';

export interface DocUpdateNotice {
  snapshotId: string;
  targetPath: string;
  summary?: string;
}

export interface UndoCapsuleProps {
  notice: DocUpdateNotice | null;
  onUndo: (snapshotId: string) => Promise<void>;
  onDismiss: () => void;
  /** Auto-hide delay in milliseconds (defaults to 7000ms). */
  autoHideMs?: number;
}

const SPRING = {
  type: 'spring' as const,
  stiffness: 420,
  damping: 34,
  mass: 0.85,
};

/**
 * Floating bottom capsule shown whenever the Agent directly writes outline.md or wiki/**.
 * Motion performance rule: the animated wrapper only transforms `y` and `opacity`;
 * static box-shadow lives strictly on the non-animated inner surface.
 */
export function UndoCapsule({
  notice,
  onUndo,
  onDismiss,
  autoHideMs = 7000,
}: UndoCapsuleProps) {
  const [paused, setPaused] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    setErrorText(null);
    setUndoing(false);
  }, [notice?.snapshotId]);

  useEffect(() => {
    if (!notice || paused || undoing) return;
    const timer = window.setTimeout(() => {
      onDismiss();
    }, autoHideMs);
    return () => window.clearTimeout(timer);
  }, [notice, paused, undoing, autoHideMs, onDismiss]);

  const handleUndoClick = async () => {
    if (!notice || undoing) return;
    setUndoing(true);
    setErrorText(null);
    try {
      await onUndo(notice.snapshotId);
      onDismiss();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : '撤销失败');
      setUndoing(false);
    }
  };

  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-5 z-50 flex justify-center px-4"
      aria-live="polite"
    >
      <AnimatePresence>
        {notice && (
          <motion.div
            key={notice.snapshotId}
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 14 }}
            transition={SPRING}
            onMouseEnter={() => setPaused(true)}
            onMouseLeave={() => setPaused(false)}
            onFocus={() => setPaused(true)}
            onBlur={() => setPaused(false)}
            className="pointer-events-auto"
          >
            {/* Static shadow isolated on non-animated inner layer */}
            <div
              role="status"
              className="flex items-center gap-3 rounded-full border border-[#2C3748] bg-[#18202C] py-2 pl-4 pr-2.5 text-sm text-white shadow-lg"
            >
              <FileCheck2 className="h-4 w-4 shrink-0 text-[#6EA0FF]" aria-hidden="true" />
              <div className="flex flex-col leading-snug">
                <span className="font-medium text-white">
                  已更新 <code className="font-mono text-xs text-[#C6DAFF]">{notice.targetPath}</code>
                </span>
                {notice.summary && !errorText && (
                  <span className="max-w-[320px] truncate text-xs text-[#A9B5C7]">
                    {notice.summary}
                  </span>
                )}
                {errorText && (
                  <span className="text-xs text-[#FF9B9B]">{errorText}</span>
                )}
              </div>

              <button
                type="button"
                onClick={handleUndoClick}
                disabled={undoing}
                className="ml-1 inline-flex items-center gap-1.5 rounded-full bg-white/12 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white/20 disabled:opacity-50"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                {undoing ? '撤销中…' : '撤销'}
              </button>

              <button
                type="button"
                onClick={onDismiss}
                aria-label="关闭提示"
                className="rounded-full p-1 text-[#A9B5C7] transition-colors hover:bg-white/10 hover:text-white"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
