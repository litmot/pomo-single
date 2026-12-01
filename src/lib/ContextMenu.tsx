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
      run: () => void;
    };

/**
 * 右クリックのメニュー。
 *
 * 押した位置に出し、窓の端では内側に寄せる。↑ ↓ で選んで Enter、Esc か
 * 外を押すか、窓を動かしたら閉じる。項目を押したら閉じてから実行する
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

  const move = (delta: number) => {
    const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[(i + delta + buttons.length) % buttons.length]?.focus();
  };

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
        if (e.key === "Escape") {
          e.preventDefault();
          onClose(true);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          move(1);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          move(-1);
        } else if (e.key === "Tab") {
          e.preventDefault();
          move(e.shiftKey ? -1 : 1);
        }
      }}
    >
      {items.map((it, i) =>
        it === "sep" ? (
          <div key={`sep${i}`} className="cm-sep" />
        ) : (
          <button
            key={it.label}
            role="menuitem"
            className={`cm-item${it.danger ? " is-danger" : ""}`}
            disabled={it.disabled}
            onClick={() => {
              // 開いた行に止まり直してから実行する。行の中に入力欄を開く
              // もの (期限・待ち・メモ) は、その後で入力欄が focus を取る
              onClose(true);
              it.run();
            }}
          >
            <span className="cm-icon">{it.icon}</span>
            <span className="cm-label">{it.label}</span>
            {(keys[it.id] ?? it.hint) && <span className="cm-key">{keys[it.id] ?? it.hint}</span>}
          </button>
        ),
      )}
    </div>
  );
}
