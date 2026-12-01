/** Agents tool window: tasks pinned above the user's groups, then by what they need from the user. */
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import clsx from "clsx";
import type { AgentTask } from "@/bindings";
import { EDITOR_TAB_MIME, maybeEditorService, type EditorInput } from "@/workbench/contributions";
import {
  EmptyState,
  Button,
  FILES_DRAG,
  Icon,
  IconButton,
  HighlightedText,
  Popup,
  SearchField,
  Spinner,
  T,
  Tabs,
  Tree,
  registerDropTarget,
  showContextMenu,
  startPointerDrag,
  type TabItem,
  type TreeHandle,
} from "@/ui";
import {
  GROUP_DRAG,
  HOME_KIND,
  SESSION_KIND,
  TASK_DRAG,
  age,
  branchLabel,
  interruptionBannerText,
  isInterrupted,
  isWaitingForNetwork,
  providerIcon,
  sessionKey,
  taskGroupStatus,
  type TaskGroup,
} from "./model";
import {
  PINNED_SECTION,
  canReorderTask,
  customSection,
  groupMembers,
  pinnedMembers,
  sectionOfTask,
  statusGroups,
  statusSection,
  type OrganizeGroup,
} from "./organize";
import {
  HOME,
  closeDockedTab,
  externalKey,
  forkExternalSession,
  importExternalSession,
  moveTasksToGroup,
  moveTasksToStatusGroup,
  pinTasks,
  isRelocatingAgentTab,
  openHome,
  refreshExternalSessions,
  selectDockedTab,
  setSessionLocation,
  reorderTaskGroup,
  reorderTasks,
  showImportSessions,
  useAgents,
} from "./store";
import { sendPaths } from "./references";
import { canArchive, groupMenu, taskMenu } from "./taskActions";
import { setFocusedTaskList } from "./taskListFocus";
import { matchTask } from "./taskSearch";
import { SessionEditor } from "./SessionEditor";
import { HomeEditor } from "./HomeEditor";
import styles from "./Agents.module.css";
import { basename, useProject } from "@/platform/project";
import { useTx } from "@/platform/i18n";
import { executeAction } from "@/platform/actions";
import { openLayer, trapTab } from "@/ui/popupState";

export function AgentsHeaderActions() {
  const inline = useAgents((s) => s.docked !== null || s.homeOpen);
  const open = useAgents((s) => s.sessionsOpen || (!s.docked && !s.homeOpen));
  const waiting = useAgents((s) => [...s.tasks.values()].some((task) => task.status === "needsInput"));
  return (
    <>
      {!inline && (
        <IconButton
          icon="history"
          title="Agent sessions"
          size="small"
          className={styles.historyAction}
          data-attention={waiting || undefined}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => useAgents.setState((s) => ({ sessionsOpen: !s.sessionsOpen }))}
        />
      )}
      <IconButton icon="plus" action="agents.newTask" size="small" />
      <IconButton icon="settings" action="agents.mcpServers" size="small" />
    </>
  );
}

export function AgentsLocationActions() {
  const location = useAgents((s) => s.sessionLocation);
  const tx = useTx();
  return (
    <div role="group" aria-label={tx("Conversation location")} className={styles.location}>
      <IconButton
        icon="open-in-tool-window"
        action="agents.useToolWindow"
        pressed={location === "toolWindow"}
        size="small"
      />
    </div>
  );
}

type Node =
  | { kind: "pinned"; tasks: AgentTask[] }
  | { kind: "custom"; group: OrganizeGroup; tasks: AgentTask[] }
  | { kind: "group"; group: TaskGroup }
  | { kind: "task"; task: AgentTask };

function nodeKey(n: Node): string {
  switch (n.kind) {
    case "pinned":
      return PINNED_SECTION;
    case "custom":
      return customSection(n.group.id);
    case "group":
      return statusSection(n.group.status);
    case "task":
      return n.task.id;
  }
}

/** Where a task shows: the pinned section first, else its group, else its status group. */
function keysOf(task: AgentTask): string[] {
  return [sectionOfTask(task, useAgents.getState().organize)];
}

