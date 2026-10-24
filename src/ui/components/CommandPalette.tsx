/**
 * Ctrl+K (or "/") opens a palette of everything the app can do: every screen, the theme, and on the
 * desktop each Ollama model ready to profile. Type to filter, arrows to choose, Enter to run.
 */
import type { ComponentChildren } from "preact";
import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks";

export interface Command {
  id: string;
  group: string;
  label: string;
  /** Shown on the right, such as the screen a command opens. */
  hint?: string;
  /** Extra words it should match. */
  keywords?: string;
  icon?: ComponentChildren;
  run: () => void;
}

/** Lower is better; null when the query does not match. Whole-word starts beat substrings beat scattered letters. */
export function matchScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();
  const at = t.indexOf(q);
  if (at === 0) return 0;
  if (at > 0) return t[at - 1] === " " ? 1 : 2 + at / 100;
  let k = 0;
  for (const c of t) if (c === q[k]) k++;
  return k === q.length ? 5 : null;
}

export function CommandPalette(props: { commands: Command[]; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();

  const results = useMemo(() => {
    const scored = props.commands
      .map((c, order) => ({ c, order, score: matchScore(query, `${c.label} ${c.keywords ?? ""} ${c.group}`) }))
      .filter((x): x is { c: Command; order: number; score: number } => x.score !== null);
    // With a query the best matches lead; without one the groups keep their order.
    if (query.trim()) scored.sort((a, b) => a.score - b.score || a.order - b.order);
    return scored.map((x) => x.c);
  }, [props.commands, query]);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => before?.focus?.();
  }, []);
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const run = (c: Command | undefined) => {
    if (!c) return;
    props.onClose();
    c.run();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(results.length - 1, a + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      run(results[active]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      props.onClose();
    }
  };

  let lastGroup = "";
  return (
    <div class="palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={results[active] ? `${listId}-${active}` : undefined}
          aria-autocomplete="list"
          placeholder="Go to a screen or run a command"
          value={query}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          onKeyDown={onKey}
          spellcheck={false}
          autocomplete="off"
        />
        <ul class="palette-list" id={listId} role="listbox" ref={list} aria-label="Commands">
          {results.length === 0 && <li class="palette-empty">Nothing matches "{query}".</li>}
          {results.map((c, i) => {
            const head = !query.trim() && c.group !== lastGroup;
            lastGroup = c.group;
            return (
              <>
                {head && (
                  <li class="palette-group" role="presentation">
                    {c.group}
                  </li>
                )}
                <li
                  id={`${listId}-${i}`}
                  class="palette-item"
                  role="option"
                  data-index={i}
                  aria-selected={i === active}
                  onMouseMove={() => i !== active && setActive(i)}
                  onClick={() => run(c)}
                >
                  <span aria-hidden="true">{c.icon}</span>
                  <span>{c.label}</span>
                  {c.hint && <span class="hint">{c.hint}</span>}
                </li>
              </>
            );
          })}
        </ul>
        <div class="palette-foot" aria-hidden="true">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> choose
          </span>
          <span>
            <kbd>Enter</kbd> run
          </span>
          <span>
            <kbd>Esc</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}
