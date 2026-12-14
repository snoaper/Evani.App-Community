// Evani.Mail's calendar: the event editor (title, start and end, all day, time zone, repeat, location,
// required and optional people, reminder, show as, category, notes). Outlook's fields, Evani's look.

import { useMemo, useState } from "react";
import { api, errorText } from "../util";
import Dictate from "./Dictate";
import {
  CAL_CATEGORIES,
  REMINDER_CHOICES,
  addDays,
  fromDateKey,
  dateKey,
  fromWallString,
  localZone,
  repeatChoiceOf,
  repeatRule,
  type CalEventData,
  type CalEventView,
  type CalPerson,
  type CalScope,
  type CalendarInfo,
  type RepeatChoice,
} from "../../../shared/calendar";

export type EditorOpen =
  | { create: { calendarKey: string; data: CalEventData } }
  | { view: CalEventView; scope: CalScope };

interface Props {
  projectId: string;
  open: EditorOpen;
  calendars: CalendarInfo[];
  onClose: () => void;
  onSaved: (note?: string) => void;
  onError: (text: string) => void;
}

const REPEAT_LABELS: { id: RepeatChoice; label: (d: Date) => string }[] = [
  { id: "none", label: () => "Doesn’t repeat" },
  { id: "daily", label: () => "Every day" },
  { id: "weekdays", label: () => "Every weekday (Monday to Friday)" },
  {
    id: "weekly",
    label: (d) =>
      `Every week on ${d.toLocaleDateString([], { weekday: "long" })}`,
  },
  { id: "monthly-day", label: (d) => `Every month on day ${d.getDate()}` },
  {
    id: "monthly-nth",
    label: (d) =>
      `Every month on the ${nthWord(d)} ${d.toLocaleDateString([], { weekday: "long" })}`,
  },
  {
    id: "yearly",
    label: (d) =>
      `Every year on ${d.toLocaleDateString([], { day: "numeric", month: "long" })}`,
  },
];
function nthWord(d: Date): string {
  const n = Math.ceil(d.getDate() / 7);
  const last =
    d.getDate() + 7 > new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  if (last && n > 4) return "last";
  return ["first", "second", "third", "fourth", "fifth"][n - 1];
}

const peopleText = (
  list: CalPerson[] | undefined,
  role: "required" | "optional",
) =>
  (list ?? [])
    .filter((p) =>
      role === "optional" ? p.role === "optional" : p.role !== "optional",
    )
    .map((p) => (p.name ? `${p.name} <${p.email}>` : p.email))
    .join(", ");

function parsePeople(
  text: string,
  role: "required" | "optional",
  old: CalPerson[] | undefined,
): { list: CalPerson[]; bad: string[] } {
  const list: CalPerson[] = [];
  const bad: string[] = [];
  for (const raw of text
    .split(/[,;\n]+/)
    .map((x) => x.trim())
    .filter(Boolean)) {
    const m = raw.match(/^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/);
    const email = (m ? m[2] : raw).toLowerCase();
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
      bad.push(raw);
      continue;
    }
    const prev = old?.find((p) => p.email.toLowerCase() === email);
    list.push({
      email,
      ...(m && m[1]
        ? { name: m[1].replace(/^"|"$/g, "") }
        : prev?.name
          ? { name: prev.name }
          : {}),
      role,
      response: prev?.response ?? "needs-action",
    });
  }
  return { list, bad };
}

const timePart = (wall: string) => wall.slice(11, 16) || "09:00";
const datePart = (wall: string) => wall.slice(0, 10);

