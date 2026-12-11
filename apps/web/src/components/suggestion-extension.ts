import { Extension } from '@tiptap/react';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { ChapterSuggestion } from '@novel-agent/protocol';
import { findTextRangeInDoc } from '../lib/markdown';

export interface SuggestionPluginState {
  suggestions: ChapterSuggestion[];
  activeSuggestionId: string | null;
}

export const SUGGESTION_PLUGIN_KEY = new PluginKey<SuggestionPluginState>(
  'novel-agent-suggestions',
);

export interface SuggestionHighlightOptions {
  onSelectSuggestion?: (suggestionId: string) => void;
}

/**
 * TipTap / ProseMirror extension that decorates pending AI suggestions inline
 * without mutating the underlying chapter document.
 */
export const SuggestionHighlight = Extension.create<SuggestionHighlightOptions>({
  name: 'suggestionHighlight',

  addOptions() {
    return {
      onSelectSuggestion: undefined,
    };
  },

  addProseMirrorPlugins() {
    const onSelect = this.options.onSelectSuggestion;

    return [
      new Plugin<SuggestionPluginState>({
        key: SUGGESTION_PLUGIN_KEY,
        state: {
          init: (): SuggestionPluginState => ({
            suggestions: [],
            activeSuggestionId: null,
          }),
          apply(tr, value) {
            const meta = tr.getMeta(SUGGESTION_PLUGIN_KEY) as
              | SuggestionPluginState
              | undefined;
            if (meta) {
              return meta;
            }
            return value;
          },
        },
        props: {
          decorations(state) {
            const pluginState = SUGGESTION_PLUGIN_KEY.getState(state);
            if (!pluginState || pluginState.suggestions.length === 0) {
              return DecorationSet.empty;
            }

            const decorations: Decoration[] = [];
            for (const suggestion of pluginState.suggestions) {
              if (suggestion.status !== 'pending') continue;
              const range = findTextRangeInDoc(state.doc, suggestion.originalText);
              if (!range) continue;
              const isActive = suggestion.id === pluginState.activeSuggestionId;
              decorations.push(
                Decoration.inline(range.from, range.to, {
                  class: 'suggestion-inline-mark',
                  'data-suggestion-id': suggestion.id,
                  'data-active': isActive ? 'true' : 'false',
                  title: suggestion.rationale,
                }),
              );
            }

            return DecorationSet.create(state.doc, decorations);
          },
          handleClick(_view, _pos, event) {
            if (!onSelect) return false;
            const target = event.target as HTMLElement | null;
            const mark = target?.closest<HTMLElement>('[data-suggestion-id]');
            const suggestionId = mark?.dataset.suggestionId;
            if (suggestionId) {
              onSelect(suggestionId);
              return true;
            }
            return false;
          },
        },
      }),
    ];
  },
});