type DropIndicator = { kind: "section"; key: string } | { kind: "row"; key: string; position: "before" | "after" };

const sameIndicator = (a: DropIndicator | null, b: DropIndicator | null) =>
  a === b ||
  (!!a &&
    !!b &&
    a.kind === b.kind &&
    a.key === b.key &&
    (a.kind !== "row" || b.kind !== "row" || a.position === b.position));

/** A group header row inside the task tree. */
function GroupRow({ label, count }: { label: ReactNode; count: number }) {
  return (
    <span className={styles.row}>
      <span className={styles.groupLabel}>{label}</span>
      <span className={styles.count}>{count}</span>
    </span>
  );
}

const sessionTask = (input: EditorInput | null | undefined) =>
  input?.kind === SESSION_KIND ? (input.data as { task?: string } | undefined)?.task : undefined;

/** The input of an editor tab drag payload, null for an invalid or closed tab. */
const payloadInput = (payload: string): EditorInput | null => {
  try {
    const p = JSON.parse(payload) as { paneId?: unknown; tabId?: unknown };
    if (typeof p.paneId !== "string" || typeof p.tabId !== "string") return null;
    const input = maybeEditorService()?.tabInput?.(p.paneId, p.tabId);
    return input ?? null;
  } catch {
    return null;
  }
};

export function TaskStatusIcon({ task }: { task: AgentTask }) {
  if (isWaitingForNetwork(task)) {
    return <Icon name="clock" size={13} className={styles.interrupted} label="Waiting for network" />;
  }
  if (isInterrupted(task)) {
    return <Icon name="pause" size={13} className={styles.interrupted} label="Interrupted" />;
  }
  switch (task.status) {
    case "needsInput":
      return <Icon name="warning" size={13} label="Needs input" />;
    case "running":
    case "starting":
      return <Spinner size={11} />;
    case "ready":
      return <Icon name="check" size={13} className={styles.ready} label="Ready" />;
    case "failed":
      return <Icon name="close" size={13} className={styles.failed} label="Failed" />;
    case "limited":
      return <Icon name="clock" size={13} className={styles.failed} label="Usage limit" />;
    case "archived":
      return <Icon name="minus" size={13} className={styles.archived} label="Archived" />;
  }
}

