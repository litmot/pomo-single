import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export type MenuEntry =
  | "sep"
  | {
      id: string;
      label: string;
      icon?: ReactNode;
      danger?: boolean;
      /** 今は押せない (選んでいないときの「コピー」など) */
      disabled?: boolean;
      /** 添えるキーの表示 (keys に無いとき) */
      hint?: string;
      /** 今の値に印を付ける (サブメニューで選んでいるもの) */
      checked?: boolean;
      /** 押すとこの一覧を横に開く。run はキーから直接呼ぶときに使う */
      children?: MenuEntry[];
      run: () => void;
    };

/**
 * 右クリックのメニュー。
 *
 * 押した位置に出し、窓の端では内側に寄せる。↑ ↓ で選んで Enter、Esc か
 * 外を押すか、窓を動かしたら閉じる。children のある項目は、載せるか
 * → か Enter で横にサブメニューを開く (← か Esc で戻る)。項目を押したら閉じてから実行する
 * — 期限やメモのように行の中に入力欄を開くものは、メニューが残っていると
 * focus を取り合う。
 */
export function ContextMenu({
  x,
  y,
  items,
  keys = {},
  onClose,
}: {
  x: number;
  y: number;
  items: MenuEntry[];
  /** 項目に添えるショートカットキー (操作の id → キー) */
  keys?: Record<string, string>;
  onClose: (restoreFocus: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  /** 開いているサブメニュー (親の項目の id と、出す位置) */
  const [sub, setSub] = useState<{ id: string; left: number; top: number; focus: boolean } | null>(null);
  const subRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
    });
    el.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [x, y]);

  useEffect(() => {
    const outside = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose(false);
    };
    const away = () => onClose(false);
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("wheel", away, { passive: true });
    window.addEventListener("resize", away);
    window.addEventListener("blur", away);
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("wheel", away);
      window.removeEventListener("resize", away);
      window.removeEventListener("blur", away);
    };
  }, [onClose]);

  // サブメニューは窓の内側に収め、キーで開いたときは先頭に止まる
  useLayoutEffect(() => {
    const el = subRef.current;
    if (!el || !sub) return;
    const r = el.getBoundingClientRect();
    const left = sub.left + r.width > window.innerWidth - 4 ? Math.max(4, pos.left - r.width + 2) : sub.left;
    const top = Math.max(4, Math.min(sub.top, window.innerHeight - r.height - 4));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    if (sub.focus) el.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [sub, pos.left]);

  const move = (box: HTMLElement | null, delta: number) => {
    const buttons = Array.from(box?.querySelectorAll<HTMLButtonElement>(":scope > button:not(:disabled)") ?? []);
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[(i + delta + buttons.length) % buttons.length]?.focus();
  };

  const openSub = (id: string, button: HTMLElement, focus: boolean) => {
    const r = button.getBoundingClientRect();
    setSub({ id, left: r.right - 2, top: r.top - 5, focus });
  };
  const closeSub = () => {
    const id = sub?.id;
    setSub(null);
    ref.current?.querySelector<HTMLButtonElement>(`:scope > button[data-id="${id}"]`)?.focus();
  };

  const subItems = (() => {
    const parent = sub && items.find((it) => it !== "sep" && it.id === sub.id);
    return parent && parent !== "sep" ? (parent.children ?? null) : null;
  })();

  const renderItem = (it: MenuEntry, i: number, inSub: boolean) =>
    it === "sep" ? (
      <div key={`sep${i}`} className="cm-sep" />
    ) : (
      <button
        key={it.label}
        role="menuitem"
        data-id={it.id}
        aria-haspopup={it.children ? "menu" : undefined}
        aria-expanded={it.children ? sub?.id === it.id : undefined}
        className={`cm-item${it.danger ? " is-danger" : ""}${!inSub && sub?.id === it.id ? " is-open" : ""}`}
        disabled={it.disabled}
        onMouseEnter={(e) => {
          if (inSub) return;
          if (it.children) openSub(it.id, e.currentTarget, false);
          else setSub(null);
        }}
        onClick={(e) => {
          if (it.children) {
            openSub(it.id, e.currentTarget, true);
            return;
          }
          // 開いた行に止まり直してから実行する。行の中に入力欄を開く
          // もの (期限・待ち・メモ) は、その後で入力欄が focus を取る
          onClose(true);
          it.run();
        }}
      >
        <span className="cm-icon">{it.icon}</span>
        <span className="cm-label">{it.label}</span>
        {it.checked && <span className="cm-check">✓</span>}
        {(keys[it.id] ?? it.hint) && !inSub && <span className="cm-key">{keys[it.id] ?? it.hint}</span>}
        {it.children && <span className="cm-arrow">›</span>}
      </button>
    );

  return (
    <div
      ref={ref}
      className="cm"
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        // 一覧の矢印キーの移動に渡さない
        e.stopPropagation();
        const inSub = Boolean(subRef.current?.contains(document.activeElement));
        const box = inSub ? subRef.current : ref.current;
        if (e.key === "Escape") {
          e.preventDefault();
          if (inSub) closeSub();
          else onClose(true);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          move(box, 1);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          move(box, -1);
        } else if (e.key === "Tab") {
          e.preventDefault();
          move(box, e.shiftKey ? -1 : 1);
        } else if (e.key === "ArrowLeft" && inSub) {
          e.preventDefault();
          closeSub();
        } else if (e.key === "ArrowRight" && !inSub) {
          const b = document.activeElement as HTMLElement | null;
          const id = b?.dataset.id;
          const it = items.find((x) => x !== "sep" && x.id === id);
          if (b && id && it && it !== "sep" && it.children) {
            e.preventDefault();
            openSub(id, b, true);
          }
        }
      }}
    >
      {items.map((it, i) => renderItem(it, i, false))}
      {sub && subItems && (
        <div ref={subRef} className="cm cm-sub" role="menu" style={{ left: sub.left, top: sub.top }}>
          {subItems.map((it, i) => renderItem(it, i, true))}
        </div>
      )}
    </div>
  );
}
