import React, {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { listen } from "@tauri-apps/api/event";
import * as ipc from "../lib/ipc";
import { LinkedTextarea, noteSummary, openLink, type NoteLink } from "../lib/NoteBody";
import { FormatBar, MarkedLines, RichNote, applyEdit, formatKey } from "../lib/RichNote";
import { ContextMenu, type MenuEntry } from "../lib/ContextMenu";
import {
  editItems,
  FakeCaret,
  linkItems,
  linkOfElement,
  MODIFIER_KEYS,
  spotAt,
  useTextMenu,
  viewItems,
  type CaretSpot,
} from "../lib/noteCaret";
import type { Edit } from "../lib/noteMarks";
import { continueListEdit, toggleCheck } from "../lib/noteMarks";
import { AwayPicker, clockOf } from "../lib/AwayPicker";
import {
  NO_PROJECT,
  ProjectBar,
  ProjectDot,
  ProjectPanel,
  ProjectPicker,
  inProjectFilter,
  type ProjectFilter,
} from "../lib/Projects";
import { TimeInput } from "../lib/TimeInput";
import { Calendar, addDays as addDaysIso, addMonths } from "../lib/Calendar";
import { isTextField, record, redoLast, undoLast } from "../lib/undo";
import { focusStop, rowNavHandler, verticalNavHandler } from "../lib/keynav";
import { canNest, resolveDrop, type DropTarget, type DropZone } from "../lib/dnd";
import { CheckIcon, DueIcon, NoteIcon, PlusIcon, RemoveIcon, TrashIcon, WaitIcon } from "../lib/icons";
import { openPicker, useComposition } from "../lib/ime";
import {
  DEFAULT_MEMO_KEYS,
  DEFAULT_ROW_BUTTONS,
  DEFAULT_TASK_KEYS,
  actionFor,
  reservedReason,
  specOf,
  withDefaults,
} from "../lib/keys";
import {
  AWAY_LABEL,
  EV,
  dueState,
  formatDue,
  daysUntil,
  isUrgent,
  isoDaysFromToday,
  URGENT_DAYS,
  nextOccurrence,
  planUntil,
  projectColor,
  toTimeInput,
  type Project,
  type Routine,
  type RoutinePeriod,
  type Settings,
  type Task,
  type TimerSnapshot,
  type TodayStats,
} from "../lib/types";
import "../styles/app.css";
import "../styles/manage.css";
import Review, { copyText, type ReviewTarget } from "./Review";
import Tidy from "./Tidy";
import { staleTasks, tidyKey } from "../lib/tidy";
import { addDays, reportDone, reportPlan, startOfDay, startOfWeek, summarize, ymd } from "../lib/review";

/** 振り返りの知らせを「見た」と覚える鍵。今日はその日、今週はその週の月曜 */
function noticeKey(kind: "day" | "week", d: Date) {
  return `review-notice:${kind}:${ymd(kind === "week" ? startOfWeek(d) : d)}`;
}

/** 「重要」の目安。付ける前に迷わないよう、軸のところで補う */
const IMPORTANT_HINT = "やれば将来の自分が助かる、または、やらないと将来の自分が困る";
const NOT_IMPORTANT_HINT = "やっても将来の自分は助からず、やらなくても将来の自分は困らない";

/**
 * 表の 4 つのマス。並びは「重要 × 緊急」から時計回りではなく、
 * 上段 = 重要、左列 = 緊急 の格子順 (アイゼンハワーの並び)。
 *
 * それぞれに「次にどうするか」を 1 つだけ持たせてある。新しい操作は
 * 増やさず、既にあるもの (選ぶ / 期限 / 待ち / 一時メモへ) に渡す。
 */
const QUADRANTS = [
  {
    no: "Ⅰ",
    kind: "緊急かつ重要",
    name: "すぐやる",
    important: true,
    urgent: true,
    action: "次にやる",
    actionHint: "このタスクを「次にやる 1 件」にして一覧に戻る",
    act: "select",
    primary: true,
  },
  {
    no: "Ⅱ",
    kind: "重要だが緊急でない",
    name: "計画する",
    important: true,
    urgent: false,
    action: "期限を設定",
    actionHint: "いつやるかを決める",
    act: "due",
    primary: false,
  },
  {
    no: "Ⅲ",
    kind: "緊急だが重要でない",
    name: "任せる",
    important: false,
    urgent: true,
    action: "待ちにする",
    actionHint: "相手の番にして一覧から畳む",
    act: "wait",
    primary: false,
  },
  {
    no: "Ⅳ",
    kind: "緊急でも重要でもない",
    name: "やらない",
    important: false,
    urgent: false,
    action: "一時メモへ",
    actionHint: "タスクから外して一時メモに戻す",
    act: "demote",
    primary: false,
  },
] as const;

/**
 * 開いている間、欄外を押したら閉じる。
 *
 * 「やめる」ボタンを置くより、外を押せば閉じるほうが説明が要らない。
 */
function useDismissOnOutside(open: boolean, onDismiss: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      // 中から開いた右クリックのメニューは、枠の外 (body の直下) に出ている。
      // その項目を押したのは外を押したことにしない
      if ((e.target as Element | null)?.closest?.(".cm")) return;
      if (!ref.current?.contains(e.target as Node)) onDismiss();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDismiss();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onDismiss]);
  return ref;
}

/**
 * Manage View — ポモドーロを回していない時間に使う画面。
 * ここでは一覧化してよい。Inbox の整理と「次にやる 1 件」の決定が仕事。
 */
