import { Extension } from '@tiptap/react';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { ChapterSuggestion } from '@novel-agent/protocol';
import { findTextRangeInDoc } from '../lib/markdown';

export interface SuggestionMetaPayload {
  suggestions: ChapterSuggestion[];
  activeSuggestionId: string | null;
}

export interface SuggestionPluginState extends SuggestionMetaPayload {
  decorations: DecorationSet;
}

export const SUGGESTION_PLUGIN_KEY = new PluginKey<SuggestionPluginState>(
  'novel-agent-suggestions',
);

export interface SuggestionHighlightOptions {
  onSelectSuggestion?: (suggestionId: string) => void;
}

function buildDecorations(
  doc: ProseMirrorNode,
  suggestions: ChapterSuggestion[],
  activeSuggestionId: string | null,
): DecorationSet {
  if (suggestions.length === 0) {
    return DecorationSet.empty;
  }

  const decorations: Decoration[] = [];
  for (const suggestion of suggestions) {
    if (suggestion.status !== 'pending') continue;
    const range = findTextRangeInDoc(doc, suggestion.originalText);
    if (!range) continue;
    const isActive = suggestion.id === activeSuggestionId;
    decorations.push(
      Decoration.inline(range.from, range.to, {
        class: 'suggestion-inline-mark',
        'data-suggestion-id': suggestion.id,
        'data-active': isActive ? 'true' : 'false',
        title: suggestion.rationale,
      }),
    );
  }

  return DecorationSet.create(doc, decorations);
}

/**
 * TipTap / ProseMirror extension that decorates pending AI suggestions inline
 * without mutating the underlying chapter document. Caches `DecorationSet` in
 * plugin state so selection/cursor transactions do not re-scan the document.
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
            decorations: DecorationSet.empty,
          }),
          apply(tr, value, _oldState, newState) {
            const meta = tr.getMeta(SUGGESTION_PLUGIN_KEY) as
              | SuggestionMetaPayload
              | undefined;
            if (meta) {
              return {
                suggestions: meta.suggestions,
                activeSuggestionId: meta.activeSuggestionId,
                decorations: buildDecorations(
                  newState.doc,
                  meta.suggestions,
                  meta.activeSuggestionId,
                ),
              };
            }
            if (tr.docChanged && value.suggestions.length > 0) {
              return {
                ...value,
                decorations: buildDecorations(
                  newState.doc,
                  value.suggestions,
                  value.activeSuggestionId,
                ),
              };
            }
            return value;
          },
        },
        props: {
          decorations(state) {
            return (
              SUGGESTION_PLUGIN_KEY.getState(state)?.decorations ??
              DecorationSet.empty
            );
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
