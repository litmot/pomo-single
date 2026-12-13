import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import * as ipc from "./ipc";
import type { NoteLink } from "./NoteBody";
import { sourceOffset, type Edit } from "./noteMarks";

/*
 * 装飾できるメモの、読む形での小道具。
 *
 * - 読む形のまま押した所にカーソルを置く (本文の位置と、描く位置を出す)
 * - 右クリックのメニュー (コピー・貼り付けなど、ふつうの文字の欄と同じもの)
 *
 * 読む形は MarkedLines が描いたもの。行は [data-line]、箇条書きとチェックの
 * 行では見えている文字が .rn-c の中にある。
 */

/** 読む形に置いたカーソル。at は本文の中の位置、ほかは読む形の中での描く位置 */
export interface CaretSpot {
  at: number;
  left: number;
  top: number;
  height: number;
}

/** 1 行のうち、見えている文字の入った要素 (箇条書きの「・」やチェックの外) */
function contentOf(row: HTMLElement): HTMLElement {
  return row.querySelector<HTMLElement>(":scope > .rn-c") ?? row;
}

function rowOf(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : (node?.parentElement ?? null);
  return el?.closest<HTMLElement>("[data-line]") ?? null;
}

/** 空の行に入れてある幅ゼロの文字は、数えない */
const visibleText = (s: string) => s.replace(/​/g, "");

/** 行の中身のうち、(node, offset) より前に見えている文字の数 */
function visibleBefore(content: HTMLElement, node: Node, offset: number): number {
  const all = document.createRange();
  all.selectNodeContents(content);
  const side = all.comparePoint(node, offset);
  if (side < 0) return 0; // 行の頭 (・やチェック) を押した
  if (side > 0) return visibleText(all.toString()).length;
  const r = document.createRange();
  r.setStart(content, 0);
  r.setEnd(node, offset);
  return visibleText(r.toString()).length;
}

/** 行の中身の、見えている k 文字目の前を指す範囲 */
function rangeAtVisible(content: HTMLElement, k: number): Range {
  const r = document.createRange();
  const walk = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  let seen = 0;
  let last: Text | null = null;
  for (let t = walk.nextNode() as Text | null; t; t = walk.nextNode() as Text | null) {
    const len = visibleText(t.data).length;
    if (seen + len >= k) {
      r.setStart(t, len === 0 ? 0 : k - seen);
      return r;
    }
    seen += len;
    last = t;
  }
  if (last) r.setStart(last, last.data.length);
  else r.setStart(content, 0);
  return r;
}

/** 範囲の位置を、読む形の中の座標にする (読む形がスクロールしても一緒に動く) */
function place(view: HTMLElement, range: Range, content: HTMLElement): Omit<CaretSpot, "at"> {
  const v = view.getBoundingClientRect();
  let rect: { left: number; top: number; height: number } | undefined = range.getClientRects()[0];
  if (!rect || rect.height === 0) {
    const c = content.getBoundingClientRect();
    const lh = parseFloat(getComputedStyle(content).lineHeight);
    rect = { left: c.left, top: c.top, height: Number.isFinite(lh) ? lh : c.height };
  }
  return {
    left: rect.left - v.left - view.clientLeft + view.scrollLeft,
    top: rect.top - v.top - view.clientTop + view.scrollTop,
    height: rect.height,
  };
}

function spotIn(view: HTMLElement, value: string, row: HTMLElement, visible: number): CaretSpot {
  const content = contentOf(row);
  const total = visibleText(content.textContent ?? "").length;
  const k = Math.min(visible, total);
  return { at: sourceOffset(value, Number(row.dataset.line), k), ...place(view, rangeAtVisible(content, k), content) };
}

/** 本文の終わりに置くカーソル。行が 1 つも無ければ null */
export function spotAtEnd(view: HTMLElement, value: string): CaretSpot | null {
  const rows = view.querySelectorAll<HTMLElement>("[data-line]");
  const row = rows[rows.length - 1];
  return row ? spotIn(view, value, row, Infinity) : null;
}

