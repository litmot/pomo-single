/** Rust 側 (serde rename_all = "camelCase") と 1:1 対応する型定義 */

export type TaskStatus =
  | "inbox"
  | "todo"
  | "doing"
  /** 相手の動きを待っている。閉じられないが、自分では進められない */
  | "waiting"
  /** すぐはやらないが捨てたくない。ふだんの一覧から外し、週の振り返りで見直す */
  | "someday"
  | "done"
  | "archived"
  | "trashed";

export interface Task {
  id: string;
  title: string;
  note: string | null;
  status: TaskStatus;
  parentId: string | null;
  sortOrder: number;
  /** Phase 3 のマトリックス用。0 = 低, 1 = 高。未分類は null */
  urgency: number | null;
  importance: number | null;
  estimatePomodoros: number | null;
  actualPomodoros: number;
  due: string | null;
  /** 待ちの相手・要因 */
  waitingFor: string | null;
  /** いつまで待つか。過ぎたら催促する目安 */
  waitingUntil: string | null;
  createdAt: string;
  completedAt: string | null;
  /** ゴミ箱に入れる前の状態。一時メモだったのかタスクだったのかを見分ける */
  prevStatus: TaskStatus | null;
  /** 定型から追加したタスクなら、その定型の id */
  routineId: string | null;
  /** 完了したサブタスクを隠すか (親タスクごと) */
  hideDoneSubs: boolean;
  /** 朝の整理などで「残す」「今日やる」と決めた日時。動いていない日数をここから数え直す */
  touchedAt: string | null;
  /** 最後に集中で手を付けた日時 (一覧を取るときだけ付く) */
  lastWorkedAt: string | null;
  /** 属するプロジェクト。サブタスクは親と同じものを持つ */
  projectId: string | null;
}

/**
 * プロジェクト。タスクに付ける名札で、タスクとは別に持つ。タスクが完了
 * しても消えず、プロジェクトを終えるときに閉じる。閉じても振り返りでは
 * 名前と色が残る
 */
export interface Project {
  id: string;
  name: string;
  /** 色の名前。実際の色は PROJECT_COLORS で引く */
  color: string;
  note: string | null;
  sortOrder: number;
  /** 終えた日時。終えたものは選ぶ一覧と絞り込みに出さない */
  closedAt: string | null;
  createdAt: string;
}

/** プロジェクトの色。暗い地の上で見分けられ、タイマーの橙・緑とぶつからない明るさ */
export const PROJECT_COLORS: Record<string, string> = {
  blue: "#6c9fe6",
  green: "#86c06c",
  orange: "#e8875a",
  purple: "#a98ce6",
  teal: "#4fbcc8",
  red: "#e46a74",
  yellow: "#d9c45c",
  pink: "#e283bd",
};

export const projectColor = (p: Pick<Project, "color"> | null | undefined) =>
  (p && PROJECT_COLORS[p.color]) ?? "#8a8f98";

export type RoutinePeriod = "none" | "daily" | "weekly" | "monthly";

/** 定型タスク。名前とメモの型。周期が付いていればその日に自動で起きる */
export interface Routine {
  id: string;
  title: string;
  note: string | null;
  period: RoutinePeriod;
  /** weekly: 曜日 (0=日 … 6=土) を "1,3,5" のように。monthly: 日 "25" */
  periodDays: string;
  sortOrder: number;
  /** 最後に自動で起こした日 (YYYY-MM-DD) */
  lastSpawnedOn: string | null;
  createdAt: string;
}

export interface RoutinePatch {
  title?: string;
  note?: string;
  period?: RoutinePeriod;
  periodDays?: string;
}

export type Phase = "idle" | "focus" | "shortFocus" | "shortBreak" | "longBreak";

export interface TimerSnapshot {
  phase: Phase;
  running: boolean;
  remainingMs: number;
  totalMs: number;
  /** 長めの小休止の判定に使う、完了したフォーカスセッション数 */
  completedFocusCount: number;
  currentTaskId: string | null;
  /** 現在のフォーカスセッション中に「中断」した回数 */
  interruptCount: number;
  /** 残り時間を見直しに充てている */
  reviewing: boolean;
  /** タスクが早く終わり、残り時間の使い道を待っている */
  awaitingChoice: boolean;
  /** 小休止明けで Idle に戻ったとき、その直前に着手していたタスク */
  afterBreakTaskId: string | null;
  /** この小休止では暗幕を自分で外した */
  dimLifted: boolean;
}

