// Evani.Mail's calendar (the Calendar half of the Mail tab): Outlook's layout and behaviour in Evani's
// own look (theme colours only, no outside code).
//
//   - Left: New event, a mini-month and each account's calendars with tick boxes and colours
//     (add one, subscribe to one by its web address, import or export a .ics file).
//   - Views: Day, 3 days, Work week, Week, Month and Agenda; Today and back / forward.
//   - Drag on empty time to make an event; drag an event to move it, its bottom edge to change its
//     length (an occurrence of a series changes on its own, as in Outlook). Click one for its card.
//   - Several calendars overlaid (the default) or side by side.
// Events live in each account's own store (src/main/calendar.ts); the grid only gets the range it shows.

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { api, errorText } from "../util";
import Dictate from "./Dictate";
import {
  CAL_CATEGORIES,
  CAL_COLORS,
  CAL_VIEWS,
  DAY_MS,
  RESPONSE_WORDS,
  SNOOZE_CHOICES,
  addDays,
  dateKey,
  layoutDay,
  localZone,
  rangeTitle,
  sameDay,
  snapMinutes,
  startOfDay,
  stepAnchor,
  viewRange,
  wallString,
  type CalEventData,
  type CalEventView,
  type CalOccurrence,
  type CalReminder,
  type CalView,
  type CalendarInfo,
} from "../../../shared/calendar";
import CalendarEventEditor, { type EditorOpen } from "./CalendarEventEditor";
import "../calendar.css";

interface Props {
  project: { id: string; name: string };
  visible: boolean;
}

type CalData = {
  accounts: { id: string; address: string; name: string }[];
  calendars: CalendarInfo[];
};

const HOUR_PX = 44;
const VIEW_KEY = "evaniMail:calView";
const SIDE_KEY = "evaniMail:calSideBySide";

export const timeText = (ms: number): string =>
  new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const dayLabel = (ms: number) =>
  new Date(ms).toLocaleDateString([], { weekday: "short" });
const longDay = (ms: number) =>
  new Date(ms).toLocaleDateString([], {
    weekday: "long",
    day: "numeric",
    month: "long",
  });

export function whenText(o: {
  start: number;
  end: number;
  allDay: boolean;
}): string {
  if (o.allDay) {
    const last = addDays(o.end, -1);
    return sameDay(o.start, last)
      ? `${longDay(o.start)}, all day`
      : `${longDay(o.start)} – ${longDay(last)}, all day`;
  }
  return sameDay(o.start, o.end)
    ? `${longDay(o.start)}, ${timeText(o.start)} – ${timeText(o.end)}`
    : `${longDay(o.start)} ${timeText(o.start)} – ${longDay(o.end)} ${timeText(o.end)}`;
}

const categoryColor = (name?: string) =>
  CAL_CATEGORIES.find((c) => c.name === name)?.color;

// ---- The Mail / Calendar switch (the narrow rail on the left of Evani.Mail) ----

export type MailMode = "mail" | "calendar";
export const OPEN_CALENDAR_EVENT = "evani-mail:open-calendar";

export function EvaniMailSwitch({
  project,
  visible,
  children,
}: Props & { children: (mode: MailMode) => ReactNode }) {
  const key = `evaniMail:mode:${project.id}`;
  const [mode, setMode] = useState<MailMode>(() =>
    localStorage.getItem(key) === "calendar" ? "calendar" : "mail",
  );
  const pick = (m: MailMode) => {
    setMode(m);
    localStorage.setItem(key, m);
  };
  useEffect(() => {
    const open = () => pick("calendar");
    window.addEventListener(OPEN_CALENDAR_EVENT, open);
    return () => window.removeEventListener(OPEN_CALENDAR_EVENT, open);
  }, [project.id]);
  useEffect(() => api.onCalOpen(() => pick("calendar")), [project.id]);
  return (
    <div className="evm-shell" data-test="evani-mail" data-mode={mode}>
      <nav className="evm-rail" aria-label="Mail or calendar">
        <button
          className={`evm-rail-btn${mode === "mail" ? " on" : ""}`}
          title="Mail"
          aria-label="Mail"
          aria-pressed={mode === "mail"}
          data-test="evm-mail"
          onClick={() => pick("mail")}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path
              d="M3 6.5A1.5 1.5 0 0 1 4.5 5h15A1.5 1.5 0 0 1 21 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z M4 7l8 6 8-6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <button
          className={`evm-rail-btn${mode === "calendar" ? " on" : ""}`}
          title="Calendar"
          aria-label="Calendar"
          aria-pressed={mode === "calendar"}
          data-test="evm-calendar"
          onClick={() => pick("calendar")}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <rect
              x="3.5"
              y="5"
              width="17"
              height="15"
              rx="2"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
            />
            <path
              d="M3.5 9.5h17M8 3v4M16 3v4"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
            <circle cx="12" cy="14.5" r="1.6" fill="currentColor" />
          </svg>
        </button>
      </nav>
      <div className="evm-body">
        <div className="evm-pane" hidden={mode !== "mail"}>
          {children(mode)}
        </div>
        {mode === "calendar" && (
          <CalendarPanel project={project} visible={visible} />
        )}
      </div>
      <CalendarReminders />
    </div>
  );
}

// ---- Reminders (shown in Evani.Mail; a notification too, from the main process) ----

