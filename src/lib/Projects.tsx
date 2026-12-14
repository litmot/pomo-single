import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as ipc from "./ipc";
import { RichNote } from "./RichNote";
import { NoteIcon, PlusIcon } from "./icons";
import { record } from "./undo";
import { PROJECT_COLORS, projectColor, type Project, type Task } from "./types";

/**
 * プロジェクトまわりの部品。
 *
 * プロジェクトはタスクに付ける名札で、一覧の並び (優先順位) は変えない。
 * 見分けるのは色の印、まとめて見るのは絞り込み。
 */

/** 絞り込み。null は「すべて」、"none" はプロジェクトの付いていないタスク */
export type ProjectFilter = string | "none" | null;

export const NO_PROJECT = "none";

/** そのタスクが絞り込みに入るか */
export function inProjectFilter(t: Pick<Task, "projectId">, filter: ProjectFilter): boolean {
  if (filter === null) return true;
  if (filter === NO_PROJECT) return !t.projectId;
  return t.projectId === filter;
}

/** 色の小さな丸。表のカード・Focus View・振り返りで使う */
export function ProjectDot({ project, size = 8 }: { project: Project | null | undefined; size?: number }) {
  if (!project) return null;
  return (
    <span
      className="pj-dot"
      title={project.name}
      style={{ width: size, height: size, background: projectColor(project) }}
      aria-label={`プロジェクト: ${project.name}`}
    />
  );
}

/**
 * 一覧の見出しの下に並べる絞り込み。
 *
 * 押すとそのプロジェクトのタスクだけになり、もう一度押すと「すべて」に戻る。
 * 右クリックでそのプロジェクトのメニュー (メモ・名前と色・終える)。
 * 絞り込んでいる間は、右端にメモのボタンが出る
 */
export function ProjectBar({
  projects,
  tasks,
  filter,
  onFilter,
  onMenu,
  onOpenPanel,
  panelOpen,
}: {
  /** 終えていないプロジェクト */
  projects: Project[];
  tasks: Task[];
  filter: ProjectFilter;
  onFilter: (f: ProjectFilter) => void;
  onMenu: (p: Project, x: number, y: number) => void;
  onOpenPanel: (p: Project) => void;
  panelOpen: boolean;
}) {
  const [adding, setAdding] = useState(false);
  // 件数は、手を付けられる親タスクの数 (待ちも含む)。完了・いつかは数えない
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of tasks) {
      if (t.parentId || !["todo", "doing", "waiting"].includes(t.status)) continue;
      const k = t.projectId ?? NO_PROJECT;
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  }, [tasks]);
  const current = filter && filter !== NO_PROJECT ? projects.find((p) => p.id === filter) : undefined;

  const chip = (key: ProjectFilter, label: React.ReactNode, title: string, p?: Project) => (
    <button
      key={key ?? "all"}
      className={`pj-chip${filter === key ? " is-on" : ""}`}
      title={title}
      onClick={() => onFilter(filter === key ? null : key)}
      onContextMenu={
        p
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              onMenu(p, r.left, r.bottom + 2);
            }
          : undefined
      }
    >
      {label}
    </button>
  );

  return (
    <div className="pj-bar" onDoubleClick={(e) => e.stopPropagation()}>
      {projects.length > 0 && chip(null, "すべて", "すべてのタスク")}
      {projects.map((p) =>
        chip(
          p.id,
          <>
            <i style={{ background: projectColor(p) }} />
            {p.name}
            {counts.get(p.id) ? <small>{counts.get(p.id)}</small> : null}
          </>,
          `「${p.name}」のタスクだけを表示 (右クリックでメモ・名前と色の変更・終了)`,
          p,
        ),
      )}
      {projects.length > 0 &&
        chip(
          NO_PROJECT,
          <>
            なし
            {counts.get(NO_PROJECT) ? <small>{counts.get(NO_PROJECT)}</small> : null}
          </>,
          "プロジェクトに紐付いていないタスクだけを表示",
        )}
      {adding ? (
        <NameInput
          placeholder="プロジェクト名を入力して Enter"
          onCommit={(name) => {
            setAdding(false);
            // 作ったらそのプロジェクトに絞る。続けて足すタスクに付く。
            // 作り間違いは、右クリックの「削除」で消せる (タスクが付く前なら)
            void ipc.createProject(name).then((p) => onFilter(p.id));
          }}
          onCancel={() => setAdding(false)}
        />
      ) : (
        <button
          className={`pj-add${projects.length === 0 ? " is-labeled" : ""}`}
          title="プロジェクトを追加"
          onClick={() => setAdding(true)}
        >
          <PlusIcon size={9} />
          {projects.length === 0 && " プロジェクト"}
        </button>
      )}
      <span className="pj-sp" />
      {current && (
        <button
          className={`pj-memo${current.note ? " has-note" : ""}${panelOpen ? " is-on" : ""}`}
          title={`「${current.name}」のメモ`}
          onClick={() => onOpenPanel(current)}
        >
          <NoteIcon size={12} />
          メモ
        </button>
      )}
    </div>
  );
}