export default function CalendarEventEditor({
  projectId,
  open,
  calendars,
  onClose,
  onSaved,
  onError,
}: Props) {
  const initial = "create" in open ? open.create.data : open.view.data;
  const isNew = "create" in open;
  const view = "view" in open ? open.view : null;
  const readOnly = !!view?.readOnly;
  const oneOccurrence =
    !!view?.recurrenceId && "view" in open && open.scope === "one";
  const seriesData = view?.master && !oneOccurrence ? view.master : initial;
  const base = oneOccurrence ? initial : seriesData;
  const [calendarKey, setCalendarKey] = useState(
    "create" in open ? open.create.calendarKey : open.view.calendarKey,
  );
  const [summary, setSummary] = useState(
    base.summary === "(No title)" && isNew ? "" : base.summary,
  );
  const [allDay, setAllDay] = useState(base.allDay);
  const [startDate, setStartDate] = useState(datePart(base.start));
  const [startTime, setStartTime] = useState(
    base.allDay ? "09:00" : timePart(base.start),
  );
  const [endDate, setEndDate] = useState(() =>
    base.allDay
      ? dateKey(addDays(fromDateKey(datePart(base.end)), -1))
      : datePart(base.end),
  );
  const [endTime, setEndTime] = useState(
    base.allDay ? "09:30" : timePart(base.end),
  );
  const startMs = allDay
    ? fromDateKey(startDate)
    : fromWallString(`${startDate}T${startTime}`);
  const [repeat, setRepeat] = useState<RepeatChoice>(() =>
    repeatChoiceOf(seriesData.rrule, fromWallString(seriesData.start)),
  );
  const untilMatch = seriesData.rrule?.match(/UNTIL=(\d{4})(\d{2})(\d{2})/);
  const countMatch = seriesData.rrule?.match(/COUNT=(\d+)/);
  const [ends, setEnds] = useState<"never" | "on" | "after">(
    countMatch ? "after" : untilMatch ? "on" : "never",
  );
  const [until, setUntil] = useState(
    untilMatch
      ? `${untilMatch[1]}-${untilMatch[2]}-${untilMatch[3]}`
      : dateKey(addDays(startMs || Date.now(), 90)),
  );
  const [count, setCount] = useState(countMatch ? Number(countMatch[1]) : 10);
  const [location, setLocation] = useState(base.location ?? "");
  const [required, setRequired] = useState(peopleText(base.people, "required"));
  const [optional, setOptional] = useState(peopleText(base.people, "optional"));
  const [reminder, setReminder] = useState<number | null>(
    base.reminder ?? null,
  );
  const [showAs, setShowAs] = useState(base.showAs ?? "busy");
  const [category, setCategory] = useState(base.category ?? "");
  const [notes, setNotes] = useState(base.notes ?? "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const writable = calendars.filter((c) => !c.readOnly);
  const tz = base.allDay
    ? localZone()
    : base.tz === "floating"
      ? localZone()
      : base.tz;
  const otherZone = !allDay && tz !== localZone() && base.tz !== "floating";
  const startDay = useMemo(
    () => new Date(fromDateKey(startDate) || Date.now()),
    [startDate],
  );
  const customRule = repeat === "custom";

  const save = async () => {
    setProblem("");
    const req = parsePeople(required, "required", base.people);
    const opt = parsePeople(optional, "optional", base.people);
    const bad = [...req.bad, ...opt.bad];
    if (bad.length)
      return setProblem(
        `These don’t look like email addresses: ${bad.join(", ")}`,
      );
    let start: string;
    let end: string;
    if (allDay) {
      if (!startDate || !endDate) return setProblem("Pick the days.");
      if (endDate < startDate)
        return setProblem("The last day is before the first.");
      start = startDate;
      end = dateKey(addDays(fromDateKey(endDate), 1));
    } else {
      if (!startDate || !startTime || !endDate || !endTime)
        return setProblem("Pick a start and an end.");
      start = `${startDate}T${startTime}:00`;
      end = `${endDate}T${endTime}:00`;
      if (end < start) return setProblem("The event ends before it starts.");
    }
    let rrule: string | undefined;
    if (!oneOccurrence) {
      if (customRule) rrule = seriesData.rrule;
      else
        rrule = repeatRule(
          repeat,
          fromDateKey(startDate),
          ends === "on" ? until : undefined,
          ends === "after" ? count : undefined,
        );
    }
    const data: CalEventData = {
      ...base,
      summary: summary.trim() || "(No title)",
      allDay,
      start,
      end,
      tz: allDay
        ? "floating"
        : base.allDay || base.tz === "floating"
          ? localZone()
          : base.tz,
      location: location.trim() || undefined,
      notes: notes || undefined,
      people: [...req.list, ...opt.list],
      reminder,
      showAs,
      category: category || undefined,
      ...(rrule ? { rrule } : { rrule: undefined, exdates: undefined }),
    };
    if (!data.people?.length) delete data.people;
    setBusy(true);
    try {
      await api.calSave(projectId, {
        calendarKey,
        ...(view ? { eventId: view.eventId } : {}),
        ...(view?.recurrenceId ? { recurrenceId: view.recurrenceId } : {}),
        scope: oneOccurrence ? "one" : "series",
        data,
      });
      onSaved(oneOccurrence ? "Saved this occurrence." : undefined);
    } catch (e) {
      setBusy(false);
      setProblem(errorText(e));
    }
  };

  const remove = async () => {
    if (!view) return;
    setBusy(true);
    try {
      await api.calDelete(projectId, {
        calendarKey: view.calendarKey,
        eventId: view.eventId,
        ...(view.recurrenceId ? { recurrenceId: view.recurrenceId } : {}),
        scope: oneOccurrence ? "one" : "series",
      });
      onSaved(oneOccurrence ? "Deleted this occurrence." : "Deleted.");
    } catch (e) {
      setBusy(false);
      onError(errorText(e));
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <form
        className="modal cal-editor"
        role="dialog"
        aria-modal="true"
        aria-label={isNew ? "New event" : "Edit event"}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (!readOnly) void save();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !readOnly)
            void save();
        }}
        data-test="cal-editor"
      >
        <div className="cal-editor-head">
          <h3>
            {readOnly
              ? "Event"
              : isNew
                ? "New event"
                : oneOccurrence
                  ? "Edit this occurrence"
                  : view?.data.rrule || view?.master
                    ? "Edit the series"
                    : "Edit event"}
          </h3>
          {readOnly && (
            <span className="muted small">This calendar can only be read.</span>
          )}
        </div>
        <fieldset disabled={readOnly || busy} className="cal-editor-body">
          <Dictate>
            <input
              className="cal-editor-title"
              autoFocus
              placeholder="Add a title"
              value={summary}
              maxLength={500}
              onChange={(e) => setSummary(e.target.value)}
              data-test="cal-ed-title"
            />
          </Dictate>
          <div className="cal-editor-row">
            <label className="cal-field cal-grow">
              <span>Calendar</span>
              <select
                value={calendarKey}
                onChange={(e) => setCalendarKey(e.target.value)}
                data-test="cal-ed-calendar"
              >
                {(readOnly
                  ? calendars.filter((c) => c.key === calendarKey)
                  : writable
                ).map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="cal-check">
              <input
                type="checkbox"
                checked={allDay}
                onChange={(e) => setAllDay(e.target.checked)}
                data-test="cal-ed-allday"
              />
              All day
            </label>
          </div>
          <div className="cal-editor-row cal-when">
            <label className="cal-field">
              <span>Starts</span>
              <span className="cal-dt">
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => {
                    const v = e.target.value;
                    // the end keeps its distance from the start
                    const shift = fromDateKey(v) - fromDateKey(startDate);
                    if (Number.isFinite(shift) && endDate)
                      setEndDate(
                        dateKey(
                          addDays(
                            fromDateKey(endDate),
                            Math.round(shift / 86_400_000),
                          ),
                        ),
                      );
                    setStartDate(v);
                  }}
                  data-test="cal-ed-start-date"
                />
                {!allDay && (
                  <input
                    type="time"
                    value={startTime}
                    step={300}
                    onChange={(e) => setStartTime(e.target.value)}
                    data-test="cal-ed-start-time"
                  />
                )}
              </span>
            </label>
            <label className="cal-field">
              <span>{allDay ? "Last day" : "Ends"}</span>
              <span className="cal-dt">
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  data-test="cal-ed-end-date"
                />
                {!allDay && (
                  <input
                    type="time"
                    value={endTime}
                    step={300}
                    onChange={(e) => setEndTime(e.target.value)}
                    data-test="cal-ed-end-time"
                  />
                )}
              </span>
            </label>
          </div>
          {otherZone && (
            <div className="muted small">
              Times are in {tz.replace(/_/g, " ")}.
            </div>
          )}
          {!oneOccurrence && (
            <div className="cal-editor-row">
              <label className="cal-field cal-grow">
                <span>Repeat</span>
                <select
                  value={repeat}
                  onChange={(e) => setRepeat(e.target.value as RepeatChoice)}
                  data-test="cal-ed-repeat"
                >
                  {REPEAT_LABELS.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.label(startDay)}
                    </option>
                  ))}
                  {customRule && (
                    <option value="custom">As the invite set it</option>
                  )}
                </select>
              </label>
              {repeat !== "none" && !customRule && (
                <label className="cal-field">
                  <span>Ends</span>
                  <span className="cal-dt">
                    <select
                      value={ends}
                      onChange={(e) =>
                        setEnds(e.target.value as "never" | "on" | "after")
                      }
                      data-test="cal-ed-ends"
                    >
                      <option value="never">Never</option>
                      <option value="on">On a day</option>
                      <option value="after">After a number of times</option>
                    </select>
                    {ends === "on" && (
                      <input
                        type="date"
                        value={until}
                        onChange={(e) => setUntil(e.target.value)}
                      />
                    )}
                    {ends === "after" && (
                      <input
                        type="number"
                        min={1}
                        max={999}
                        value={count}
                        onChange={(e) =>
                          setCount(
                            Math.max(
                              1,
                              Math.min(999, Number(e.target.value) || 1),
                            ),
                          )
                        }
                        style={{ width: 70 }}
                      />
                    )}
                  </span>
                </label>
              )}
            </div>
          )}
          {oneOccurrence && (
            <div className="muted small">
              This changes only this occurrence. The rest of the series stays as
              it is.
            </div>
          )}
          <label className="cal-field">
            <span>Location</span>
            <Dictate>
              <input
                value={location}
                maxLength={1000}
                placeholder="A room, an address or a link"
                onChange={(e) => setLocation(e.target.value)}
                data-test="cal-ed-location"
              />
            </Dictate>
          </label>
          <label className="cal-field">
            <span>Required people</span>
            <Dictate>
              <input
                value={required}
                placeholder="Email addresses, separated by commas"
                onChange={(e) => setRequired(e.target.value)}
                data-test="cal-ed-required"
              />
            </Dictate>
          </label>
          <label className="cal-field">
            <span>Optional people</span>
            <Dictate>
              <input
                value={optional}
                placeholder="Email addresses, separated by commas"
                onChange={(e) => setOptional(e.target.value)}
                data-test="cal-ed-optional"
              />
            </Dictate>
          </label>
          <div className="cal-editor-row">
            <label className="cal-field">
              <span>Reminder</span>
              <select
                value={reminder === null ? "none" : String(reminder)}
                onChange={(e) =>
                  setReminder(
                    e.target.value === "none" ? null : Number(e.target.value),
                  )
                }
                data-test="cal-ed-reminder"
              >
                {REMINDER_CHOICES.map((r) => (
                  <option
                    key={String(r.minutes)}
                    value={r.minutes === null ? "none" : String(r.minutes)}
                  >
                    {r.label}
                  </option>
                ))}
                {reminder !== null &&
                  !REMINDER_CHOICES.some((r) => r.minutes === reminder) && (
                    <option value={String(reminder)}>
                      {reminder} minutes before
                    </option>
                  )}
              </select>
            </label>
            <label className="cal-field">
              <span>Show as</span>
              <select
                value={showAs}
                onChange={(e) =>
                  setShowAs(e.target.value as CalEventData["showAs"] & string)
                }
                data-test="cal-ed-showas"
              >
                <option value="busy">Busy</option>
                <option value="tentative">Tentative</option>
                <option value="free">Free</option>
              </select>
            </label>
            <label className="cal-field">
              <span>Category</span>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                data-test="cal-ed-category"
              >
                <option value="">None</option>
                {CAL_CATEGORIES.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                  </option>
                ))}
                {category &&
                  !CAL_CATEGORIES.some((c) => c.name === category) && (
                    <option value={category}>{category}</option>
                  )}
              </select>
            </label>
          </div>
          <label className="cal-field">
            <span>Notes</span>
            <Dictate>
              <textarea
                rows={4}
                value={notes}
                maxLength={20000}
                onChange={(e) => setNotes(e.target.value)}
                data-test="cal-ed-notes"
              />
            </Dictate>
          </label>
        </fieldset>
        {problem && (
          <div className="error-line" role="alert">
            {problem}
          </div>
        )}
        <div className="modal-actions">
          {!readOnly && (
            <button
              className="primary"
              type="submit"
              disabled={busy}
              data-test="cal-ed-save"
            >
              {busy ? "Saving…" : "Save"}
            </button>
          )}
          <button type="button" onClick={onClose} disabled={busy}>
            {readOnly ? "Close" : "Cancel"}
          </button>
          {!isNew && !readOnly && (
            <button
              type="button"
              className="danger cal-ed-delete"
              onClick={() => void remove()}
              disabled={busy}
              data-test="cal-ed-delete"
            >
              {oneOccurrence ? "Delete this occurrence" : "Delete"}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
