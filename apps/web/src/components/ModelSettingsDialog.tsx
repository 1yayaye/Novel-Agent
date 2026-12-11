import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { motion } from 'motion/react';
import { Eye, EyeOff, KeyRound, ShieldCheck, X } from 'lucide-react';
import type { ModelProviderConfig, ModelProviderType } from '@novel-agent/protocol';
import { isTauriRuntime } from '../lib/bridge';
import {
  PROVIDER_META,
  loadProviderApiKey,
  saveModelConfig,
} from '../lib/model-config';

export interface ModelSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  config: ModelProviderConfig;
  onSave: (next: ModelProviderConfig) => void;
}

const PROVIDERS: ModelProviderType[] = [
  'openai-compatible',
  'anthropic',
  'google',
];

const PANEL_SPRING = {
  type: 'spring' as const,
  stiffness: 420,
  damping: 34,
  mass: 0.8,
};

export function ModelSettingsDialog({
  open,
  onOpenChange,
  config,
  onSave,
}: ModelSettingsDialogProps) {
  const [provider, setProvider] = useState<ModelProviderType>(config.provider);
  const [baseUrl, setBaseUrl] = useState(config.baseUrl ?? '');
  const [model, setModel] = useState(config.model);
  const [apiKey, setApiKey] = useState(config.apiKey ?? '');
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setProvider(config.provider);
    setBaseUrl(config.baseUrl ?? PROVIDER_META[config.provider].defaultBaseUrl);
    setModel(config.model);
    setApiKey(config.apiKey ?? '');
    setShowKey(false);
    setError(null);
  }, [open, config]);

  const handleProviderChange = async (nextProvider: ModelProviderType) => {
    setProvider(nextProvider);
    setError(null);
    const meta = PROVIDER_META[nextProvider];
    setModel(meta.defaultModel);
    setBaseUrl(meta.defaultBaseUrl);
    try {
      const existingKey = await loadProviderApiKey(nextProvider);
      setApiKey(existingKey);
    } catch {
      setApiKey('');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const saved = await saveModelConfig({
        provider,
        model: model.trim(),
        ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      onSave(saved);
      onOpenChange(false);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : '配置格式无效，请检查 Base URL 与模型名。',
      );
    } finally {
      setSaving(false);
    }
  };

  const inTauri = isTauriRuntime();

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay asChild>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-40 bg-[#18202C]/35"
          />
        </Dialog.Overlay>

        <Dialog.Content asChild>
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            {/* Animated wrapper touches transform + opacity only */}
            <motion.div
              initial={{ opacity: 0, y: 12, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={PANEL_SPRING}
              className="w-full max-w-lg"
            >
              {/* Static shadow isolated on non-animated inner panel */}
              <div className="rounded-xl border border-[#DCE2EC] bg-white shadow-xl">
                <div className="flex items-center justify-between border-b border-[#DCE2EC] px-6 py-4">
                  <div>
                    <Dialog.Title className="text-base font-semibold text-[#18202C]">
                      模型与密钥设置
                    </Dialog.Title>
                    <Dialog.Description className="mt-0.5 text-xs text-[#546175]">
                      配置协创 Agent 使用的模型端点，密钥仅随单次请求透传给本地 Sidecar。
                    </Dialog.Description>
                  </div>
                  <Dialog.Close asChild>
                    <button
                      type="button"
                      aria-label="关闭设置"
                      className="rounded-lg p-1.5 text-[#546175] transition-colors hover:bg-[#EEF1F5] hover:text-[#18202C]"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </Dialog.Close>
                </div>

                <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5">
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-[#18202C]">
                      模型提供商
                    </label>
                    <div className="grid grid-cols-3 gap-2">
                      {PROVIDERS.map((item) => {
                        const selected = provider === item;
                        return (
                          <button
                            key={item}
                            type="button"
                            onClick={() => void handleProviderChange(item)}
                            className={`rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                              selected
                                ? 'border-[#2B5CE6] bg-[#E8F0FE] text-[#18202C]'
                                : 'border-[#DCE2EC] bg-white text-[#546175] hover:bg-[#F7F8FA]'
                            }`}
                          >
                            {PROVIDER_META[item].label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="model-base-url"
                      className="mb-1.5 block text-xs font-medium text-[#18202C]"
                    >
                      Base URL
                    </label>
                    <input
                      id="model-base-url"
                      type="url"
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder={PROVIDER_META[provider].baseUrlPlaceholder}
                      className="w-full rounded-lg border border-[#DCE2EC] bg-white px-3 py-2 font-mono text-xs text-[#18202C] placeholder:text-[#7B8798] focus:border-[#2B5CE6] focus:outline-none"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="model-name"
                      className="mb-1.5 block text-xs font-medium text-[#18202C]"
                    >
                      模型名称
                    </label>
                    <input
                      id="model-name"
                      type="text"
                      required
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder={PROVIDER_META[provider].defaultModel}
                      className="w-full rounded-lg border border-[#DCE2EC] bg-white px-3 py-2 font-mono text-xs text-[#18202C] placeholder:text-[#7B8798] focus:border-[#2B5CE6] focus:outline-none"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="model-api-key"
                      className="mb-1.5 flex items-center justify-between text-xs font-medium text-[#18202C]"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <KeyRound className="h-3.5 w-3.5 text-[#546175]" />
                        API Key
                      </span>
                      <span className="inline-flex items-center gap-1 font-normal text-[#157F5E]">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        {inTauri ? '系统凭据库加密保存' : '仅存当前浏览器会话'}
                      </span>
                    </label>
                    <div className="relative">
                      <input
                        id="model-api-key"
                        type={showKey ? 'text' : 'password'}
                        value={apiKey}
                        onChange={(e) => setApiKey(e.target.value)}
                        placeholder="sk-..."
                        autoComplete="off"
                        className="w-full rounded-lg border border-[#DCE2EC] bg-white py-2 pl-3 pr-10 font-mono text-xs text-[#18202C] placeholder:text-[#7B8798] focus:border-[#2B5CE6] focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setShowKey((prev) => !prev)}
                        aria-label={showKey ? '隐藏密钥' : '显示密钥'}
                        className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[#546175] transition-colors hover:bg-[#EEF1F5]"
                      >
                        {showKey ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  {error && (
                    <p className="rounded-lg bg-[#FCECEC] px-3 py-2 text-xs text-[#C23B3B]">
                      {error}
                    </p>
                  )}

                  <div className="flex items-center justify-end gap-2 pt-2">
                    <Dialog.Close asChild>
                      <button
                        type="button"
                        className="rounded-lg border border-[#DCE2EC] bg-white px-4 py-2 text-xs font-medium text-[#546175] transition-colors hover:bg-[#F7F8FA]"
                      >
                        取消
                      </button>
                    </Dialog.Close>
                    <button
                      type="submit"
                      disabled={saving}
                      className="rounded-lg bg-[#2B5CE6] px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-[#214BC4] disabled:opacity-50"
                    >
                      {saving ? '保存中…' : '保存配置'}
                    </button>
                  </div>
                </form>
              </div>
            </motion.div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