export function CalendarReminders() {
  const [list, setList] = useState<CalReminder[]>([]);
  const [snooze, setSnooze] = useState(5);
  useEffect(() => {
    void api.calReminders().then(setList, () => undefined);
    return api.onCalReminders(({ reminders }) => setList(reminders));
  }, []);
  if (!list.length) return null;
  const act = (key: string, action: "dismiss" | "snooze") =>
    void api.calReminderAction(key, action, snooze).catch(() => undefined);
  return (
    <div className="cal-reminders" role="alert" data-test="cal-reminders">
      <div className="cal-reminders-head">
        <strong>
          {list.length === 1 ? "Reminder" : `${list.length} reminders`}
        </strong>
        {list.length > 1 && (
          <button
            className="text-button small"
            onClick={() => list.forEach((r) => act(r.key, "dismiss"))}
          >
            Dismiss all
          </button>
        )}
      </div>
      <ul>
        {list.slice(0, 6).map((r) => {
          const mins = Math.round((r.start - Date.now()) / 60_000);
          return (
            <li key={r.key} data-test="cal-reminder">
              <div className="cal-reminder-text">
                <span className="ellipsis" title={r.summary}>
                  {r.summary}
                </span>
                <span className="muted small">
                  {r.allDay
                    ? "Today"
                    : mins > 0
                      ? `In ${mins < 60 ? `${mins} min` : `${Math.round(mins / 60)} h`} · ${timeText(r.start)}`
                      : mins === 0
                        ? "Now"
                        : `Started ${timeText(r.start)}`}
                  {r.location ? ` · ${r.location}` : ""}
                </span>
              </div>
              <div className="cal-reminder-actions">
                <button
                  className="small"
                  onClick={() => act(r.key, "snooze")}
                  data-test="cal-reminder-snooze"
                >
                  Snooze
                </button>
                <button
                  className="small"
                  onClick={() => act(r.key, "dismiss")}
                  data-test="cal-reminder-dismiss"
                >
                  Dismiss
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      <label className="cal-reminders-snooze small">
        Snooze for
        <select
          value={snooze}
          onChange={(e) => setSnooze(Number(e.target.value))}
        >
          {SNOOZE_CHOICES.map((c) => (
            <option key={c.minutes} value={c.minutes}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

// ---- The calendar ----

interface DragState {
  kind: "create" | "move" | "resize" | "move-day";
  occ?: CalOccurrence;
  startCol: number;
  startMin: number;
  col: number;
  min: number;
  moved: boolean;
  x: number;
  y: number;
  grabMin: number; // move: where in the event it was picked up (minutes from its start)
  day?: number; // month / all-day: the day it started on
  dayNow?: number;
}

interface Column {
  day: number;
  cal?: CalendarInfo; // side by side: the calendar this column shows
}

export default function CalendarPanel({ project, visible }: Props) {
  const pid = project.id;
  const [data, setData] = useState<CalData | null>(null);
  const [view, setView] = useState<CalView>(() =>
    CAL_VIEWS.some((v) => v.id === localStorage.getItem(VIEW_KEY))
      ? (localStorage.getItem(VIEW_KEY) as CalView)
      : "week",
  );
  const [anchor, setAnchor] = useState(() => startOfDay(Date.now()));
  const [mini, setMini] = useState(() => startOfDay(Date.now()));
  const [sideBySide, setSideBySide] = useState(
    () => localStorage.getItem(SIDE_KEY) === "1",
  );
  const [occ, setOcc] = useState<CalOccurrence[]>([]);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [editor, setEditor] = useState<EditorOpen | null>(null);
  const [peek, setPeek] = useState<{
    occ: CalOccurrence;
    x: number;
    y: number;
    view?: CalEventView;
  } | null>(null);
  const [askScope, setAskScope] = useState<{
    occ: CalOccurrence;
    action: "open" | "delete";
  } | null>(null);
  const [calMenu, setCalMenu] = useState<{
    key: string;
    x: number;
    y: number;
  } | null>(null);
  const [addCal, setAddCal] = useState<null | {
    tab: "new" | "web";
    accountId: string;
    name: string;
    url: string;
    busy: boolean;
    problem: string;
  }>(null);
  const [rename, setRename] = useState<{ key: string; name: string } | null>(
    null,
  );
  const [sideOpen, setSideOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<CalendarInfo | null>(null);
  const dragEnded = useRef(0); // a drag's pointer-up also clicks: that click is not an open
  const [ghost, setGhost] = useState<DragState | null>(null);
  const drag = useRef<DragState | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  // Month: how many event rows fit in a day's box at its real height (the rest go under "+N more").
  const monthGrid = useRef<HTMLDivElement>(null);
  const [monthFit, setMonthFit] = useState(3);
  useLayoutEffect(() => {
    const el = monthGrid.current;
    if (!el) return;
    const measure = () =>
      setMonthFit(
        Math.max(0, Math.floor((el.clientHeight / 6 - 24 - 18) / 20)),
      );
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [view, !!data]);
  const req = useRef(0);
  const range = useMemo(() => viewRange(view, anchor), [view, anchor]);
  const calByKey = useMemo(
    () => new Map((data?.calendars ?? []).map((c) => [c.key, c])),
    [data],
  );
  const visibleCals = (data?.calendars ?? []).filter((c) => c.visible);
  const writable = (data?.calendars ?? []).filter((c) => !c.readOnly);
  const timeGrid =
    view === "day" || view === "3day" || view === "week" || view === "workweek";
  const split = timeGrid && sideBySide && visibleCals.length > 1;

  const loadCalendars = async () => {
    try {
      setData(await api.calCalendars(pid));
    } catch (e) {
      setError(errorText(e));
      setData({ accounts: [], calendars: [] });
    }
  };
  const loadRange = async () => {
    const n = ++req.current;
    try {
      const list = await api.calRange(pid, range.start, range.end);
      if (n === req.current) setOcc(list);
    } catch (e) {
      if (n === req.current) setError(errorText(e));
    }
  };
  useEffect(() => {
    if (visible) void loadCalendars();
  }, [visible, pid]);
  const visibleSig = visibleCals.map((c) => c.key).join(",");
  useEffect(() => {
    if (visible && data) void loadRange();
  }, [visible, pid, range.start, range.end, visibleSig, !!data]);
  useEffect(
    () =>
      api.onCalChanged(({ projectId }) => {
        if (projectId !== pid) return;
        void loadCalendars();
        void loadRange();
      }),
    [pid, range.start, range.end],
  );
  useEffect(
    () =>
      api.onCalOpen(({ calendarKey, eventId, recurrenceId }) => {
        void api.calEvent(pid, calendarKey, eventId, recurrenceId).then(
          (v) => setEditor({ view: v, scope: recurrenceId ? "one" : "series" }),
          () => undefined,
        );
      }),
    [pid],
  );
  // Day views open at the working day.
  useLayoutEffect(() => {
    if (timeGrid && scroller.current && scroller.current.scrollTop === 0)
      scroller.current.scrollTop = HOUR_PX * 7.5;
  }, [timeGrid, view, !!data, data?.accounts.length]);
  useEffect(() => localStorage.setItem(VIEW_KEY, view), [view]);
  useEffect(
    () => localStorage.setItem(SIDE_KEY, sideBySide ? "1" : "0"),
    [sideBySide],
  );
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(""), 6000);
    return () => clearTimeout(t);
  }, [note]);
  // Esc closes the card, the menu or a drag.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (drag.current) {
        drag.current = null;
        setGhost(null);
      } else if (peek) setPeek(null);
      else if (calMenu) setCalMenu(null);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [peek, calMenu]);

  const colorOf = (o: CalOccurrence) =>
    calByKey.get(o.calendarKey)?.color ?? CAL_COLORS[0];
  const pickView = (v: CalView) => setView(v);
  const go = (dir: 1 | -1) => {
    const a = stepAnchor(view, anchor, dir);
    setAnchor(a);
    setMini(a);
  };
  const today = () => {
    setAnchor(startOfDay(Date.now()));
    setMini(startOfDay(Date.now()));
  };

  // ---- Opening, making and deleting ----

  const defaultCal = () =>
    (
      writable.find((c) => c.isDefault && c.visible) ??
      writable.find((c) => c.visible) ??
      writable[0]
    )?.key;
  const newEvent = (
    start: number,
    end: number,
    allDay = false,
    calendarKey?: string,
  ) => {
    const key = calendarKey ?? defaultCal();
    if (!key)
      return setError(
        "Add an email account first: each account has its own calendar.",
      );
    const data: CalEventData = allDay
      ? {
          summary: "",
          allDay: true,
          start: dateKey(start),
          end: dateKey(Math.max(end, addDays(start, 1))),
          tz: "floating",
          reminder: null,
          showAs: "free",
        }
      : {
          summary: "",
          allDay: false,
          start: wallString(start),
          end: wallString(end),
          tz: localZone(),
          reminder: 15,
          showAs: "busy",
        };
    setPeek(null);
    setEditor({ create: { calendarKey: key, data } });
  };
  const openOcc = async (o: CalOccurrence, scope: "one" | "series") => {
    try {
      const v = await api.calEvent(
        pid,
        o.calendarKey,
        o.eventId,
        scope === "one" ? o.recurrenceId : undefined,
      );
      setPeek(null);
      setEditor({
        view: v,
        scope: o.recurrenceId && scope === "one" ? "one" : "series",
      });
    } catch (e) {
      setError(errorText(e));
    }
  };
  const askOpen = (o: CalOccurrence) =>
    o.repeats && !o.changed
      ? setAskScope({ occ: o, action: "open" })
      : void openOcc(o, o.changed ? "one" : "series");
  const deleteOcc = async (o: CalOccurrence, scope: "one" | "series") => {
    try {
      await api.calDelete(pid, {
        calendarKey: o.calendarKey,
        eventId: o.eventId,
        recurrenceId: o.recurrenceId || undefined,
        scope,
      });
      setPeek(null);
      setNote(
        scope === "one" && o.repeats ? "Deleted this occurrence." : "Deleted.",
      );
      void loadRange();
    } catch (e) {
      setError(errorText(e));
    }
  };
  const askDelete = (o: CalOccurrence) =>
    o.repeats
      ? setAskScope({ occ: o, action: "delete" })
      : void deleteOcc(o, "series");
  const showPeek = async (o: CalOccurrence, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const x = Math.min(
      Math.max(
        8,
        r.right + 8 > window.innerWidth - 320 ? r.left - 316 : r.right + 8,
      ),
      window.innerWidth - 320,
    );
    const y = Math.min(Math.max(8, r.top), window.innerHeight - 300);
    setPeek({ occ: o, x, y });
    try {
      const v = await api.calEvent(
        pid,
        o.calendarKey,
        o.eventId,
        o.recurrenceId || undefined,
      );
      setPeek((p) => (p && p.occ.key === o.key ? { ...p, view: v } : p));
    } catch {
      // the card shows what the grid knows
    }
  };

  // ---- Dragging (create, move, resize) ----

  const columns: Column[] = split
    ? range.days.flatMap((day) => visibleCals.map((cal) => ({ day, cal })))
    : range.days.map((day) => ({ day }));
  const hitCol = (
    x: number,
    y: number,
  ): { col: number; min: number } | null => {
    const el = document
      .elementFromPoint(x, y)
      ?.closest("[data-cal-col]") as HTMLElement | null;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      col: Number(el.dataset.calCol),
      min: Math.min(24 * 60, Math.max(0, ((y - r.top) / HOUR_PX) * 60)),
    };
  };
  const hitDay = (x: number, y: number): number | null => {
    const el = document
      .elementFromPoint(x, y)
      ?.closest("[data-cal-day]") as HTMLElement | null;
    return el ? Number(el.dataset.calDay) : null;
  };
  const finish = async (d: DragState) => {
    try {
      if (d.kind === "create") {
        const day = columns[d.col]?.day ?? columns[d.startCol].day;
        let a = Math.min(d.startMin, d.min);
        let b = Math.max(d.startMin, d.min);
        if (!d.moved) ((a = Math.floor(d.startMin / 30) * 30), (b = a + 30));
        a = snapMinutes(a);
        b = Math.max(a + 15, snapMinutes(b));
        const colCal = split ? columns[d.startCol].cal : undefined;
        newEvent(
          day + a * 60_000,
          day + b * 60_000,
          false,
          colCal && !colCal.readOnly ? colCal.key : undefined,
        );
        return;
      }
      const o = d.occ!;
      if (!d.moved) return;
      let start = o.start;
      let end = o.end;
      if (d.kind === "move-day") {
        const delta = Math.round(((d.dayNow ?? d.day!) - d.day!) / DAY_MS);
        if (!delta) return;
        start = addDays(o.start, delta);
        end = addDays(o.end, delta);
      } else if (d.kind === "move") {
        const day = columns[d.col]?.day ?? startOfDay(o.start);
        start = day + snapMinutes(d.min - d.grabMin) * 60_000;
        end = start + (o.end - o.start);
      } else {
        const day = startOfDay(o.start);
        end = Math.max(
          o.start + 15 * 60_000,
          day + snapMinutes(d.min) * 60_000,
        );
      }
      if (start === o.start && end === o.end) return;
      await api.calMove(pid, {
        calendarKey: o.calendarKey,
        eventId: o.eventId,
        recurrenceId: o.recurrenceId || undefined,
        start,
        end,
        allDay: o.allDay,
      });
      if (o.repeats && !o.changed)
        setNote(
          "Changed this occurrence only. Open the series to change them all.",
        );
      void loadRange();
    } catch (e) {
      setError(errorText(e));
    }
  };
  const startDrag = (
    e: ReactPointerEvent,
    kind: DragState["kind"],
    o?: CalOccurrence,
  ) => {
    if (e.button !== 0) return;
    if (o && o.readOnly) return;
    const hit = kind === "move-day" ? null : hitCol(e.clientX, e.clientY);
    if (kind !== "move-day" && !hit) return;
    e.stopPropagation();
    const day = kind === "move-day" ? hitDay(e.clientX, e.clientY) : null;
    if (kind === "move-day" && day === null) return;
    const grab =
      o && hit
        ? hit.min -
          (o.start -
            Math.max(
              startOfDay(o.start),
              columns[hit.col]?.day ?? startOfDay(o.start),
            )) /
            60_000
        : 0;
    const d: DragState = {
      kind,
      ...(o ? { occ: o } : {}),
      startCol: hit?.col ?? 0,
      startMin: hit?.min ?? 0,
      col: hit?.col ?? 0,
      min: hit?.min ?? 0,
      moved: false,
      x: e.clientX,
      y: e.clientY,
      grabMin: grab,
      ...(day !== null ? { day, dayNow: day } : {}),
    };
    drag.current = d;
    const moveFn = (ev: PointerEvent) => {
      const cur = drag.current;
      if (!cur) return;
      if (
        !cur.moved &&
        Math.abs(ev.clientX - cur.x) + Math.abs(ev.clientY - cur.y) < 5
      )
        return;
      cur.moved = true;
      if (cur.kind === "move-day") {
        const dn = hitDay(ev.clientX, ev.clientY);
        if (dn !== null) cur.dayNow = dn;
      } else {
        const h = hitCol(ev.clientX, ev.clientY);
        if (h) {
          if (cur.kind !== "resize") cur.col = h.col;
          cur.min = h.min;
        }
      }
      setGhost({ ...cur });
    };
    const up = () => {
      window.removeEventListener("pointermove", moveFn);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      const cur = drag.current;
      drag.current = null;
      setGhost(null);
      if (!cur) return;
      if (!cur.moved && cur.occ) return; // a click: handled by onClick
      if (cur.moved) dragEnded.current = Date.now();
      void finish(cur);
    };
    window.addEventListener("pointermove", moveFn);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  // ---- Calendars on the left ----

  const toggle = async (c: CalendarInfo) => {
    setData((d) =>
      d
        ? {
            ...d,
            calendars: d.calendars.map((x) =>
              x.key === c.key ? { ...x, visible: !x.visible } : x,
            ),
          }
        : d,
    );
    try {
      await api.calUpdateCalendar(pid, c.key, { visible: !c.visible });
    } catch (e) {
      setError(errorText(e));
      void loadCalendars();
    }
  };
  const menuCal = calMenu ? calByKey.get(calMenu.key) : undefined;
  const calAction = async (
    what: "import" | "export" | "refresh" | "remove" | "rename",
    c: CalendarInfo,
  ) => {
    setCalMenu(null);
    try {
      if (what === "rename") return setRename({ key: c.key, name: c.name });
      if (what === "import") {
        const r = await api.calImport(pid, c.key);
        if (r)
          setNote(
            `${r.added} added${r.updated ? `, ${r.updated} updated` : ""}${r.skipped ? `, ${r.skipped} skipped` : ""}.${r.problems.length ? ` ${r.problems[0]}` : ""}`,
          );
      } else if (what === "export") {
        const f = await api.calExport(pid, c.key);
        if (f) setNote(`Saved “${c.name}” as a calendar file.`);
      } else if (what === "refresh") {
        const n = await api.calRefresh(pid, c.key);
        setNote(`Brought “${c.name}” up to date (${n} events).`);
      } else if (what === "remove") {
        return setConfirmRemove(c);
      }
      void loadCalendars();
      void loadRange();
    } catch (e) {
      setError(errorText(e));
    }
  };
  const setColor = async (c: CalendarInfo, color: string) => {
    setCalMenu(null);
    try {
      await api.calUpdateCalendar(pid, c.key, { color });
      void loadCalendars();
    } catch (e) {
      setError(errorText(e));
    }
  };
  const submitAdd = async () => {
    if (!addCal) return;
    setAddCal({ ...addCal, busy: true, problem: "" });
    try {
      if (addCal.tab === "new")
        await api.calAddCalendar(pid, addCal.accountId, {
          name: addCal.name || "Calendar",
        });
      else
        await api.calSubscribe(
          pid,
          addCal.accountId,
          addCal.url,
          addCal.name || undefined,
        );
      setAddCal(null);
      void loadCalendars();
      void loadRange();
    } catch (e) {
      setAddCal((a) => (a ? { ...a, busy: false, problem: errorText(e) } : a));
    }
  };

  // ---- Drawing ----

  if (!data)
    return (
      <div className="cal-panel cal-loading muted" data-test="cal-panel">
        Loading the calendar…
      </div>
    );
  if (!data.accounts.length)
    return (
      <div className="cal-panel cal-empty" data-test="cal-panel">
        <div className="cal-empty-card">
          <h2>Calendar</h2>
          <p>
            Each email account has its own calendar. Add an account in Mail to
            start one here.
          </p>
        </div>
      </div>
    );

  const chip = (o: CalOccurrence, compact = false) => {
    const cat = categoryColor(o.category);
    return (
      <div
        key={o.key}
        className={`cal-chip${o.cancelled ? " cancelled" : ""}${o.showAs === "free" ? " free" : ""}${o.showAs === "tentative" || o.myResponse === "tentative" ? " tentative" : ""}${o.readOnly ? " readonly" : ""}`}
        style={{
          ["--cal-color" as string]: colorOf(o),
          ...(cat ? { ["--cal-cat" as string]: cat } : {}),
        }}
        title={`${o.summary}\n${whenText(o)}${o.location ? `\n${o.location}` : ""}`}
        data-test="cal-event"
        data-summary={o.summary}
        onPointerDown={(e) => startDrag(e, "move-day", o)}
        onClick={(e) =>
          Date.now() - dragEnded.current > 400 &&
          void showPeek(o, e.currentTarget)
        }
        onDoubleClick={() => askOpen(o)}
      >
        {!o.allDay && !compact && (
          <span className="cal-chip-time">{timeText(o.start)}</span>
        )}
        <span className="cal-chip-title">
          {o.cancelled ? `Cancelled: ${o.summary}` : o.summary}
        </span>
        {o.repeats && (
          <span className="cal-chip-mark" aria-label="Repeats" title="Repeats">
            ↻
          </span>
        )}
      </div>
    );
  };

  const allDayOf = (day: number, cal?: CalendarInfo) =>
    occ.filter(
      (o) =>
        (o.allDay || o.end - o.start >= DAY_MS) &&
        o.start < addDays(day, 1) &&
        o.end > day &&
        (!cal || o.calendarKey === cal.key),
    );
  const timedOf = (day: number, cal?: CalendarInfo) =>
    occ.filter(
      (o) =>
        !o.allDay &&
        o.end - o.start < DAY_MS &&
        o.start < addDays(day, 1) &&
        o.end > day &&
        (!cal || o.calendarKey === cal.key),
    );
  const now = Date.now();

  const timeGridView = (
    <div
      className="cal-grid"
      data-test="cal-timegrid"
      style={{ ["--cal-cols" as string]: columns.length }}
    >
      <div className="cal-grid-head">
        <div className="cal-gutter" />
        {columns.map((c, i) => (
          <div
            key={i}
            className={`cal-head-cell${sameDay(c.day, now) ? " today" : ""}`}
            title={longDay(c.day)}
          >
            {(!split || c.cal === visibleCals[0]) && (
              <button
                className="cal-head-day"
                onClick={() => (setAnchor(c.day), setView("day"))}
              >
                <span className="cal-head-dow">{dayLabel(c.day)}</span>
                <span className="cal-head-num">
                  {new Date(c.day).getDate()}
                </span>
              </button>
            )}
            {c.cal && (
              <span
                className="cal-head-cal ellipsis"
                style={{ ["--cal-color" as string]: c.cal.color }}
                title={c.cal.name}
              >
                {c.cal.name}
              </span>
            )}
          </div>
        ))}
      </div>
      <div className="cal-allday">
        <div className="cal-gutter muted small">All day</div>
        {columns.map((c, i) => (
          <div
            key={i}
            className="cal-allday-cell"
            data-cal-day={c.day}
            onDoubleClick={(e) =>
              e.target === e.currentTarget &&
              newEvent(c.day, addDays(c.day, 1), true)
            }
          >
            {allDayOf(c.day, c.cal).map((o) => chip(o, true))}
            {ghost?.kind === "move-day" &&
              ghost.dayNow === c.day &&
              ghost.occ && (
                <div className="cal-chip ghost">{ghost.occ.summary}</div>
              )}
          </div>
        ))}
      </div>
      <div className="cal-scroll" ref={scroller}>
        <div className="cal-hours" style={{ height: HOUR_PX * 24 }}>
          <div className="cal-gutter cal-hour-labels">
            {Array.from({ length: 24 }, (_, h) => (
              <div
                key={h}
                className="cal-hour-label muted small"
                style={{ top: h * HOUR_PX }}
              >
                {h === 0
                  ? ""
                  : new Date(2000, 0, 1, h).toLocaleTimeString([], {
                      hour: "numeric",
                    })}
              </div>
            ))}
          </div>
          {columns.map((c, i) => {
            const placed = layoutDay(timedOf(c.day, c.cal), c.day, 22);
            return (
              <div
                key={i}
                className={`cal-col${sameDay(c.day, now) ? " today" : ""}`}
                data-cal-col={i}
                data-test="cal-col"
                onPointerDown={(e) =>
                  e.target === e.currentTarget && startDrag(e, "create")
                }
              >
                {placed.map((p) => {
                  const o = p.item;
                  const cat = categoryColor(o.category);
                  const dragging = ghost?.occ?.key === o.key && ghost.moved;
                  return (
                    <div
                      key={o.key}
                      className={`cal-event${o.cancelled ? " cancelled" : ""}${o.showAs === "free" ? " free" : ""}${o.showAs === "tentative" || o.myResponse === "tentative" ? " tentative" : ""}${o.readOnly ? " readonly" : ""}${dragging ? " dragging" : ""}`}
                      style={{
                        top: (p.top / 60) * HOUR_PX,
                        height: Math.max(18, (p.height / 60) * HOUR_PX - 2),
                        left: `calc(${(p.col / p.cols) * 100}% + 1px)`,
                        width: `calc(${100 / p.cols}% - 3px)`,
                        ["--cal-color" as string]: colorOf(o),
                        ...(cat ? { ["--cal-cat" as string]: cat } : {}),
                      }}
                      title={`${o.summary}\n${whenText(o)}${o.location ? `\n${o.location}` : ""}`}
                      data-test="cal-event"
                      data-summary={o.summary}
                      onPointerDown={(e) => startDrag(e, "move", o)}
                      onClick={(e) =>
                        Date.now() - dragEnded.current > 400 &&
                        void showPeek(o, e.currentTarget)
                      }
                      onDoubleClick={() => askOpen(o)}
                    >
                      <span className="cal-event-title">
                        {o.cancelled ? `Cancelled: ${o.summary}` : o.summary}
                      </span>
                      {p.height >= 40 && (
                        <span className="cal-event-time">
                          {timeText(o.start)} – {timeText(o.end)}
                          {o.location ? ` · ${o.location}` : ""}
                        </span>
                      )}
                      {o.repeats && (
                        <span className="cal-event-mark" aria-label="Repeats">
                          ↻
                        </span>
                      )}
                      {!o.readOnly && (
                        <span
                          className="cal-resize"
                          onPointerDown={(e) => startDrag(e, "resize", o)}
                          aria-hidden="true"
                        />
                      )}
                    </div>
                  );
                })}
                {sameDay(c.day, now) && (
                  <div
                    className="cal-now"
                    style={{ top: ((now - c.day) / 3_600_000) * HOUR_PX }}
                  />
                )}
                {ghost &&
                  ghost.moved &&
                  ghost.kind !== "move-day" &&
                  (() => {
                    if (ghost.kind === "create" && ghost.startCol !== i)
                      return null;
                    if (ghost.kind === "move" && ghost.col !== i) return null;
                    if (
                      ghost.kind === "resize" &&
                      (!ghost.occ ||
                        !sameDay(ghost.occ.start, c.day) ||
                        (split && ghost.occ.calendarKey !== c.cal?.key))
                    )
                      return null;
                    let a = 0;
                    let b = 0;
                    if (ghost.kind === "create")
                      ((a = snapMinutes(Math.min(ghost.startMin, ghost.min))),
                        (b = Math.max(
                          a + 15,
                          snapMinutes(Math.max(ghost.startMin, ghost.min)),
                        )));
                    else if (ghost.kind === "move" && ghost.occ)
                      ((a = snapMinutes(ghost.min - ghost.grabMin)),
                        (b = a + (ghost.occ.end - ghost.occ.start) / 60_000));
                    else if (ghost.occ)
                      ((a = (ghost.occ.start - c.day) / 60_000),
                        (b = Math.max(a + 15, snapMinutes(ghost.min))));
                    const t0 = c.day + a * 60_000;
                    return (
                      <div
                        className="cal-ghost"
                        style={{
                          top: (a / 60) * HOUR_PX,
                          height: Math.max(16, ((b - a) / 60) * HOUR_PX),
                        }}
                        data-test="cal-ghost"
                      >
                        {ghost.occ?.summary ?? "New event"} · {timeText(t0)} –{" "}
                        {timeText(c.day + b * 60_000)}
                      </div>
                    );
                  })()}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );

  const monthAnchor = new Date(anchor).getMonth();
  const monthView = (
    <div className="cal-month" data-test="cal-month">
      <div className="cal-month-head">
        {range.days.slice(0, 7).map((d) => (
          <div key={d} className="cal-month-dow muted small">
            {dayLabel(d)}
          </div>
        ))}
      </div>
      <div className="cal-month-grid" ref={monthGrid}>
        {range.days.map((d) => {
          const list = occ
            .filter((o) => o.start < addDays(d, 1) && o.end > d)
            .sort(
              (a, b) =>
                Number(b.allDay) - Number(a.allDay) || a.start - b.start,
            );
          const shown = list.length > monthFit + 1 ? monthFit : list.length;
          const more = list.length - shown;
          return (
            <div
              key={d}
              className={`cal-month-cell${new Date(d).getMonth() !== monthAnchor ? " other" : ""}${sameDay(d, now) ? " today" : ""}${ghost?.kind === "move-day" && ghost.dayNow === d ? " drop" : ""}`}
              data-cal-day={d}
              data-test="cal-month-cell"
              onDoubleClick={(e) =>
                e.target === e.currentTarget && newEvent(d, addDays(d, 1), true)
              }
            >
              <button
                className="cal-month-num"
                onClick={() => (setAnchor(d), setView("day"))}
                title={longDay(d)}
              >
                {new Date(d).getDate()}
              </button>
              {list.slice(0, shown).map((o) => chip(o))}
              {more > 0 && (
                <button
                  className="text-button small cal-more"
                  title={`${more} more event${more === 1 ? "" : "s"} this day`}
                  onClick={() => (setAnchor(d), setView("day"))}
                >
                  +{more}
                  <span className="cal-more-word"> more</span>
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );

  const agendaDays = range.days
    .map((d) => ({
      d,
      list: occ.filter((o) => o.start < addDays(d, 1) && o.end > d),
    }))
    .filter((x) => x.list.length);
  const agendaView = (
    <div className="cal-agenda" data-test="cal-agenda">
      {!agendaDays.length && (
        <p className="muted cal-agenda-empty">Nothing in the next 30 days.</p>
      )}
      {agendaDays.map(({ d, list }) => (
        <section key={d} className="cal-agenda-day">
          <h3 className={sameDay(d, now) ? "today" : ""}>{longDay(d)}</h3>
          {list.map((o) => (
            <button
              key={o.key}
              className="cal-agenda-item"
              style={{ ["--cal-color" as string]: colorOf(o) }}
              onClick={(e) => void showPeek(o, e.currentTarget)}
              data-test="cal-event"
              data-summary={o.summary}
            >
              <span className="cal-agenda-time">
                {o.allDay
                  ? "All day"
                  : `${timeText(Math.max(o.start, d))} – ${timeText(o.end)}`}
              </span>
              <span className="cal-agenda-title ellipsis">
                {o.cancelled ? `Cancelled: ${o.summary}` : o.summary}
              </span>
              {o.location && (
                <span className="cal-agenda-where muted small ellipsis">
                  {o.location}
                </span>
              )}
            </button>
          ))}
        </section>
      ))}
    </div>
  );

  // The mini-month
  const miniRange = viewRange("month", mini);
  const miniMonth = new Date(mini).getMonth();
  const accountsById = new Map(data.accounts.map((a) => [a.id, a]));

  const side = (
    <aside
      className={`cal-side${sideOpen ? " open" : ""}`}
      data-test="cal-side"
    >
      <button
        className="primary cal-new"
        data-test="cal-new"
        onClick={() => {
          const base = startOfDay(anchor) + 9 * 3_600_000;
          newEvent(base, base + 30 * 60_000);
        }}
      >
        + New event
      </button>
      <div className="cal-mini" data-test="cal-mini">
        <div className="cal-mini-head">
          <button
            className="icon-button small"
            aria-label="Previous month"
            onClick={() => setMini(stepAnchor("month", mini, -1))}
          >
            ‹
          </button>
          <span>
            {new Date(mini).toLocaleDateString([], {
              month: "long",
              year: "numeric",
            })}
          </span>
          <button
            className="icon-button small"
            aria-label="Next month"
            onClick={() => setMini(stepAnchor("month", mini, 1))}
          >
            ›
          </button>
        </div>
        <div className="cal-mini-grid">
          {miniRange.days.slice(0, 7).map((d) => (
            <span key={`h${d}`} className="cal-mini-dow muted">
              {dayLabel(d).slice(0, 2)}
            </span>
          ))}
          {miniRange.days.map((d) => (
            <button
              key={d}
              className={`cal-mini-day${new Date(d).getMonth() !== miniMonth ? " other" : ""}${sameDay(d, now) ? " today" : ""}${d >= range.start && d < range.end && view !== "month" ? " in-range" : ""}${sameDay(d, anchor) ? " picked" : ""}`}
              onClick={() => {
                setAnchor(d);
                setSideOpen(false);
              }}
              aria-label={longDay(d)}
            >
              {new Date(d).getDate()}
            </button>
          ))}
        </div>
      </div>
      <div className="cal-list" data-test="cal-list">
        {data.accounts.map((a) => (
          <div key={a.id} className="cal-list-account">
            <div
              className="cal-list-head muted small ellipsis"
              title={a.address}
            >
              {a.name || a.address}
            </div>
            {data.calendars
              .filter((c) => c.accountId === a.id)
              .map((c) => (
                <div
                  key={c.key}
                  className="cal-list-row"
                  data-test="cal-list-row"
                  data-name={c.name}
                >
                  <label
                    className="cal-list-label"
                    title={c.problem ? `${c.name}: ${c.problem}` : c.name}
                  >
                    <input
                      type="checkbox"
                      checked={c.visible}
                      onChange={() => void toggle(c)}
                      style={{ accentColor: c.color }}
                      aria-label={`Show ${c.name}`}
                    />
                    <span
                      className="cal-swatch"
                      style={{ background: c.color }}
                      aria-hidden="true"
                    />
                    <span className="ellipsis">{c.name}</span>
                    {c.kind === "subscribed" && (
                      <span className="muted small" title="From the web">
                        ⟳
                      </span>
                    )}
                    {c.problem && (
                      <span className="mail-problem-dot" title={c.problem}>
                        !
                      </span>
                    )}
                  </label>
                  <button
                    className="icon-button small"
                    aria-label={`More for ${c.name}`}
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setCalMenu({
                        key: c.key,
                        x: Math.min(r.left, window.innerWidth - 230),
                        y: Math.min(r.bottom + 2, window.innerHeight - 260),
                      });
                    }}
                  >
                    ⋯
                  </button>
                </div>
              ))}
          </div>
        ))}
        <button
          className="text-button small cal-add"
          data-test="cal-add"
          onClick={() =>
            setAddCal({
              tab: "new",
              accountId: data.accounts[0].id,
              name: "",
              url: "",
              busy: false,
              problem: "",
            })
          }
        >
          + Add calendar
        </button>
      </div>
    </aside>
  );

  return (
    <div className="cal-panel" data-test="cal-panel" data-view={view}>
      {side}
      {sideOpen && (
        <div className="cal-side-shade" onClick={() => setSideOpen(false)} />
      )}
      <section className="cal-main">
        <header className="cal-bar">
          <button
            className="icon-button cal-side-toggle"
            aria-label="Calendars"
            title="Calendars"
            onClick={() => setSideOpen((v) => !v)}
          >
            ☰
          </button>
          <button onClick={today} data-test="cal-today">
            Today
          </button>
          <button
            className="icon-button"
            aria-label="Back"
            title="Back"
            onClick={() => go(-1)}
            data-test="cal-prev"
          >
            ‹
          </button>
          <button
            className="icon-button"
            aria-label="Forward"
            title="Forward"
            onClick={() => go(1)}
            data-test="cal-next"
          >
            ›
          </button>
          <h2
            className="cal-title ellipsis"
            data-test="cal-title"
            title={rangeTitle(view, anchor, range)}
          >
            {rangeTitle(view, anchor, range)}
          </h2>
          <div className="cal-bar-right">
            {timeGrid && visibleCals.length > 1 && (
              <label
                className="cal-split small"
                title="Show each calendar in its own column"
              >
                <input
                  type="checkbox"
                  checked={sideBySide}
                  onChange={(e) => setSideBySide(e.target.checked)}
                  data-test="cal-split"
                />
                Side by side
              </label>
            )}
            <div className="cal-views" role="group" aria-label="View">
              {CAL_VIEWS.map((v) => (
                <button
                  key={v.id}
                  className={view === v.id ? "on" : ""}
                  aria-pressed={view === v.id}
                  onClick={() => pickView(v.id)}
                  data-test={`cal-view-${v.id}`}
                  title={v.label}
                >
                  <span className="cal-view-long">{v.label}</span>
                  <span className="cal-view-short">{v.short}</span>
                </button>
              ))}
            </div>
            <select
              className="cal-views-select"
              value={view}
              onChange={(e) => pickView(e.target.value as CalView)}
              aria-label="View"
            >
              {CAL_VIEWS.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </select>
          </div>
        </header>
        {error && (
          <div className="error-line cal-error" role="alert">
            {error}{" "}
            <button className="text-button small" onClick={() => setError("")}>
              OK
            </button>
          </div>
        )}
        {note && (
          <div className="cal-note small" data-test="cal-note">
            {note}
          </div>
        )}
        {timeGrid ? timeGridView : view === "month" ? monthView : agendaView}
      </section>

      {peek && (
        <div className="cal-peek-shade" onMouseDown={() => setPeek(null)}>
          <div
            className="cal-peek"
            role="dialog"
            aria-label={peek.occ.summary}
            style={{
              left: peek.x,
              top: peek.y,
              ["--cal-color" as string]: colorOf(peek.occ),
            }}
            onMouseDown={(e) => e.stopPropagation()}
            data-test="cal-peek"
          >
            <div className="cal-peek-title">
              <span
                className="cal-swatch"
                style={{ background: colorOf(peek.occ) }}
              />
              <strong>
                {peek.occ.cancelled
                  ? `Cancelled: ${peek.occ.summary}`
                  : peek.occ.summary}
              </strong>
            </div>
            <div className="small">{whenText(peek.occ)}</div>
            {peek.view?.master?.rrule || peek.view?.data.rrule ? (
              <div className="muted small">Repeats</div>
            ) : null}
            {peek.occ.location && (
              <div className="small">{peek.occ.location}</div>
            )}
            <div className="muted small">
              {calByKey.get(peek.occ.calendarKey)?.name}
              {accountsById.get(
                calByKey.get(peek.occ.calendarKey)?.accountId ?? "",
              )
                ? ` · ${accountsById.get(calByKey.get(peek.occ.calendarKey)!.accountId)!.address}`
                : ""}
            </div>
            {peek.occ.myResponse && (
              <div className="small">
                Your answer: {RESPONSE_WORDS[peek.occ.myResponse]}
              </div>
            )}
            {!!peek.view?.data.people?.length && (
              <ul className="cal-peek-people small">
                {peek.view.data.organizer && (
                  <li>
                    {peek.view.data.organizer.name ||
                      peek.view.data.organizer.email}{" "}
                    (organizer)
                  </li>
                )}
                {peek.view.data.people.slice(0, 8).map((p) => (
                  <li key={p.email}>
                    {p.name || p.email}{" "}
                    <span className="muted">
                      · {p.role === "optional" ? "optional · " : ""}
                      {RESPONSE_WORDS[p.response ?? "needs-action"]}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {peek.view?.data.notes && (
              <p className="cal-peek-notes small">
                {peek.view.data.notes.slice(0, 400)}
              </p>
            )}
            <div className="cal-peek-actions">
              <button
                className="primary"
                onClick={() => askOpen(peek.occ)}
                data-test="cal-peek-open"
              >
                {peek.occ.readOnly ? "Open" : "Edit"}
              </button>
              {!peek.occ.readOnly && (
                <button
                  onClick={() => askDelete(peek.occ)}
                  data-test="cal-peek-delete"
                >
                  Delete
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {askScope && (
        <div className="modal-backdrop" onMouseDown={() => setAskScope(null)}>
          <div
            className="modal cal-modal"
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
            data-test="cal-scope"
          >
            <h3>
              {askScope.action === "open"
                ? "Open a repeating event"
                : "Delete a repeating event"}
            </h3>
            <p>
              “{askScope.occ.summary}” repeats.{" "}
              {askScope.action === "open"
                ? "Change just this one, or every one?"
                : "Delete just this one, or every one?"}
            </p>
            <div className="modal-actions">
              <button
                className="primary"
                data-test="cal-scope-one"
                onClick={() => {
                  const a = askScope;
                  setAskScope(null);
                  if (a.action === "open") void openOcc(a.occ, "one");
                  else void deleteOcc(a.occ, "one");
                }}
              >
                Just this one
              </button>
              <button
                data-test="cal-scope-series"
                onClick={() => {
                  const a = askScope;
                  setAskScope(null);
                  if (a.action === "open") void openOcc(a.occ, "series");
                  else void deleteOcc(a.occ, "series");
                }}
              >
                The whole series
              </button>
              <button className="text-button" onClick={() => setAskScope(null)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {calMenu && menuCal && (
        <div className="cal-peek-shade" onMouseDown={() => setCalMenu(null)}>
          <div
            className="cal-menu"
            role="menu"
            style={{ left: calMenu.x, top: calMenu.y }}
            onMouseDown={(e) => e.stopPropagation()}
            data-test="cal-menu"
          >
            {!menuCal.readOnly && (
              <button
                role="menuitem"
                onClick={() => void calAction("rename", menuCal)}
              >
                Rename…
              </button>
            )}
            <div className="cal-menu-colors" aria-label="Colour">
              {CAL_COLORS.map((c) => (
                <button
                  key={c}
                  className={`cal-color-dot${menuCal.color === c ? " on" : ""}`}
                  style={{ background: c }}
                  aria-label={`Colour ${c}`}
                  onClick={() => void setColor(menuCal, c)}
                />
              ))}
            </div>
            {!menuCal.readOnly && (
              <button
                role="menuitem"
                onClick={() => void calAction("import", menuCal)}
                data-test="cal-import"
              >
                Import from a file…
              </button>
            )}
            <button
              role="menuitem"
              onClick={() => void calAction("export", menuCal)}
              data-test="cal-export"
            >
              Save as a file…
            </button>
            {menuCal.kind === "subscribed" && (
              <button
                role="menuitem"
                onClick={() => void calAction("refresh", menuCal)}
              >
                Bring up to date
              </button>
            )}
            {!menuCal.isDefault && (
              <button
                role="menuitem"
                className="danger"
                onClick={() => void calAction("remove", menuCal)}
              >
                Remove calendar
              </button>
            )}
          </div>
        </div>
      )}

      {confirmRemove && (
        <div
          className="modal-backdrop"
          onMouseDown={() => setConfirmRemove(null)}
        >
          <div
            className="modal cal-modal"
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
            data-test="cal-remove-confirm"
          >
            <h3>Remove “{confirmRemove.name}”?</h3>
            <p>
              {confirmRemove.kind === "subscribed"
                ? "Evani.Mail stops reading it from the web. The calendar on the web isn’t changed."
                : "Its events are deleted from Evani.Mail. Save it as a file first if you want to keep them."}
            </p>
            <div className="modal-actions">
              <button
                className="danger"
                onClick={async () => {
                  const c = confirmRemove;
                  setConfirmRemove(null);
                  try {
                    await api.calRemoveCalendar(pid, c.key);
                    void loadCalendars();
                    void loadRange();
                  } catch (e) {
                    setError(errorText(e));
                  }
                }}
              >
                Remove calendar
              </button>
              <button
                className="text-button"
                onClick={() => setConfirmRemove(null)}
              >
                Keep it
              </button>
            </div>
          </div>
        </div>
      )}

      {rename && (
        <div className="modal-backdrop" onMouseDown={() => setRename(null)}>
          <form
            className="modal cal-modal"
            onMouseDown={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api.calUpdateCalendar(pid, rename.key, {
                  name: rename.name,
                });
                setRename(null);
                void loadCalendars();
              } catch (err) {
                setError(errorText(err));
              }
            }}
          >
            <h3>Rename calendar</h3>
            <Dictate>
              <input
                autoFocus
                value={rename.name}
                maxLength={80}
                onChange={(e) => setRename({ ...rename, name: e.target.value })}
              />
            </Dictate>
            <div className="modal-actions">
              <button className="primary" type="submit">
                Rename
              </button>
              <button
                type="button"
                className="text-button"
                onClick={() => setRename(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}

      {addCal && (
        <div
          className="modal-backdrop"
          onMouseDown={() => !addCal.busy && setAddCal(null)}
        >
          <form
            className="modal cal-modal"
            onMouseDown={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              void submitAdd();
            }}
            data-test="cal-add-modal"
          >
            <h3>Add a calendar</h3>
            <div className="cal-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={addCal.tab === "new"}
                className={addCal.tab === "new" ? "on" : ""}
                onClick={() =>
                  setAddCal({ ...addCal, tab: "new", problem: "" })
                }
              >
                New calendar
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={addCal.tab === "web"}
                className={addCal.tab === "web" ? "on" : ""}
                onClick={() =>
                  setAddCal({ ...addCal, tab: "web", problem: "" })
                }
                data-test="cal-add-web"
              >
                From the web
              </button>
            </div>
            {data.accounts.length > 1 && (
              <label className="cal-field">
                <span>Account</span>
                <select
                  value={addCal.accountId}
                  onChange={(e) =>
                    setAddCal({ ...addCal, accountId: e.target.value })
                  }
                >
                  {data.accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.address}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {addCal.tab === "web" && (
              <label className="cal-field">
                <span>Web address of the calendar (.ics)</span>
                <input
                  autoFocus
                  value={addCal.url}
                  placeholder="https://… or webcal://…"
                  onChange={(e) =>
                    setAddCal({ ...addCal, url: e.target.value })
                  }
                  data-test="cal-add-url"
                />
              </label>
            )}
            <label className="cal-field">
              <span>Name{addCal.tab === "web" ? " (optional)" : ""}</span>
              <Dictate>
                <input
                  autoFocus={addCal.tab === "new"}
                  value={addCal.name}
                  maxLength={80}
                  onChange={(e) =>
                    setAddCal({ ...addCal, name: e.target.value })
                  }
                  data-test="cal-add-name"
                />
              </Dictate>
            </label>
            {addCal.tab === "web" && (
              <p className="muted small">
                It is read from the web now and every few hours. You can’t
                change its events here.
              </p>
            )}
            {addCal.problem && (
              <div className="error-line">{addCal.problem}</div>
            )}
            <div className="modal-actions">
              <button
                className="primary"
                type="submit"
                disabled={
                  addCal.busy || (addCal.tab === "web" && !addCal.url.trim())
                }
                data-test="cal-add-go"
              >
                {addCal.busy
                  ? "Adding…"
                  : addCal.tab === "web"
                    ? "Subscribe"
                    : "Add"}
              </button>
              <button
                type="button"
                className="text-button"
                disabled={addCal.busy}
                onClick={() => setAddCal(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}

      {editor && (
        <CalendarEventEditor
          projectId={pid}
          open={editor}
          calendars={data.calendars}
          onClose={() => setEditor(null)}
          onSaved={(msg) => {
            setEditor(null);
            if (msg) setNote(msg);
            void loadRange();
          }}
          onError={setError}
        />
      )}
    </div>
  );
}