export function AgentsView() {
  const project = useProject((s) => s.project);
  const tx = useTx();
  const loaded = useAgents((s) => s.loaded);
  const error = useAgents((s) => s.error);
  const tasks = useAgents((s) => s.tasks);
  const unread = useAgents((s) => s.unread);
  const providers = useAgents((s) => s.providers);
  const docked = useAgents((s) => s.docked);
  const dockedTabs = useAgents((s) => s.dockedTabs);
  const homeOpen = useAgents((s) => s.homeOpen);
  const inline = docked !== null || homeOpen;
  const historyOpen = useAgents((s) => s.sessionsOpen);
  const drawerRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "needsInput" | "running" | "archived">("all");
  const external = useAgents((s) => s.external);
  const externalError = useAgents((s) => s.externalError);
  const importing = useAgents((s) => s.importing);
  // Sessions started elsewhere (a terminal, another editor) list on demand (#312).
  useEffect(() => {
    if (historyOpen) void refreshExternalSessions();
  }, [historyOpen]);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(["g:archived"]));
  const [selected, setSelected] = useState<Set<string>>(() => {
    const task = docked ?? sessionTask(maybeEditorService()?.activeInput?.());
    return new Set(task ? [task] : []);
  });
  const [selectionTask, setSelectionTask] = useState(docked);
  if (selectionTask !== docked) {
    setSelectionTask(docked);
    setSelected(new Set(docked ? [docked] : []));
  }
  // Follow (and, in tool-window mode, move) session tabs restored by the editor.
  useEffect(() => {
    const editor = maybeEditorService();
    const onActive = (input: EditorInput | null) => {
      if (input && isRelocatingAgentTab(input.key)) return;
      if (input?.kind === HOME_KIND && useAgents.getState().sessionLocation === "toolWindow") {
        openHome();
        return;
      }
      const task = sessionTask(input);
      if (!task) return;
      if (useAgents.getState().sessionLocation === "toolWindow" && useAgents.getState().tasks.has(task)) {
        void executeAction("agents.dockTask", task);
        return;
      }
      setSelected((current) => (current.has(task) ? current : new Set([task])));
      const known = useAgents.getState().tasks.get(task);
      const keys = known ? keysOf(known) : [];
      if (keys.length)
        setCollapsed((c) =>
          keys.some((key) => c.has(key)) ? new Set([...c].filter((key) => !keys.includes(key))) : c,
        );
    };
    const dispose = editor?.onActiveInputChange?.(onActive);
    if (loaded) onActive(editor?.activeInput?.() ?? null);
    return dispose;
  }, [loaded]);
  useEffect(() => {
    if (!historyOpen || !loaded) return;
    const previous = document.activeElement as HTMLElement | null;
    searchRef.current?.focus();
    if (!inline) return;
    const drawer = drawerRef.current;
    const layer = openLayer(() => drawer);
    const onKey = (event: KeyboardEvent) => {
      if (!layer.isTop()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        useAgents.setState({ sessionsOpen: false });
      } else if (event.key === "Tab" && drawer) trapTab(event, drawer);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      layer.release();
      const active = document.activeElement;
      if (previous?.isConnected && (!active || active === document.body || drawer?.contains(active)))
        previous.focus({ preventScroll: true });
    };
  }, [historyOpen, loaded, inline, docked]);
  const selectedRef = useRef(selected);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);
  useEffect(() => () => setFocusedTaskList(null), []);
  const organize = useAgents((s) => s.organize);
  const pinned = useMemo(() => new Set(organize.pinned), [organize.pinned]);
  const treeRef = useRef<TreeHandle>(null);
  // While searching: the matching tasks of every section, collapsed ones included; empty sections go.
  const matches = useMemo(() => {
    if (!query.trim()) return null;
    const found = new Map<string, number[]>();
    for (const task of tasks.values()) {
      const hit = matchTask(task, query);
      if (hit) found.set(task.id, hit);
    }
    return found;
  }, [tasks, query]);
  const roots = useMemo<Node[]>(() => {
    const all = [...tasks.values()].filter(
      (t) =>
        (!matches || matches.has(t.id)) &&
        (filter === "all" ||
          (filter === "running" ? t.status === "running" || t.status === "starting" : t.status === filter)),
    );
    const pinned = pinnedMembers(all, organize);
    return [
      ...(pinned.length ? [{ kind: "pinned", tasks: pinned } as Node] : []),
      ...organize.groups.flatMap((group): Node[] => {
        const members = groupMembers(all, organize, group.id);
        return matches && !members.length ? [] : [{ kind: "custom", group, tasks: members }];
      }),
      ...statusGroups(all, organize).map((group): Node => ({ kind: "group", group })),
    ];
  }, [tasks, organize, matches, filter]);
  const expanded = useMemo(
    () => new Set(roots.map(nodeKey).filter((k) => matches || filter !== "all" || !collapsed.has(k))),
    [roots, collapsed, matches, filter],
  );
  const searchingRef = useRef(false);
  useEffect(() => {
    searchingRef.current = matches !== null;
  }, [matches]);
  const cancelDragRef = useRef<(() => void) | undefined>(undefined);
  /** Every task the current drag carries, in list order; set when it starts. */
  const draggedIdsRef = useRef<string[]>([]);
  const [tasksEl, setTasksEl] = useState<HTMLDivElement | null>(null);
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null);
  useEffect(() => {
    if (!tasksEl) return;
    let frame = 0;
    let pointer: { data: { type: string; payload: string }; x: number; y: number } | null = null;
    const resolveDrop = (data: { type: string; payload: string }, x: number, y: number) => {
      const rowEl = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-tree-key]");
      if (!rowEl || !tasksEl.contains(rowEl)) return null;
      const targetKey = rowEl.dataset.treeKey;
      if (!targetKey) return null;
      const rect = rowEl.getBoundingClientRect();
      const position: "before" | "after" = y < rect.top + rect.height / 2 ? "before" : "after";

      if (data.type === GROUP_DRAG) {
        if (searchingRef.current || !targetKey.startsWith("ug:")) return null;
        const targetGroup = targetKey.slice(3);
        if (targetGroup === data.payload) return null;
        return {
          indicator: { kind: "row", key: targetKey, position } as DropIndicator,
          apply: () => reorderTaskGroup(data.payload, targetGroup, position),
        };
      }

      if (data.type !== TASK_DRAG) return null;
      const { tasks, organize } = useAgents.getState();
      const source = tasks.get(data.payload);
      if (!source) return null;
      // Dragging a selected task moves the whole selection.
      const ids = draggedIdsRef.current.includes(source.id) ? draggedIdsRef.current : [source.id];
      const sources = ids.flatMap((id) => {
        const task = tasks.get(id);
        return task ? [task] : [];
      });
      const sourceIds = sources.map((t) => t.id);

      if (targetKey === PINNED_SECTION) {
        return {
          indicator: { kind: "section", key: targetKey } as DropIndicator,
          apply: () => pinTasks(sourceIds, true),
        };
      }
      if (targetKey.startsWith("ug:")) {
        const groupId = targetKey.slice(3);
        if (!organize.groups.some((g) => g.id === groupId)) return null;
        return {
          indicator: { kind: "section", key: targetKey } as DropIndicator,
          apply: () => moveTasksToGroup(sourceIds, groupId),
        };
      }
      if (targetKey.startsWith("g:")) {
        // A status group takes the tasks of its status that are elsewhere.
        const movable = sources.filter(
          (t) => sectionOfTask(t, organize) !== targetKey && statusSection(taskGroupStatus(t)) === targetKey,
        );
        if (!movable.length) return null;
        return {
          indicator: { kind: "section", key: targetKey } as DropIndicator,
          apply: () => moveTasksToStatusGroup(movable.map((t) => t.id)),
        };
      }
      if (searchingRef.current) return null;
      const target = tasks.get(targetKey);
      if (!target || sourceIds.includes(target.id)) return null;
      const movable = sources.filter((t) => canReorderTask(t, target, organize));
      if (!movable.length) return null;
      return {
        indicator: { kind: "row", key: targetKey, position } as DropIndicator,
        apply: () =>
          reorderTasks(
            movable.map((t) => t.id),
            target.id,
            position,
          ),
      };
    };
    const update = () => {
      const next = pointer ? (resolveDrop(pointer.data, pointer.x, pointer.y)?.indicator ?? null) : null;
      setDropIndicator((cur) => (sameIndicator(cur, next) ? cur : next));
    };
    const scroll = () => {
      frame = 0;
      if (!pointer) return;
      const scroller = tasksEl.querySelector<HTMLElement>('[role="tree"]');
      if (!scroller) return;
      const rect = scroller.getBoundingClientRect();
      const delta = pointer.y < rect.top + 24 ? -8 : pointer.y > rect.bottom - 24 ? 8 : 0;
      if (!delta) return;
      const before = scroller.scrollTop;
      scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, before + delta));
      if (scroller.scrollTop !== before) {
        update();
        frame = requestAnimationFrame(scroll);
      }
    };
    const leave = () => {
      pointer = null;
      cancelAnimationFrame(frame);
      frame = 0;
      setDropIndicator(null);
    };
    const unregister = registerDropTarget(tasksEl, {
      accepts: (type) => type === TASK_DRAG || type === GROUP_DRAG,
      over: (data, x, y) => {
        pointer = { data, x, y };
        update();
        if (!frame) frame = requestAnimationFrame(scroll);
      },
      leave,
      drop: (data, x, y) => {
        const hit = resolveDrop(data, x, y);
        leave();
        hit?.apply();
      },
    });
    return () => {
      cancelDragRef.current?.();
      leave();
      unregister();
    };
  }, [tasksEl]);
  const suppressClickRef = useRef(false);
  const mouseSelectingRef = useRef(false);
  const mouseSelectTimerRef = useRef<number | undefined>(undefined);
  const resetMouseSelecting = () => {
    mouseSelectingRef.current = false;
    if (mouseSelectTimerRef.current !== undefined) {
      window.clearTimeout(mouseSelectTimerRef.current);
      mouseSelectTimerRef.current = undefined;
    }
  };
  useEffect(() => resetMouseSelecting, []);
  // Dropping a session editor tab anywhere on the tool window docks it.
  const viewRef = useRef<HTMLDivElement>(null);
  const [tabOver, setTabOver] = useState(false);
  useEffect(() => {
    const el = viewRef.current;
    if (!el) return;
    return registerDropTarget(el, {
      accepts: (type) => type === EDITOR_TAB_MIME || type === FILES_DRAG,
      over: (data) => {
        const input = data.type === EDITOR_TAB_MIME ? payloadInput(data.payload) : null;
        setTabOver(data.type === FILES_DRAG || !!sessionTask(input) || !!input?.path);
      },
      leave: () => setTabOver(false),
      drop: (data) => {
        setTabOver(false);
        if (data.type === FILES_DRAG) {
          sendPaths(data.payload.split("\n"));
          return;
        }
        const input = payloadInput(data.payload);
        const task = sessionTask(input);
        if (task) void executeAction("agents.dockTask", task);
        else if (input?.path) sendPaths([input.path]);
      },
    });
  }, [loaded, error]);
  if (!loaded)
    return (
      <div className={styles.loading}>
        <Spinner />
      </div>
    );
  if (error) return <EmptyState title="Cannot load agent tasks">{error}</EmptyState>;
  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;
  // Opening any session follows the global placement preference.
  const showTask = (task: string) => {
    useAgents.setState({ sessionsOpen: false });
    if (useAgents.getState().sessionLocation !== "toolWindow") setSessionLocation("toolWindow");
    void executeAction("agents.openTask", task);
  };
  const activeTab = homeOpen ? HOME : docked;
  const openTabs = activeTab && !dockedTabs.includes(activeTab) ? [...dockedTabs, activeTab] : dockedTabs;
  // A click or arrow key in the list opens the session but keeps focus in the list, so its
  // shortcuts (Delete) still act on the selection; Enter and double-click focus the session.
  const previewTask = (task: string) => {
    if (inline) showTask(task);
    else {
      if (useAgents.getState().sessionLocation !== "toolWindow") setSessionLocation("toolWindow");
      void executeAction("agents.openTask", { task, focus: false });
    }
  };
  const dragTask = (e: ReactPointerEvent<HTMLElement>, task: string, source: HTMLElement = e.currentTarget) => {
    suppressClickRef.current = false;
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    cancelDragRef.current?.();
    // A selected row drags the whole selection, in list order.
    const current = selectedRef.current;
    draggedIdsRef.current =
      current.size > 1 && current.has(task)
        ? roots
            .flatMap((n) => (n.kind === "group" ? n.group.tasks : n.kind === "task" ? [n.task] : n.tasks))
            .map((t) => t.id)
            .filter((id, i, all) => current.has(id) && all.indexOf(id) === i)
        : [task];
    cancelDragRef.current = startPointerDrag(
      e,
      source,
      { type: TASK_DRAG, payload: task },
      {
        onEnd: (dragged) => {
          suppressClickRef.current = dragged;
          cancelDragRef.current = undefined;
        },
      },
    );
  };
  const dragGroup = (e: ReactPointerEvent<HTMLElement>, group: string, source: HTMLElement = e.currentTarget) => {
    if (matches || organize.groups.length < 2 || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    cancelDragRef.current?.();
    cancelDragRef.current = startPointerDrag(
      e,
      source,
      { type: GROUP_DRAG, payload: group },
      {
        onEnd: () => {
          cancelDragRef.current = undefined;
        },
      },
    );
  };

  // The tasks under `task` in its section, for Archive All Below.
  const tasksBelow = (task: string): AgentTask[] => {
    for (const root of roots) {
      const members = root.kind === "group" ? root.group.tasks : root.kind === "task" ? [] : root.tasks;
      const at = members.findIndex((t) => t.id === task);
      if (at >= 0) return members.slice(at + 1);
    }
    return [];
  };
  const rowButton = (label: string, icon: "pin" | "archive" | "agent-resume", run: () => void) => (
    <button
      type="button"
      className={styles.rowAction}
      aria-label={tx(label)}
      title={tx(label)}
      // The row selects on mouse down and opens on double click; these buttons do neither.
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        run();
      }}
    >
      <Icon name={icon} size={14} />
    </button>
  );

  const taskList = (
    <div
      ref={setTasksEl}
      className={styles.tasks}
      onPointerDownCapture={() => {
        suppressClickRef.current = false;
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if ((e.target as Element).closest("button, input, textarea, [data-tree-toggle]")) return;
        const rowEl = (e.target as Element).closest<HTMLElement>("[data-tree-key]");
        const key = rowEl?.dataset.treeKey;
        if (!rowEl || !key) return;
        const ghostSource = rowEl.querySelector<HTMLElement>(`.${styles.row}`) ?? rowEl;
        if (tasks.has(key)) dragTask(e, key, ghostSource);
        else if (key.startsWith("ug:")) dragGroup(e, key.slice(3), ghostSource);
      }}
      onMouseDownCapture={(e) => {
        if (e.button !== 0 || (e.target as Element).closest("button, input, textarea, [data-tree-toggle]")) return;
        // Macrotask fallback (not microtask): browsers flush microtasks between React's capture
        // and bubble root listeners on real user clicks, which would clear this flag too early.
        mouseSelectingRef.current = true;
        if (mouseSelectTimerRef.current !== undefined) window.clearTimeout(mouseSelectTimerRef.current);
        mouseSelectTimerRef.current = window.setTimeout(resetMouseSelecting, 0);
      }}
      onMouseDown={resetMouseSelecting}
      onKeyDownCapture={resetMouseSelecting}
      onClick={(e) => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          return;
        }
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
        if ((e.target as Element).closest("button, input, textarea, [data-tree-toggle]")) return;
        const key = (e.target as Element).closest<HTMLElement>("[data-tree-key]")?.dataset.treeKey;
        if (key && tasks.has(key)) previewTask(key);
      }}
      onFocus={() => setFocusedTaskList(() => [...selectedRef.current])}
      onBlur={(e) => {
        if (!(e.relatedTarget instanceof Element && e.currentTarget.contains(e.relatedTarget)))
          setFocusedTaskList(null);
      }}
    >
      <div className={styles.historySearch}>
        <SearchField
          ref={searchRef}
          value={query}
          onChange={setQuery}
          placeholder="Search sessions…"
          aria-label="Search sessions"
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              treeRef.current?.moveSelection(event.key === "ArrowDown" ? 1 : -1);
            } else if (event.key === "Enter") {
              const lead = treeRef.current?.leadKey();
              if (lead && tasks.has(lead)) {
                event.preventDefault();
                showTask(lead);
              }
            } else if (event.key === "Escape" && query) {
              event.preventDefault();
              event.stopPropagation();
              setQuery("");
            }
          }}
        />
        <div className={styles.filters} role="group" aria-label={tx("Filter sessions")}>
          {(
            [
              ["all", "All"],
              ["needsInput", "Needs input"],
              ["running", "Running"],
              ["archived", "Archived"],
            ] as const
          ).map(([id, label]) => (
            <Button key={id} variant="ghost" size="small" aria-pressed={filter === id} onClick={() => setFilter(id)}>
              {label}
            </Button>
          ))}
        </div>
      </div>
      <Tree<Node>
        aria-label="Agent tasks"
        rowHeight={44}
        handleRef={treeRef}
        roots={roots}
        getKey={nodeKey}
        getLabel={(n) =>
          n.kind === "task"
            ? n.task.title
            : n.kind === "pinned"
              ? "Pinned"
              : n.kind === "custom"
                ? n.group.name
                : n.group.label
        }
        getChildren={(n) =>
          n.kind === "task"
            ? undefined
            : (n.kind === "group" ? n.group.tasks : n.tasks).map((task) => ({ kind: "task", task }) as Node)
        }
        isExpandable={(n) => n.kind !== "task"}
        expanded={expanded}
        onExpandedChange={(_next, node, open) =>
          setCollapsed((c) => {
            const s = new Set(c);
            if (open) s.delete(nodeKey(node));
            else s.add(nodeKey(node));
            return s;
          })
        }
        selected={selected}
        onSelectionChange={(sel, lead, reason) => {
          setSelected(sel);
          // Mouse clicks open on release (`onClick`) so starting a drag never opens the task.
          if (
            reason !== "contextMenu" &&
            !mouseSelectingRef.current &&
            !inline &&
            sel.size === 1 &&
            lead?.kind === "task" &&
            sel.has(lead.task.id)
          )
            previewTask(lead.task.id);
        }}
        onActivate={(n) => n.kind === "task" && showTask(n.task.id)}
        onContextMenu={(n, sel, e) => {
          if (!n) return;
          if (n.kind === "custom") {
            showContextMenu(e, groupMenu(n.group));
            return;
          }
          if (n.kind !== "task") return;
          const selection = [...sel].flatMap((id) => {
            const task = tasks.get(id);
            return task ? [task] : [];
          });
          showContextMenu(e, taskMenu(selection, selection.length === 1 ? tasksBelow(n.task.id) : []));
        }}
        rowClassName={(n) => {
          if (!dropIndicator || dropIndicator.key !== nodeKey(n)) return undefined;
          if (dropIndicator.kind === "section") return styles.dropOver;
          return dropIndicator.position === "before" ? styles.dropBefore : styles.dropAfter;
        }}
        renderNode={(n) => {
          switch (n.kind) {
            case "pinned":
              return <GroupRow label={<T>Pinned</T>} count={n.tasks.length} />;
            case "custom":
              return <GroupRow label={n.group.name} count={n.tasks.length} />;
            case "group":
              return <GroupRow label={<T>{n.group.label}</T>} count={n.group.tasks.length} />;
            case "task": {
              const interrupted = isInterrupted(n.task);
              const tooltip = interrupted
                ? tx(interruptionBannerText(n.task.interrupted!.reason, n.task.interrupted!.wasWaitingForInput))
                : (n.task.error ?? n.task.title);
              return (
                <span className={styles.row} title={tooltip}>
                  <Icon name={providerIcon(n.task.provider)} size={16} label={providerName(n.task.provider)} />
                  <span className={styles.title} data-unread={unread.has(n.task.id) || undefined}>
                    {matches?.get(n.task.id)?.length ? (
                      <HighlightedText text={n.task.title} indices={matches.get(n.task.id)!} />
                    ) : (
                      n.task.title
                    )}
                  </span>
                  {unread.has(n.task.id) && (
                    <span className={styles.unreadDot} role="img" aria-label={tx("Unread")} title={tx("Unread")} />
                  )}
                  {project?.workspace && (
                    <span className={styles.taskProject} title={n.task.projectRoot ?? project.root}>
                      {basename(n.task.projectRoot ?? project.root)}
                    </span>
                  )}
                  {n.task.isolation === "worktree" && (
                    <span className={styles.detail}>{branchLabel(n.task.branch)}</span>
                  )}
                  <span className={styles.rowActions}>
                    {(interrupted || isWaitingForNetwork(n.task)) &&
                      rowButton("Resume", "agent-resume", () => void executeAction("agents.resumeTasks", [n.task.id]))}
                    {pinned.has(n.task.id)
                      ? rowButton("Unpin", "pin", () => pinTasks([n.task.id], false))
                      : rowButton("Pin", "pin", () => pinTasks([n.task.id], true))}
                    {canArchive(n.task) &&
                      rowButton("Archive", "archive", () => void executeAction("agents.archiveTasks", [n.task.id]))}
                  </span>
                  {/* Plain Ready tasks say so by their group; interrupted and active tasks show their mark
                      beside the age so the marks line up whatever the title length. */}
                  {(n.task.status !== "ready" || interrupted) && (
                    <span className={styles.status}>
                      <TaskStatusIcon task={n.task} />
                    </span>
                  )}
                  <span className={styles.age}>{age(n.task.updatedMs ?? 0)}</span>
                </span>
              );
            }
          }
        }}
        empty={
          <div className={styles.empty}>
            <T>{tasks.size ? "No matching sessions" : "No agent tasks yet"}</T>
            <button
              type="button"
              className={styles.link}
              onClick={() => {
                if (tasks.size) {
                  setQuery("");
                  setFilter("all");
                } else openHome();
              }}
            >
              <T>{tasks.size ? "Clear filters" : "New Task…"}</T>
            </button>
            {!inline && !tasks.size && (
              <button type="button" className={styles.link} onClick={showImportSessions}>
                <T>Import Sessions…</T>
              </button>
            )}
          </div>
        }
      />
    </div>
  );

  return (
    <div ref={viewRef} className={clsx(styles.view, tabOver && styles.dropTarget)}>
      <div className={styles.content}>
        {inline && (
          <div className={styles.docked}>
            <div className={styles.dockedBar}>
              <IconButton
                ref={historyRef}
                icon="history"
                title="Agent sessions"
                aria-haspopup="dialog"
                aria-expanded={historyOpen}
                onClick={() => useAgents.setState((s) => ({ sessionsOpen: !s.sessionsOpen }))}
              />
              <Tabs
                aria-label={tx("Open Agent Sessions")}
                variant="compact"
                items={openTabs.flatMap<TabItem>((id) => {
                  if (id === HOME) return [{ id, label: tx("New Agent Task"), closable: true }];
                  const task = tasks.get(id);
                  return task
                    ? [
                        {
                          id,
                          label: (
                            <span title={task.title} onPointerDown={(e) => dragTask(e, task.id)}>
                              {task.title}
                            </span>
                          ),
                          text: task.title,
                          tooltip: task.title,
                          closable: true,
                          trailing:
                            task.status === "needsInput" ? (
                              <span className={styles.attentionDot} aria-hidden />
                            ) : undefined,
                        },
                      ]
                    : [];
                })}
                activeId={activeTab}
                onSelect={selectDockedTab}
                onClose={closeDockedTab}
              />
            </div>
            <div className={styles.dockedSession}>
              {homeOpen ? (
                <HomeEditor docked />
              ) : (
                docked && (
                  <SessionEditor
                    docked
                    input={{
                      kind: SESSION_KIND,
                      key: sessionKey(docked),
                      data: { task: docked, title: tasks.get(docked)?.title },
                    }}
                  />
                )
              )}
            </div>
          </div>
        )}
        {!inline && taskList}
        {inline && (
          <Popup
            open={historyOpen}
            anchor={historyRef}
            onClose={() => useAgents.setState({ sessionsOpen: false })}
            aria-label={tx("Agent sessions")}
            className={styles.history}
          >
            <div className={styles.historyTitle}>
              <T>Agent sessions</T>
            </div>
            {taskList}
            {(external.length > 0 || externalError) && (
              <>
                <div className={styles.historyTitle}>
                  <T>Sessions from other apps</T>
                </div>
                {externalError ? (
                  <div className={styles.empty}>{externalError}</div>
                ) : (
                  <div className={styles.external}>
                    {external.slice(0, 50).map((s) => {
                      const key = externalKey(s.provider, s.sessionId);
                      return (
                        <div key={key} className={styles.row} title={s.cwd ?? s.sessionId}>
                          <Icon name={providerIcon(s.provider)} size={16} label={providerName(s.provider)} />
                          <span className={styles.title}>{s.title}</span>
                          {s.inUse && (
                            <span className={styles.inUse} title={tx("Open in another app")}>
                              <T>In use</T>
                            </span>
                          )}
                          <span className={styles.age}>{age(s.updatedMs ?? 0)}</span>
                          <button
                            type="button"
                            className={styles.link}
                            disabled={importing.has(key)}
                            onClick={() => void importExternalSession(s.provider, s.sessionId).catch(() => {})}
                          >
                            <T>Import</T>
                          </button>
                          <button
                            type="button"
                            className={styles.link}
                            disabled={importing.has(key)}
                            title={tx("Fork into a new task")}
                            onClick={() =>
                              void forkExternalSession(
                                s.provider,
                                s.sessionId,
                                s.cwd ?? useProject.getState().project?.root ?? "",
                              ).catch(() => {})
                            }
                          >
                            <T>Fork</T>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </Popup>
        )}
      </div>
    </div>
  );
}