export interface Settings {
  focusMinutes: number;
  /** 助走用の短い集中の長さ (分)。ポモドーロの長さとは別 */
  shortFocusMinutes: number;
  shortBreakMinutes: number;
  longBreakMinutes: number;
  longBreakEvery: number;
  /** Focus View に Inbox の件数を出すか。false ならドットのパルスのみ */
  showInboxCount: boolean;
  soundEnabled: boolean;
  hotkey: string;
  /** Focus View を常に最前面に出すか */
  alwaysOnTop: boolean;
  /** Focus View を半透明にするか (OS 側の透過は次回起動で反映) */
  focusTransparent: boolean;
  /** 次の予定の前に空けておく時間 (分) */
  appointmentBufferMinutes: number;
  /** 小休止中、画面全体に暗幕をかけるか */
  breakDim: boolean;
  /** 暗幕の濃さ (%)。0 で透明、100 で真っ暗 */
  breakDimStrength: number;
  /** Focus View をモニタ 1 枚いっぱいに広げるか */
  focusFullscreen: boolean;
  /** 一覧のチェックボックスを「次にやる 1 件に選ぶ」に使うか (既定は完了) */
  checkSelects: boolean;
  /** 選択中、それ以外の行を残す濃さ (%)。100 で伏せない */
  veilOpacity: number;
  /** タスクの行に出すボタンと並び (左から、操作の id)。「⋯」は常に最後 */
  rowButtons: string[];
  /** タスクのショートカットキー (操作の id → キー)。無い id は既定を補う */
  taskKeys: Record<string, string>;
  /** 一時メモのショートカットキー */
  memoKeys: Record<string, string>;
  /** 今日の振り返りを知らせるか (平日だけ。既定はオフ) */
  reviewDayNotify: boolean;
  /** 今日の振り返りを知らせる時刻 "HH:MM" */
  reviewDayTime: string;
  /** 今週の振り返りを知らせるか (既定はオフ) */
  reviewWeekNotify: boolean;
  /** 今週の振り返りを知らせる曜日 (0 = 日曜 … 6 = 土曜) */
  reviewWeekDay: number;
  /** 今週の振り返りを知らせる時刻 "HH:MM" */
  reviewWeekTime: string;
  /** その日最初に管理画面を開いたとき、朝の整理を出すか */
  morningTidy: boolean;
  /** タイマーを動かさずに PC を使い続けていたら知らせるか */
  untimedNudge: boolean;
  /** 何分続いたら知らせるか */
  untimedNudgeMinutes: number;
  /** 知らせる時間帯 (平日のこの間だけ) "HH:MM" */
  workStart: string;
  workEnd: string;
  /** どこからでも、選んでいるタスクで集中を始めるホットキー。空なら使わない */
  startHotkey: string;
}

/** 次の予定までに何本入るかの見立て */
export interface AppointmentPlan {
  /** 予定までの残り (分)。表示用なので緩衝時間は引かない */
  minutesLeft: number;
  /** まるごと入るポモドーロの本数 */
  fits: number;
}

/**
 * 次の予定までに、まるごと入るポモドーロが何本あるかを数える。
 *
 * 最後の 1 本のうしろに小休止は要らないので、n 本に必要なのは
 * `n * 集中 + (n - 1) * 小休止`。緩衝時間は予定の手前から差し引く。
 */
export function planUntil(
  appointmentMs: number,
  nowMs: number,
  settings: Pick<Settings, "focusMinutes" | "shortBreakMinutes" | "appointmentBufferMinutes">,
): AppointmentPlan {
  const minutesLeft = Math.max(0, Math.ceil((appointmentMs - nowMs) / 60_000));
  const usable = appointmentMs - settings.appointmentBufferMinutes * 60_000 - nowMs;
  const focus = settings.focusMinutes * 60_000;
  const brk = settings.shortBreakMinutes * 60_000;
  const fits = usable < focus ? 0 : Math.floor((usable + brk) / (focus + brk));
  return { minutesLeft, fits };
}