/** 1 行の名前の欄。Enter で確定、Esc か空のまま離れるとやめる */
function NameInput({
  initial = "",
  placeholder,
  onCommit,
  onCancel,
}: {
  initial?: string;
  placeholder?: string;
  onCommit: (v: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    const v = value.trim();
    if (commit && v) onCommit(v);
    else onCancel();
  };
  return (
    <input
      autoFocus
      className="pj-input"
      value={value}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      }}
    />
  );
}

/**
 * タスクに付けるプロジェクトを選ぶ板。
 *
 * 上の欄に打つと一覧が絞られ、無い名前なら「作る」が出る。設定の画面を
 * 開かずに、その場でプロジェクトを始められるようにするため。↑ ↓ で選んで Enter
 */
export function ProjectPicker({
  x,
  y,
  projects,
  current,
  onPick,
  onCreate,
  onClose,
}: {
  x: number;
  y: number;
  /** 終えていないプロジェクト */
  projects: Project[];
  current: string | null;
  onPick: (id: string | null) => void;
  onCreate: (name: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const [pos, setPos] = useState({ left: x, top: y });
  const q = text.trim();
  type Item = { key: string; label: React.ReactNode; run: () => void };
  const items: Item[] = useMemo(() => {
    const hit = projects.filter((p) => p.name.toLowerCase().includes(q.toLowerCase()));
    const list: Item[] = hit.map((p) => ({
      key: p.id,
      label: (
        <>
          <i style={{ background: projectColor(p) }} />
          {p.name}
          {p.id === current && <small>付いている</small>}
        </>
      ),
      run: () => onPick(p.id),
    }));
    if (q && !projects.some((p) => p.name === q)) {
      list.push({ key: "@new", label: <>「{q}」を追加して紐付け</>, run: () => onCreate(q) });
    }
    if (!q && current) list.push({ key: "@none", label: "プロジェクトの紐付けを解除", run: () => onPick(null) });
    return list;
  }, [projects, q, current, onPick, onCreate]);
  const [at, setAt] = useState(0);
  useEffect(() => setAt(0), [q]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
    });
  }, [x, y, items.length]);

  useEffect(() => {
    const outside = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("mousedown", outside, true);
    return () => window.removeEventListener("mousedown", outside, true);
  }, [onClose]);

  return (
    // cm: 開いているメモの「外を押したら閉じる」に、この板の中を外と数えさせない
    <div className="cm pj-pick" ref={ref} style={pos} role="dialog" aria-label="プロジェクトを選択">
      <input
        autoFocus
        className="pj-input"
        value={text}
        placeholder={projects.length ? "名前で検索 / 新しい名前で追加" : "新しいプロジェクトの名前"}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const n = items.length;
            if (n) setAt((i) => (i + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
          } else if (e.key === "Enter") {
            e.preventDefault();
            items[at]?.run();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
      />
      <div className="pj-pick-list">
        {items.map((it, i) => (
          <button
            key={it.key}
            className={`pj-pick-item${i === at ? " is-at" : ""}${it.key.startsWith("@") ? " is-extra" : ""}`}
            onMouseEnter={() => setAt(i)}
            onClick={it.run}
          >
            {it.label}
          </button>
        ))}
        {items.length === 0 && <div className="pj-pick-empty">名前を入力すると追加できます</div>}
      </div>
    </div>
  );
}

/**
 * プロジェクトの名前・色・メモ。絞り込みの「メモ」か、右クリックから開く。
 *
 * メモは依頼の経緯や関係者、共有フォルダの場所など、プロジェクト全体に
 * かかることを置く場所。書き方はタスクのメモと同じ
 */
export function ProjectPanel({
  project,
  focusName,
  onClose,
}: {
  project: Project;
  /** 名前の欄から書き始める (「名前と色を変える」から開いたとき) */
  focusName?: boolean;
  onClose: () => void;
}) {
  const [note, setNote] = useState(project.note ?? "");
  const [name, setName] = useState(project.name);
  const recorded = useRef(false);
  const latest = useRef("");
  const ref = useRef<HTMLDivElement>(null);

  const saveNote = (v = note) => {
    if (v === (project.note ?? "")) return;
    latest.current = v;
    void ipc.updateProject(project.id, { note: v });
    if (recorded.current) return;
    recorded.current = true;
    const was = project.note ?? "";
    record(
      "プロジェクトのメモの変更",
      () => ipc.updateProject(project.id, { note: was }),
      () => ipc.updateProject(project.id, { note: latest.current }),
    );
  };

  const saveName = () => {
    const v = name.trim();
    if (!v || v === project.name) {
      setName(project.name);
      return;
    }
    const was = project.name;
    void ipc.updateProject(project.id, { name: v });
    record(
      "プロジェクト名の変更",
      () => ipc.updateProject(project.id, { name: was }),
      () => ipc.updateProject(project.id, { name: v }),
    );
  };

  const setColor = (color: string) => {
    if (color === project.color) return;
    const was = project.color;
    void ipc.updateProject(project.id, { color });
    record(
      "プロジェクトの色の変更",
      () => ipc.updateProject(project.id, { color: was }),
      () => ipc.updateProject(project.id, { color }),
    );
  };

  const close = () => {
    saveNote();
    saveName();
    onClose();
  };
  // 外を押したら、書きかけを保存して閉じる (タスクのメモと同じ)
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const el = e.target as Element | null;
      if (el?.closest?.(".cm, .pj-bar")) return;
      if (!ref.current?.contains(e.target as Node)) closeRef.current();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  return (
    <div className="pj-panel" ref={ref} style={{ "--pj": projectColor(project) } as React.CSSProperties}>
      <div className="pj-panel-head">
        <input
          className="pj-name"
          autoFocus={focusName}
          value={name}
          spellCheck={false}
          aria-label="プロジェクト名"
          onChange={(e) => setName(e.target.value)}
          onBlur={saveName}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              (e.target as HTMLInputElement).blur();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setName(project.name);
              onClose();
            }
          }}
        />
        <span className="pj-colors" role="radiogroup" aria-label="色">
          {Object.entries(PROJECT_COLORS).map(([key, hex]) => (
            <button
              key={key}
              role="radio"
              aria-checked={project.color === key}
              className={project.color === key ? "is-on" : ""}
              style={{ background: hex }}
              title={key}
              onClick={() => setColor(key)}
            />
          ))}
        </span>
      </div>
      <RichNote
        autoFocus={!focusName}
        grow
        startEditing={!project.note}
        className="tk-note-body"
        value={note}
        placeholder="依頼の経緯、関係者、共有フォルダの場所など、プロジェクト全体のこと"
        onChange={setNote}
        onCommit={saveNote}
        onEscape={(v) => {
          saveNote(v);
          saveName();
          onClose();
        }}
      />
      <div className="tk-note-foot">
        <span>本文を押して書く / 離れると自動保存 / Esc で閉じる</span>
        <div className="tk-note-foot-btns">
          <button className="tk-btn" onClick={close}>
            閉じる
          </button>
        </div>
      </div>
    </div>
  );
}
