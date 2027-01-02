import { useEffect, useRef } from "react";
import { autocompletion, closeBrackets, closeBracketsKeymap, closeCompletion, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { PostgreSQL, sql, SQLite, type SQLNamespace } from "@codemirror/lang-sql";
import { bracketMatching, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { drawSelection, EditorView, keymap, placeholder } from "@codemirror/view";
import { tags } from "@lezer/highlight";

const look = EditorView.theme({
  "&": { color: "var(--foreground)", fontSize: "var(--text-sm)", backgroundColor: "transparent" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.6", overflow: "auto" },
  ".cm-content": { padding: "10px 0", caretColor: "#fff", minHeight: "116px" },
  ".cm-line": { padding: "0 12px" },
  ".cm-cursor": { borderLeftColor: "#fff" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "color-mix(in srgb, var(--primary) 34%, transparent) !important" },
  ".cm-placeholder": { color: "var(--muted-foreground)" },
  ".cm-matchingBracket": { backgroundColor: "rgba(255,255,255,.12) !important", color: "inherit !important" },
  ".cm-tooltip": { border: "1px solid rgba(255,255,255,.14)", borderRadius: "7px", backgroundColor: "var(--popover)", boxShadow: "var(--elev-3)", overflow: "hidden" },
  ".cm-tooltip-autocomplete > ul": { fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)", maxHeight: "220px" },
  ".cm-tooltip-autocomplete > ul > li": { padding: "4px 9px !important" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "color-mix(in srgb, var(--primary) 26%, transparent) !important", color: "inherit !important" },
  ".cm-completionIcon": { display: "none" },
  ".cm-completionDetail": { color: "var(--muted-foreground)", fontStyle: "normal", marginLeft: "10px" },
  ".cm-completionMatchedText": { textDecoration: "none", color: "color-mix(in srgb, var(--primary) 55%, white)" },
}, { dark: true });

const colours = syntaxHighlighting(HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword], color: "#b59cf8" },
  { tag: [tags.string, tags.special(tags.string)], color: "#c4b08d" },
  { tag: [tags.number, tags.bool, tags.null], color: "#8db4a8" },
  { tag: [tags.comment], color: "#80808a", fontStyle: "italic" },
  { tag: [tags.typeName, tags.standard(tags.name)], color: "#8aa6c0" },
]));

export interface SqlEditorProps {
  value: string;
  onChange: (value: string) => void;
  onRun: () => void;
  dialect: "postgres" | "sqlite";
  /** Table and column names to offer. */
  names?: SQLNamespace | undefined;
  usualSchema?: string | undefined;
}

export function SqlEditor({ value, onChange, onRun, dialect, names, usualSchema }: SqlEditorProps) {
  const holder = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | undefined>(undefined);
  const language = useRef(new Compartment());
  const latest = useRef({ onChange, onRun });
  latest.current = { onChange, onRun };
  const speak = () => sql({ dialect: dialect === "postgres" ? PostgreSQL : SQLite, ...(names ? { schema: names } : {}), ...(usualSchema ? { defaultSchema: usualSchema } : {}) });

  useEffect(() => {
    const editor = new EditorView({
      parent: holder.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          // Before the default keys, where Ctrl+Enter adds a line.
          Prec.highest(keymap.of([{ key: "Mod-Enter", run: (view) => { closeCompletion(view); latest.current.onRun(); return true; } }])),
          history(), drawSelection(), bracketMatching(), closeBrackets(), autocompletion({ icons: false }), EditorView.lineWrapping,
          // Tab is left alone, so the keyboard can get out of the editor.
          keymap.of([...closeBracketsKeymap, ...completionKeymap, ...historyKeymap, ...defaultKeymap]),
          language.current.of(speak()), look, colours,
          placeholder("select * from …"),
          EditorView.contentAttributes.of({ "aria-label": "SQL", spellcheck: "false", autocapitalize: "off" }),
          EditorView.updateListener.of((update) => { if (update.docChanged) latest.current.onChange(update.state.doc.toString()); }),
        ],
      }),
    });
    view.current = editor;
    return () => { view.current = undefined; editor.destroy(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one editor for the life of the pane; the effects below keep it current
  }, []);

  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== value) editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value }, selection: { anchor: value.length } });
  }, [value]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `speak` is made from these three
  useEffect(() => { view.current?.dispatch({ effects: language.current.reconfigure(speak()) }); }, [dialect, names, usualSchema]);

  return <div ref={holder} className="dx-editor" />;
}