/** "HH:MM" を次にその時刻になる瞬間として解釈する */
export function nextOccurrence(time: string, nowMs = Date.now()): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!m) return null;
  const at = new Date(nowMs);
  at.setHours(Number(m[1]), Number(m[2]), 0, 0);
  // 過ぎている時刻を入れたなら翌日のこと
  if (at.getTime() <= nowMs) at.setDate(at.getDate() + 1);
  return at.toISOString();
}

/** ISO 文字列をローカルの "HH:MM" に戻す */
export function toTimeInput(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export interface TodayStats {
  completedFocusSessions: number;
  completedTasks: number;
  focusMinutes: number;
  interruptions: number;
}

export interface InboxAddedEvent {
  taskId: string;
  title: string;
}

/** Rust 側から emit されるイベント名 */
export const EV = {
  tick: "timer://tick",
  phase: "timer://phase",
  inboxAdded: "inbox://added",
  tasksChanged: "tasks://changed",
  settingsChanged: "settings://changed",
  routinesChanged: "routines://changed",
  nudge: "nudge://show",
  away: "away://changed",
} as const;

/**
 * タイマーなしの時間を数えない間の種類。予定に入っている会議と休憩。
 * ポモドーロの合間の「小休止」とは別のもの
 */
export type AwayKind = "meeting" | "rest";

export const AWAY_LABEL: Record<AwayKind, string> = {
  meeting: "会議",
  rest: "休憩",
};

export const PHASE_LABEL: Record<Phase, string> = {
  idle: "待機中",
  focus: "集中",
  // ポモドーロではないことが常に分かるように、別の名前で出す
  shortFocus: "短い集中",
  shortBreak: "小休止",
  longBreak: "長めの小休止",
};

export function isBreak(phase: Phase): boolean {
  return phase === "shortBreak" || phase === "longBreak";
}

/** 期限の切迫度。色分けは「過ぎている / 今日か明日 / それ以外」の 3 段階だけ */
export type DueState = "over" | "soon" | "later";

export function dueState(due: string | null): DueState | null {
  if (!due) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(`${due}T00:00:00`);
  const days = Math.round((target.getTime() - today.getTime()) / 86_400_000);
  if (days < 0) return "over";
  if (days <= 1) return "soon";
  return "later";
}

/**
 * 緊急かどうか。期限が今日から数えて 2 日以内か、過ぎている。
 *
 * 緊急度は別の項目として持たない。持たせると「期限は明日だが緊急ではない」
 * のような食い違いが起き、2 つを突き合わせる手間が毎回かかる。急ぎにしたい
 * なら期限を入れる、という今までの言葉のままにしておく。
 */
export const URGENT_DAYS = 2;

export function isUrgent(due: string | null): boolean {
  return daysUntil(due) !== null && (daysUntil(due) as number) <= URGENT_DAYS;
}

/** 今日から期限までの日数。期限なしは null、過ぎていれば負 */
export function daysUntil(due: string | null): number | null {
  if (!due) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((new Date(`${due}T00:00:00`).getTime() - today.getTime()) / 86_400_000);
}

/** 今日から n 日後の日付 (YYYY-MM-DD)。期限の欄に入れる形 */
export function isoDaysFromToday(n: number): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + n);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

/**
 * 期限の表示。年は今年なら省き、曜日を添える。
 *
 * 曜日が要るのは、締切が平日かどうかで動き方が変わるため。「9/14 まで」
 * だけでは、それが月曜なのか土曜なのか毎回頭の中で数えることになる。
 */
export function formatDue(due: string): string {
  const [y, m, d] = due.split("-");
  const thisYear = String(new Date().getFullYear());
  const date = y === thisYear ? `${Number(m)}/${Number(d)}` : `${y}/${Number(m)}/${Number(d)}`;
  // ローカル時刻として解釈させる。末尾に Z を付けると時差の分だけ曜日がずれる
  const weekday = WEEKDAYS[new Date(`${due}T00:00:00`).getDay()];
  return weekday ? `${date}(${weekday})` : date;
}

export function formatClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