/** 画面上の点に置くカーソル。行の外 (下の余白など) なら本文の終わり */
export function spotAt(view: HTMLElement, value: string, x: number, y: number): CaretSpot | null {
  const hit = document.caretRangeFromPoint?.(x, y);
  const row = hit ? rowOf(hit.startContainer) : null;
  if (!hit || !row || !view.contains(row)) return spotAtEnd(view, value);
  return spotIn(view, value, row, visibleBefore(contentOf(row), hit.startContainer, hit.startOffset));
}

/** 読む形で選んでいる範囲を、本文の位置にする。読む形の外の選択なら null */
export function selectedRange(view: HTMLElement, value: string): [number, number] | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const r = sel.getRangeAt(0);
  if (!view.contains(r.commonAncestorContainer)) return null;
  const startRow = rowOf(r.startContainer);
  const start =
    startRow && view.contains(startRow)
      ? sourceOffset(value, Number(startRow.dataset.line), visibleBefore(contentOf(startRow), r.startContainer, r.startOffset))
      : 0;
  const endRow = rowOf(r.endContainer);
  if (!endRow || !view.contains(endRow)) return [start, value.length];
  const index = Number(endRow.dataset.line);
  const visible = visibleBefore(contentOf(endRow), r.endContainer, r.endOffset);
  // 行をなぞって選ぶと、終わりが次の行の頭に掛かる。その行は選んだうちに
  // 入れない (箇条書きにするとき、選んでいない次の行まで頭が付く)
  if (visible === 0 && startRow !== endRow && index > 0) {
    return [start, Math.max(start, sourceOffset(value, index - 1, Infinity))];
  }
  return [start, sourceOffset(value, index, visible)];
}

/** 読む形に描く、点滅するカーソル */
export function FakeCaret({ spot }: { spot: CaretSpot }) {
  return <span className="fake-caret" aria-hidden style={{ left: spot.left, top: spot.top, height: spot.height }} />;
}

/** それだけでは何も打たないキー。カーソルを置いただけのときに押しても、書く形にしない */
export const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "ContextMenu", "NumLock"]);

/* ---- 右クリックのメニュー ---- */

/** 押した所のリンク (読む形の色の付いた部分) */
export function linkOfElement(el: EventTarget | null): NoteLink | null {
  const s = el instanceof Element ? el.closest<HTMLElement>(".lk-link[data-target]") : null;
  if (!s) return null;
  return { kind: s.dataset.kind === "path" ? "path" : "url", target: s.dataset.target ?? "", label: s.textContent ?? "" };
}

async function copyText(text: string, report: (msg: string) => void) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    report("コピーできませんでした");
  }
}

async function readClipboard(report: (msg: string) => void): Promise<string | null> {
  try {
    // 画面の側 (navigator.clipboard.readText) では WebView2 が許可を尋ねてくる
    return await ipc.readClipboard();
  } catch {
    report("貼り付けできませんでした");
    return null;
  }
}

/** リンクの上で開いたときに、先頭に足す項目 */
export function linkItems(link: NoteLink, open: (link: NoteLink) => void, report: (msg: string) => void): MenuEntry[] {
  const url = link.kind === "url";
  return [
    { id: "link-open", label: url ? "リンクを開く" : "エクスプローラーで開く", run: () => open(link) },
    {
      id: "link-copy",
      label: url ? "リンクのアドレスをコピー" : "パスをコピー",
      run: () => void copyText(link.target, report),
    },
    "sep",
  ];
}

/**
 * 読む形の項目 (id は一時メモの行の操作と重ならないよう view- を付ける)。切り取りと貼り付けは本文を書き換えるので、onEdit で
 * 書く形に替えて当ててもらう。貼り付けは、選んでいればそこを置き換え、
 * 選んでいなければ右クリックした所に入れる
 */