export default function Manage() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [snap, setSnap] = useState<TimerSnapshot | null>(null);
  const [stats, setStats] = useState<TodayStats | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [subDraftFor, setSubDraftFor] = useState<string | null>(null);
  /** 期限を編集中の行。追加直後はその新しいタスクを指す */
  const [dueEditingFor, setDueEditingFor] = useState<string | null>(null);
  /** メモを開いている行 */
  const [noteOpenFor, setNoteOpenFor] = useState<string | null>(null);
  const [trash, setTrash] = useState<Task[]>([]);
  /** 定型タスク。一時メモ欄の下の引き出しに畳んである */
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [routinesOpen, setRoutinesOpen] = useState(false);
  /** 定型を書く箱を出しているか */
  const [routineDraft, setRoutineDraft] = useState(false);
  /**
   * タスク欄の見せ方。既定は一覧で、表は押したときだけ。
   *
   * 表は「溜まってきたので優先順位を見直す」ときの場で、毎日見る画面では
   * ない。覚えさせると次に開いたときに表から始まってしまうので、覚えない。
   */
  const [taskView, setTaskView] = useState<"list" | "matrix">("list");
  /** 表の中で手を掛けているカード。マスの受け皿ボタンはこれに効く */
  const [mxFocus, setMxFocus] = useState<string | null>(null);
  /** 表で掴んでいるカードと、かかっているマス */
  const [mxDragging, setMxDragging] = useState<string | null>(null);
  const [mxOver, setMxOver] = useState<string | null>(null);
  /** 表の中でカレンダーを出しているカード (左右に動かした直後) */
  const [mxDueFor, setMxDueFor] = useState<string | null>(null);
  /** 振り返りを開いているか (開いていれば、今日 / 今週のどちらか) */
  const [reviewOpen, setReviewOpen] = useState<"day" | "week" | null>(null);
  /** 「振り返り」ボタンの右クリックのメニュー (業務予定・業務実績のコピー) */
  const [reportMenu, setReportMenu] = useState<{ x: number; y: number } | null>(null);
  /** 知らせる帯を閉じたときに、判定をやり直させるため */
  const [noticeTick, setNoticeTick] = useState(0);
  /** 書き直している一時メモ */
  const [inboxEditFor, setInboxEditFor] = useState<string | null>(null);
  /** 一時メモの右クリックのメニュー */
  const [ibMenu, setIbMenu] = useState<{ id: string; x: number; y: number; extra?: MenuEntry[] } | null>(null);
  /** 開いている右クリックのメニュー。どのタスクの、どこに出すか */
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; from: "list" | "matrix" } | null>(
    null,
  );
  const [trashOpen, setTrashOpen] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  const [waitingOpen, setWaitingOpen] = useState(false);
  /** 「いつか」の引き出しを開いているか */
  const [somedayOpen, setSomedayOpen] = useState(false);
  /**
   * 一時メモの欄の幅 (px)。境目をつかんで変えたときだけ持つ。一時的に
   * 一時メモを広く見たいときのためのもので、覚えない (開き直せば元の幅)
   */
  const [inboxWidth, setInboxWidth] = useState<number | null>(null);
  /** 並べ替えでつかんでいる定型と、落とし先 (その行の上か下か) */
  const [rtDragging, setRtDragging] = useState<string | null>(null);
  const [rtDrop, setRtDrop] = useState<{ id: string; after: boolean } | null>(null);
  /** 引き出し (待ち・いつか・完了・定型) の中身の高さ (px)。これも覚えない */
  const [drawerHeights, setDrawerHeights] = useState<Record<string, number>>({});
  const bodyRef = useRef<HTMLDivElement>(null);
  /** 朝の整理を開いているか (振り返りと同じく、中身と入れ替わる) */
  const [tidyOpen, setTidyOpen] = useState(false);
  /** 朝の整理を出すか確かめ済みの日。同じ日に何度も確かめない */
  const tidyChecked = useRef<string | null>(null);
  /** 待ちの要因を編集中の行 */
  const [waitingEditFor, setWaitingEditFor] = useState<string | null>(null);
  /**
   * 待ちを書き直している行の、書き始めたときの置き場所。
   *
   * 催促の日を今日や過ぎた日にすると、その行は引き出しから一覧の上へ移る。
   * 書いている途中で移ると欄が作り直され、カーソルが別の欄へ飛ぶ。書き終える
   * (欄を閉じる) までは、元の場所に置いておく
   */
  const [waitPin, setWaitPin] = useState<{ id: string; place: TaskPlace } | null>(null);
  /** 名前を編集中の行。新規タスクを起こした直後はそこへカーソルを移す */
  const [titleEditingFor, setTitleEditingFor] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  /** 一覧の末尾の落とし先にかかっているか */
  const [tailActive, setTailActive] = useState(false);
  /** 一覧の欄外をダブルクリックして出した、追加用の箱 */
  /** タスクを書く箱をどこに出しているか。＋ は先頭、余白のダブルクリックは末尾 */
  const [taskDraft, setTaskDraft] = useState<"top" | "bottom" | null>(null);
  /** 一時メモの欄に出す、その場で書く箱 */
  /** 一時メモを書く箱。タスクと同じで、＋ は先頭、余白のダブルクリックは末尾 */
  const [inboxDraft, setInboxDraft] = useState<"top" | "bottom" | null>(null);
  /** 直前に戻した操作。数秒だけ見せる */
  const [undone, setUndone] = useState<string | null>(null);
  /** プロジェクト (終えたものも含む) */
  const [projects, setProjects] = useState<Project[]>([]);
  /**
   * 絞り込み。表と同じく覚えない — 次に開いたときは「すべて」から。
   * 絞ったまま忘れると、ほかのプロジェクトのタスクが消えたように見える
   */
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>(null);
  /** メモ・名前・色の欄を開いているプロジェクト */
  const [projectPanel, setProjectPanel] = useState<{ id: string; focusName: boolean } | null>(null);
  /** タスクに付けるプロジェクトを選ぶ板 */
  const [projectPick, setProjectPick] = useState<{ taskId: string; x: number; y: number } | null>(null);
  /** 絞り込みのボタンの右クリックのメニュー。ask は「終える」で残りの扱いを聞いているとき */
  const [projectMenu, setProjectMenu] = useState<{ id: string; x: number; y: number; ask?: boolean } | null>(
    null,
  );

  // Ctrl+Z で直前の操作を戻し、Ctrl+Y (Ctrl+Shift+Z) でやり直す。
  // 入力欄の中では文字の取り消しに譲る
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      const undo = key === "z" && !e.shiftKey;
      const redo = key === "y" || (key === "z" && e.shiftKey);
      if (!undo && !redo) return;
      if (isTextField(e.target)) return;
      e.preventDefault();
      void (undo ? undoLast() : redoLast()).then((label) => {
        if (label) setUndone(undo ? `元に戻しました: ${label}` : `やり直しました: ${label}`);
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!undone) return;
    const id = window.setTimeout(() => setUndone(null), 2400);
    return () => window.clearTimeout(id);
  }, [undone]);

  /** 箱から追加する。出した場所 (先頭 / 末尾) にそのまま入る。
      続けて期限を聞く — 期限を入れるためだけに行を探して 2 クリックする
      手間を省く。入れなければ期限なしのまま。
      期限を閉じたら、足した行に止まる (白い枠)。そのまま + でサブタスクを
      足したり、キーで操作を続けたりできるように */
  const addFromDraft = async (title: string) => {
    const atTop = taskDraft === "top";
    setTaskDraft(null);
    // プロジェクトで絞っている間に足したものには、そのプロジェクトを付ける
    const pj = projectFilter && projectFilter !== NO_PROJECT ? projectFilter : null;
    const task = await ipc.createTask(title, "todo", null, atTop, pj);
    record("追加", () => ipc.trashTask(task.id), () => ipc.restoreTask(task.id));
    justAdded.current = task.id;
    setDueEditingFor(task.id);
  };
  /** 足した直後で、期限を聞いているタスク。期限を閉じたらその行に止まる */
  const justAdded = useRef<string | null>(null);
  /** 次の予定 (RFC3339)。会議までに 1 本入るかの判断に使う */
  const [appointment, setAppointment] = useState<string | null>(null);
  /** 入らないと分かっていて、それでも始めるとき */
  const [ignoreAppointment, setIgnoreAppointment] = useState(false);
  /** 残り時間の表示を進めるためだけの時計 */
  const [now, setNow] = useState(() => Date.now());
  /** 期限の入力を閉じたあと、続けて打てるよう追加欄に戻る */

  const reload = useCallback(async () => {
    const [t, s, st, tr, cfg, pj] = await Promise.all([
      ipc.listTasks(["inbox", "todo", "doing", "waiting", "someday", "done"]),
      ipc.timerState(),
      ipc.todayStats(),
      ipc.listTrash(),
      // 起動時にホットキーが空きキーへ退避することがある。その書き戻しは
      // 画面が待ち受けを始める前に起きるので、通知だけでは取りこぼす。
      // 読み直しのたびに取り直して、案内と実際のキーを食い違わせない。
      ipc.getSettings(),
      ipc.listProjects(),
    ]);
    setTasks(t);
    setProjects(pj);
    setSnap(s);
    setStats(st);
    setTrash(tr);
    setSettings(cfg);
    setAppointment(await ipc.getNextAppointment());
  }, []);

  useEffect(() => {
    void reload();
    void ipc.getSettings().then(setSettings);
    void ipc.listRoutines().then(setRoutines);
    const unlisten = Promise.all([
      listen(EV.tasksChanged, () => void reload()),
      listen(EV.inboxAdded, () => void reload()),
      listen(EV.routinesChanged, () => void ipc.listRoutines().then(setRoutines)),
      // ホットキーが衝突して別のキーに退避した場合、画面の案内も追従させる
      listen(EV.settingsChanged, () => void ipc.getSettings().then(setSettings)),
      listen<TimerSnapshot>(EV.phase, (e) => {
        setSnap(e.payload);
        void reload();
      }),
    ]);
    return () => void unlisten.then((fns) => fns.forEach((f) => f()));
  }, [reload]);

  // 予定までの残りは黙っていても減る。30 秒ごとに数え直す
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const inbox = useMemo(() => tasks.filter((t) => t.status === "inbox"), [tasks]);

  /**
   * 親タスクと、その配下のサブタスクを 1 階層だけ束ねる。
   *
   * 完了した親は分けて持つ。普段の一覧は「これからやるもの」だけにしたいので、
   * 終わったものは畳んだ引き出しに回す。完了したサブタスクは、親がまだ
   * 進行中なら進み具合として一覧に残す。
   */
  const tree = useMemo(() => {
    const active = tasks.filter(
      (t) => t.status !== "inbox" && t.status !== "archived" && t.status !== "trashed",
    );
    // プロジェクトで絞る。サブタスクは親と同じプロジェクトを持つので、親だけ見ればよい
    const parents = active.filter((t) => !t.parentId && inProjectFilter(t, projectFilter));
    const bundle = (p: Task) => ({ task: p, subs: active.filter((s) => s.parentId === p.id) });
    // 待ちを書き直している行は、書き始めたときの置き場所から動かさない
    const at = (p: Task) => (waitPin?.id === p.id ? waitPin.place : placeOf(p));
    const pick = (place: TaskPlace) => parents.filter((p) => at(p) === place).map(bundle);
    return {
      open: pick("open"),
      waitingDue: pick("waitingDue"),
      waiting: pick("waiting"),
      someday: pick("someday"),
      done: pick("done"),
    };
  }, [tasks, waitPin, projectFilter]);

  const openProjects = useMemo(() => projects.filter((p) => !p.closedAt), [projects]);
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  // 絞っていたプロジェクトを終えた (消した) ら、「すべて」に戻す
  useEffect(() => {
    if (projectFilter && projectFilter !== NO_PROJECT && !openProjects.some((p) => p.id === projectFilter)) {
      setProjectFilter(null);
    }
    if (projectPanel && !projectById.has(projectPanel.id)) setProjectPanel(null);
  }, [openProjects, projectById, projectFilter, projectPanel]);

  // 待ちの欄を開いたときの置き場所を覚え、閉じたら放す
  useEffect(() => {
    const t = waitingEditFor ? tasks.find((x) => x.id === waitingEditFor) : undefined;
    setWaitPin(t ? { id: t.id, place: placeOf(t) } : null);
    // 開いた時点の置き場所だけがほしい。tasks の変化では取り直さない
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingEditFor]);

  /** 動いていない日数 (親タスクごと)。行に小さな印を出し、朝の整理で見直す */
  const staleDays = useMemo(() => new Map(staleTasks(tasks, now).map((x) => [x.task.id, x.days])), [tasks, now]);

  /**
   * 引き出しの中で、催促の日が明日に迫っている待ちの件数。今日か過ぎた
   * ものは一覧の上に出ているので、ここでは数えない
   */
  const waitingDue = useMemo(
    () =>
      tree.waiting.filter(({ task }) => {
        const state = dueState(task.waitingUntil);
        return state === "over" || state === "soon";
      }).length,
    [tree.waiting],
  );

  const plan = useMemo(
    () => (appointment && settings ? planUntil(new Date(appointment).getTime(), now, settings) : null),
    [appointment, settings, now],
  );
  /** 予定までに 1 本も入らない。始める前に止める */
  const blocked = plan !== null && plan.fits === 0 && !ignoreAppointment;
  /**
   * 短い集中なら予定までに入るか。
   *
   * 標準の 1 本は入らなくても短い方なら入ることがある。同じ「入らない」で
   * 両方止めてしまうと、残り 12 分で 10 分の助走も始められなくなる。
   */
  const shortPlan = useMemo(
    () =>
      appointment && settings
        ? planUntil(new Date(appointment).getTime(), now, {
            ...settings,
            focusMinutes: settings.shortFocusMinutes,
          })
        : null,
    [appointment, settings, now],
  );
  const shortBlocked = shortPlan !== null && shortPlan.fits === 0 && !ignoreAppointment;

  const setAppointmentTime = async (time: string) => {
    const at = time ? nextOccurrence(time) : null;
    setAppointment(at);
    setIgnoreAppointment(false);
    await ipc.setNextAppointment(at);
  };

  const currentId = snap?.currentTaskId ?? null;
  /** 選択中に周りを伏せるか。設定が 100% (伏せない) なら常に false */
  const veiled = currentId !== null && (settings?.veilOpacity ?? 100) < 100;
  /**
   * 振り返りの時刻を知らせるか。設定でオンにしたときだけ、その時刻を過ぎたら
   * 上に控えめな帯を出す (画面は切り替えない)。開くか「今日は見送る」を押せば、
   * その日 (週次はその週) はもう出さない。今日は平日だけ
   */
  const reviewNotice = useMemo<"day" | "week" | null>(() => {
    if (!settings || reviewOpen) return null;
    const d = new Date(now);
    const pad = (n: number) => String(n).padStart(2, "0");
    const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const seen = (k: string) => {
      try {
        return localStorage.getItem(k) === "1";
      } catch {
        return false;
      }
    };
    if (
      settings.reviewWeekNotify &&
      d.getDay() === settings.reviewWeekDay &&
      hhmm >= settings.reviewWeekTime &&
      !seen(noticeKey("week", d))
    ) {
      return "week";
    }
    const weekday = d.getDay() >= 1 && d.getDay() <= 5;
    if (settings.reviewDayNotify && weekday && hhmm >= settings.reviewDayTime && !seen(noticeKey("day", d))) {
      return "day";
    }
    return null;
    // noticeTick は閉じたあとに判定をやり直させるため
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, now, reviewOpen, noticeTick]);

  const markNoticeSeen = (kind: "day" | "week") => {
    try {
      localStorage.setItem(noticeKey(kind, new Date()), "1");
    } catch {
      /* 覚えられなくても、閉じれば今回は消える */
    }
    setNoticeTick((n) => n + 1);
  };

  const openReview = (kind: "day" | "week") => {
    markNoticeSeen(kind);
    setTidyOpen(false);
    setReviewOpen(kind);
  };

  const openTidy = () => {
    setReviewOpen(null);
    setTidyOpen(true);
  };

  /**
   * 朝の整理を出すか。その日まだ済ませても飛ばしてもいなければ、管理画面が
   * 前に出たとき (起動したとき・トレイから開いたとき・集中を終えて戻ったとき)
   * に一度だけ出す。集中・小休止の最中と、振り返りを開いているときは出さない
   */
  const tidyEnabled = settings?.morningTidy ?? false;
  const idle = snap?.phase === "idle";
  useEffect(() => {
    if (!tidyEnabled || !idle || reviewOpen || tidyOpen || tasks.length === 0) return;
    const check = () => {
      const key = tidyKey();
      if (tidyChecked.current === key) return;
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      tidyChecked.current = key;
      void ipc.getReviewNote("tidy", key).then((v) => {
        if (!v) setTidyOpen(true);
      });
    };
    check();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [tidyEnabled, idle, reviewOpen, tidyOpen, tasks.length, now]);

  /**
   * Teams の始業・終業の報告に貼る文章をコピーする。振り返りを開かなくても
   * 使えるよう、「振り返り」ボタンの右クリックからも呼ぶ
   */
  const copyReport = async (kind: "plan" | "done") => {
    if (kind === "plan") {
      await copyText(reportPlan(tasks, currentId), "業務予定", setUndone);
      return;
    }
    const from = startOfDay(new Date());
    const to = addDays(from, 1);
    const data = await ipc.reviewData(from.toISOString(), to.toISOString());
    await copyText(reportDone(summarize(data, from.getTime(), to.getTime()), tasks), "業務実績", setUndone);
  };

  /** 振り返りから、片付ける場所へ移る */
  const goFromReview = (where: ReviewTarget) => {
    setReviewOpen(null);
    setTaskView(where === "matrix" ? "matrix" : "list");
    if (where === "waiting") setWaitingOpen(true);
    if (where === "someday") setSomedayOpen(true);
    if (where === "routines") setRoutinesOpen(true);
    if (where === "inbox") {
      window.setTimeout(() => focusStop(firstRow(".mg-pane-inbox .ib-row:not(.ib-draft)")), 0);
    }
  };

  /** 設定のショートカットキー。保存に無い操作は既定で補う */
  const taskKeys = useMemo(() => withDefaults(settings?.taskKeys, DEFAULT_TASK_KEYS), [settings]);
  const memoKeys = useMemo(() => withDefaults(settings?.memoKeys, DEFAULT_MEMO_KEYS), [settings]);
  /** 行に出すボタンと並び */
  const rowButtons = settings?.rowButtons ?? DEFAULT_ROW_BUTTONS;
  /** メニューに添えるキー。変えられないもの (Enter・Ctrl+C) も添える */
  const taskHints = useMemo(() => ({ ...taskKeys, select: "Enter" }), [taskKeys]);
  const memoHints = useMemo(
    () => ({
      ...memoKeys,
      rewrite: memoKeys.rewrite ? `Enter / ${memoKeys.rewrite}` : "Enter",
      copy: "Ctrl+C",
    }),
    [memoKeys],
  );
  /** 選択中のタスクの親。伏せるとき、親子は一緒に残す */
  const currentParentId = currentId ? (tasks.find((t) => t.id === currentId)?.parentId ?? null) : null;
  const found = tasks.find((t) => t.id === currentId) ?? null;
  // 完了済みのタスクでは集中を始めさせない
  const currentTask = found && found.status !== "done" ? found : null;
  /**
   * 小休止明けで、着手していたタスクがまだ終わっていない状態。
   *
   * 小休止の後は自動で次の集中に入らない (毎回「今からこれをやる」と決める場を
   * 残すため) が、続きをやるのが明らかなときまで選び直させる必要はない。
   * ボタンの名前だけを変えて、押せば同じタスクで次の 1 本が始まるようにする。
   */
  const resuming = currentTask !== null && snap?.afterBreakTaskId === currentId;

  const closeDueEditor = () => {
    if (dueEditingFor && justAdded.current === dueEditingFor) stopOnRow(dueEditingFor);
    justAdded.current = null;
    setDueEditingFor(null);
  };

  /**
   * その行に止まる (白い枠)。足したばかりの行は、一覧を読み直して描かれる
   * のが後になることがあるので、描き直しのあとにも当て直す (refocus)
   */
  const stopOnRow = (id: string) => {
    refocus.current = { row: id };
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(`[data-task-id="${id}"]`);
      if (!el) return;
      if (refocus.current?.row === id) refocus.current = null;
      focusStop(el);
    }, 0);
  };

  const toggleDone = async (t: Task) => {
    const was = t.status;
    const next = was === "done" ? "todo" : "done";
    await ipc.setTaskStatus(t.id, next);
    record(
      next === "done" ? "完了" : "未完了に戻す",
      () => ipc.setTaskStatus(t.id, was),
      () => ipc.setTaskStatus(t.id, next),
    );
  };

  const rename = async (t: Task, title: string) => {
    if (title !== t.title) {
      const was = t.title;
      await ipc.updateTask(t.id, { title });
      record(
        "名前の変更",
        () => ipc.updateTask(t.id, { title: was }),
        () => ipc.updateTask(t.id, { title }),
      );
    }
    // 追加のときと同じく、名前を確定した流れでそのまま期限を聞く。
    // 期限が既にあるなら、名前を直しただけなので聞かない
    if (!t.due) setDueEditingFor(t.id);
  };

  /** 空文字を渡すと期限が外れる */
  const setDue = async (t: Task, due: string) => {
    if ((t.due ?? "") === due) return;
    const was = t.due ?? "";
    await ipc.updateTask(t.id, { due });
    record(
      due ? "期限の変更" : "期限を解除",
      () => ipc.updateTask(t.id, { due: was }),
      () => ipc.updateTask(t.id, { due }),
    );
  };

  /**
   * 「いつか」へ回す / 一覧に戻す。いつかへ回したものは普段の一覧から外れ、
   * 週の振り返りで見直す。選んでいたなら選択も外す
   */
  const setSomeday = async (t: Task, on: boolean) => {
    if (on && (t.id === currentId || currentParentId === t.id)) await ipc.setCurrentTask(null);
    const was = t.status;
    const next = on ? "someday" : "todo";
    await ipc.setTaskStatus(t.id, next);
    // 戻したものは、また動いていない日数を数え直す
    if (!on) await ipc.touchTask(t.id);
    record(
      on ? "いつかへ移動" : "一覧に戻す",
      () => ipc.setTaskStatus(t.id, was),
      () => ipc.setTaskStatus(t.id, next),
    );
  };

  /** 完了したサブタスクを隠すか (親タスクごと)。見え方の切り替えなので Ctrl+Z には積まない */
  const setHideDoneSubs = async (t: Task, hide: boolean) => {
    await ipc.updateTask(t.id, { hideDoneSubs: hide });
  };

  /** 重要の印を付け外しする。表で上下に動かしたときに呼ぶ */
  const setImportant = async (t: Task, important: boolean) => {
    const was = t.importance ?? null;
    const next = important ? 1 : 0;
    if (was === next) return;
    await ipc.updateTask(t.id, { importance: next });
    record(
      important ? "重要にする" : "重要を解除",
      () => ipc.updateTask(t.id, { importance: was }),
      () => ipc.updateTask(t.id, { importance: next }),
    );
  };

  /** タスクのプロジェクトを付け替える (null で外す)。子も一緒に変わる */
  const setProjectWithUndo = async (t: Task, projectId: string | null) => {
    const was = t.projectId ?? null;
    if (was === projectId) return;
    await ipc.setTaskProject(t.id, projectId);
    record(
      projectId ? "プロジェクトの紐付け" : "プロジェクトの紐付けを解除",
      () => ipc.setTaskProject(t.id, was),
      () => ipc.setTaskProject(t.id, projectId),
    );
  };

  /** 選ぶ板を、そのタスクの行 (表ならカード) の下に開く */
  const openProjectPicker = (t: Task, at?: { x: number; y: number }) => {
    const owner = t.parentId ? (tasks.find((x) => x.id === t.parentId) ?? t) : t;
    if (at) {
      setProjectPick({ taskId: owner.id, ...at });
      return;
    }
    // 表を開いているときは、一覧の行は隠れていて大きさが無い。見えているほうに出す
    const r = Array.from(document.querySelectorAll<HTMLElement>(`[data-task-id="${t.id}"]`))
      .map((el) => el.getBoundingClientRect())
      .find((b) => b.width > 0);
    setProjectPick({ taskId: owner.id, x: (r?.left ?? 80) + 24, y: (r?.bottom ?? 80) - 4 });
  };

  /** 親タスクをプロジェクトに変える。子は親の位置に並び、親は一覧から外れる */
  const convertToProject = async (t: Task) => {
    const p = await ipc.convertToProject(t.id);
    setProjectFilter(p.id);
    setUndone(`「${p.name}」をプロジェクト化しました`);
  };

  /**
   * プロジェクトを終える。残っているタスク (完了していない親) があれば、
   * 先に扱いを決める: プロジェクトを外して一覧に残す / いつかへ回す /
   * まとめてゴミ箱へ。終えたプロジェクトは選ぶ一覧と絞り込みから消えるが、
   * 振り返りでは名前と色が残り、設定から戻せる
   */
  const leftoversOf = (p: Project) =>
    tasks.filter(
      (t) => !t.parentId && t.projectId === p.id && ["todo", "doing", "waiting", "someday"].includes(t.status),
    );
  const closeProject = async (p: Project, how: "keep" | "unassign" | "someday" | "trash") => {
    const rest = how === "keep" ? [] : leftoversOf(p);
    const undo: (() => Promise<unknown>)[] = [];
    const redo: (() => Promise<unknown>)[] = [];
    // 選んでいたタスクが一覧から外れるなら、選択も外す
    const leaving = rest.some((t) => t.id === currentId || t.id === currentParentId);
    if (leaving && how !== "unassign") await ipc.setCurrentTask(null);
    for (const t of rest) {
      if (how === "unassign") {
        await ipc.setTaskProject(t.id, null);
        undo.push(() => ipc.setTaskProject(t.id, p.id));
        redo.push(() => ipc.setTaskProject(t.id, null));
      } else if (how === "someday" && t.status !== "someday") {
        const was = t.status;
        await ipc.setTaskStatus(t.id, "someday");
        undo.push(() => ipc.setTaskStatus(t.id, was));
        redo.push(() => ipc.setTaskStatus(t.id, "someday"));
      } else if (how === "trash") {
        await ipc.trashTask(t.id);
        undo.push(() => ipc.restoreTask(t.id));
        redo.push(() => ipc.trashTask(t.id));
      }
    }
    await ipc.setProjectClosed(p.id, true);
    record(
      "プロジェクトを終了",
      async () => {
        await ipc.setProjectClosed(p.id, false);
        for (const f of undo) await f();
      },
      async () => {
        for (const f of redo) await f();
        await ipc.setProjectClosed(p.id, true);
      },
    );
    setUndone(`「${p.name}」を終了しました (Ctrl+Z で元に戻す)`);
  };

  /** 絞り込みのボタンの右クリックのメニュー */
  const projectMenuItems = (p: Project, ask: boolean): MenuEntry[] => {
    const rest = leftoversOf(p);
    if (ask) {
      const n = rest.length;
      return [
        { id: "unassign", label: `残り ${n} 件は紐付けを解除して一覧に残す`, run: () => void closeProject(p, "unassign") },
        { id: "someday", label: `残り ${n} 件をいつかへ移動`, run: () => void closeProject(p, "someday") },
        {
          id: "trash",
          label: `残り ${n} 件をゴミ箱へ移動`,
          icon: <RemoveIcon size={11} />,
          danger: true,
          run: () => void closeProject(p, "trash"),
        },
        "sep",
        { id: "cancel", label: "やめる", run: () => undefined },
      ];
    }
    const used = tasks.some((t) => t.projectId === p.id);
    const items: MenuEntry[] = [
      { id: "memo", label: "メモ", icon: <NoteIcon size={12} />, run: () => setProjectPanel({ id: p.id, focusName: false }) },
      { id: "edit", label: "名前と色を変更", run: () => setProjectPanel({ id: p.id, focusName: true }) },
      "sep",
      {
        id: "close",
        label: rest.length ? `このプロジェクトを終了… (残り ${rest.length} 件)` : "このプロジェクトを終了",
        run: () => {
          if (rest.length === 0) void closeProject(p, "keep");
          // 残りの扱いを、同じ場所に出し直したメニューで聞く
          else setProjectMenu({ id: p.id, ...lastMenuAt.current, ask: true });
        },
      },
    ];
    if (!used) {
      items.push({
        id: "delete",
        label: "削除 (紐付くタスクがない場合のみ可)",
        icon: <RemoveIcon size={11} />,
        danger: true,
        run: () =>
          void ipc
            .deleteProject(p.id)
            .then(() => setUndone(`「${p.name}」を削除しました`))
            .catch((e) => setUndone(String(e))),
      });
    }
    return items;
  };
  /** 「終える」で聞き直すときに、同じ場所へ出すため */
  const lastMenuAt = useRef({ x: 0, y: 0 });

  const clearWaitingWithUndo = async (t: Task) => {
    const was = { waitingFor: t.waitingFor ?? "", waitingUntil: t.waitingUntil ?? "" };
    await ipc.clearWaiting(t.id);
    record(
      "待ちの解除",
      () => ipc.setWaiting(t.id, was.waitingFor, was.waitingUntil),
      () => ipc.clearWaiting(t.id),
    );
  };

  /**
   * 行を消して、止まる場所を次の行へ送る。Delete キーで続けて消せるように。
   * 次が無ければ前の行へ。
   */
  const trashAndMoveOn = (t: Task) => {
    moveOnFrom(t);
    void trashWithUndo(t);
  };

  /** 行が一覧から消える操作の前に、止まる場所を次の行 (無ければ前の行) へ送る */
  const moveOnFrom = (t: Task) => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>(".mg-pane-tasks [data-task-id]"));
    const i = rows.findIndex((r) => r.dataset.taskId === t.id);
    const next = rows[i + 1] ?? rows[i - 1];
    if (next?.dataset.taskId) refocus.current = { row: next.dataset.taskId };
  };

  /** 一時メモをタスクにする。同じ行が名前つきのタスクに変わるので、戻すときは一時メモの形に戻す */
  const promoteWithUndo = async (item: Task) => {
    const text = item.title;
    await ipc.promoteInbox(item.id);
    record(
      "一時メモをタスクにする",
      () => ipc.updateTask(item.id, { status: "inbox", title: text, note: "" }),
      () => ipc.promoteInbox(item.id),
    );
  };

  /** 一時メモを消して、止まる場所を次の一時メモへ送る */
  const trashMemoAndMoveOn = (item: Task) => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-memo-id]"));
    const i = rows.findIndex((r) => r.dataset.memoId === item.id);
    const next = rows[i + 1] ?? rows[i - 1];
    if (next?.dataset.memoId) refocus.current = { memo: next.dataset.memoId };
    void ipc
      .trashTask(item.id)
      .then(() =>
        record("一時メモを削除", () => ipc.restoreTask(item.id), () => ipc.trashTask(item.id)),
      );
  };

  /** 一時メモの右クリックのメニュー */
  const inboxMenuItems = (item: Task): MenuEntry[] => [
    { id: "promote", label: "タスクへ", run: () => void promoteWithUndo(item) },
    {
      id: "promoteSelect",
      label: "タスクにして、次にやる 1 件にする",
      run: () => {
        // タスクになっても id は同じなので、そのまま選べる
        void promoteWithUndo(item).then(() => ipc.setCurrentTask(item.id));
      },
    },
    "sep",
    { id: "rewrite", label: "編集", run: () => setInboxEditFor(item.id) },
    {
      id: "copy",
      label: "本文をコピー",
      run: () => {
        void navigator.clipboard
          .writeText(item.title)
          .then(() => setUndone("本文をコピーしました"))
          .catch(() => setUndone("コピーできませんでした"));
      },
    },
    "sep",
    {
      id: "delete",
      label: "削除",
      icon: <RemoveIcon size={11} />,
      danger: true,
      run: () => trashMemoAndMoveOn(item),
    },
  ];

  const trashWithUndo = async (t: Task) => {
    await ipc.trashTask(t.id);
    record("削除", () => ipc.restoreTask(t.id), () => ipc.trashTask(t.id));
  };

  /** 並べ替えの逆手順に要る「元の親と、元の前の兄弟」 */
  const placementOf = (id: string) => {
    const me = tasks.find((t) => t.id === id);
    if (!me) return null;
    const siblings = tasks
      .filter((t) => (t.parentId ?? null) === (me.parentId ?? null) && t.status !== "inbox")
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const i = siblings.findIndex((t) => t.id === id);
    return { parentId: me.parentId ?? null, afterId: i > 0 ? siblings[i - 1].id : null };
  };

  const move = async (id: string, parentId: string | null, afterId: string | null) => {
    const was = placementOf(id);
    await ipc.moveTask(id, parentId, afterId);
    if (was) {
      record(
        "並べ替え",
        () => ipc.moveTask(id, was.parentId, was.afterId),
        () => ipc.moveTask(id, parentId, afterId),
      );
    }
  };

  /**
   * 落とした場所から、新しい親と差し込み位置を決める。
   *
   * 行の上下の端は「その行と同じ階層に挿入」、中央は「その行のサブタスクにする」。
   * サブタスクを最上位の行の端に落とせば、親タスクに戻る。
   */
  const applyDrop = async (target: DropTarget) => {
    const id = draggingId;
    setDraggingId(null);
    setDropTarget(null);
    if (!id) return;
    const to = resolveDrop(tasks, id, target);
    if (to) await move(id, to.parentId, to.afterId);
  };

  /**
   * 一覧の末尾へ、親タスクとして移す。
   *
   * 行だけを落とし先にしていると、最下段には手が届かない。最後の親が
   * サブタスクを持っていれば、一番下に見えている行はそのサブタスクで、
   * その下端に落としても「同じ親の弟」= サブタスクになってしまう。
   * 行の外に一段、専用の落とし先を置いて逃げ道を作る。
   */
  const dropToEnd = async () => {
    const id = draggingId;
    setDraggingId(null);
    setDropTarget(null);
    if (!id) return;
    const parents = tree.open.filter((b) => b.task.id !== id).map((b) => b.task.id);
    await move(id, null, parents[parents.length - 1] ?? null);
  };

  const select = (id: string) => void ipc.setCurrentTask(id === currentId ? null : id);
  /** 選択を外し、focus はその行に置く */
  const deselect = () => {
    if (!currentId) return;
    refocus.current = { row: currentId };
    void ipc.setCurrentTask(null);
  };

  const firstRow = (selector: string) => document.querySelector<HTMLElement>(selector) ?? undefined;

  // ブラウザ標準の右クリックメニュー (戻る / 再読み込み / 検査) は、
  // このアプリでは押しても困るものしか無いので出さない。入力欄の中だけは
  // コピーと貼り付けに要るので残す
  useEffect(() => {
    const onContext = (e: MouseEvent) => {
      if (!isTextField(e.target)) e.preventDefault();
    };
    document.addEventListener("contextmenu", onContext);
    return () => document.removeEventListener("contextmenu", onContext);
  }, []);

  /** キーボードで選んだ後の focus の行き先。一覧が描き直された後に当てる */
  const refocus = useRef<{ row?: string; memo?: string; start?: boolean } | null>(null);
  useEffect(() => {
    const to = refocus.current;
    if (!to) return;
    refocus.current = null;
    const start = document.querySelector<HTMLButtonElement>(".btn-start");
    // 開始ボタンが押せないとき (次の予定までに入らない等) は行に留まる
    const target =
      to.start && start && !start.disabled
        ? start
        : to.memo
          ? document.querySelector<HTMLElement>(`[data-memo-id="${to.memo}"]`)
          : document.querySelector<HTMLElement>(`[data-task-id="${to.row}"]`);
    focusStop(target ?? undefined);
  }, [tasks, currentId]);

  // ↑ ↓ は画面を 2 つの縦の列と見て、その列で上下にあるものへ渡る。
  // 左の列: 設定 → 一時メモの ＋ → 一時メモの行 → 次の予定。
  // 右の列: 設定 → タスクの ＋ → タスクの行 → 待ち / 完了の引き出し
  // (開いていればその行も) → 開始ボタン
  const verticalNav = useMemo(
    () =>
      verticalNavHandler(
        [
          {
            within: ".mg-pane-inbox, .mg-appt",
            stops:
              ".btn-settings, .mg-pane-inbox .mg-pane-head .mg-add-btn, .mg-pane-inbox .ib-row:not(.ib-draft), .rt-drawer .mg-drawer-toggle, .rt-row:not(.rt-draft), #appt",
          },
          {
            within: ".mg-shell",
            stops:
              ".btn-settings, .mg-pane-tasks .mg-add-btn, .mg-view button.is-on, .mg-pane-tasks .tk-row:not(.tk-draft), .mx-card[tabindex], .mg-pane-tasks .mg-drawer-toggle, .btn-start",
            // タスクを選んでいなければ開始ボタンは押せないので、次の予定へ
            belowEnd: "#appt",
          },
        ],
        // どこにも止まっていなければ、一番上の「設定」から
        { first: ".btn-settings" },
      ),
    [],
  );
  // document に付ける。どこにも focus が無いとき (target が body) の
  // キー入力は React の木に届かないため。行の中の ← → Enter は一覧側が
  // 先に受けて止めるので、ここには ↑ ↓ だけが来る
  useEffect(() => {
    document.addEventListener("keydown", verticalNav);
    return () => document.removeEventListener("keydown", verticalNav);
  }, [verticalNav]);

  /**
   * 引き出しの上の境目。つかんで上下に動かすと、中身の高さが変わる (上へ
   * 動かすと広がる)。ダブルクリックで元の高さ
   */
  const drawerGrip = (key: string, listSelector = ".mg-drawer-tasks") => (
    <div
      className="mg-drawer-grip"
      title="ドラッグで高さを変更 (ダブルクリックで元に戻す)"
      onDoubleClick={() =>
        setDrawerHeights((h) => {
          const next = { ...h };
          delete next[key];
          return next;
        })
      }
      onPointerDown={(e) => {
        const list = e.currentTarget.parentElement?.querySelector<HTMLElement>(listSelector);
        const pane = e.currentTarget.closest<HTMLElement>(".mg-pane");
        if (!list || !pane) return;
        const start = list.offsetHeight;
        // 上の一覧にも少し残す
        const max = pane.clientHeight - 160;
        dragBy(e, "y", (d) => setDrawerHeights((h) => ({ ...h, [key]: Math.max(60, Math.min(max, start - d)) })));
      }}
    />
  );
  const drawerStyle = (key: string) =>
    drawerHeights[key] ? { height: drawerHeights[key], maxHeight: "none" } : undefined;

  // 追加の箱。先頭にも末尾にも同じものを出す
  const inboxDraftBox = (
    <div className="ib-row ib-draft">
      <InlineArea
        initial=""
        rich
        placeholder="一時メモを入力して Enter (改行は Shift+Enter)"
        onCommit={(text) => {
          const atTop = inboxDraft === "top";
          setInboxDraft(null);
          void ipc
            .quickCapture(text, atTop)
            .then((memo) =>
              record(
                "一時メモの追加",
                () => ipc.trashTask(memo.id),
                () => ipc.restoreTask(memo.id),
              ),
            );
        }}
        onCancel={() => setInboxDraft(null)}
      />
    </div>
  );
  const taskDraftBox = (
    // 行と同じ骨組みで出す。つかみ手とチェックの席を空けておくと、
    // 入力欄の左端が上の行のタスク名と揃う
    <div className="tk-row tk-draft">
      <span className="tk-grip" aria-hidden="true" />
      <span className="tk-check is-ghost" aria-hidden="true" />
      <div className="tk-main">
        <InlineInput
          className="tk-title-input"
          placeholder="タスクを追加して Enter"
          // 欄外を押しても、書いてあれば追加する。空ならやめる
          onCommit={(title) => void addFromDraft(title)}
          onCancel={() => setTaskDraft(null)}
        />
      </div>
    </div>
  );

  /** 親 1 件とその配下を描く。一覧と「完了したタスク」の引き出しで共用する */
  const renderBundle = ({ task, subs }: { task: Task; subs: Task[] }) => {
    const row = (t: Task, isSub: boolean) => (
      <TaskRow
        key={t.id}
        task={t}
        isSub={isSub}
        isCurrent={t.id === currentId}
        isKin={currentId !== null && (t.parentId === currentId || t.id === currentParentId)}
        checkSelects={settings?.checkSelects ?? false}
        onToggleDone={() => void toggleDone(t)}
        onSelect={() => select(t.id)}
        onRename={(title) => void rename(t, title)}
        onSetDue={(due) => void setDue(t, due)}
        titleEditing={titleEditingFor === t.id}
        onTitleEditingChange={(open) => setTitleEditingFor(open ? t.id : null)}
        dueEditing={dueEditingFor === t.id}
        onDueEditingChange={(open) => (open ? setDueEditingFor(t.id) : closeDueEditor())}
        noteOpen={noteOpenFor === t.id}
        onNoteOpenChange={(open) => setNoteOpenFor(open ? t.id : null)}
        buttons={rowButtons}
        available={availableFor(t)}
        keys={taskKeys}
        onAction={(id) => runTaskAction(t, id)}
        staleDays={isSub ? undefined : staleDays.get(t.id)}
        project={t.projectId ? projectById.get(t.projectId) : undefined}
        onDemote={() => void ipc.demoteToInbox(t.id)}
        onMenu={(x, y) => setMenu({ id: t.id, x, y, from: "list" })}
        waitingEditing={waitingEditFor === t.id}
        onWaitingEditingChange={(open) => setWaitingEditFor(open ? t.id : null)}
        dragging={draggingId === t.id}
        dropZone={dropTarget?.id === t.id ? dropTarget.zone : null}
        onDragStart={() => setDraggingId(t.id)}
        onDragEnd={() => {
          setDraggingId(null);
          setDropTarget(null);
          setTailActive(false);
        }}
        onDragOverZone={(zone) => {
          if (draggingId === null || draggingId === t.id) return;
          setTailActive(false);
          // 中央に落とすとサブタスクになる。子を持つものと、サブタスク自身は対象外
          const nestable = zone === "into" && !isSub && canNest(tasks, draggingId);
          setDropTarget({ id: t.id, zone: nestable ? "into" : zone === "into" ? "after" : zone });
        }}
        onDropHere={() => {
          if (dropTarget) void applyDrop(dropTarget);
        }}
      />
    );

    // 完了したサブタスクを隠している親は、その件数だけを 1 行で出す。
    // 消えたと勘違いしないよう、押せば表示に戻る
    const hidden = task.hideDoneSubs ? subs.filter((s) => s.status === "done") : [];
    const shown = hidden.length ? subs.filter((s) => s.status !== "done") : subs;

    return (
      <div key={task.id}>
        {row(task, false)}
        {shown.map((sub) => row(sub, true))}
        {/* 追加の箱は、残っているサブタスクのすぐ下 (「隠しています」の上) に
            出す。足したものはそこに並ぶので、出る場所と入る場所を揃える */}
        {subDraftFor === task.id && (
          // サブタスクの行と同じ骨組み・同じ字下げで出す。親と同じ位置に
          // 出ると、どちらを足しているのか分からない
          <div className="tk-row is-sub tk-draft">
            <span className="tk-grip" aria-hidden="true" />
            <span className="tk-check is-ghost" aria-hidden="true" />
            <div className="tk-main">
            <InlineInput
              className="tk-title-input"
              placeholder="サブタスクを追加して Enter"
              onCommit={(title) => {
                setSubDraftFor(null);
                void ipc.createTask(title, "todo", task.id).then((sub) => {
                  record(
                    "サブタスクの追加",
                    () => ipc.trashTask(sub.id),
                    () => ipc.restoreTask(sub.id),
                  );
                  // 足したサブタスクに止まる。続けて + を押せば同じ親の下に足せる
                  stopOnRow(sub.id);
                });
              }}
              onCancel={() => setSubDraftFor(null)}
            />
            </div>
          </div>
        )}
        {hidden.length > 0 && (
          <button
            className="tk-fold"
            title="押すと完了したサブタスクを表示"
            onClick={() => void setHideDoneSubs(task, false)}
          >
            完了 {hidden.length} 件を非表示中 ▸
          </button>
        )}
      </div>
    );
  };

  /**
   * 緊急度 × 重要度の表。
   *
   * 溜まってきたときに優先順位を見直すための場で、普段の一覧とは別に
   * 開く。縦は「重要」の印、横は期限から自動で決まる (期限が 2 日以内か
   * 過ぎていれば緊急)。マスの間をドラッグすると、上下は印の付け外し、
   * 左右は期限の付け替えになる。
   */
  const renderMatrix = () => {
    const cardsOf = (q: (typeof QUADRANTS)[number]) =>
      tree.open
        .map((b) => b.task)
        .filter((t) => (t.importance === 1) === q.important && isUrgent(t.due) === q.urgent)
        // マスの中は期限の近い順。期限なしは最後
        .sort((a, b) => (a.due ?? "9999-99-99").localeCompare(b.due ?? "9999-99-99"));

    /** 落とした先のマスに合わせる。左右に動いたときは期限を仮に置いて聞き直す */
    const drop = async (q: (typeof QUADRANTS)[number]) => {
      const id = mxDragging;
      setMxDragging(null);
      setMxOver(null);
      if (!id) return;
      const t = tasks.find((x) => x.id === id);
      if (!t) return;
      await setImportant(t, q.important);
      if (isUrgent(t.due) !== q.urgent) {
        // 期限を外すのはやり過ぎなので、今日 / 1 週間後に仮に置いて、
        // そのままカレンダーで決め直してもらう
        await setDue(t, isoDaysFromToday(q.urgent ? 0 : URGENT_DAYS + 5));
        setMxFocus(id);
        setMxDueFor(id);
      }
    };

    return (
      <div className="mx">
        <div className="mx-ax" style={{ gridArea: "1 / 1" }} />
        <div
          className="mx-ax"
          style={{ gridArea: "1 / 2" }}
          title={`期限が ${URGENT_DAYS} 日以内か、過ぎている`}
        >
          緊急
        </div>
        <div
          className="mx-ax"
          style={{ gridArea: "1 / 3" }}
          title={`期限が ${URGENT_DAYS} 日より先か、期限がない`}
        >
          緊急でない
        </div>
        {/* 4 つのマスを分ける十字。箱が 4 つ並んでいるのではなく、
            2 本の軸で切った 4 つの象限だと見えるようにする。線はマスの
            隙間を通るだけなので、押せないようにして重ねる */}
        <div className="mx-cross" aria-hidden="true" />
        {QUADRANTS.map((q, i) => {
          const cards = cardsOf(q);
          const focused = mxFocus && cards.some((t) => t.id === mxFocus) ? mxFocus : null;
          return (
            <Fragment key={q.name}>
              {i % 2 === 0 && (
                <div
                  className={`mx-ax is-v${q.important ? "" : " is-kana"}`}
                  style={{ gridArea: `${q.important ? 2 : 3} / 1` }}
                  title={q.important ? IMPORTANT_HINT : NOT_IMPORTANT_HINT}
                >
                  {q.important ? "重要" : "重要でない"}
                </div>
              )}
              <div
                className={`mx-q${mxOver === q.name ? " is-over" : ""}`}
                // 場所はすべて明示する。1 つでも自動配置に任せると、
                // 十字を格子に置いたときに並びがずれる
                style={{ gridArea: `${q.important ? 2 : 3} / ${q.urgent ? 2 : 3}` }}
                onDragOver={(e) => {
                  if (!mxDragging) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  setMxOver(q.name);
                }}
                onDragLeave={() => setMxOver((v) => (v === q.name ? null : v))}
                onDrop={(e) => {
                  e.preventDefault();
                  void drop(q);
                }}
              >
                <div
                  className={`mx-q-head${q.important && q.urgent && cards.length >= 3 ? " is-alert" : ""}`}
                >
                  {/* 区分をそのまま見出しにする。どのマスなのかを名前だけで
                      覚えさせず、「緊急かつ重要」と読めるようにしておく */}
                  <span className="mx-q-no">{q.no}</span>
                  <span className="mx-q-kind">{q.kind}</span>
                  <b>{q.name}</b>
                  <span className="mx-q-n">{cards.length > 0 ? `${cards.length} 件` : ""}</span>
                  <span className="mx-q-sp" />
                  <button
                    className={`mx-q-act${q.primary ? " is-primary" : ""}`}
                    disabled={!focused}
                    title={focused ? q.actionHint : "このマスのカードを押してから"}
                    onClick={() => focused && runQuadrantAction(q, focused)}
                  >
                    {q.action}
                  </button>
                </div>
                <div className="mx-q-body">
                  {cards.map((t) => (
                    <div
                      key={t.id}
                      className={`mx-card${t.id === currentId ? " is-current" : ""}${
                        mxFocus === t.id ? " is-picked" : ""
                      }${mxDragging === t.id ? " is-dragging" : ""}`}
                      tabIndex={0}
                      data-task-id={t.id}
                      draggable
                      title="ドラッグでマスを移動 / ダブルクリックで「次にやる 1 件」"
                      onDragStart={(e) => {
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", t.id);
                        setMxDragging(t.id);
                      }}
                      onDragEnd={() => {
                        setMxDragging(null);
                        setMxOver(null);
                      }}
                      onClick={() => setMxFocus(t.id)}
                      onFocus={() => setMxFocus(t.id)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        (e.currentTarget as HTMLElement).focus();
                        setMenu({ id: t.id, ...xy(menuPoint(e, e.currentTarget)), from: "matrix" });
                      }}
                      onDoubleClick={() => {
                        select(t.id);
                        setTaskView("list");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          select(t.id);
                          setTaskView("list");
                        }
                      }}
                    >
                      <span className="mx-card-grip" aria-hidden="true">
                        ⠿
                      </span>
                      <span className="mx-card-name">
                        <ProjectDot project={t.projectId ? projectById.get(t.projectId) : undefined} />
                        {t.routineId && <span className="mx-card-rt">↻</span>}
                        {t.title || "(名前なし)"}
                      </span>
                      <span className="mx-card-meta">
                        {mxDueFor === t.id ? (
                          <DueInput
                            initial={t.due ?? ""}
                            onCommit={(due) => {
                              setMxDueFor(null);
                              void setDue(t, due);
                            }}
                            onCancel={() => setMxDueFor(null)}
                          />
                        ) : (
                          <>
                            {t.due && (
                              <span className={`mx-card-due is-${dueState(t.due) ?? "later"}`}>
                                {formatDue(t.due)}
                              </span>
                            )}
                            {t.actualPomodoros > 0 && <span>🍅 {t.actualPomodoros}</span>}
                          </>
                        )}
                      </span>
                    </div>
                  ))}
                  {/* 待ちのタスクはここには出さない。「任せる」は相手に渡す
                      という指示だが、待ちには日が来るのを待つものもあり、
                      任せたものと同じ扱いにはできない。そもそも今は手を
                      出せないので、どれからやるかを決める表には並べない。
                      件数は表の下の引き出しにそのまま出ている */}
                  {cards.length === 0 && <div className="mx-q-empty">なし</div>}
                </div>
              </div>
            </Fragment>
          );
        })}
      </div>
    );
  };

  /**
   * 右クリックのメニューに並べる項目。
   *
   * そのタスクにできることを全部ここに集める。行のボタンと重なってよい
   * — ここを見れば何でもある、という一覧にしておく。状態によって出さない
   * ものがある (完了したものは選べない、サブタスクは重要やサブを持たない)。
   */
  const menuItems = (t: Task, from: "list" | "matrix"): MenuEntry[] => {
    const done = t.status === "done";
    const waiting = t.status === "waiting";
    const someday = t.status === "someday";
    const isSub = Boolean(t.parentId);
    /** 行の中に入力欄を開くものは、表から来たときは一覧に戻してから開く */
    const inList = (open: () => void) => () => {
      if (from === "matrix") setTaskView("list");
      open();
    };
    const items: MenuEntry[] = [];
    if (!done && !waiting && !someday) {
      items.push({
        id: "select",
        label: t.id === currentId ? "選択を解除" : "次にやる 1 件にする",
        run: () => {
          select(t.id);
          if (from === "matrix") setTaskView("list");
        },
      });
    }
    items.push({
      id: "done",
      label: done ? "未完了に戻す" : "完了",
      icon: <CheckIcon size={11} />,
      run: () => {
        // 完了した親は一覧から引き出しへ移るので、止まる場所を次へ送る
        if (!done && !isSub) moveOnFrom(t);
        void toggleDone(t);
      },
    });
    if (!done) {
      items.push(
        waiting
          ? { id: "wait", label: "待ちを解除", icon: <WaitIcon size={12} />, run: () => void clearWaitingWithUndo(t) }
          : {
              id: "wait",
              label: "待ちにする…",
              icon: <WaitIcon size={12} />,
              run: inList(() => setWaitingEditFor(t.id)),
            },
      );
    }
    items.push("sep");
    items.push({ id: "rename", label: "名前を変更", run: inList(() => setTitleEditingFor(t.id)) });
    if (!done) {
      items.push({
        id: "due",
        label: t.due ? "期限を変更…" : "期限を設定…",
        icon: <DueIcon size={11} />,
        run: from === "matrix" ? () => setMxDueFor(t.id) : () => setDueEditingFor(t.id),
      });
      if (t.due) items.push({ id: "clearDue", label: "期限を解除", run: () => void setDue(t, "") });
    }
    items.push({ id: "memo", label: "メモ", icon: <NoteIcon size={12} />, run: inList(() => setNoteOpenFor(t.id)) });
    // プロジェクトは親タスクに付ける (サブタスクは親に従う)
    if (!isSub) {
      const pj = t.projectId ? projectById.get(t.projectId) : undefined;
      const pickerAt = () => openProjectPicker(t, menu && menu.id === t.id ? { x: menu.x, y: menu.y } : undefined);
      items.push({
        id: "project",
        label: "プロジェクト",
        icon: <span className="cm-pj" style={{ background: pj ? projectColor(pj) : undefined }} />,
        // P キーは、名前で絞ったり新しく作ったりできる選ぶ板を開く
        run: pickerAt,
        children: [
          ...openProjects.map(
            (p): MenuEntry => ({
              id: `pj:${p.id}`,
              label: p.name,
              icon: <span className="cm-pj" style={{ background: projectColor(p) }} />,
              checked: t.projectId === p.id,
              run: () => void setProjectWithUndo(t, p.id),
            }),
          ),
          {
            id: "pj:none",
            label: "なし",
            icon: <span className="cm-pj" />,
            checked: !t.projectId,
            run: () => void setProjectWithUndo(t, null),
          },
          "sep",
          { id: "pj:add", label: "プロジェクトを追加…", icon: <PlusIcon size={10} />, run: pickerAt },
        ],
      });
    }
    if (!isSub && !done) {
      const important = t.importance === 1;
      items.push({
        id: "important",
        label: important ? "重要を解除" : "重要にする",
        icon: <span className="cm-star">★</span>,
        run: () => void setImportant(t, !important),
      });
    }
    // 完了したサブタスクがある親だけ。隠している間は「表示する」に変わる
    if (!isSub && (t.hideDoneSubs || tasks.some((x) => x.parentId === t.id && x.status === "done"))) {
      items.push({
        id: "foldDone",
        label: t.hideDoneSubs ? "完了したサブタスクを表示" : "完了したサブタスクを非表示",
        run: () => void setHideDoneSubs(t, !t.hideDoneSubs),
      });
    }
    if (!done) {
      // サブタスクで選んだときは、同じ親の下 (同じ階層) に足す。
      // サブタスクはそれ以上の階層を持てないので、自分の下には足せない
      items.push({
        id: "sub",
        label: isSub ? "サブタスクを追加 (同じ階層に)" : "サブタスクを追加",
        icon: <PlusIcon size={10} />,
        run: inList(() => setSubDraftFor(isSub ? (t.parentId ?? t.id) : t.id)),
      });
    }
    // すぐはやらないが捨てたくないもの。親タスクだけ (サブタスクは親ごと動く)
    if (!isSub && !done && !waiting) {
      items.push(
        someday
          ? { id: "someday", label: "一覧に戻す", run: () => void setSomeday(t, false) }
          : {
              id: "someday",
              label: "いつかへ移動",
              run: () => {
                if (from === "list") moveOnFrom(t);
                void setSomeday(t, true);
              },
            },
      );
    }
    // プロジェクトの名前で作った親タスクを、プロジェクトに置き換える
    if (!isSub && !done && !t.projectId && tasks.some((x) => x.parentId === t.id)) {
      items.push({
        id: "convert",
        label: "タスクをプロジェクト化",
        run: () => void convertToProject(t),
      });
    }
    items.push("sep");
    items.push({ id: "demote", label: "一時メモに戻す", run: () => void ipc.demoteToInbox(t.id) });
    items.push({
      id: "delete",
      label: "削除",
      icon: <RemoveIcon size={11} />,
      danger: true,
      run: () => trashAndMoveOn(t),
    });
    return items;
  };

  /** メニューの項目を id で実行する。行のボタンとキーはこれを通す */
  const runTaskAction = (t: Task, id: string, from: "list" | "matrix" = "list") => {
    const it = menuItems(t, from).find((x) => x !== "sep" && x.id === id);
    if (it && it !== "sep") it.run();
  };
  /** そのタスクで今できる操作の id */
  const availableFor = (t: Task) => menuItems(t, "list").flatMap((x) => (x === "sep" ? [] : [x.id]));

  /** マスの受け皿。象限ごとに「次にどうするか」を 1 つだけ用意する */
  const runQuadrantAction = (q: (typeof QUADRANTS)[number], id: string) => {
    const t = tasks.find((x) => x.id === id);
    if (!t) return;
    switch (q.act) {
      case "select":
        select(id);
        setTaskView("list");
        break;
      case "due":
        setMxDueFor(id);
        break;
      case "wait":
        // 待ちの入力は一覧の行に出る。表のまま聞くと、要因と催促の日で
        // カードが膨らんでマスが崩れる
        setTaskView("list");
        setWaitingEditFor(id);
        break;
      case "demote":
        void ipc.demoteToInbox(id);
        break;
    }
  };

  return (
    <div
      className={`mg-shell${veiled ? " is-veiled" : ""}`}
      style={veiled ? ({ "--veil": String((settings?.veilOpacity ?? 100) / 100) } as React.CSSProperties) : undefined}
      // 選択中は、タスク以外のどこをダブルクリックしても選択が外れる。
      // 選択で周りが伏せられる分、外すのも同じ気軽さにしておく。
      // 行・一時メモ・定型・ボタンや入力欄・設定の上は、それぞれの操作を優先
      onDoubleClick={(e) => {
        if (!currentId) return;
        const el = e.target as HTMLElement;
        if (el.closest(".tk-row, .ib-row, .rt-row, .mg-modal, .tr-panel, button, input, textarea, select, a, label")) return;
        window.getSelection()?.removeAllRanges();
        deselect();
      }}
    >
      <header className="mg-head">
        <div className="mg-brand">
          Pomo<em>Single</em>
          <small>ONE TASK AT A TIME</small>
        </div>

        <div className="mg-stats">
          <div className="mg-stat">
            <b>{stats?.completedFocusSessions ?? 0}</b>
            <span>ポモドーロ</span>
          </div>
          <div className="mg-stat">
            <b>{stats?.completedTasks ?? 0}</b>
            <span>完了</span>
          </div>
          <div className="mg-stat">
            <b>{stats?.interruptions ?? 0}</b>
            <span>中断</span>
          </div>
        </div>

        <div className="mg-head-btns">
          {/* 振り返りは自分で開いたときだけの場。押すと中身が入れ替わる */}
          <button
            className={`btn btn-review${reviewOpen ? " is-on" : ""}`}
            onClick={() => (reviewOpen ? setReviewOpen(null) : openReview("day"))}
            onContextMenu={(e) => {
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              setReportMenu({ x: r.left, y: r.bottom + 4 });
            }}
            title="日次・週次の振り返り (右クリックで業務予定・業務実績をコピー)"
          >
            振り返り
          </button>
          <button className="btn btn-settings" onClick={() => setShowSettings(true)}>
            設定
          </button>
        </div>
      </header>

      {reviewNotice && (
        <div className="rv-notice" role="status">
          <b>{reviewNotice === "day" ? settings?.reviewDayTime : settings?.reviewWeekTime}</b>
          {reviewNotice === "day"
            ? "日次の振り返りの時刻です。5 分ほどで終わります。"
            : "週次の振り返りの時刻です。15〜30 分ほどかかります。"}
          <span className="rv-sp" />
          <button className="rv-go is-primary" onClick={() => openReview(reviewNotice)}>
            開く
          </button>
          <button className="rv-go" onClick={() => markNoticeSeen(reviewNotice)}>
            {reviewNotice === "day" ? "今日は見送る" : "今週は見送る"}
          </button>
        </div>
      )}

      {reviewOpen && (
        <Review
          tab={reviewOpen}
          onTab={setReviewOpen}
          onClose={() => setReviewOpen(null)}
          tasks={tasks}
          projects={projects}
          routineCount={routines.length}
          currentId={currentId}
          onGo={goFromReview}
          onCopied={setUndone}
        />
      )}

      {tidyOpen && !reviewOpen && (
        <Tidy
          tasks={tasks}
          currentId={currentId}
          onClose={(result) => {
            setTidyOpen(false);
            void ipc.setReviewNote("tidy", tidyKey(), result);
          }}
          renderDue={(onCommit, onCancel) => (
            <DueInput initial={isoDaysFromToday(0)} onCommit={onCommit} onCancel={onCancel} />
          )}
        />
      )}

      {reportMenu && (
        <ContextMenu
          x={reportMenu.x}
          y={reportMenu.y}
          keys={{}}
          items={[
            { id: "plan", label: "業務予定をコピー", run: () => void copyReport("plan") },
            { id: "done", label: "業務実績をコピー", run: () => void copyReport("done") },
            "sep",
            { id: "tidy", label: "朝の整理を開く", run: () => openTidy() },
          ]}
          onClose={() => setReportMenu(null)}
        />
      )}

      <div className="mg-body" ref={bodyRef} style={reviewOpen || tidyOpen ? { display: "none" } : undefined}>
        {/* Inbox: 捕まえた割り込みの置き場。ここで初めて振り分ける */}
        <section className="mg-pane mg-pane-inbox" style={inboxWidth ? { width: inboxWidth } : undefined}>
          <div className="mg-pane-head">
            <span className="mg-pane-title">一時メモ</span>
            {inbox.length > 0 && <span className="mg-badge">{inbox.length}</span>}
            <button
              className="mg-add-btn"
              title={`一時メモを書く (どこからでも ${settings?.hotkey ?? "Ctrl+Alt+Space"})`}
              onClick={() => setInboxDraft("top")}
            >
              <PlusIcon />
            </button>
          </div>
          <div
            className="mg-scroll"
            // 矢印キーで行とボタンを渡り歩ける。Enter で書き直しに入る
            onKeyDown={(e) => {
              // タスクの行と同じく、止まっている一時メモで Delete なら捨てる、
              // アプリケーションキー / Shift+F10 ならメニュー
              if (!isTextField(e.target)) {
                const row = (e.target as HTMLElement).closest<HTMLElement>("[data-memo-id]");
                const item = row ? inbox.find((x) => x.id === row.dataset.memoId) : undefined;
                // Ctrl+C (本文をコピー) だけは変えられないキー
                const copy = e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "c";
                const act = row && item ? (copy ? "copy" : actionFor(memoKeys, e)) : null;
                const entry =
                  act && item ? inboxMenuItems(item).find((x) => x !== "sep" && x.id === act) : undefined;
                if (entry && entry !== "sep") {
                  e.preventDefault();
                  entry.run();
                  return;
                }
                if (row && item && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
                  e.preventDefault();
                  const r = row.getBoundingClientRect();
                  setIbMenu({ id: item.id, x: r.left + 24, y: r.bottom - 4 });
                  return;
                }
              }
              rowNavHandler(e.currentTarget, {
                row: ".ib-row:not(.ib-draft)",
                button: ".ib-actions button",
                onEnter: (row) => row.querySelector<HTMLElement>(".ib-row-title")?.click(),
                // 右端のボタンからさらに → で、タスク一覧へ渡る
                onRightEnd: () => focusStop(firstRow(".mg-pane-tasks .tk-row:not(.tk-draft)")),
              })(e);
            }}
            // 余白をダブルクリックしても書ける。タスク一覧と同じ作法。
            // 選択中は、余白のダブルクリックは選択解除に回す (mg-shell 側)
            onDoubleClick={(e) => {
              if (currentId) return;
              const el = e.target as HTMLElement;
              if (el === e.currentTarget || el.classList.contains("mg-empty")) {
                setInboxDraft("bottom");
              }
            }}
          >
            {/* 管理画面の中では、別の窓を出すより、その場に書ける箱を出す。
                視線を動かさずに済むし、外れたらやめられる。
                出した場所 (先頭 / 末尾) にそのまま入る */}
            {inboxDraft === "top" && inboxDraftBox}
            {inbox.length === 0 && !inboxDraft ? (
              <div className="mg-empty">
                <kbd>{settings?.hotkey ?? "Ctrl+Alt+Space"}</kbd> で追加 / ここをダブルクリック
              </div>
            ) : (
              inbox.map((t) => (
                <InboxRow
                  key={t.id}
                  item={t}
                  editing={inboxEditFor === t.id}
                  onEditingChange={(open) => setInboxEditFor(open ? t.id : null)}
                  onPromote={() => void promoteWithUndo(t)}
                  onMenu={(x, y, extra) => setIbMenu({ id: t.id, x, y, extra })}
                />
              ))
            )}
            {inboxDraft === "bottom" && inboxDraftBox}
          </div>

          {/* 定型タスク。「メール確認」のように型の決まったものを登録して
              おき、押せばタスクに 1 件追加される。周期を付ければその日に自動で追加される。
              一時メモの下に畳んであるのは、一覧に常時居座らせないため */}
          <div className="mg-drawer rt-drawer" style={drawerHeights.routines ? { maxHeight: "none" } : undefined}>
            {routinesOpen && drawerGrip("routines", ".rt-list")}
            <div className="mg-drawer-head">
              <button className="mg-drawer-toggle" onClick={() => setRoutinesOpen((v) => !v)}>
                定型 {routines.length > 0 ? `${routines.length} 件 ` : ""}
                {routinesOpen ? "▾" : "▸"}
              </button>
              {routinesOpen && (
                <button
                  className="mg-add-btn"
                  title="定型を追加"
                  onClick={() => setRoutineDraft(true)}
                >
                  <PlusIcon />
                </button>
              )}
            </div>
            {routinesOpen && (
              <div
                className="rt-list"
                style={drawerStyle("routines")}
                // 並べ替え。タスクと同じく、行の上半分なら上、下半分なら下に入る
                onDragOver={(e) => {
                  if (!rtDragging) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  const row = (e.target as HTMLElement).closest<HTMLElement>("[data-rt-id]");
                  if (!row || row.dataset.rtId === rtDragging) return;
                  const r = row.getBoundingClientRect();
                  const after = e.clientY > r.top + r.height / 2;
                  const id = row.dataset.rtId!;
                  setRtDrop((d) => (d?.id === id && d.after === after ? d : { id, after }));
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setRtDrop(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const moving = rtDragging;
                  const target = rtDrop;
                  setRtDragging(null);
                  setRtDrop(null);
                  if (!moving || !target) return;
                  const was = routines.map((r) => r.id);
                  const rest = was.filter((id) => id !== moving);
                  const at = rest.indexOf(target.id) + (target.after ? 1 : 0);
                  const next = [...rest.slice(0, at), moving, ...rest.slice(at)];
                  if (next.join() === was.join()) return;
                  void ipc.reorderRoutines(next).then(() =>
                    record(
                      "定型の並べ替え",
                      () => ipc.reorderRoutines(was),
                      () => ipc.reorderRoutines(next),
                    ),
                  );
                }}
                onKeyDown={(e) =>
                  rowNavHandler(e.currentTarget, {
                    row: ".rt-row",
                    button: ".rt-row button, .rt-row select",
                    onEnter: (row) => row.querySelector<HTMLElement>(".rt-spawn")?.click(),
                  })(e)
                }
              >
                {routines.map((r) => (
                  <RoutineRow
                    key={r.id}
                    routine={r}
                    dragging={rtDragging === r.id}
                    drop={rtDrop?.id === r.id ? (rtDrop.after ? "after" : "before") : null}
                    onDragStart={() => setRtDragging(r.id)}
                    onDragEnd={() => {
                      setRtDragging(null);
                      setRtDrop(null);
                    }}
                  />
                ))}
                {routineDraft && (
                  <div className="rt-row rt-draft">
                    <InlineInput
                      className="rt-title-input"
                      placeholder="定型の名前を入力して Enter"
                      onCommit={(title) => {
                        setRoutineDraft(false);
                        void ipc.createRoutine(title);
                      }}
                      onCancel={() => setRoutineDraft(false)}
                    />
                  </div>
                )}
                {routines.length === 0 && !routineDraft && (
                  <div className="rt-empty">
                    「メール確認」のような定型タスクを登録すれば、いつでもタスクに追加できる。周期を設定すれば自動で追加される。
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        {/* 一時メモとタスクの境目。つかんで左右に動かせる。ダブルクリックで元の幅 */}
        <div
          className="mg-split"
          title="ドラッグで幅を変更 (ダブルクリックで元に戻す)"
          onDoubleClick={() => setInboxWidth(null)}
          onPointerDown={(e) => {
            const pane = e.currentTarget.previousElementSibling as HTMLElement | null;
            const body = bodyRef.current;
            if (!pane || !body) return;
            const start = pane.offsetWidth;
            // タスクの欄にも最低限の幅を残す
            const max = body.clientWidth - 360;
            dragBy(e, "x", (d) => setInboxWidth(Math.max(200, Math.min(max, start + d))));
          }}
        />

        {/* タスク一覧: ここでだけ全体を俯瞰する */}
        {/* 矢印キーで行とボタンを渡り歩ける (引き出しの中の行も)。
            Enter は行の上ならダブルクリックと同じ「次にやる 1 件」にする */}
        <section
          className="mg-pane mg-pane-tasks"
          onKeyDown={(e) => {
            // アプリケーションキー / Shift+F10 で、止まっている行のメニューを開く。
            // contextmenu の出来事には任せない — Shift+F10 は Windows が
            // メニューバーの呼び出しとして先に取り、focus ごと持っていく
            if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && !isTextField(e.target)) {
              const row = (e.target as HTMLElement).closest<HTMLElement>("[data-task-id]");
              if (row?.dataset.taskId) {
                e.preventDefault();
                const r = row.getBoundingClientRect();
                setMenu({
                  id: row.dataset.taskId,
                  x: r.left + 24,
                  y: r.bottom - 4,
                  from: row.classList.contains("mx-card") ? "matrix" : "list",
                });
                return;
              }
            }
            // 止まっている行 (またはその中のボタン) でショートカットキー。
            // Enter はボタンの上では押したボタンのほうを優先する (下の一覧の処理)。
            // 入力欄の中では何もしない (文字を打つ・消すだけ)
            if (!isTextField(e.target)) {
              const el = e.target as HTMLElement;
              const row = el.closest<HTMLElement>("[data-task-id]");
              const t = row ? tasks.find((x) => x.id === row.dataset.taskId) : undefined;
              const act = actionFor(taskKeys, e);
              // Enter (次にやる 1 件) は下の一覧の処理に任せる。選んだあと
              // 開始ボタンへ進む流れはそちらが持っている
              if (t && row && act && act !== "select") {
                const from = row.classList.contains("mx-card") ? "matrix" : "list";
                const item = menuItems(t, from).find((x) => x !== "sep" && x.id === act);
                if (item && item !== "sep") {
                  e.preventDefault();
                  item.run();
                  return;
                }
              }
            }
            rowNavHandler(e.currentTarget, {
              row: ".tk-row:not(.tk-draft)",
              button: ".tk-check, .tk-actions button",
              onEnter: (row) => {
                const id = row.dataset.taskId;
                if (!id) return;
                // 選んだら、そのまま開始ボタンへ進める (Enter → Enter で始められる)。
                // 選択を外したときは行に留まる。どちらも描き直しで focus が
                // 外れるので、描き直し後に当て直す
                refocus.current = { row: id, start: id !== currentId };
                select(id);
              },
              // 行の上で ← なら、一時メモの一覧へ渡る
              onLeft: () => focusStop(firstRow(".mg-pane-inbox .ib-row:not(.ib-draft)")),
              // 行の上で Esc なら、選んでいるタスクを外す (無ければ行から外れる)
              onEscape: () => {
                if (!currentId) return false;
                deselect();
                return true;
              },
            })(e);
          }}
        >
          <div className="mg-pane-head">
            <span className="mg-pane-title">タスク</span>
            {/* 表は押したときだけ出す。窓は増やさず、この欄の中で入れ替える */}
            <span className="mg-view">
              <button
                className={taskView === "list" ? "is-on" : ""}
                title="ふだんの一覧"
                onClick={() => setTaskView("list")}
              >
                一覧
              </button>
              <button
                className={taskView === "matrix" ? "is-on" : ""}
                title="緊急度 × 重要度の表で見直す"
                onClick={() => setTaskView("matrix")}
              >
                表
              </button>
            </span>
            <span className="mg-pane-hint">
              {taskView === "matrix"
                ? "ドラッグでマスを移動"
                : "タスクをダブルクリックで選択"}
            </span>
            {/* 常設の入力欄は置かない。一覧の余白のダブルクリックと同じ箱を
                出すだけ。一覧の先頭に空の欄が居座らないぶん、1 行ぶん広く使える。
                表のときは出さない — 追加は一覧でする */}
            {taskView === "list" && (
              <button className="mg-add-btn" title="タスクを追加" onClick={() => setTaskDraft("top")}>
                <PlusIcon />
              </button>
            )}
          </div>
          <ProjectBar
            projects={openProjects}
            tasks={tasks}
            filter={projectFilter}
            onFilter={(f) => {
              setProjectFilter(f);
              setProjectPanel(null);
            }}
            onMenu={(p, x, y) => {
              lastMenuAt.current = { x, y };
              setProjectMenu({ id: p.id, x, y });
            }}
            onOpenPanel={(p) =>
              setProjectPanel((v) => (v?.id === p.id ? null : { id: p.id, focusName: false }))
            }
            panelOpen={projectPanel !== null}
          />
          {projectPanel &&
            (() => {
              const p = projectById.get(projectPanel.id);
              return p ? (
                <ProjectPanel
                  key={p.id}
                  project={p}
                  focusName={projectPanel.focusName}
                  onClose={() => setProjectPanel(null)}
                />
              ) : null;
            })()}
          {taskView === "matrix" && renderMatrix()}
          <div
            className="mg-scroll"
            hidden={taskView === "matrix"}
            // 行の外 (一覧の余白) をダブルクリックしたら、その場に追加の箱を出す。
            // 上の入力欄まで視線を戻さなくても、目の前で足せるようにする
            onDoubleClick={(e) => {
              if (currentId) return;
              const el = e.target as HTMLElement;
              if (el === e.currentTarget || el.classList.contains("mg-empty")) {
                setTaskDraft("bottom");
              }
            }}
          >
            {/* 期限が来た待ち。待ちのまま、一覧のいちばん上に出す。
                一覧の並び (ドラッグで並べ替える順) には混ぜない */}
            {tree.waitingDue.length > 0 && (
              <div className="tk-due-waits">
                <div className="tk-due-waits-head">期限が来た待ち {tree.waitingDue.length} 件</div>
                {tree.waitingDue.map(renderBundle)}
              </div>
            )}
            {taskDraft === "top" && taskDraftBox}
            {tree.open.length === 0 && !taskDraft ? (
              <div className="mg-empty">＋ か、ここをダブルクリックで追加</div>
            ) : (
              tree.open.map(renderBundle)
            )}
            {taskDraft === "bottom" && taskDraftBox}
            {/* 最下段に置くための逃げ道。掴んでいる間だけ受ける。
                行の下端に落とすと最後の行と同じ階層になるので、最後の親が
                サブタスクを持っていると親タスクとして最後に置けない。

                見た目は出さず、かかったときに挿入線だけを引く。行に落とす
                ときと同じ線で、幅が行の全幅なので「親タスクとして入る」と
                いうことも線そのものが伝える。 */}
            {draggingId !== null && (
              <div
                className={`tk-tail${tailActive ? " is-on" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  setDropTarget(null);
                  setTailActive(true);
                }}
                onDragLeave={() => setTailActive(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setTailActive(false);
                  void dropToEnd();
                }}
              />
            )}
          </div>

          {/* 待ちは畳むが、催促の日が来ていれば見出しで知らせる */}
          {tree.waiting.length > 0 && (
            <div className="mg-drawer">
              <button
                className={`mg-drawer-toggle${waitingDue > 0 ? " is-alert" : ""}`}
                onClick={() => setWaitingOpen((v) => !v)}
              >
                待ち {tree.waiting.length} 件
                {waitingDue > 0 ? ` (${waitingDue} 件 明日まで)` : ""} {waitingOpen ? "▾" : "▸"}
              </button>
              {waitingOpen && drawerGrip("waiting")}
              {waitingOpen && (
                <div className="mg-drawer-tasks" style={drawerStyle("waiting")}>
                  {tree.waiting.map(renderBundle)}
                </div>
              )}
            </div>
          )}

          {/* すぐはやらないが捨てたくないもの。普段は畳んでおき、週の振り返りで見直す */}
          {tree.someday.length > 0 && (
            <div className="mg-drawer">
              <button className="mg-drawer-toggle" onClick={() => setSomedayOpen((v) => !v)}>
                いつか {tree.someday.length} 件 {somedayOpen ? "▾" : "▸"}
              </button>
              {somedayOpen && drawerGrip("someday")}
              {somedayOpen && (
                <div className="mg-drawer-tasks" style={drawerStyle("someday")}>
                  {tree.someday.map(renderBundle)}
                </div>
              )}
            </div>
          )}

          {/* 終わったものは畳んでおく。普段の一覧は「これからやるもの」だけ */}
          {tree.done.length > 0 && (
            <div className="mg-drawer">
              <button className="mg-drawer-toggle" onClick={() => setDoneOpen((v) => !v)}>
                完了したタスク {tree.done.length} 件 {doneOpen ? "▾" : "▸"}
              </button>
              {doneOpen && drawerGrip("done")}
              {doneOpen && (
                <div className="mg-drawer-tasks" style={drawerStyle("done")}>
                  {tree.done.map(renderBundle)}
                </div>
              )}
            </div>
          )}

        </section>
      </div>

      {trashOpen && <TrashPanel items={trash} onClose={() => setTrashOpen(false)} />}

      {ibMenu &&
        (() => {
          const item = inbox.find((x) => x.id === ibMenu.id);
          if (!item) return null;
          return (
            <ContextMenu
              key={`${ibMenu.id}:${ibMenu.x}:${ibMenu.y}`}
              x={ibMenu.x}
              y={ibMenu.y}
              items={[...(ibMenu.extra ?? []), ...inboxMenuItems(item)]}
              keys={memoHints}
              onClose={(restore) => {
                setIbMenu(null);
                if (restore) document.querySelector<HTMLElement>(`[data-memo-id="${ibMenu.id}"]`)?.focus();
              }}
            />
          );
        })()}

      {menu &&
        (() => {
          const t = tasks.find((x) => x.id === menu.id);
          if (!t) return null;
          return (
            <ContextMenu
              key={`${menu.id}:${menu.x}:${menu.y}`}
              x={menu.x}
              y={menu.y}
              items={menuItems(t, menu.from)}
              keys={taskHints}
              onClose={(restore) => {
                setMenu(null);
                // Esc で閉じたときは、開いた行に戻る
                if (restore) {
                  document.querySelector<HTMLElement>(`[data-task-id="${menu.id}"]`)?.focus();
                }
              }}
            />
          );
        })()}

      {projectPick &&
        (() => {
          const t = tasks.find((x) => x.id === projectPick.taskId);
          if (!t) return null;
          const back = () => document.querySelector<HTMLElement>(`[data-task-id="${t.id}"]`)?.focus();
          return (
            <ProjectPicker
              x={projectPick.x}
              y={projectPick.y}
              projects={openProjects}
              current={t.projectId}
              onPick={(id) => {
                setProjectPick(null);
                void setProjectWithUndo(t, id);
                back();
              }}
              onCreate={(name) => {
                setProjectPick(null);
                void ipc.createProject(name).then((p) => setProjectWithUndo(t, p.id));
                back();
              }}
              onClose={() => setProjectPick(null)}
            />
          );
        })()}

      {projectMenu &&
        (() => {
          const p = projectById.get(projectMenu.id);
          if (!p) return null;
          return (
            <ContextMenu
              key={`${projectMenu.id}:${projectMenu.ask ? "ask" : "menu"}`}
              x={projectMenu.x}
              y={projectMenu.y}
              items={projectMenuItems(p, Boolean(projectMenu.ask))}
              keys={{}}
              onClose={() => setProjectMenu(null)}
            />
          );
        })()}

      {undone && <div className="mg-undone">{undone}</div>}

      {/* 開始ボタンは下端の右寄せ。OK ボタンと同じ位置に置いて、
          その左隣に「何を始めるのか」を並べる */}
      <footer className="mg-foot" style={reviewOpen || tidyOpen ? { display: "none" } : undefined}>
        {/* ゴミ箱は一時メモとタスクの両方から入るので、どちらの領域でもない
            下の帯の左端に置く。絵と数だけの小さな印にして、普段は目に入らない
            ようにする。空のときは押すものが無いので出さない */}
        {trash.length > 0 && (
          <button
            className={`mg-trash-btn${trashOpen ? " is-open" : ""}`}
            title={`ゴミ箱 ${trash.length} 件 — 削除した一時メモとタスク (戻せます)`}
            onClick={() => setTrashOpen((v) => !v)}
          >
            <TrashIcon /> <b>{trash.length}</b>
          </button>
        )}
        {/* 会議まで 1 本入るかを毎回目算するのは無駄な判断なので、ここで引き受ける */}
        <div className="mg-appt">
          <label htmlFor="appt">次の予定</label>
          <TimeInput
            id="appt"
            value={appointment ? toTimeInput(appointment) : ""}
            onPick={(time) => void setAppointmentTime(time)}
          />
          {plan &&
            (plan.fits > 0 ? (
              <span className="mg-appt-fit">あと {plan.fits} 本</span>
            ) : (
              <span className="mg-appt-warn">{plan.minutesLeft} 分 — 1 本入りません</span>
            ))}
          {appointment && (
            <button className="mg-appt-clear" title="予定を解除" onClick={() => void setAppointmentTime("")}>
              ×
            </button>
          )}
        </div>
        {/* 会議中・休憩中にする入口。タイマーなしの知らせが出ていなくても、
            始める前にあらかじめ切り替えておける */}
        <AwayButton />

        <div className="mg-next">
          {blocked ? (
            <span className="mg-next-label">細切れの作業か、次の予定の準備に使う時間です</span>
          ) : currentTask ? (
            <>
              <span className="mg-next-label">{resuming ? "続き" : "次にやる"}</span>
              <span className="mg-next-title">{currentTask.title}</span>
            </>
          ) : (
            <span className="mg-next-label">タスクをダブルクリックで選択</span>
          )}
        </div>

        {blocked && currentTask && (
          <button className="mg-override" onClick={() => setIgnoreAppointment(true)}>
            予定を無視して開始
          </button>
        )}
        {/* 助走用の短い集中。ポモドーロと対等には置かない。
            25 分が重くて着手できないときのための脇道で、これが主役に
            なってしまうと実績の単位が育たなくなる。 */}
        {currentTask && (
          <button
            className="btn btn-quiet btn-short"
            onClick={() => void ipc.timerStartShort(currentId)}
            disabled={shortBlocked}
            title={
              shortBlocked
                ? "次の予定までに短い集中も終わりません"
                : "まず短く始める。ポモドーロとしては計上しません"
            }
          >
            短い {settings?.shortFocusMinutes ?? 10} 分
          </button>
        )}
        <button
          className="btn btn-primary btn-start"
          onClick={() => void ipc.timerStart(currentId)}
          // Esc で選択を外す。ボタンは押せなくなるので、focus は外した行へ戻す
          onKeyDown={(e) => {
            if (e.key === "Escape" && currentId) {
              e.preventDefault();
              deselect();
            }
          }}
          disabled={!currentTask || blocked}
          title={blocked ? "次の予定までに 1 本が終わりません" : undefined}
        >
          {!currentTask ? "タスクを選択してください" : resuming ? "同じタスクでもう一度" : "集中を開始"}
        </button>
      </footer>

      {showSettings && settings && (
        <SettingsCard
          closedProjects={projects.filter((p) => p.closedAt)}
          initial={settings}
          onClose={() => setShowSettings(false)}
          onSaved={(s) => {
            setSettings(s);
            setShowSettings(false);
          }}
        />
      )}
    </div>
  );
}

/**
 * Inbox の 1 件。
 *
 * 貼り付けた依頼文がそのまま入っていることがあるので、改行を保って数行まで見せる。
 * 「タスクへ」で 1 行目を名前・全文をメモにしたタスクになる。
 * 既にあるタスクのメモへ合流させる道は以前あったが、使われず外した —
 * 一時メモは「後で判断する」ための箱で、判断は「タスクにする / 消す」の 2 つで足りる。
 */
/**
 * 一時メモの 1 件。
 *
 * タスクの行と同じ作法にそろえる: 本文を押せば書き直し、それ以外の所を
 * 押せばその件に止まる (Delete キーや右クリックのメニューが効く)。
 * 本文を押したときは、読む形のまま押した所にカーソルが立ち、打ち始めた
 * ところで書き直しの欄に替わる (タスクのメモと同じ)。本文の上で右クリック
 * すると、コピー・貼り付けなどの項目がその件のメニューの前に付く。
 * ボタンは載せたときだけ出す「タスクへ」と「⋯」の 2 つで、残りは
 * 右クリックと同じメニューにまとめてある。
 */
function InboxRow({
  item,
  editing,
  onEditingChange,
  onPromote,
  onMenu,
}: {
  item: Task;
  editing: boolean;
  onEditingChange: (open: boolean) => void;
  onPromote: () => void;
  onMenu: (x: number, y: number, extra?: MenuEntry[]) => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** 読む形のまま置いたカーソル。この間も書き直しの欄は見えないまま置いてある */
  const [armed, setArmed] = useState<CaretSpot | null>(null);
  /** 書き直しの欄を開いたら最初に当てる書き換え (メニューの貼り付け・切り取り) */
  const [startEdit, setStartEdit] = useState<Edit | null>(null);
  const open = (l: NoteLink) => void openLink(l).then((r) => setFailed(r && `開けませんでした — ${r}`));

  /** 書き直しを保存し、Ctrl+Z で戻せるようにする */
  const rewrite = (text: string) => {
    const was = item.title;
    void ipc
      .updateTask(item.id, { title: text })
      .then(() =>
        record(
          "一時メモの編集",
          () => ipc.updateTask(item.id, { title: was }),
          () => ipc.updateTask(item.id, { title: text }),
        ),
      );
  };

  return (
    <div
      ref={rowRef}
      className={`ib-row${editing ? " is-editing" : ""}`}
      tabIndex={0}
      data-memo-id={item.id}
      onContextMenu={(e) => {
        if (isTextField(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        // 本文の上なら、ふつうの文字と同じ項目を前に付ける。選んでいる
        // 文字は focus を移す前に拾う
        const title = titleRef.current;
        const extra: MenuEntry[] = [];
        if (title?.contains(e.target as Node)) {
          const link = linkOfElement(e.target);
          if (link) extra.push(...linkItems(link, open, setFailed));
          extra.push(
            ...viewItems({
              view: title,
              value: item.title,
              x: e.clientX,
              y: e.clientY,
              onEdit: (ed) => {
                setStartEdit(ed);
                onEditingChange(true);
              },
              report: setFailed,
            }),
            "sep",
          );
        }
        rowRef.current?.focus();
        const [x, y] = menuPoint(e, rowRef.current);
        onMenu(x, y, extra);
      }}
    >
      {/* 割り込みは急いで書き留めるものなので、誤字も言葉足らずも残る。
          タスク名と同じく、押せばその場で直せるようにしておく。
          複数行を貼ってあることがあるので textarea で受ける */}
      {(editing || armed) && (
        <InlineArea
          initial={item.title}
          rich
          ghost={!editing}
          caretAt={armed?.at}
          startEdit={startEdit ?? undefined}
          onWake={() => {
            setArmed(null);
            onEditingChange(true);
          }}
          onDisarm={(escape) => {
            setArmed(null);
            if (escape) rowRef.current?.focus();
          }}
          onCommit={(text) => {
            setStartEdit(null);
            onEditingChange(false);
            if (text !== item.title) rewrite(text);
          }}
          onCancel={() => {
            setStartEdit(null);
            onEditingChange(false);
          }}
        />
      )}
      {!editing && (
        <div
          ref={titleRef}
          className="ib-row-title"
          title="クリックで編集"
          onClick={(e) => {
            // 文字を選んでコピーしようとしているときは、カーソルを置かない
            if (window.getSelection()?.toString()) return;
            const spot = spotAt(e.currentTarget, item.title, e.clientX, e.clientY);
            if (spot) setArmed(spot);
            else onEditingChange(true);
          }}
        >
          {/* 貼り付けた文章に URL やパスが混ざっていることがある。
              色を付けて、そこだけ押せば開くようにしておく。装飾 (太字・
              箇条書きなど) はタスクのメモと同じく付けて見せ、チェックは
              その場で押せる */}
          <MarkedLines value={item.title} onOpen={open} onToggle={(i) => rewrite(toggleCheck(item.title, i))} />
          {armed && <FakeCaret spot={armed} />}
        </div>
      )}
      {failed && <div className="note-link-error">{failed}</div>}

      {!editing && (
        <div className="ib-actions" onDoubleClick={(e) => e.stopPropagation()}>
          <button className="tk-btn" onClick={onPromote} title="タスクにする (T)">
            タスクへ
          </button>
          <button
            className="tk-btn tk-btn-icon tk-btn-more"
            title="その他の操作 (右クリック / Shift+F10 でも開く)"
            aria-label="その他の操作"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              onMenu(r.left, r.bottom + 2);
            }}
          >
            ⋯
          </button>
        </div>
      )}
    </div>
  );
}

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

/**
 * 定型の 1 件。名前はクリックで書き直し、周期はその場で選ぶ。
 * 「追加」で今すぐタスクに 1 件、「×」で定型そのものを消す (追加したタスクは残る)。
 */
function RoutineRow({
  routine,
  dragging,
  drop,
  onDragStart,
  onDragEnd,
}: {
  routine: Routine;
  /** 並べ替えでつかまれている */
  dragging: boolean;
  /** 落とし先の線をこの行の上か下に引く */
  drop: "before" | "after" | null;
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const days = routine.periodDays
    .split(",")
    .map((d) => Number(d))
    .filter((d) => !Number.isNaN(d) && routine.periodDays.trim() !== "");

  const setPeriod = (period: RoutinePeriod) => {
    // 周期を変えたら、日の指定も無理のない既定に
    const periodDays = period === "weekly" ? "1" : period === "monthly" ? "1" : "";
    void ipc.updateRoutine(routine.id, { period, periodDays });
  };
  const toggleDay = (d: number) => {
    const next = days.includes(d) ? days.filter((x) => x !== d) : [...days, d].sort();
    void ipc.updateRoutine(routine.id, { periodDays: next.join(",") });
  };

  return (
    <div
      ref={rowRef}
      className={`rt-row${dragging ? " is-dragging" : ""}${drop ? ` drop-${drop}` : ""}`}
      tabIndex={0}
      data-rt-id={routine.id}
    >
      {/* タスクの行と同じく、つかめるのはこの印だけ。名前のクリックと取り合わない */}
      <span
        className="tk-grip rt-grip"
        title="ドラッグで並べ替え"
        draggable
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", routine.id);
          if (rowRef.current) e.dataTransfer.setDragImage(rowRef.current, 12, 12);
          onDragStart();
        }}
        onDragEnd={onDragEnd}
      >
        ⠿
      </span>
      <div className="rt-main">
        {editing ? (
          <InlineInput
            className="rt-title-input"
            initial={routine.title}
            onCommit={(title) => {
              setEditing(false);
              if (title !== routine.title) void ipc.updateRoutine(routine.id, { title });
            }}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <div className="rt-title" title="クリックで名前を変更" onClick={() => setEditing(true)}>
            {routine.title}
          </div>
        )}
        <div className="rt-period">
          <select
            value={routine.period}
            onChange={(e) => setPeriod(e.target.value as RoutinePeriod)}
            title="周期。「なし」なら手で追加するだけ"
          >
            <option value="none">周期なし</option>
            <option value="daily">毎日</option>
            <option value="weekly">毎週</option>
            <option value="monthly">毎月</option>
          </select>
          {routine.period === "weekly" && (
            <div className="rt-days">
              {WEEKDAYS.map((w, i) => (
                <button
                  key={i}
                  className={`rt-day${days.includes(i) ? " is-on" : ""}`}
                  onClick={() => toggleDay(i)}
                >
                  {w}
                </button>
              ))}
            </div>
          )}
          {routine.period === "monthly" && (
            <label className="rt-dom">
              <input
                type="number"
                min={1}
                max={31}
                value={routine.periodDays || "1"}
                onChange={(e) => {
                  const v = Math.max(1, Math.min(31, Number(e.target.value) || 1));
                  void ipc.updateRoutine(routine.id, { periodDays: String(v) });
                }}
              />
              日
            </label>
          )}
        </div>
      </div>
      <div className="rt-btns">
        <button
          className="tk-btn rt-spawn"
          title="今すぐタスクに 1 件追加する (前の完了分は「済み」から片付く)"
          onClick={() => void ipc.spawnRoutine(routine.id)}
        >
          <PlusIcon size={10} /> 追加
        </button>
        <button
          className="tk-btn"
          title="この定型を削除 (追加したタスクは残る)"
          onClick={() => void ipc.deleteRoutine(routine.id)}
        >
          <RemoveIcon size={10} />
        </button>
      </div>
    </div>
  );
}

/**
 * ゴミ箱。一時メモとタスクの両方がここに入る。
 *
 * ゴミ箱に入ると見た目が同じ 1 行になり、元が何だったのか分からない。
 * 戻したときにどこへ現れるかが違うので、一時メモとタスクに分けて並べる。
 * 下の帯のボタンの上に出す小さな板で、外を押せば閉じる。
 */
function TrashPanel({ items, onClose }: { items: Task[]; onClose: () => void }) {
  const ref = useDismissOnOutside(true, onClose);
  const memos = items.filter((t) => t.prevStatus === "inbox");
  const tasks = items.filter((t) => t.prevStatus !== "inbox");

  const group = (label: string, list: Task[]) =>
    list.length > 0 && (
      <div className="tr-group">
        <div className="tr-group-head">
          {label} <span>{list.length}</span>
        </div>
        {list.map((t) => (
          <div className="tr-row" key={t.id}>
            <span className="tr-row-title" title={t.title}>
              {t.title || "(名前未設定)"}
            </span>
            <button className="tk-btn" onClick={() => void ipc.restoreTask(t.id)}>
              戻す
            </button>
            <button className="tk-btn" onClick={() => void ipc.deleteTask(t.id)}>
              完全に削除
            </button>
          </div>
        ))}
      </div>
    );

  return (
    <div className="tr-panel" ref={ref}>
      {group("一時メモ", memos)}
      {group("タスク", tasks)}
      <div className="tr-foot">
        <span>アプリを終了すると空になります</span>
        <button className="tk-btn" onClick={() => void ipc.emptyTrash().then(onClose)}>
          空にする
        </button>
      </div>
    </div>
  );
}

/**
 * Enter でもフォーカスが外れても確定し、Escape で取り消す 1 行入力。
 *
 * 確定は 1 度だけ走るよう ref で見張る。Enter で確定した直後に
 * アンマウントされて blur が走ると、二重に登録されてしまう。
 */
function InlineInput({
  initial = "",
  placeholder,
  className,
  style,
  commitOnBlur = true,
  onCommit,
  onCancel,
}: {
  initial?: string;
  placeholder?: string;
  className?: string;
  style?: React.CSSProperties;
  /** 欄外を押したとき確定するか (空なら常にやめる)。既定は確定 */
  commitOnBlur?: boolean;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  // 1 行の input だと、長い名前が折り返されずに行の高さが縮み、下の行が
  // 跳ねる。表示と同じ幅・字送りで折り返す textarea にして、中身の高さに
  // 合わせる。改行は入れない (Enter は確定)
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    fitHeight(el);
  }, [value]);

  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    const v = value.trim();
    if (commit && v) onCommit(v);
    else onCancel();
  };

  return (
    <textarea
      autoFocus
      ref={ref}
      rows={1}
      className={className}
      style={style}
      value={value}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(e) => setValue(e.target.value.replace(/\n/g, " "))}
      onBlur={() => finish(commitOnBlur)}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(false);
        }
      }}
    />
  );
}

/**
 * 複数行を受ける版のその場編集。一時メモ用。
 *
 * 一時メモは貼り付けた依頼文がそのまま入っていることがあるので、
 * 1 行の input では書き直せない。Enter は確定、改行は Shift+Enter —
 * Quick Capture と同じ扱いに揃えてある。
 *
 * rich なら、タスクのメモと同じ書式 (太字・斜体・取り消し線・箇条書き・
 * チェック) を付けられる。ボタンは欄の下に出す — 上に出すと、押して
 * 書き直しに入った瞬間に文字が下へずれる。箇条書きの行で Shift+Enter を
 * 押すと、次の行にも頭が付く。
 */
function InlineArea({
  initial,
  placeholder,
  commitOnBlur = true,
  rich,
  ghost,
  caretAt,
  startEdit,
  onWake,
  onDisarm,
  onCommit,
  onCancel,
}: {
  initial: string;
  placeholder?: string;
  /** 欄外を押したとき確定するか (空なら常にやめる)。既定は確定 */
  commitOnBlur?: boolean;
  /** 書式を付けられるようにする (一時メモ) */
  rich?: boolean;
  /**
   * 見えないまま置いておく (読む形にカーソルを置いただけの間)。入力は
   * ここが受け、打ち始めたら onWake。見える形にするのは呼んだ側
   */
  ghost?: boolean;
  /** 開いたときのカーソルの位置 */
  caretAt?: number;
  /** 開いたら最初に当てる書き換え */
  startEdit?: Edit;
  onWake?: () => void;
  /** 見えないまま離れた / Esc を押した (escape が true) */
  onDisarm?: (escape: boolean) => void;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const menu = useTextMenu();
  const [failed, setFailed] = useState<string | null>(null);

  useLayoutEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    if (caretAt !== undefined) {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(caretAt, caretAt);
    }
    // 開いたときに 1 回だけ
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // React が描き終えてから当てる。描いている最中 (effect の中) に入力として
  // 当てると、React が欄の値を書き直し、Ctrl+Z で戻せなくなる
  useEffect(() => {
    if (!startEdit) return;
    const id = requestAnimationFrame(() => {
      const ta = ref.current;
      if (ta) applyEdit(ta, startEdit, setValue);
    });
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 中身の高さに合わせる。貼り付けた文章が枠に隠れると直せない
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    fitHeight(el);
  }, [value]);

  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    const v = value.trim();
    if (commit && v) onCommit(v);
    else onCancel();
  };

  const run = (ta: HTMLTextAreaElement, make: ReturnType<typeof formatKey>) => {
    if (make) applyEdit(ta, make(ta.value, ta.selectionStart, ta.selectionEnd), setValue);
  };

  /** 見えないまま押したキー。打つキーなら見える形にして、そのまま通す */
  const ghostKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onDisarm?.(true);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      // 読む形の Enter は「書き始める」。確定はしない
      e.preventDefault();
      e.stopPropagation();
      onWake?.();
      return;
    }
    if (e.key === "Tab" || MODIFIER_KEYS.has(e.key)) return;
    if (e.ctrlKey || e.metaKey) {
      const make = rich ? formatKey(e) : null;
      if (make) {
        e.preventDefault();
        onWake?.();
        run(e.currentTarget, make);
        return;
      }
      if (e.key.toLowerCase() === "c") return;
    }
    onWake?.();
  };

  const area = (
    <LinkedTextarea
      autoFocus
      areaRef={ref}
      className="ib-row-input"
      rows={1}
      value={value}
      marks={rich}
      placeholder={placeholder}
      spellCheck={false}
      tabIndex={ghost ? -1 : undefined}
      onChange={(e) => {
        setValue(e.target.value);
        if (ghost) onWake?.();
      }}
      onCompositionStart={() => {
        if (ghost) onWake?.();
      }}
      onBlur={() => {
        // メニューに focus が移っただけ。閉じたら戻ってくる
        if (menu.open.current) return;
        if (ghost) onDisarm?.(false);
        else finish(commitOnBlur);
      }}
      onMenu={(e, link) => {
        const ta = e.currentTarget;
        menu.show(
          e.clientX,
          e.clientY,
          [
            ...(link ? linkItems(link, (l) => void openLink(l).then((r) => setFailed(r && `開けませんでした — ${r}`)), setFailed) : []),
            ...editItems(ta, (ed) => applyEdit(ta, ed, setValue), setFailed),
          ],
          () => ta.focus(),
        );
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) {
          if (ghost) onWake?.();
          return;
        }
        if (ghost) {
          ghostKey(e);
          return;
        }
        const ta = e.currentTarget;
        const make = rich ? formatKey(e) : null;
        if (make) {
          e.preventDefault();
          run(ta, make);
          return;
        }
        if (e.key === "Enter" && e.shiftKey && rich && ta.selectionStart === ta.selectionEnd) {
          const next = continueListEdit(ta.value, ta.selectionStart);
          if (next) {
            e.preventDefault();
            applyEdit(ta, next, setValue);
          }
          return;
        }
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(false);
        }
      }}
    />
  );
  const extras = (
    <>
      {failed && <div className="note-link-error">{failed}</div>}
      {menu.node}
    </>
  );
  if (!rich) {
    return (
      <>
        {area}
        {extras}
      </>
    );
  }
  return (
    <div className={`ib-rich${ghost ? " is-ghost" : ""}`}>
      {area}
      <FormatBar onRun={(make) => ref.current && run(ref.current, make)} />
      {extras}
    </div>
  );
}

/** 手掛かり同士の間隔。CSS の gap と合わせる */
const SIDE_GAP = 8;
/** ボタンの右端の寄せ。CSS の right と合わせる */
const BUTTONS_RIGHT = 8;
/** 期限の「 まで」の幅。2 文字固定なので測らない */
const MADE_WIDTH = 22;
/** メモのアイコンと、その後ろの間隔 */
const NOTE_ICON_WIDTH = 17 + 4;

function TaskRow({
  task,
  isSub,
  isCurrent,
  isKin,
  checkSelects,
  onToggleDone,
  onSelect,
  onRename,
  titleEditing,
  onTitleEditingChange,
  onSetDue,
  dueEditing,
  onDueEditingChange,
  noteOpen,
  onNoteOpenChange,
  buttons,
  available,
  keys,
  onAction,
  staleDays,
  project,
  onDemote,
  onMenu,
  waitingEditing,
  onWaitingEditingChange,
  dragging,
  dropZone,
  onDragStart,
  onDragEnd,
  onDragOverZone,
  onDropHere,
}: {
  task: Task;
  isSub?: boolean;
  isCurrent: boolean;
  /** 選択中のタスクの親か子。伏せるときも一緒に残す */
  isKin?: boolean;
  /** チェックボックスが「選ぶ」の意味のとき true。完了は行のボタンで行う */
  checkSelects: boolean;
  onToggleDone: () => void;
  onSelect: () => void;
  onRename: (title: string) => void;
  titleEditing: boolean;
  onTitleEditingChange: (open: boolean) => void;
  onSetDue: (due: string) => void;
  dueEditing: boolean;
  onDueEditingChange: (open: boolean) => void;
  noteOpen: boolean;
  onNoteOpenChange: (open: boolean) => void;
  /** 行に出すボタンと並び (設定) */
  buttons: string[];
  /** このタスクで今できる操作 (メニューに出るもの) */
  available: string[];
  /** ショートカットキー (説明に添える) */
  keys: Record<string, string>;
  /** メニューの項目と同じ処理を呼ぶ */
  onAction: (id: string) => void;
  /** 動いていない日数 (見直したほうがよいときだけ) */
  staleDays?: number;
  /** 属するプロジェクト。行の左端に色の印を出す */
  project?: Project;
  onDemote: () => void;
  /** 右クリック (やアプリケーションキー) で、この行のメニューを開く */
  onMenu: (x: number, y: number) => void;
  waitingEditing: boolean;
  onWaitingEditingChange: (open: boolean) => void;
  dragging: boolean;
  dropZone: DropZone | null;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOverZone: (zone: DropZone) => void;
  onDropHere: () => void;
}) {
  const done = task.status === "done";
  const rowRef = useRef<HTMLDivElement>(null);
  /** 名前のクリックを編集に変えるまでの待ち。ダブルクリックが来たら取り消す */
  const editTimer = useRef<number | null>(null);

  const lineRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const dueRef = useRef<HTMLElement>(null);
  const tomatoRef = useRef<HTMLSpanElement>(null);
  const starRef = useRef<HTMLSpanElement>(null);
  const noteTextRef = useRef<HTMLSpanElement>(null);
  const hasDue = Boolean(task.due);
  const hasTomato = !isSub && task.actualPomodoros > 0;
  /** 重要の印。表で付け外しする。一覧では 🍅 の左に小さく出すだけ */
  const hasStar = task.importance === 1;
  const hasNote = Boolean(task.note) && !noteOpen;
  // 編集中も手掛かりは出したまま。消すと名前の欄が広がって折り返しが
  // 変わり、行の高さが動く
  const hasSide = hasDue || hasTomato || hasNote || hasStar;

  /**
   * 行の中の寸法を実測して、名前の幅の上限と、手掛かりの段数を決める。
   *
   * 定数で見積もると必ずどこかに余りが出る (ボタンは 190px なのに 196px
   * 空ける、など)。ここは「ぴったり」が要求なので、ボタン・日付・🍅・
   * メモの実際の幅を測る。
   *
   * - titleMax: 名前に使わせる幅の上限。ボタンを出しても、手掛かりの
   *   最小の形 (日付、または 🍅 とメモのアイコン) が残るところまで。
   *   日付は「まで」込み。落とせば 22px 稼げるが、落としても余る行と
   *   落とさないと入らない行の境目が見た目で分からず、かえって不揃いに
   *   見える。
   * - avail: 名前の右に、ボタンを出しても残る幅。1 段か 2 段かはこれで
   *   決める。ボタンの幅を最初から引いてあるので、ホバーの前後で判断が
   *   変わらない — 変わると行の高さが跳ねる。
   */
  const [titleMax, setTitleMax] = useState<number | undefined>(undefined);
  const [avail, setAvail] = useState(Number.POSITIVE_INFINITY);
  const [noteNatural, setNoteNatural] = useState(0);
  const [dueFull, setDueFull] = useState(0);
  const [tomatoW, setTomatoW] = useState(0);
  /** ボタンの実際の幅。ホバー時に手掛かりを縮める量として CSS に渡す */
  const [buttonsWidth, setButtonsWidth] = useState(196);

  useLayoutEffect(() => {
    const line = lineRef.current;
    const title = titleRef.current;
    const actions = actionsRef.current;
    if (!line || !title || !actions) return;

    const measure = () => {
      const lineW = line.clientWidth;
      const buttonsW = actions.offsetWidth + BUTTONS_RIGHT;
      const dueDateW = dueRef.current?.offsetWidth ?? 0;
      const tomato = tomatoRef.current?.offsetWidth ?? 0;
      const star = starRef.current?.offsetWidth ?? 0;
      const noteW = noteTextRef.current
        ? noteTextRef.current.scrollWidth + NOTE_ICON_WIDTH
        : 0;

      // 手掛かりの最小の形。2 段のどちらか広い方
      const sideMin = Math.max(
        hasDue ? dueDateW + MADE_WIDTH : 0,
        (hasStar ? star + SIDE_GAP : 0) +
          (hasTomato ? tomato : 0) +
          (hasTomato && hasNote ? SIDE_GAP : 0) +
          (hasNote ? 17 : 0),
      );
      const reserve = buttonsW + SIDE_GAP + (hasSide ? sideMin + SIDE_GAP : 0);
      setTitleMax(Math.max(80, lineW - reserve));
      setButtonsWidth(buttonsW);

      const titleW = title.getBoundingClientRect().width;
      setAvail(lineW - titleW - SIDE_GAP - buttonsW);
      setDueFull(hasDue ? dueDateW + MADE_WIDTH : 0);
      setTomatoW(tomato + (hasStar ? star + SIDE_GAP : 0));
      setNoteNatural(noteW);
    };

    measure();
    // 名前の上限を当てると名前の箱が変わるので、名前も見張って測り直す
    const observer = new ResizeObserver(measure);
    observer.observe(line);
    observer.observe(title);
    return () => observer.disconnect();
  }, [
    task.title,
    task.note,
    task.due,
    task.actualPomodoros,
    titleEditing,
    hasSide,
    hasDue,
    hasTomato,
    hasNote,
    hasStar,
  ]);

  // 1 段に収めるのに要る幅。無いものは数えない。メモはアイコンだけ数える —
  // ボタンを出している間はアイコンに縮んでよく、文字は入るなら出す程度
  const oneLineNeed =
    dueFull +
    (hasTomato || hasStar ? tomatoW : 0) +
    (hasNote ? Math.min(noteNatural, 17) : 0) +
    SIDE_GAP * Math.max(0, [hasDue, hasTomato || hasStar, hasNote].filter(Boolean).length - 1);
  const oneLine = avail >= oneLineNeed;
  const cls = [
    "tk-row",
    isSub ? "is-sub" : "",
    isCurrent ? "is-current" : "",
    isKin ? "is-kin" : "",
    done ? "is-done" : "",
    checkSelects ? "check-selects" : "",
    // カレンダーだけが宙に浮いて見えないよう、どの行のものかを行側でも示す
    dueEditing ? "is-picking" : "",
    task.status === "waiting" ? "is-waiting" : "",
    task.status === "someday" ? "is-someday" : "",
    staleDays !== undefined ? "is-stale" : "",
    dragging ? "is-dragging" : "",
    dropZone ? `drop-${dropZone}` : "",
    titleEditing ? "is-editing" : "",
    project ? "has-project" : "",
  ]
    .filter(Boolean)
    .join(" ");

  /** 縦位置から当たり所を決める。上下の端は挿入、中央は入れ子 */
  const zoneAt = (e: React.DragEvent<HTMLDivElement>): DropZone => {
    const box = e.currentTarget.getBoundingClientRect();
    const ratio = (e.clientY - box.top) / box.height;
    if (ratio < 0.3) return "before";
    if (ratio > 0.7) return "after";
    return "into";
  };

  return (
    <>
    {/* 行のどこをダブルクリックしても「次にやる」に指定できる。
        名前の上だけは編集を優先させるので、そちらで伝播を止めている。 */}
    <div
      className={cls}
      ref={rowRef}
      // キーボードで行に止まれるように。矢印キーの動きは一覧側で受ける
      tabIndex={0}
      data-task-id={task.id}
      style={
        {
          "--buttons": `${buttonsWidth}px`,
          ...(project ? { "--pj": projectColor(project) } : {}),
        } as React.CSSProperties
      }
      onDoubleClick={() => {
        // 名前の上でダブルクリックすると、ブラウザが単語を選択した状態で
        // 届く。選択のつもりで押した人に青い反転を残さない
        window.getSelection()?.removeAllRanges();
        onSelect();
      }}
      onContextMenu={(e) => {
        // 入力欄の中は、ブラウザのメニュー (コピー / 貼り付け) に任せる
        if (isTextField(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        rowRef.current?.focus();
        const [x, y] = menuPoint(e, rowRef.current);
        onMenu(x, y);
      }}
      onDragOver={(e) => {
        // preventDefault を呼ばないと、この要素は落とせない場所のままになる
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        onDragOverZone(zoneAt(e));
      }}
      onDrop={(e) => {
        e.preventDefault();
        onDropHere();
      }}
    >
      {/* 動いていないタスクの印。行の左端の小さな点だけにして、並びや
          名前の幅は変えない。載せると日数が出る */}
      {/* プロジェクトの色。行の左端の細い帯にして、名前の幅や並びは変えない */}
      {project && <span className="tk-pj" title={`プロジェクト: ${project.name}`} />}
      {staleDays !== undefined && (
        <span className="tk-stale" title={`${staleDays} 日動きなし — 朝の整理で見直せます`} />
      )}
      {/* 掴む場所は限定する。行ごと掴めるようにすると、名前のクリックや
          文字の選択と取り合いになる */}
      <span
        className="tk-grip"
        title="ドラッグで並べ替え (中央に落とすとサブタスク)"
        draggable
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", task.id);
          if (rowRef.current) e.dataTransfer.setDragImage(rowRef.current, 12, 12);
          onDragStart();
        }}
        onDragEnd={onDragEnd}
      >
        ⠿
      </span>
      {/* 完了と選択は色で分ける。緑がかったこの色が「済み」で、
          橙は「次にやる 1 件」。触ったときに出る色でどちらの操作なのかが
          分かるので、言葉で補う必要がない。
          設定でチェックの意味を「選ぶ」にしていれば、橙で光り、押すと
          次にやる 1 件になる。完了した行だけは、選べないので元のまま */}
      <button
        className="tk-check"
        onClick={checkSelects && !done ? onSelect : onToggleDone}
        title={
          done
            ? "未完了に戻す"
            : checkSelects
              ? isCurrent
                ? "選択を解除"
                : "このタスクを「次にやる 1 件」にする"
              : "完了"
        }
      >
        <svg
          width="11"
          height="11"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="3.4"
        >
          <path d="M4.5 12.5l5 5 10-11" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      <div className="tk-main">
        {/* 名前と手掛かり (期限・🍅・メモ) を 1 行に畳む。別の行に分けると、
            1 件あたり 17px を常に使うことになり、スクロールせずに見渡せる
            件数がそのぶん減る */}
        <div className={`tk-line${hasSide ? " has-side" : ""}`} ref={lineRef}>
          {titleEditing ? (
            <InlineInput
              className="tk-title-input"
              // 表示と同じ測った幅で折り返す。手掛かり (期限・🍅・メモ) の
              // ぶんも引いた幅なので、編集に入っても手掛かりはそのまま残り、
              // 行の高さも変わらない
              style={titleMax !== undefined ? { width: titleMax } : undefined}
              initial={task.title}
              placeholder="タスク名を入力して Enter"
              onCommit={(title) => {
                onTitleEditingChange(false);
                onRename(title);
              }}
              onCancel={() => onTitleEditingChange(false)}
            />
          ) : (
            <div
              ref={titleRef}
              style={titleMax !== undefined ? { maxWidth: titleMax } : undefined}
              className={`tk-title${task.title ? "" : " is-unnamed"}${task.routineId ? " is-routine" : ""}`}
              title={`${task.routineId ? "定型から追加したタスク / " : ""}クリックで名前を変更 / ダブルクリックで選択`}
              // 名前の上でもダブルクリックで選択できるようにする。行を薄くした
              // ぶん、名前以外の当たりが細くなった。1 回目のクリックで即座に
              // 編集に入ると 2 回目が入力欄に吸われるので、少しだけ待つ。
              onClick={(e) => {
                if (e.detail > 1) return; // ダブルクリックの 2 回目
                if (editTimer.current) window.clearTimeout(editTimer.current);
                editTimer.current = window.setTimeout(() => {
                  editTimer.current = null;
                  onTitleEditingChange(true);
                }, 220);
              }}
              onDoubleClick={() => {
                if (editTimer.current) window.clearTimeout(editTimer.current);
                editTimer.current = null;
                // 伝播させて、行のダブルクリック (= 選択) に乗せる
              }}
            >
              {task.title || "(名前未設定)"}
            </div>
          )}
          {/* 手掛かり (期限・🍅・メモ) はタスク名のすぐ右。名前が短くて幅が
              余っていれば 1 段に並べ、足りなければ期限 / 🍅+メモ の 2 段に
              する。期限は名前から離すと意識に上らないので、右端に寄せない。
              ボタンが出るときはその幅ぶんだけ縮み、縮むのはメモの文字と、
              入らないときだけ期限の「まで」 */}
          {hasSide && (
            <div className={`tk-side ${oneLine ? "is-one" : "is-two"}`}>
              {task.due && (
                <span className={`tk-due is-${dueState(task.due) ?? "later"}`}>
                  <b ref={dueRef}>{formatDue(task.due)}</b> まで
                </span>
              )}
              {(hasTomato || hasNote || hasStar) && (
                <div className="tk-side-rest">
                  {/* 重要の印。表で付けたものを一覧でも思い出せるように、
                      🍅 の左に小さく添える */}
                  {hasStar && (
                    <span className="tk-star" ref={starRef} title="重要">
                      ★
                    </span>
                  )}
                  {hasTomato && (
                    <span className="tk-tomato" ref={tomatoRef}>
                      🍅 {task.actualPomodoros}
                    </span>
                  )}
                  {/* メモは残った幅のぶんだけ出す。入り切らなければ省略記号に
                      なり、最後はアイコンだけが残る */}
                  {hasNote && (
                    <button
                      className="tk-note-peek"
                      title={noteSummary(task.note ?? "", 200)}
                      onClick={() => onNoteOpenChange(true)}
                    >
                      <span className="tk-note-icon">📝</span>
                      <span className="tk-note-text" ref={noteTextRef}>
                        {noteSummary(task.note ?? "", 200)}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
        {task.status === "waiting" && !waitingEditing && (
          <div
            className="tk-waiting"
            title="クリックで待ちの内容を変更"
            onClick={() => onWaitingEditingChange(true)}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <span className="tk-waiting-tag">待ち</span>
            {task.waitingFor && <span className="tk-waiting-for">{task.waitingFor}</span>}
            {task.waitingUntil && (
              <span className={`tk-waiting-until is-${dueState(task.waitingUntil) ?? "later"}`}>
                {formatDue(task.waitingUntil)} まで
              </span>
            )}
          </div>
        )}
      </div>

      {/* よく使うものだけを 1 段に並べる: 完了 (またはこれをやる) と、
          期限・メモ・サブタスクの追加 (絵だけ)、それに「⋯」。残り (待ち・
          重要・一時メモへ・削除) は右クリックと同じメニューにまとめてある。
          絵だけにしたのは、「⋯」のぶん列が広がって名前の上限が縮むのを
          避けるため。どの行でも同じ位置に同じボタンが来る */}
      <div className="tk-actions" ref={actionsRef} onDoubleClick={(e) => e.stopPropagation()}>
        <div className="tk-actions-row">
          {/* 設定の並びどおりに出す。そのタスクで今できない操作 (完了した
              タスクの期限、サブタスクのサブタスクなど) は出さない */}
          {buttons.map((id) => {
            const tip = (label: string, keyId = id) => (keys[keyId] ? `${label} (${keys[keyId]})` : label);
            const icon = (on: boolean, label: string, extra = "") => (
              <button
                key={id}
                className={`tk-btn tk-btn-icon${on ? " is-on" : ""}${extra}`}
                onClick={() => onAction(id)}
                title={tip(label)}
                aria-label={label}
              >
                {buttonFace(id, checkSelects)}
              </button>
            );
            switch (id) {
              case "primary":
                if (done) return null;
                // チェックが「選ぶ」のときは、完了をこのボタンが引き受ける
                if (checkSelects) {
                  return (
                    <button
                      key={id}
                      className="tk-btn tk-btn-wide tk-btn-done"
                      onClick={() => onAction("done")}
                      title={tip("完了", "done")}
                    >
                      {buttonFace(id, true)}
                    </button>
                  );
                }
                if (!available.includes("select")) return null;
                return (
                  <button
                    key={id}
                    className={`tk-btn ${isCurrent ? "is-on" : "tk-btn-wide"}`}
                    onClick={() => onAction("select")}
                    title="このタスクを「次にやる 1 件」にする (Enter)"
                  >
                    {isCurrent ? "選択中" : "これをやる"}
                  </button>
                );
              case "due":
                if (!available.includes("due")) return null;
                return dueEditing ? (
                  <DueInput
                    key={id}
                    initial={task.due ?? ""}
                    onCommit={(due) => {
                      onSetDue(due);
                      onDueEditingChange(false);
                    }}
                    onCancel={() => onDueEditingChange(false)}
                  />
                ) : (
                  icon(Boolean(task.due), "期限を設定")
                );
              case "memo":
                // Focus View と同じ絵。開いているときにもう一度押せば閉じる
                return (
                  <button
                    key={id}
                    className={`tk-btn tk-btn-icon${task.note ? " is-on" : ""}`}
                    onClick={() => (noteOpen ? onNoteOpenChange(false) : onAction("memo"))}
                    title={tip("メモ")}
                    aria-label="メモ"
                  >
                    {buttonFace(id, checkSelects)}
                  </button>
                );
              case "sub":
                // サブタスクの行には出さない (キーとメニューからは同じ階層に足せる)
                return available.includes("sub") && !isSub ? icon(false, "サブタスクを追加") : null;
              case "wait":
                if (!available.includes("wait")) return null;
                return icon(task.status === "waiting", task.status === "waiting" ? "待ちを解除" : "待ちにする");
              case "important":
                if (!available.includes("important")) return null;
                return icon(task.importance === 1, task.importance === 1 ? "重要を解除" : "重要にする");
              case "demote":
                return available.includes("demote") ? icon(false, "一時メモに戻す") : null;
              case "delete":
                return available.includes("delete") ? icon(false, "削除", " tk-btn-danger") : null;
              default:
                return null;
            }
          })}
          {/* 残りの操作 (待ち・重要・一時メモへ・削除など) は、右クリックと
              同じメニューにまとめてある。右クリックを思いつかないときの入口 */}
          <button
            className="tk-btn tk-btn-icon tk-btn-more"
            title="その他の操作 (右クリック / Shift+F10 でも開く)"
            aria-label="その他の操作"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              onMenu(r.left, r.bottom + 2);
            }}
          >
            ⋯
          </button>
        </div>
      </div>
    </div>

    {waitingEditing && (
      <WaitingEditor
        task={task}
        isSub={isSub}
        onClose={() => onWaitingEditingChange(false)}
      />
    )}

    {noteOpen && (
      <NoteEditor
        task={task}
        isSub={isSub}
        onDemote={onDemote}
        onClose={() => onNoteOpenChange(false)}
      />
    )}
    </>
  );
}

/** タスク (親) を一覧のどこに出すか */
type TaskPlace = "open" | "waitingDue" | "waiting" | "someday" | "done";

/**
 * 待ちのうち、催促の日が今日か、もう過ぎたものは引き出しから出して一覧の
 * 上に置く。引き出しに畳んだままだと気づかない
 */
function placeOf(t: Task): TaskPlace {
  if (t.status === "waiting") {
    const d = daysUntil(t.waitingUntil);
    return d !== null && d <= 0 ? "waitingDue" : "waiting";
  }
  if (t.status === "someday" || t.status === "done") return t.status;
  return "open";
}

/**
 * 境目をつかんで動かす。押した所からの移動量 (px) を onMove に渡し続け、
 * 離したら終える。つかんでいる間は文字の選択が起きないようにする
 */
function dragBy(e: React.PointerEvent<HTMLElement>, axis: "x" | "y", onMove: (delta: number) => void) {
  if (e.button !== 0) return;
  e.preventDefault();
  const el = e.currentTarget;
  const from = axis === "x" ? e.clientX : e.clientY;
  el.setPointerCapture(e.pointerId);
  el.classList.add("is-dragging");
  const move = (ev: PointerEvent) => onMove((axis === "x" ? ev.clientX : ev.clientY) - from);
  const up = () => {
    el.classList.remove("is-dragging");
    el.removeEventListener("pointermove", move);
    el.removeEventListener("pointerup", up);
    el.removeEventListener("pointercancel", up);
  };
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
}

/**
 * textarea の高さを中身に合わせる。
 *
 * scrollHeight は枠線を含まない。このアプリは box-sizing: border-box
 * なので、そのまま高さに入れると枠線 (上下 2px) のぶん欄が低くなり、
 * 書き直しに入った瞬間にその件が縮んで、下の件が上にずれる。
 */
function fitHeight(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
}

/**
 * ショートカットキーと行のボタンは、設定で変えられる (src/lib/keys.ts)。
 *
 * どちらもメニューの項目と同じ id で引くので、キーやボタンで起きることは
 * メニューで選んだときと全く同じ。サブタスクには「サブタスクを追加」が
 * 無い、のような出し分けもメニューと揃う。
 */

/** 行のボタンにできる操作。並びは設定で変えられる。label は設定画面と説明に使う */
const BUTTON_ACTIONS: { id: string; label: string }[] = [
  { id: "primary", label: "これをやる / 完了 (チェックボックスと逆のほう)" },
  { id: "due", label: "期限" },
  { id: "memo", label: "メモ" },
  { id: "sub", label: "サブタスクを追加" },
  { id: "wait", label: "待ち" },
  { id: "important", label: "重要" },
  { id: "demote", label: "一時メモに戻す" },
  { id: "delete", label: "削除" },
];

/** キーを変えられるタスクの操作 */
const TASK_KEY_ACTIONS: { id: string; label: string }[] = [
  { id: "done", label: "完了" },
  { id: "wait", label: "待ち" },
  { id: "rename", label: "名前を変更" },
  { id: "due", label: "期限" },
  { id: "memo", label: "メモ" },
  { id: "important", label: "重要" },
  { id: "project", label: "プロジェクト" },
  { id: "sub", label: "サブタスクを追加" },
  { id: "someday", label: "いつかへ移動 / 一覧に戻す" },
  { id: "demote", label: "一時メモに戻す" },
  { id: "delete", label: "削除" },
];

/** キーを変えられる一時メモの操作 */
const MEMO_KEY_ACTIONS: { id: string; label: string }[] = [
  { id: "promote", label: "タスクへ" },
  { id: "promoteSelect", label: "タスクにして、次にやる 1 件にする" },
  // Enter でも書き直せる (変えられない)。こちらはもう 1 つのキー
  { id: "rewrite", label: "編集 (Enter のほかに)" },
  { id: "delete", label: "削除" },
];

/** 行のボタンの絵。設定画面の見本と行とで同じものを使う */
function buttonFace(id: string, checkSelects: boolean): React.ReactNode {
  switch (id) {
    case "primary":
      return checkSelects ? (
        <>
          <CheckIcon size={11} /> 完了
        </>
      ) : (
        "これをやる"
      );
    case "due":
      return <DueIcon size={11} />;
    case "memo":
      return <NoteIcon size={12} />;
    case "sub":
      return <PlusIcon size={10} />;
    case "wait":
      return <WaitIcon size={12} />;
    case "important":
      return <span className="tk-btn-star">★</span>;
    case "demote":
      return <span className="tk-btn-glyph">↩</span>;
    case "delete":
      return <RemoveIcon size={11} />;
    default:
      return null;
  }
}

/**
 * 右クリックで開いた位置。キーボード (アプリケーションキー / Shift+F10)
 * から開いたときは位置が行の外や 0,0 で届くので、行の左下に出す。
 */
function menuPoint(e: React.MouseEvent, el: HTMLElement | null): [number, number] {
  const r = el?.getBoundingClientRect();
  if (!r) return [e.clientX, e.clientY];
  const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  return inside ? [e.clientX, e.clientY] : [r.left + 24, r.bottom - 4];
}
const xy = ([x, y]: [number, number]) => ({ x, y });

/**
 * 期限の入力。開いた瞬間にカレンダーを出す。
 *
 * タスクを追加した直後にここが開くので、期限を入れるためだけに行を探して
 * クリックする手間が要らない。何も選ばずに離れれば期限なしのまま。
 *
 * カレンダーの日を押せばその場で確定する。キーボードでは矢印で日を動かし
 * (← → で 1 日、↑ ↓ で 1 週、PageUp / PageDown で 1 か月)、Enter で確定する。
 * 欄に数字を打って直すこともできる。月送りでは値を変えない
 */
function DueInput({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  onCommit: (due: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLSpanElement>(null);
  /** 選び途中の値。カレンダーには、この日を選んでいる日として出す */
  const [value, setValue] = useState(initial);
  const pending = useRef(initial);
  /** 確定か取り消しを 1 回だけにする。確定で欄が消えるときに blur が続くことがある */
  const done = useRef(false);

  useEffect(() => {
    ref.current?.focus();
  }, []);

  const move = (v: string) => {
    pending.current = v;
    setValue(v);
    if (ref.current && ref.current.value !== v) ref.current.value = v;
  };

  const finish = () => {
    if (done.current) return;
    done.current = true;
    if (pending.current === initial) onCancel();
    else onCommit(pending.current);
  };

  const cancel = () => {
    if (done.current) return;
    done.current = true;
    onCancel();
  };

  return (
    <span className="tk-date-box" ref={boxRef}>
      <input
        ref={ref}
        type="date"
        className="tk-date"
        defaultValue={initial}
        // 手で打ったとき。確定は Enter か欄外で
        onChange={(e) => move(e.target.value)}
        onBlur={finish}
        onKeyDown={(e) => {
          const by: Record<string, () => string> = {
            ArrowLeft: () => addDaysIso(pending.current, -1),
            ArrowRight: () => addDaysIso(pending.current, 1),
            ArrowUp: () => addDaysIso(pending.current, -7),
            ArrowDown: () => addDaysIso(pending.current, 7),
            PageUp: () => addMonths(pending.current, -1),
            PageDown: () => addMonths(pending.current, 1),
          };
          if (by[e.key]) {
            // 欄の中の年・月・日の移動や増減には使わない。行の移動にも渡さない
            e.preventDefault();
            e.stopPropagation();
            move(by[e.key]());
          } else if (e.key === "Escape") {
            e.preventDefault();
            cancel();
          } else if (e.key === "Enter") {
            e.preventDefault();
            finish();
          }
        }}
      />
      {initial && (
        <button
          className="tk-date-clear"
          title="期限を解除"
          // mousedown で処理する。click を待つと先に blur が走って閉じてしまう
          onMouseDown={(e) => {
            e.preventDefault();
            if (done.current) return;
            done.current = true;
            onCommit("");
          }}
        >
          ×
        </button>
      )}
      <Calendar
        value={value}
        anchor={boxRef}
        onChoose={(d) => {
          move(d);
          finish();
        }}
      />
    </span>
  );
}

/**
 * 待ちの設定。
 *
 * 要因といつまで待つかを一緒に取る。要因だけだと後から見て何を催促すれば
 * よいか分からず、日付だけだと誰に言えばよいか分からない。
 */
function WaitingEditor({
  task,
  isSub,
  onClose,
}: {
  task: Task;
  isSub?: boolean;
  onClose: () => void;
}) {
  const [reason, setReason] = useState(task.waitingFor ?? "");
  const [until, setUntil] = useState(task.waitingUntil ?? "");
  const dateRef = useRef<HTMLInputElement>(null);
  const alreadyWaiting = task.status === "waiting";
  const { composing, handlers } = useComposition();

  /** 戻す手順はこの編集で 1 回だけ積む。途中の保存ごとに積むと、Ctrl+Z 1 回で半分しか戻らない */
  const recorded = useRef(false);
  /** 最後に保存した値。やり直しで使う */
  const latest = useRef({ reason: "", until: "" });
  const save = (nextUntil = until) => {
    latest.current = { reason: reason.trim(), until: nextUntil };
    void ipc.setWaiting(task.id, reason.trim(), nextUntil);
    if (recorded.current) return;
    recorded.current = true;
    const was = { status: task.status, waitingFor: task.waitingFor ?? "", waitingUntil: task.waitingUntil ?? "" };
    record(
      alreadyWaiting ? "待ちの変更" : "待ちにする",
      () =>
        was.status === "waiting"
          ? ipc.setWaiting(task.id, was.waitingFor, was.waitingUntil)
          : ipc.clearWaiting(task.id),
      // やり直しは、この編集で最後に保存した値を使う
      () => ipc.setWaiting(task.id, latest.current.reason, latest.current.until),
    );
  };

  // 既に待ちなら、外を押したときも書きかけを残す。
  // まだ待ちでないなら、押し間違いで待ちにしてしまわない。
  const boxRef = useDismissOnOutside(true, () => {
    if (alreadyWaiting) save();
    onClose();
  });

  /**
   * 要因を確定したら、その時点で保存してから日付へ移る。
   *
   * タスク追加と同じ流れ。先に保存しておけば、日付を入れずに離れても
   * 要因が消えない。
   */
  const toDate = () => {
    save();
    // カレンダーは日付欄の onFocus 側で開く
    dateRef.current?.focus();
  };

  return (
    <div className={`tk-waiting-edit${isSub ? " is-sub" : ""}`} ref={boxRef}>
      <input
        autoFocus
        value={reason}
        placeholder="何を待っている? (例: A 社の見積もり回答)"
        onChange={(e) => setReason(e.target.value)}
        {...handlers}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !composing.current) {
            e.preventDefault();
            // 日付が既に入っていれば、要因を直しただけ。カレンダーは開かず確定する
            if (until) {
              save();
              onClose();
            } else {
              toDate();
            }
          }
          if (e.key === "Escape") onClose();
        }}
      />
      <label>
        <span>いつまで</span>
        <input
          ref={dateRef}
          type="date"
          value={until}
          onFocus={(e) => openPicker(e.currentTarget)}
          // カレンダーを矢印で歩くと 1 歩ごとに change が来るので、ここでは
          // 閉じない。保存だけして、Enter か欄外で閉じる
          onChange={(e) => {
            setUntil(e.target.value);
            save(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              save();
              onClose();
            }
            if (e.key === "Escape") onClose();
          }}
        />
      </label>
      <button
        className="tk-btn is-on"
        onClick={() => {
          save();
          onClose();
        }}
      >
        {alreadyWaiting ? "保存" : "待ちにする"}
      </button>
    </div>
  );
}

/**
 * タスクのメモ。依頼のメール文や参照 URL を貼り付けておく場所。
 *
 * URL は編集中でも押せるよう、本文とは別に一覧で出す。webview 内で
 * 遷移させると困るので、開くのは既定のブラウザ。
 */
function NoteEditor({
  task,
  isSub,
  onDemote,
  onClose,
}: {
  task: Task;
  isSub?: boolean;
  onDemote: () => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(task.note ?? "");
  const recorded = useRef(false);
  /** 最後に保存した本文。やり直しで使う */
  const latestNote = useRef("");

  const save = (v = value) => {
    if (v === (task.note ?? "")) return;
    latestNote.current = v;
    void ipc.setNote(task.id, v);
    if (recorded.current) return;
    recorded.current = true;
    const was = task.note ?? "";
    record(
      "メモの変更",
      () => ipc.setNote(task.id, was),
      () => ipc.setNote(task.id, latestNote.current),
    );
  };

  // 欄外を押したら、書きかけを保存して閉じる
  const boxRef = useDismissOnOutside(true, () => {
    save();
    onClose();
  });

  return (
    <div className={`tk-note${isSub ? " is-sub" : ""}`} ref={boxRef}>
      {/* 読むときは装飾付き、本文を押すと記号のまま書ける。空なら書く形で開く */}
      <RichNote
        autoFocus
        grow
        startEditing={!task.note}
        className="tk-note-body"
        value={value}
        placeholder="依頼のメール文、参照 URL、調べたこと、細かい作業 (- [ ] でチェック付き)"
        onChange={setValue}
        onCommit={save}
        onEscape={(v) => {
          save(v);
          onClose();
        }}
      />
      <div className="tk-note-foot">
        <span>本文を押して書く / 離れると自動保存 / Esc で閉じる</span>
        {/* 行に並べるほど頻繁には使わない。メモを開いた人はその中身を
            見ているので、畳んで一時メモに戻す判断もここでできる */}
        <div className="tk-note-foot-btns">
          <button
            className="tk-btn"
            onClick={onDemote}
            title="一時メモへ移動。名前とメモ、サブタスクは 1 つの文章にまとめられます"
          >
            一時メモへ
          </button>
          <button
            className="tk-btn"
            onClick={() => {
              save();
              onClose();
            }}
          >
            閉じる
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 「次の予定」の横の「会議 / 休憩」。押すと (右クリックでも) 種類と長さを選ぶ小さな板が上に開く。
 * 会議中・休憩中は終わる時刻を出し、板から延長と終了ができる (右下の小窓と同じ操作)。
 * 右下の小窓を隠したときは、ここから出し直す
 */
function AwayButton() {
  const [info, setInfo] = useState<ipc.AwayInfo | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const load = () => void ipc.awayInfo().then(setInfo);
    load();
    const unlisten = listen(EV.away, load);
    return () => void unlisten.then((f) => f());
  }, []);
  const close = useCallback(() => setOpen(false), []);
  const ref = useDismissOnOutside(open, close);

  return (
    <div className="mg-meet" ref={ref}>
      <button
        className={`mg-meet-btn${info ? ` is-on is-${info.kind}` : ""}`}
        title={info ? `${AWAY_LABEL[info.kind]}中 (延長・終了・小窓の表示)` : "会議中・休憩中にする。その間はタイマーなしの時間を数えません"}
        onClick={() => setOpen((v) => !v)}
        onContextMenu={(e) => {
          e.preventDefault();
          setOpen(true);
        }}
      >
        {info ? `${AWAY_LABEL[info.kind]}中 〜${clockOf(info.until)}` : "会議 / 休憩"}
      </button>
      {open && (
        <div className="mg-meet-pop">
          {info ? (
            <div className="mt-lengths">
              <button type="button" className="mt-len" onClick={() => void ipc.awayExtend(15)}>
                ＋15分
              </button>
              <button
                type="button"
                className="mt-len"
                onClick={() => {
                  void ipc.awayEnd();
                  close();
                }}
              >
                終了
              </button>
              <button
                type="button"
                className="mt-len"
                onClick={() => {
                  void ipc.awayPill(!info.pillShown);
                  close();
                }}
              >
                {info.pillShown ? "小窓を隠す" : "小窓を表示"}
              </button>
            </div>
          ) : (
            <AwayPicker onStarted={close} />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 暗幕の濃さの段。生の % を打たせても加減が分からないので、名前で選ばせる。
 * 値は CSS の opacity にそのまま渡る。
 */
/** 選択中に他の行を残す濃さ。100 は伏せない */
const VEIL_LEVELS = [
  { value: 100, label: "薄くしない" },
  { value: 45, label: "少し薄く" },
  { value: 20, label: "薄く" },
  { value: 10, label: "ほぼ見えなく" },
];

const DIM_LEVELS = [
  { value: 30, label: "薄め" },
  { value: 55, label: "ふつう" },
  { value: 75, label: "濃め" },
  { value: 90, label: "ほぼ真っ暗" },
];

/**
 * 設定の「ボタンとショートカットキー」。普段は畳んでおく。
 *
 * - 行のボタン: 出すものを選び、↑↓ で並びを変える。「⋯」は常に最後。
 * - キー: 欄を押してからキーを押すと登録。× で外す。同じキーが他の操作に
 *   使われていれば知らせて、入れ替えるか選ばせる。
 */
function ButtonsAndKeys({ s, setS }: { s: Settings; setS: (s: Settings) => void }) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{
    scope: "task" | "memo";
    id: string;
    spec: string;
    other: string;
  } | null>(null);

  const buttons = s.rowButtons ?? DEFAULT_ROW_BUTTONS;
  const taskKeys = withDefaults(s.taskKeys, DEFAULT_TASK_KEYS);
  const memoKeys = withDefaults(s.memoKeys, DEFAULT_MEMO_KEYS);

  const setButtons = (next: string[]) => setS({ ...s, rowButtons: next });
  const toggle = (id: string) =>
    setButtons(buttons.includes(id) ? buttons.filter((x) => x !== id) : [...buttons, id]);
  const move = (id: string, delta: number) => {
    const i = buttons.indexOf(id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= buttons.length) return;
    const next = [...buttons];
    [next[i], next[j]] = [next[j], next[i]];
    setButtons(next);
  };

  const keysOf = (scope: "task" | "memo") => (scope === "task" ? taskKeys : memoKeys);
  const saveKeys = (scope: "task" | "memo", next: Record<string, string>) =>
    setS(scope === "task" ? { ...s, taskKeys: next } : { ...s, memoKeys: next });
  const labelOf = (scope: "task" | "memo", id: string) =>
    (scope === "task" ? TASK_KEY_ACTIONS : MEMO_KEY_ACTIONS).find((a) => a.id === id)?.label ?? id;

  const assign = (scope: "task" | "memo", id: string, spec: string) => {
    setMessage(null);
    const keys = keysOf(scope);
    const other = spec ? Object.keys(keys).find((k) => k !== id && keys[k] === spec) : undefined;
    if (other) {
      setConflict({ scope, id, spec, other });
      return;
    }
    setConflict(null);
    saveKeys(scope, { ...keys, [id]: spec });
  };
  const swap = () => {
    if (!conflict) return;
    const keys = keysOf(conflict.scope);
    saveKeys(conflict.scope, { ...keys, [conflict.id]: conflict.spec, [conflict.other]: keys[conflict.id] ?? "" });
    setConflict(null);
  };

  const keyTable = (scope: "task" | "memo") => {
    const keys = keysOf(scope);
    const actions = scope === "task" ? TASK_KEY_ACTIONS : MEMO_KEY_ACTIONS;
    return (
      <table className="bk-keys">
        <tbody>
          {scope === "task" ? (
            <tr>
              <th>次にやる 1 件にする</th>
              <td className="bk-fixed">Enter / Space</td>
            </tr>
          ) : (
            <tr>
              <th>編集</th>
              <td className="bk-fixed">Enter</td>
            </tr>
          )}
          {actions.map((a) => (
            <tr key={a.id}>
              <th>{a.label}</th>
              <td>
                <KeyField
                  value={keys[a.id] ?? ""}
                  onChange={(spec) => assign(scope, a.id, spec)}
                  onMessage={setMessage}
                />
              </td>
            </tr>
          ))}
          {scope === "memo" && (
            <tr>
              <th>本文をコピー</th>
              <td className="bk-fixed">Ctrl+C</td>
            </tr>
          )}
          <tr>
            <th>メニュー</th>
            <td className="bk-fixed">Shift+F10</td>
          </tr>
        </tbody>
      </table>
    );
  };

  // 並べ替えの一覧: 出すものを並び順に、その下に出さないもの
  const order = [...buttons, ...BUTTON_ACTIONS.map((a) => a.id).filter((id) => !buttons.includes(id))];

  return (
    <div className="bk">
      <button className="bk-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        ボタンとショートカットキー {open ? "▾" : "▸"}
      </button>
      {open && (
        <div className="bk-body">
          <h3>タスクの行に出すボタン</h3>
          <p className="bk-note">
            ↑↓ で左右の並びを変えられます。「⋯」は常に最後に出るので、外したボタンの操作もそこと右クリックから使えます。ボタンを増やすと、長い名前は早めに折り返します。
          </p>
          <div className="bk-preview" aria-label="見本">
            {buttons.map((id) => (
              <span key={id} className={`tk-btn${id === "primary" ? "" : " tk-btn-icon"}`}>
                {buttonFace(id, s.checkSelects)}
              </span>
            ))}
            <span className="tk-btn tk-btn-icon tk-btn-more">⋯</span>
          </div>
          <ul className="bk-buttons">
            {order.map((id) => {
              const on = buttons.includes(id);
              const i = buttons.indexOf(id);
              const label = BUTTON_ACTIONS.find((a) => a.id === id)?.label ?? id;
              return (
                <li key={id} className={on ? "" : "is-off"}>
                  <label>
                    <input type="checkbox" checked={on} onChange={() => toggle(id)} />
                    <span className="bk-face">{buttonFace(id, s.checkSelects)}</span>
                    {label}
                  </label>
                  {on && (
                    <span className="bk-move">
                      <button disabled={i === 0} onClick={() => move(id, -1)} title="左へ" aria-label="左へ">
                        ↑
                      </button>
                      <button
                        disabled={i === buttons.length - 1}
                        onClick={() => move(id, 1)}
                        title="右へ"
                        aria-label="右へ"
                      >
                        ↓
                      </button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>

          <h3>ショートカットキー</h3>
          <p className="bk-note">
            欄を押してから、割り当てたいキーを押します (1 文字か Shift+キー)。Esc でやめる、× で外す。タスクか一時メモに止まっているときに効きます。
          </p>
          {conflict && (
            <div className="bk-msg">
              「{conflict.spec}」は「{labelOf(conflict.scope, conflict.other)}」で使っています。
              <button className="btn" onClick={swap}>
                入れ替える
              </button>
              <button className="btn" onClick={() => setConflict(null)}>
                やめる
              </button>
            </div>
          )}
          {message && <div className="bk-msg is-error">{message}</div>}
          <h4>タスク</h4>
          {keyTable("task")}
          <h4>一時メモ</h4>
          {keyTable("memo")}

          <div className="bk-foot">
            <button
              className="btn"
              onClick={() => {
                setConflict(null);
                setMessage(null);
                setS({ ...s, rowButtons: [...DEFAULT_ROW_BUTTONS], taskKeys: {}, memoKeys: {} });
              }}
            >
              既定に戻す
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** キーの欄。押すと「キーを押す…」になり、次に押したキーを記録する */
function KeyField({
  value,
  onChange,
  onMessage,
}: {
  value: string;
  onChange: (spec: string) => void;
  onMessage: (text: string | null) => void;
}) {
  const [recording, setRecording] = useState(false);
  return (
    <span className="bk-key">
      <button
        className={`bk-key-btn${recording ? " is-rec" : ""}`}
        onClick={() => setRecording(true)}
        onBlur={() => setRecording(false)}
        onKeyDown={(e) => {
          if (!recording) return;
          // 設定の画面や一覧の矢印キーの処理に渡さない
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Escape") {
            setRecording(false);
            return;
          }
          if (e.ctrlKey || e.altKey || e.metaKey) {
            onMessage("Ctrl・Alt との組み合わせは使えません");
            return;
          }
          const spec = specOf(e);
          if (!spec) return; // Shift だけ、などはまだ待つ
          const why = reservedReason(spec);
          if (why) {
            onMessage(why);
            return;
          }
          setRecording(false);
          onChange(spec);
        }}
      >
        {recording ? "キーを押す…" : value || "なし"}
      </button>
      {value && !recording && (
        <button className="bk-key-clear" title="割り当てを解除" aria-label="割り当てを解除" onClick={() => onChange("")}>
          ×
        </button>
      )}
    </span>
  );
}

function SettingsCard({
  closedProjects,
  initial,
  onClose,
  onSaved,
}: {
  /** 終えたプロジェクト。ここから戻せる */
  closedProjects: Project[];
  initial: Settings;
  onClose: () => void;
  onSaved: (s: Settings) => void;
}) {
  const [s, setS] = useState<Settings>(initial);
  const num =
    (
      k:
        | "focusMinutes"
        | "shortFocusMinutes"
        | "shortBreakMinutes"
        | "longBreakMinutes"
        | "longBreakEvery",
    ) =>
    (e: ChangeEvent<HTMLInputElement>) =>
      setS({ ...s, [k]: Math.max(1, Number(e.target.value) || 1) });

  return (
    <div className="mg-modal" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="mg-card">
        <h2>設定</h2>
        {/* 項目は増える一方なので、溢れたぶんは中でスクロールさせる。
            カード全体を伸ばすと、窓が小さいときに保存ボタンが画面の外へ
            出て押せなくなる */}
        <div className="mg-card-body">
        <div className="mg-field">
          <label>集中(分)</label>
          <input
            type="number"
            min={1}
            max={120}
            value={s.focusMinutes}
            onChange={num("focusMinutes")}
          />
        </div>
        <div className="mg-field mg-field-sub">
          <label>
            短い集中(分)
            <small>助走用。ポモドーロとしては計上しません</small>
          </label>
          <input
            type="number"
            min={1}
            max={60}
            value={s.shortFocusMinutes}
            onChange={num("shortFocusMinutes")}
          />
        </div>
        <div className="mg-field">
          <label>小休止(分)</label>
          <input
            type="number"
            min={1}
            max={60}
            value={s.shortBreakMinutes}
            onChange={num("shortBreakMinutes")}
          />
        </div>
        <div className="mg-field">
          <label>長めの小休止(分)</label>
          <input
            type="number"
            min={1}
            max={90}
            value={s.longBreakMinutes}
            onChange={num("longBreakMinutes")}
          />
        </div>
        <div className="mg-field">
          <label>長めの小休止の間隔(ポモドーロ数)</label>
          <input
            type="number"
            min={1}
            max={12}
            value={s.longBreakEvery}
            onChange={num("longBreakEvery")}
          />
        </div>
        <div className="mg-field">
          <label>
            次の予定の前に空ける時間(分)
            <small>席を立つ時間と頭の切り替えの分</small>
          </label>
          <input
            type="number"
            min={0}
            max={30}
            value={s.appointmentBufferMinutes}
            onChange={(e) =>
              setS({ ...s, appointmentBufferMinutes: Math.max(0, Number(e.target.value) || 0) })
            }
          />
        </div>
        <div className="mg-field">
          <label>Quick Capture のホットキー</label>
          <input
            type="text"
            value={s.hotkey}
            spellCheck={false}
            onChange={(e) => setS({ ...s, hotkey: e.target.value })}
          />
        </div>
        <div className="mg-field">
          <label>
            集中を始めるホットキー
            <small>どこからでも、選んでいるタスクで集中を開始。空欄で使わない</small>
          </label>
          <input
            type="text"
            value={s.startHotkey}
            spellCheck={false}
            placeholder="使わない"
            onChange={(e) => setS({ ...s, startHotkey: e.target.value })}
          />
        </div>

        <hr className="mg-sep" />

        <div className="mg-field">
          <label>集中している間はタイマーを常に最前面に表示</label>
          <input
            type="checkbox"
            checked={s.alwaysOnTop}
            onChange={(e) => setS({ ...s, alwaysOnTop: e.target.checked })}
          />
        </div>
        <div className="mg-field">
          <label>
            Focus View を半透明にする
            <small>次回起動時に反映</small>
          </label>
          <input
            type="checkbox"
            checked={s.focusTransparent}
            onChange={(e) => setS({ ...s, focusTransparent: e.target.checked })}
          />
        </div>
        <div className="mg-field">
          <label>
            タスクのチェックボックスの意味
            <small>「次にやる 1 件にする」にすると、完了は行の「✓ 完了」ボタンで実行</small>
          </label>
          <select
            value={s.checkSelects ? "select" : "done"}
            onChange={(e) => setS({ ...s, checkSelects: e.target.value === "select" })}
          >
            <option value="done">完了</option>
            <option value="select">次にやる 1 件にする</option>
          </select>
        </div>
        <div className="mg-field">
          <label>
            タスクを選択している間、他のタスクを薄くする
            <small>選択しただけで開始しないとき用。マウスを載せた行だけは読める</small>
          </label>
          <select
            value={s.veilOpacity}
            onChange={(e) => setS({ ...s, veilOpacity: Number(e.target.value) })}
          >
            {VEIL_LEVELS.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
        </div>
        <div className="mg-field">
          <label>
            Focus View をモニタ 1 枚の全画面にする
            <small>広げる先は Focus View が今あるモニタ。補助モニタの視界を覆う用</small>
          </label>
          <input
            type="checkbox"
            checked={s.focusFullscreen}
            onChange={(e) => setS({ ...s, focusFullscreen: e.target.checked })}
          />
        </div>
        <div className="mg-field">
          <label>
            小休止中は画面全体を暗くする
            <small>クリックは素通しするので、続けようと思えば続けられる</small>
          </label>
          <input
            type="checkbox"
            checked={s.breakDim}
            onChange={(e) => setS({ ...s, breakDim: e.target.checked })}
          />
        </div>
        {s.breakDim && (
          <div className="mg-field mg-field-sub">
            <label>暗さ</label>
            <select
              value={s.breakDimStrength}
              onChange={(e) => setS({ ...s, breakDimStrength: Number(e.target.value) })}
            >
              {DIM_LEVELS.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="mg-field">
          <label>Focus View に一時メモの件数を表示</label>
          <input
            type="checkbox"
            checked={s.showInboxCount}
            onChange={(e) => setS({ ...s, showInboxCount: e.target.checked })}
          />
        </div>
        <div className="mg-field">
          <label>フェーズ終了時に通知</label>
          <input
            type="checkbox"
            checked={s.soundEnabled}
            onChange={(e) => setS({ ...s, soundEnabled: e.target.checked })}
          />
        </div>
          <p className="mg-card-note">
            件数は既定で表示しません。残りが見えること自体が気を散らすためです。
          </p>
        <div className="mg-field">
          <label>
            日次の振り返りを知らせる
            <small>平日のみ。管理画面の上部に控えめに表示し、画面は切り替えません</small>
          </label>
          <span className="mg-field-row">
            <input
              type="time"
              value={s.reviewDayTime}
              onChange={(e) => setS({ ...s, reviewDayTime: e.target.value || "17:30" })}
            />
            <input
              type="checkbox"
              checked={s.reviewDayNotify}
              onChange={(e) => setS({ ...s, reviewDayNotify: e.target.checked })}
            />
          </span>
        </div>
        <div className="mg-field">
          <label>週次の振り返りを通知</label>
          <span className="mg-field-row">
            <select
              value={s.reviewWeekDay}
              onChange={(e) => setS({ ...s, reviewWeekDay: Number(e.target.value) })}
            >
              {["日", "月", "火", "水", "木", "金", "土"].map((w, i) => (
                <option key={i} value={i}>
                  {w}曜
                </option>
              ))}
            </select>
            <input
              type="time"
              value={s.reviewWeekTime}
              onChange={(e) => setS({ ...s, reviewWeekTime: e.target.value || "16:30" })}
            />
            <input
              type="checkbox"
              checked={s.reviewWeekNotify}
              onChange={(e) => setS({ ...s, reviewWeekNotify: e.target.checked })}
            />
          </span>
        </div>
        <div className="mg-field">
          <label>
            朝の整理を出す
            <small>その日最初に管理画面を開いたとき。動いていないタスクを見直し、今日の 3 件を選ぶ</small>
          </label>
          <input
            type="checkbox"
            checked={s.morningTidy}
            onChange={(e) => setS({ ...s, morningTidy: e.target.checked })}
          />
        </div>
        <div className="mg-field">
          <label>
            タイマーなしの作業を知らせる
            <small>タイマーを動かさずに PC をこの分数使い続けたら、画面の右下に通知する</small>
          </label>
          <span className="mg-field-row">
            <input
              type="number"
              min={5}
              max={120}
              value={s.untimedNudgeMinutes}
              onChange={(e) =>
                setS({ ...s, untimedNudgeMinutes: Math.max(5, Math.min(120, Number(e.target.value) || 15)) })
              }
              style={{ width: "4.5em" }}
            />
            <span className="mg-field-unit">分</span>
            <input
              type="checkbox"
              checked={s.untimedNudge}
              onChange={(e) => setS({ ...s, untimedNudge: e.target.checked })}
            />
          </span>
        </div>
        <div className="mg-field mg-field-sub">
          <label>
            知らせる時間帯
            <small>平日のこの間だけ。家で PC を使うときは通知しない</small>
          </label>
          <span className="mg-field-row">
            <input
              type="time"
              value={s.workStart}
              disabled={!s.untimedNudge}
              onChange={(e) => setS({ ...s, workStart: e.target.value || "09:00" })}
            />
            <span className="mg-field-unit">〜</span>
            <input
              type="time"
              value={s.workEnd}
              disabled={!s.untimedNudge}
              onChange={(e) => setS({ ...s, workEnd: e.target.value || "18:00" })}
            />
          </span>
        </div>
          <ButtonsAndKeys s={s} setS={setS} />
          <ClosedProjects projects={closedProjects} />
        </div>

        <div className="mg-card-foot">
          <button className="btn" onClick={onClose}>
            キャンセル
          </button>
          <button className="btn btn-primary" onClick={() => void ipc.saveSettings(s).then(onSaved)}>
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 終えたプロジェクト。戻すと、選ぶ一覧と絞り込みにまた出る。
 * 設定の保存とは関係なく、押したときに戻す
 */
function ClosedProjects({ projects }: { projects: Project[] }) {
  const [open, setOpen] = useState(false);
  if (projects.length === 0) return null;
  return (
    <div className="bk">
      <button className="bk-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        終了したプロジェクト {projects.length} 件 {open ? "▾" : "▸"}
      </button>
      {open && (
        <ul className="pj-closed">
          {projects.map((p) => (
            <li key={p.id}>
              <ProjectDot project={p} />
              <span className="pj-closed-name">{p.name}</span>
              <small>{p.closedAt ? `${new Date(p.closedAt).toLocaleDateString()} に終了` : ""}</small>
              <button
                className="btn"
                onClick={() =>
                  void ipc
                    .setProjectClosed(p.id, false)
                    .then(() =>
                      record(
                        "プロジェクトを再開",
                        () => ipc.setProjectClosed(p.id, true),
                        () => ipc.setProjectClosed(p.id, false),
                      ),
                    )
                }
              >
                再開
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