export function viewItems({
  view,
  value,
  x,
  y,
  onEdit,
  report,
}: {
  view: HTMLElement;
  value: string;
  x: number;
  y: number;
  onEdit: (e: Edit) => void;
  report: (msg: string) => void;
}): MenuEntry[] {
  const sel = window.getSelection();
  const picked = sel && !sel.isCollapsed && view.contains(sel.anchorNode) ? sel.toString() : "";
  const range = picked ? selectedRange(view, value) : null;
  const here = spotAt(view, value, x, y)?.at ?? value.length;
  return [
    {
      id: "view-cut",
      label: "切り取り",
      disabled: !range,
      run: () => {
        if (!range) return;
        const [from, to] = range;
        void copyText(value.slice(from, to), report).then(() =>
          onEdit({ from, to, text: "", selStart: from, selEnd: from }),
        );
      },
    },
    { id: "view-copy", label: "コピー", disabled: !picked, run: () => void copyText(picked, report) },
    {
      id: "view-paste",
      label: "貼り付け",
      run: () =>
        void readClipboard(report).then((text) => {
          if (text === null) return;
          const [from, to] = range ?? [here, here];
          const end = from + text.length;
          onEdit({ from, to, text, selStart: end, selEnd: end });
        }),
    },
    "sep",
    {
      id: "view-all",
      label: "すべて選択",
      run: () => {
        view.focus({ preventScroll: true });
        const r = document.createRange();
        r.selectNodeContents(view);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(r);
      },
    },
  ];
}

/** 書く形 (textarea) の項目。書き換えはブラウザの入力として行い、Ctrl+Z で戻せる */
export function editItems(
  ta: HTMLTextAreaElement,
  apply: (e: Edit) => void,
  report: (msg: string) => void,
): MenuEntry[] {
  const from = ta.selectionStart;
  const to = ta.selectionEnd;
  const picked = ta.value.slice(from, to);
  return [
    { id: "undo", label: "元に戻す", hint: "Ctrl+Z", run: () => void document.execCommand("undo") },
    { id: "redo", label: "やり直し", hint: "Ctrl+Y", run: () => void document.execCommand("redo") },
    "sep",
    {
      id: "cut",
      label: "切り取り",
      hint: "Ctrl+X",
      disabled: !picked,
      run: () =>
        void copyText(picked, report).then(() => apply({ from, to, text: "", selStart: from, selEnd: from })),
    },
    { id: "copy", label: "コピー", hint: "Ctrl+C", disabled: !picked, run: () => void copyText(picked, report) },
    {
      id: "paste",
      label: "貼り付け",
      hint: "Ctrl+V",
      run: () =>
        void readClipboard(report).then((text) => {
          if (text === null) return;
          const end = from + text.length;
          apply({ from, to, text, selStart: end, selEnd: end });
        }),
    },
    "sep",
    { id: "all", label: "すべて選択", hint: "Ctrl+A", run: () => ta.select() },
  ];
}

/**
 * メモの右クリックのメニューを開く。open が true の間は、入力欄の blur を
 * 「書き終えた」と見なさない (メニューに focus が移るだけなので)。
 * 閉じたら back で元の所へ focus を戻す
 */
export function useTextMenu() {
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    items: MenuEntry[];
    back: (restore: boolean) => void;
  } | null>(null);
  const open = useRef(false);
  const show = (x: number, y: number, items: MenuEntry[], back: (restore: boolean) => void) => {
    open.current = true;
    setMenu({ x, y, items, back });
  };
  const node = menu
    ? createPortal(
        <ContextMenu
          key={`${menu.x}:${menu.y}`}
          x={menu.x}
          y={menu.y}
          items={menu.items}
          onClose={(restore) => {
            open.current = false;
            setMenu(null);
            menu.back(restore);
          }}
        />,
        document.body,
      )
    : null;
  return { show, node, open };
}
