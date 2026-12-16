import { type JSX, type RefObject, type TargetedKeyboardEvent } from "preact";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  AUTONOMY_LEVELS,
  DEFAULT_AUTONOMY,
  parseDateTime,
  REPEAT_WEEKDAYS,
  TASK_SPEC_LIMITS,
  type RepeatPickKind,
  type AutonomyLevel,
  type DepAfter,
  type Machine,
  type TaskUntil,
} from "@seance/shared";
import { describeDecision, previewBlock, startNowItem } from "../decision-view.ts";
import type { AfterSheetView } from "../work-view.ts";
import {
  AUTONOMY_HINTS,
  AUTONOMY_LABELS,
  type Effort,
  type ModelPick,
  type NotBeforeChoice,
  type OptionSheet,
  type PersistedForm,
  type PreviewState,
  type SheetKind,
} from "../state.ts";
import { matchesFilter, splitMatch } from "../sheet-filter.ts";
import { completeSkill, matchSkills, promptSegments, skillIndex, skillToken } from "../skills.ts";
import { REPEAT_DRAFT, REPEAT_KIND_LABELS, WEEKDAY_LABELS, type RepeatDraft } from "../repeat-form.ts";
import {
  repoRows,
  seen,
  type AttachmentChip,
  type AttachmentsView,
  type OptionRow,
  type PickRow,
  type ViewModel,
} from "../view.ts";
import { DecisionCard, DecisionLineItem } from "./decision.tsx";
import { RepoRow, StarIcon } from "./repo-row.tsx";
import { AgentLogo } from "./icons.tsx";
import { Menu, MenuDivider, MenuItem, useMenu } from "./menu.tsx";
import { Seg } from "./seg.tsx";
import { dotClass, Sheet, SheetItem, SheetSetting, TileButton, TrashIcon, useSheetExit } from "./sheet.tsx";
import { SkillPicker, skillOptionId } from "./skill-picker.tsx";
import { Time } from "./timed.tsx";

const SKILL_LIST_ID = "skill-list";

const SHEET_TITLES: Record<SheetKind, string> = {
  machineAccount: "Where should it run?",
  repo: "Which repo?",
  modelEffort: "Which model, how much effort?",
  autonomy: "How much should it decide?",
  after: "Wait for which tasks?",
  requires: "Which traits must it have?",
  ref: "What is it for?",
  notBefore: "Not before when?",
  repeat: "Repeat how often?",
  more: "More options",
};

/** The quick choices on the Not before sheet: what is stored is the choice, resolved when the task is queued. */
const NOT_BEFORE_QUICK: readonly { readonly label: string; readonly choice: NotBeforeChoice }[] = [
  { label: "In 1 h", choice: { kind: "in", ms: 3_600_000 } },
  { label: "In 2 h", choice: { kind: "in", ms: 7_200_000 } },
  { label: "Tonight (21:00)", choice: { kind: "clock", hh: 21, mm: 0 } },
  { label: "Tomorrow morning (08:00)", choice: { kind: "tomorrow", hh: 8, mm: 0 } },
];

const WHEN_LABELS: Record<DepAfter, string> = { opened: "Opened", merged: "Merged", done: "Done" };

/**
 * What this screen can ask the app to do. A callback set rather than the store
 * itself: the sheets pick, the store decides what picking means — and in
 * particular it, not a component, owns the history push each layer needs to
 * keep Android back symmetrical.
 */
export interface PromptActions {
  readonly setPrompt: (prompt: string) => void;
  readonly clearPrompt: () => void;
  readonly undoClear: () => void;
  readonly openSettings: () => void;
  readonly openSheet: (sheet: SheetKind) => void;
  readonly toggleWorktree: () => void;
  readonly spawn: () => void;
  /** Queues as `spawn` does, then asks the leader to skip the queue for it. */
  readonly startNow: () => void;
  /** The placement preview came into view (the Queue menu opened, the card scrolled in): asks it again. */
  readonly previewLooked: () => void;
  readonly dismissLayer: () => void;
  readonly pickMachine: (deviceId: string | null) => void;
  readonly pickAccount: (accountId: string | null) => void;
  readonly removeMachine: (deviceId: string) => void;
  readonly selectRepo: (repo: string) => void;
  readonly toggleStar: (origin: string) => void;
  readonly rescan: () => void;
  /** With `effort`, picks both; without, the store keeps the effort where the model's agent offers it. */
  readonly setModel: (pick: ModelPick, effort?: Effort) => void;
  readonly setAutonomy: (autonomy: AutonomyLevel) => void;
  readonly addAfter: (taskId: string, after: DepAfter) => void;
  readonly removeAfter: (taskId: string) => void;
  readonly setUntil: (until: TaskUntil) => void;
  readonly toggleRequires: (trait: string) => void;
  /** Sets the next task's ref and its URL as typed (`creator.ref`, `creator.ref-url`). */
  readonly setRef: (ref: string, url: string) => void;
  /** Sets the not-before choice, or clears it with `null`. */
  readonly setNotBefore: (choice: NotBeforeChoice | null) => void;
  /** Sets the Repeat draft as typed, or turns Repeat off with `null`. */
  readonly setRepeat: (draft: RepeatDraft | null) => void;
  /** Picked, pasted or dropped files; the store applies the limits. */
  readonly addFiles: (files: readonly File[]) => void;
  readonly removeFile: (key: string) => void;
  readonly retryHeld: (taskId: string) => void;
  readonly discardHeld: (taskId: string) => void;
  readonly dismissHeldDropped: () => void;
}

/**
 * Grows the prompt to its text, as chat composers do; CSS caps it, past which it
 * scrolls. Height is cleared first so a shortened prompt shrinks back. While the
 * skill picker is open the field is one row, so it is left unsized.
 *
 * The mirror is sized with it: its `inset: 0` follows the field's box, which a
 * stretched card makes taller than the textarea, and a taller mirror scrolls less
 * far and draws lines the textarea clips. The momentary collapse clamps both the
 * textarea's scroll and the column's, so both are put back, or an edit mid-way
 * down a long prompt jumps.
 */
function fitPrompt(field: HTMLTextAreaElement, mirror: HTMLElement | null, compact: boolean): void {
  const column = field.closest(".column");
  const fieldTop = field.scrollTop;
  const columnTop = column?.scrollTop ?? 0;
  field.style.height = "";
  if (mirror !== null) mirror.style.height = "";
  if (!compact) {
    field.style.height = `${field.scrollHeight}px`;
    // The same height, under the same CSS cap: the cap moves with the keyboard, and a measured copy would go stale.
    if (mirror !== null) mirror.style.height = field.style.height;
  }
  field.scrollTop = fieldTop;
  if (column !== null) column.scrollTop = columnTop;
}

/** Only drags that carry files light the card up: a dragged text selection is the textarea's. */
function carriesFiles(event: DragEvent): boolean {
  return event.dataTransfer?.types.includes("Files") === true;
}

/**
 * A local preview of an image file, or the file glyph with its extension. An image
 * that decodes is a button: the keyboard's way into the preview, whose click the
 * chip handles as it does one anywhere else on it.
 */
function AttachmentThumb(props: {
  url: string | null;
  ext: string | null;
  name: string;
  onBroken: () => void;
}): JSX.Element {
  const { url, ext, name, onBroken } = props;
  if (url !== null) {
    return (
      <button type="button" className="attach-thumb attach-thumb-open" aria-label={`Preview ${name}`}>
        <img src={url} alt="" decoding="async" onError={onBroken} />
      </button>
    );
  }
  return (
    <span className="attach-thumb attach-thumb-file" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        width="18"
        height="18"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
        <path d="M14 3v5h5" />
      </svg>
      {ext !== null && <span className="attach-thumb-ext">{ext}</span>}
    </span>
  );
}

/**
 * An object URL for a picked file, living exactly as long as its user: made in an
 * effect, revoked on cleanup, so a remove, a queued task or leaving the screen frees it.
 */
function useObjectUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (blob === null) return;
    const made = URL.createObjectURL(blob);
    setUrl(made);
    return () => {
      URL.revokeObjectURL(made);
      setUrl(null);
    };
  }, [blob]);
  return url;
}

/**
 * One chip. An image the browser can't decode (HEIC on Chrome) falls back to the
 * glyph and opens no preview.
 */
function AttachmentChipItem(props: {
  file: AttachmentChip;
  removeLocked: boolean;
  onRemove: (key: string) => void;
  onPreview: (key: string) => void;
}): JSX.Element {
  const { file, removeLocked, onRemove, onPreview } = props;
  const made = useObjectUrl(file.image);
  const [broken, setBroken] = useState(false);
  const url = broken ? null : made;
  const classes = ["attach-chip"];
  if (file.failed) classes.push("attach-chip-failed");
  if (url !== null) classes.push("attach-chip-open");
  return (
    <li className={classes.join(" ")} onClick={url === null ? undefined : () => onPreview(file.key)}>
      <AttachmentThumb url={url} ext={file.ext} name={file.name} onBroken={() => setBroken(true)} />
      <span className="attach-text">
        <span className="attach-row">
          <span
            className="attach-name"
            // Set on the element, not as a prop: only a name the chip cuts gets a tooltip, and that is known at hover.
            onPointerEnter={(event) => {
              const node = event.currentTarget;
              node.title = node.scrollWidth > node.clientWidth ? file.name : "";
            }}
          >
            {file.name}
          </span>
          <button
            type="button"
            className="attach-remove"
            aria-label={`Remove ${file.name}`}
            disabled={removeLocked}
            onClick={(event) => {
              event.stopPropagation();
              onRemove(file.key);
            }}
          >
            ×
          </button>
        </span>
        <span className="attach-status">{file.status}</span>
      </span>
      {file.percent !== null && (
        <span
          className="attach-progress"
          role="progressbar"
          aria-label={`Uploading ${file.name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={file.percent}
        >
          <span className="attach-progress-fill" style={{ width: `${file.percent}%` }} />
        </span>
      )}
    </li>
  );
}

/**
 * A picked image at full size, from the file still held on the form: nothing is
 * fetched. A native modal dialog, as Settings is, for the inert page and for Escape
 * and Android's back arriving as `cancel`; it is no history layer, so `close` is the
 * one way out. Only ever an `<img>`: a picked SVG or HTML file opened as a document
 * would run in the app's origin.
 */
function AttachmentPreview(props: { name: string; image: Blob; onClose: () => void }): JSX.Element {
  const { name, image, onClose } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const url = useObjectUrl(image);

  useLayoutEffect(() => {
    const node = dialog.current;
    if (node === null) return;
    node.showModal();
    // Before removal, so focus goes back to where it was: the thumbnail, for a keyboard open.
    return () => node.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="attach-preview"
      aria-label={name}
      onClose={onClose}
      // The dialog sits inside the prompt card: a file dragged over the preview must not reach the card's drop.
      onDragOver={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={(event) => {
        // Anywhere but the picture closes: the backdrop, the margins around it, the ✕.
        if (!(event.target instanceof HTMLImageElement)) onClose();
      }}
    >
      <div className="attach-preview-head">
        <span className="attach-preview-name">{name}</span>
        <button type="button" className="sheet-close" aria-label="Close">
          ✕
        </button>
      </div>
      {/* A chip is clickable until its thumbnail's own error lands; an image that can't decode closes rather than showing broken. */}
      {url !== null && <img className="attach-preview-image" src={url} alt={name} decoding="async" onError={onClose} />}
    </dialog>
  );
}

/**
 * The prompt card's files, above the text: two-row chips with a thumbnail, the name
 * and remove on the first row, size and upload state on the second. Still listed
 * after attaching stops being offered (the leader changed under them), so they can
 * be removed. A click on an image's chip opens it at full size.
 */
function AttachmentChips(props: { view: AttachmentsView; onRemove: (key: string) => void }): JSX.Element | null {
  const { view, onRemove } = props;
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  if (view.files.length === 0 && view.notice === null) return null;
  // Looked up each render, so a file that left the form takes its preview with it.
  const previewed = view.files.find((file) => file.key === previewKey);
  return (
    <div className="attach">
      {view.files.length > 0 && (
        <ul className="attach-list" aria-label={view.summary ?? undefined}>
          {view.files.map((file) => (
            <AttachmentChipItem
              key={file.key}
              file={file}
              removeLocked={view.removeLocked}
              onRemove={onRemove}
              onPreview={setPreviewKey}
            />
          ))}
        </ul>
      )}
      {view.notice !== null && <p className="attach-notice">{view.notice}</p>}
      {previewed !== undefined && previewed.image !== null && (
        <AttachmentPreview
          key={previewed.key}
          name={previewed.name}
          image={previewed.image}
          onClose={() => setPreviewKey(null)}
        />
      )}
    </div>
  );
}

/** Tasks queued with the relay unreachable, waiting on this phone; a refused one offers a retry. */
function HeldList(props: {
  rows: ViewModel["held"];
  dropped: string | null;
  onRetry: (taskId: string) => void;
  onDiscard: (taskId: string) => void;
  onDismissDropped: () => void;
}): JSX.Element {
  return (
    <section className="held card" aria-label="Held on this phone">
      <p className="label">HELD ON THIS PHONE</p>
      {props.dropped !== null && (
        <div className="held-row" role="status">
          <span className="held-text">
            <span className="held-status held-status-err">{props.dropped}</span>
          </span>
          <span className="held-actions">
            <button type="button" className="held-action" onClick={props.onDismissDropped}>
              Dismiss
            </button>
          </span>
        </div>
      )}
      <ul className="held-list">
        {props.rows.map((row) => (
          <li key={row.taskId} className="held-row">
            <span className="held-text">
              <span className="held-title">{row.title}</span>
              <span className="held-sub mono">{row.repo}</span>
              <span className={row.failed ? "held-status held-status-err" : "held-status"}>{row.status}</span>
            </span>
            <span className="held-actions">
              {row.failed && (
                <button type="button" className="held-action" onClick={() => props.onRetry(row.taskId)}>
                  Retry
                </button>
              )}
              <button
                type="button"
                className="held-action"
                disabled={row.sending}
                onClick={() => props.onDiscard(row.taskId)}
              >
                Discard
              </button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The composer bar's paperclip, shown only while attaching is offered. The input stays
 * mounted regardless: returning from a slow pick (Android's multi-select) re-dials the
 * relay, `offered` drops from the socket's open until the leader re-verifies, and an input unmounted then
 * loses the pick's `change`.
 */
function AttachButton(props: {
  offered: boolean;
  locked: boolean;
  onAdd: (files: readonly File[]) => void;
}): JSX.Element {
  const { offered, locked, onAdd } = props;
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      {offered && (
        <button
          type="button"
          className="compose-attach"
          aria-label="Attach files"
          title="Attach files"
          disabled={locked}
          onClick={() => picker.current?.click()}
        >
          <svg
            viewBox="0 0 24 24"
            width="20"
            height="20"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l8-8" />
          </svg>
        </button>
      )}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const input = event.currentTarget;
          onAdd([...(input.files ?? [])]);
          // Cleared so picking the same file again still fires a change.
          input.value = "";
        }}
      />
    </>
  );
}

/**
 * The form's way to the options kept off the grid, full width under it. The count is drawn only, since the chips can be
 * scrolled out of view; the name carries it for a screen reader.
 */
function MoreButton(props: {
  set: number;
  onOpen: () => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
}): JSX.Element {
  const { set, onOpen, buttonRef } = props;
  return (
    <button
      ref={buttonRef}
      type="button"
      className="more-options card"
      aria-label={set > 0 ? `More options, ${set} set` : "More options"}
      onClick={onOpen}
    >
      <svg
        viewBox="0 0 24 24"
        width="20"
        height="20"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
        <circle cx="15" cy="7" r="2" />
        <circle cx="9" cy="17" r="2" />
      </svg>
      <span className="more-options-label">More options</span>
      {set > 0 && (
        <span className="more-options-count" aria-hidden="true">
          {set}
        </span>
      )}
      <span className="more-options-chevron" aria-hidden="true">
        ›
      </span>
    </button>
  );
}

/** The single store act that puts an option back to its default; an option without one (After, Requires) has no clear. */
function optionClear(actions: PromptActions, sheet: OptionSheet): (() => void) | null {
  switch (sheet) {
    case "autonomy":
      return () => actions.setAutonomy(DEFAULT_AUTONOMY);
    case "notBefore":
      return () => actions.setNotBefore(null);
    case "repeat":
      return () => actions.setRepeat(null);
    case "ref":
      return () => actions.setRef("", "");
    case "after":
    case "requires":
      return null;
  }
}

/** Every option set away from its default, under the prompt card: a tap opens its sheet, ✕ clears it where it can. */
function OptionChips(props: {
  chips: readonly OptionRow[];
  actions: PromptActions;
  moreButton: RefObject<HTMLButtonElement | null>;
}): JSX.Element | null {
  const { chips, actions, moreButton } = props;
  if (chips.length === 0) return null;
  return (
    <ul className="option-chips" aria-label="Options set">
      {chips.map((chip) => {
        const clear = optionClear(actions, chip.sheet);
        return (
          <li key={chip.sheet} className="option-chip">
            <button type="button" className="option-chip-open" onClick={() => actions.openSheet(chip.sheet)}>
              {chip.dot !== null && <span className={dotClass(chip.dot)} />}
              <span className="option-chip-name">{chip.name}:</span>{" "}
              <span className={chip.mono ? "option-chip-value option-chip-mono" : "option-chip-value"}>
                {chip.value}
              </span>
            </button>
            {clear !== null && (
              <button
                type="button"
                className="option-chip-clear"
                aria-label={`Clear ${chip.name}`}
                onClick={() => {
                  // The chip leaves the DOM with its focus; the More button is the one stop that stays.
                  moreButton.current?.focus({ preventScroll: true });
                  clear();
                }}
              >
                ×
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * CLEAR and UNDO share one slot in the prompt header, and it stays empty rather
 * than showing a greyed CLEAR: an action you cannot take is noise, and clearing
 * nothing is not an action.
 */
function PromptAction(props: {
  onClear: () => void;
  onUndo: () => void;
  prompt: string;
  undo: string | null;
}): JSX.Element | null {
  const { onClear, onUndo, prompt, undo } = props;
  if (undo !== null) {
    return (
      <button type="button" className="prompt-action prompt-action-undo" onClick={onUndo}>
        UNDO
      </button>
    );
  }
  if (prompt === "") return null;
  return (
    <button type="button" className="prompt-action" onClick={onClear}>
      CLEAR
    </button>
  );
}

function ActiveSheet(props: {
  actions: PromptActions;
  view: ViewModel;
  kind: SheetKind;
  autonomy: AutonomyLevel;
  notBefore: NotBeforeChoice | null;
  /** Derived while the After sheet is open, so the list is not rebuilt on every keystroke. */
  afterSheet: AfterSheetView | null;
  worktree: boolean;
  until: TaskUntil;
  /** True while the exit animation plays; the sheet is already popped from state. */
  closing: boolean;
  onExited: () => void;
}): JSX.Element {
  const {
    actions,
    view,
    kind,
    autonomy: selectedAutonomy,
    notBefore,
    afterSheet,
    worktree,
    until,
    closing,
    onExited,
  } = props;
  const close = actions.dismissLayer;

  if (kind === "after" && afterSheet !== null) {
    return (
      <AfterSheet
        actions={actions}
        view={view}
        sheet={afterSheet}
        until={until}
        closing={closing}
        onExited={onExited}
      />
    );
  }

  if (kind === "more") {
    // A row's sheet replaces this one (the store opens it over the same layer), so closing it returns to the form.
    return (
      <Sheet title={SHEET_TITLES.more} closing={closing} onExited={onExited} onClose={close}>
        {view.moreRows.map((row) =>
          row.sheet === "autonomy" ? (
            // Three short levels pick in place, as the theme does in Settings: no second sheet for one tap.
            <div key={row.sheet} className="sheet-item-seg">
              <div className="sheet-item sheet-item-seg-body">
                <span className="sheet-item-label">{row.name}</span>
                <Seg
                  label={row.name}
                  options={AUTONOMY_LEVELS}
                  value={selectedAutonomy}
                  render={(level) => AUTONOMY_LABELS[level]}
                  onChange={(level) => actions.setAutonomy(level)}
                />
                <span className="sheet-item-sub">{AUTONOMY_HINTS[selectedAutonomy]}</span>
              </div>
            </div>
          ) : (
            <SheetItem
              key={row.sheet}
              label={row.name}
              sub={row.value}
              subMono={row.mono}
              dot={row.dot}
              onClick={() => actions.openSheet(row.sheet)}
            />
          ),
        )}
      </Sheet>
    );
  }

  if (kind === "machineAccount") {
    return <MachineAccountSheet actions={actions} view={view} closing={closing} onExited={onExited} />;
  }

  if (kind === "repo") {
    return <RepoSheet actions={actions} view={view} worktree={worktree} closing={closing} onExited={onExited} />;
  }

  if (kind === "modelEffort") {
    return <ModelEffortSheet actions={actions} view={view} closing={closing} onExited={onExited} />;
  }

  if (kind === "autonomy") {
    return (
      <Sheet title={SHEET_TITLES.autonomy} closing={closing} onExited={onExited} onClose={close}>
        {AUTONOMY_LEVELS.map((level) => (
          <SheetItem
            key={level}
            label={AUTONOMY_LABELS[level]}
            sub={AUTONOMY_HINTS[level]}
            selected={level === selectedAutonomy}
            onClick={() => actions.setAutonomy(level)}
          />
        ))}
      </Sheet>
    );
  }

  if (kind === "notBefore") {
    return <NotBeforeSheet actions={actions} view={view} choice={notBefore} closing={closing} onExited={onExited} />;
  }

  if (kind === "requires") {
    const { choices, note } = view.requires;
    return (
      <Sheet title={SHEET_TITLES.requires} closing={closing} onExited={onExited} onClose={close}>
        {choices.map((choice) => (
          <SheetItem
            key={choice.name}
            label={choice.name}
            sub={choice.holders}
            mono
            selected={choice.selected}
            disabled={choice.disabled}
            onClick={() => actions.toggleRequires(choice.name)}
          />
        ))}
        {choices.length === 0 && <p className="sheet-note">No machine declares a trait.</p>}
        {note !== null && <p className="sheet-note">{note}</p>}
        <p className="sheet-note">
          The task runs only where one exclave declares every trait ticked. A machine declares its traits in its own
          config.json.
        </p>
      </Sheet>
    );
  }

  if (kind === "ref") {
    return <RefSheet actions={actions} view={view} closing={closing} onExited={onExited} />;
  }

  if (kind === "repeat") {
    return <RepeatSheet actions={actions} view={view} closing={closing} onExited={onExited} />;
  }

  return (
    <Sheet title={SHEET_TITLES.after} closing={closing} onExited={onExited} onClose={close}>
      {null}
    </Sheet>
  );
}

/**
 * One list of the Machine · Account sheet: a single-choice group under its own heading, one tab stop, arrow keys moving
 * focus. Arrows only focus, Space/Enter pick: a machine pick is not neutral (it resets an account the machine lacks and
 * drops a repo outside its scope, neither restored by moving back), so passing over a row must never pick it. Forget
 * buttons stay inside the group rather than behind `aria-owns`, which WebKit's VoiceOver honours unreliably.
 */
function PickList(props: {
  heading: string;
  rows: readonly PickRow[];
  onPick: (id: string | null) => void;
  onForget?: (id: string) => void;
  empty?: string | null;
}): JSX.Element {
  const { heading, rows, onPick, onForget, empty = null } = props;
  const headingId = useId();
  const group = useRef<HTMLDivElement>(null);
  const tabStop = rows.find((row) => row.selected && !row.disabled) ?? rows.find((row) => !row.disabled);
  const onKeyDown = (event: TargetedKeyboardEvent<HTMLDivElement>): void => {
    const step =
      event.key === "ArrowDown" || event.key === "ArrowRight"
        ? 1
        : event.key === "ArrowUp" || event.key === "ArrowLeft"
          ? -1
          : 0;
    if (step === 0 || group.current === null) return;
    const radios = [...group.current.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])')];
    const at = radios.findIndex((radio) => radio === document.activeElement);
    // A Forget button keeps its arrows: it is no radio.
    if (at === -1) return;
    event.preventDefault();
    radios[(at + step + radios.length) % radios.length]?.focus();
  };
  return (
    <div className="pick-list">
      <h3 className="label pick-heading" id={headingId}>
        {heading}
      </h3>
      <div role="radiogroup" aria-labelledby={headingId} ref={group} onKeyDown={onKeyDown}>
        {rows.map((row) => (
          <div className="pick-row" key={row.id ?? ""}>
            <button
              type="button"
              role="radio"
              aria-checked={row.selected}
              tabIndex={row === tabStop ? 0 : -1}
              disabled={row.disabled}
              className={row.selected ? "pick pick-selected" : "pick"}
              title={`${row.label} · ${row.sub}`}
              onClick={() => onPick(row.id)}
            >
              <span className={dotClass(row.dot)} />
              <span className="pick-text">
                <span className="pick-label">{row.label}</span>
                <span className="pick-sub">{row.sub}</span>
              </span>
            </button>
            {row.forgettable && row.id !== null && onForget !== undefined && (
              <button
                type="button"
                className="sheet-item-remove pick-forget"
                aria-label={`Forget ${row.label}`}
                onClick={() => {
                  if (row.id !== null) onForget(row.id);
                }}
              >
                <TrashIcon />
              </button>
            )}
          </div>
        ))}
      </div>
      {empty !== null && <p className="sheet-note pick-empty">{empty}</p>}
    </div>
  );
}

function MachineAccountSheet(props: {
  actions: PromptActions;
  view: ViewModel;
  closing: boolean;
  onExited: () => void;
}): JSX.Element {
  const { actions, view, closing, onExited } = props;
  const { machines, accounts } = view.machineAccountSheet;
  return (
    <Sheet
      title={SHEET_TITLES.machineAccount}
      closing={closing}
      onExited={onExited}
      onClose={actions.dismissLayer}
      footer={
        <button type="button" className="primary sheet-done" onClick={actions.dismissLayer}>
          Done
        </button>
      }
    >
      <div className="pick-lists">
        <PickList heading="Machine" rows={machines} onPick={actions.pickMachine} onForget={actions.removeMachine} />
        <PickList
          heading="Account"
          rows={accounts}
          onPick={actions.pickAccount}
          empty={accounts.length > 1 ? null : "No machine reports a signed-in account"}
        />
      </div>
    </Sheet>
  );
}

/** Each model's row: its name keeps the effort (where offered), a cell picks that effort with it; either closes. */
function ModelEffortSheet(props: {
  actions: PromptActions;
  view: ViewModel;
  closing: boolean;
  onExited: () => void;
}): JSX.Element {
  const { actions, view, closing, onExited } = props;
  const groupId = useId();
  return (
    <Sheet title={SHEET_TITLES.modelEffort} closing={closing} onExited={onExited} onClose={actions.dismissLayer}>
      {view.modelEffortSheet.map((group) => (
        <section key={group.agent} className="model-group" aria-labelledby={`${groupId}-${group.agent}`}>
          <h3 className="label model-heading" id={`${groupId}-${group.agent}`}>
            <AgentLogo kind={group.agent} size={9} className="model-heading-logo" />
            {group.label}
          </h3>
          {group.rows.map((row) => (
            <div
              key={row.pick.model}
              className="model-row"
              // One column per offered effort, the same in every row of the group, so the cells line up.
              style={{ gridTemplateColumns: `minmax(0, 1fr) repeat(${row.efforts.length}, 3.75rem)` }}
            >
              <button
                type="button"
                className={row.selected ? "model-name model-name-selected" : "model-name"}
                aria-current={row.selected ? "true" : undefined}
                onClick={() => actions.setModel(row.pick)}
              >
                {row.label}
              </button>
              {row.efforts.map((cell) => (
                <button
                  key={cell.effort}
                  type="button"
                  className={cell.selected ? "effort-cell effort-cell-selected" : "effort-cell"}
                  aria-label={`${row.label}, ${cell.label}`}
                  aria-current={cell.selected ? "true" : undefined}
                  onClick={() => actions.setModel(row.pick, cell.effort)}
                >
                  {cell.label}
                </button>
              ))}
            </div>
          ))}
        </section>
      ))}
    </Sheet>
  );
}

function RefSheet(props: {
  actions: PromptActions;
  view: ViewModel;
  closing: boolean;
  onExited: () => void;
}): JSX.Element {
  const { actions, view, closing, onExited } = props;
  const { ref, url, problem } = view.ref;
  return (
    <Sheet title={SHEET_TITLES.ref} closing={closing} onExited={onExited} onClose={actions.dismissLayer}>
      <label className="sheet-note">
        Ref
        <input
          type="text"
          className="rename-input"
          placeholder="linear:ENG-123"
          autoCapitalize="none"
          autoCorrect="off"
          spellcheck={false}
          maxLength={100}
          value={ref}
          aria-invalid={problem !== null}
          onInput={(event) => actions.setRef(event.currentTarget.value, url)}
        />
      </label>
      <label className="sheet-note">
        Ref URL
        <input
          type="url"
          className="rename-input"
          placeholder="https://linear.app/…"
          autoCapitalize="none"
          autoCorrect="off"
          spellcheck={false}
          value={url}
          aria-invalid={problem !== null}
          onInput={(event) => actions.setRef(ref, event.currentTarget.value)}
        />
      </label>
      {ref !== "" || url !== "" ? <SheetItem label="Clear" action onClick={() => actions.setRef("", "")} /> : null}
      <p className="sheet-note">
        {problem ??
          "The issue or PR this task is for, as source:id. Shown on its card and by get_queue; nothing reads the tracker."}
      </p>
    </Sheet>
  );
}

/** `datetime-local`'s value for `at`, in the phone's own zone. */
function localInputValue(at: number): string {
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function NotBeforeSheet(props: {
  actions: PromptActions;
  view: ViewModel;
  choice: NotBeforeChoice | null;
  closing: boolean;
  onExited: () => void;
}): JSX.Element {
  const { actions, view, choice, closing, onExited } = props;
  return (
    <Sheet title={SHEET_TITLES.notBefore} closing={closing} onExited={onExited} onClose={actions.dismissLayer}>
      {NOT_BEFORE_QUICK.map(({ label, choice: quick }) => (
        <SheetItem
          key={label}
          label={label}
          selected={JSON.stringify(choice) === JSON.stringify(quick)}
          onClick={() => actions.setNotBefore(quick)}
        />
      ))}
      <label className="sheet-note">
        Or pick a time
        <input
          type="datetime-local"
          value={choice?.kind === "at" ? localInputValue(choice.at) : ""}
          onInput={(event) => {
            // The picker's value has no zone: the phone's own, as the spec's `at` kind says.
            const at = parseDateTime(event.currentTarget.value, { requireOffset: false });
            actions.setNotBefore(at === null ? null : { kind: "at", at });
          }}
        />
      </label>
      {choice !== null && <SheetItem label="Clear" action onClick={() => actions.setNotBefore(null)} />}
      <p className="sheet-note">
        {choice === null
          ? "It starts as soon as it can."
          : `Not placed before ${view.notBeforeTile.value}. Start now is not offered while a time is set.`}
      </p>
    </Sheet>
  );
}

const REPEAT_KINDS: readonly RepeatPickKind[] = [
  "hours",
  "days",
  "daily",
  "weekdays",
  "weekly",
  "monthly-day",
  "monthly-nth",
  "cron",
  "rrule",
];

/** Which weekday of the month, as Monthly on a weekday offers it. */
const NTH_LABELS: readonly { readonly nth: number; readonly label: string }[] = [
  { nth: 1, label: "1st" },
  { nth: 2, label: "2nd" },
  { nth: 3, label: "3rd" },
  { nth: 4, label: "4th" },
  { nth: 5, label: "5th" },
  { nth: -1, label: "Last" },
];

const MONTH_DAYS: readonly string[] = [...Array.from({ length: 31 }, (_, i) => String(i + 1)), "-1"];

/** A note's lines as one paragraph, each ending in a full stop unless it already ends a sentence. */
function sentences(lines: readonly (string | null)[]): string {
  return lines
    .filter((line): line is string => line !== null)
    .map((line) => (/[.…]$/u.test(line) ? line : `${line}.`))
    .join(" ");
}

/**
 * The Repeat sheet (docs/triggers.md, "Clients"): a kind, its fields, and the first three runs the draft names, in
 * this device's zone. Each edit goes to the store as typed; the view converts it.
 */
function RepeatSheet(props: {
  actions: PromptActions;
  view: ViewModel;
  closing: boolean;
  onExited: () => void;
}): JSX.Element {
  const { actions, view, closing, onExited } = props;
  const { draft, runs, problem } = view.repeat;
  const set = (patch: Partial<RepeatDraft>): void => actions.setRepeat({ ...(draft ?? REPEAT_DRAFT), ...patch });
  const kind = draft?.kind ?? null;
  const unit = kind === "hours" ? "hours" : kind === "days" ? "days" : kind === "weekly" ? "weeks" : null;
  const timed = kind !== null && kind !== "hours" && kind !== "cron" && kind !== "rrule";
  const text = kind === "cron" ? draft?.cron : kind === "rrule" ? draft?.rrule : undefined;
  return (
    <Sheet title={SHEET_TITLES.repeat} closing={closing} onExited={onExited} onClose={actions.dismissLayer}>
      <label className="sheet-note">
        Repeat
        <select
          className="rename-input"
          value={kind ?? "off"}
          onChange={(event) => {
            const picked = REPEAT_KINDS.find((k) => k === event.currentTarget.value);
            actions.setRepeat(picked === undefined ? null : { ...(draft ?? REPEAT_DRAFT), kind: picked });
          }}
        >
          <option value="off">Off</option>
          {REPEAT_KINDS.map((k) => (
            <option key={k} value={k}>
              {REPEAT_KIND_LABELS[k]}
            </option>
          ))}
        </select>
      </label>
      {unit !== null && (
        <label className="sheet-note">
          Every how many {unit}
          <input
            type="text"
            inputMode="numeric"
            className="rename-input"
            maxLength={3}
            value={draft?.every ?? ""}
            onInput={(event) => set({ every: event.currentTarget.value })}
          />
        </label>
      )}
      {kind === "weekly" && (
        <div className="sheet-note repeat-days" role="group" aria-label="On which days">
          {REPEAT_WEEKDAYS.map((day) => {
            const days = draft?.days ?? [];
            const on = days.includes(day);
            return (
              <button
                key={day}
                type="button"
                className="repeat-day"
                aria-pressed={on}
                onClick={() => set({ days: on ? days.filter((d) => d !== day) : [...days, day] })}
              >
                {WEEKDAY_LABELS[day]}
              </button>
            );
          })}
        </div>
      )}
      {kind === "monthly-day" && (
        <label className="sheet-note">
          On day
          <select
            className="rename-input"
            value={draft?.monthDay ?? "1"}
            onChange={(event) => set({ monthDay: event.currentTarget.value })}
          >
            {MONTH_DAYS.map((d) => (
              <option key={d} value={d}>
                {d === "-1" ? "The last day" : d}
              </option>
            ))}
          </select>
        </label>
      )}
      {kind === "monthly-nth" && (
        <div className="repeat-pair">
          <label className="sheet-note">
            On the
            <select
              className="rename-input"
              value={String(draft?.nth ?? 1)}
              onChange={(event) => set({ nth: Number(event.currentTarget.value) })}
            >
              {NTH_LABELS.map(({ nth, label }) => (
                <option key={nth} value={String(nth)}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="sheet-note">
            Weekday
            <select
              className="rename-input"
              value={draft?.nthDay ?? "mo"}
              onChange={(event) => {
                const day = REPEAT_WEEKDAYS.find((d) => d === event.currentTarget.value);
                if (day !== undefined) set({ nthDay: day });
              }}
            >
              {REPEAT_WEEKDAYS.map((day) => (
                <option key={day} value={day}>
                  {WEEKDAY_LABELS[day]}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {timed && (
        <label className="sheet-note">
          At
          <input
            type="time"
            className="rename-input"
            value={draft?.at ?? ""}
            onInput={(event) => set({ at: event.currentTarget.value })}
          />
        </label>
      )}
      {text !== undefined && (
        <label className="sheet-note">
          {kind === "cron" ? "Cron expression" : "RRULE"}
          <input
            type="text"
            className="rename-input repeat-text"
            placeholder={kind === "cron" ? "0 9 * * 1-5" : "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO"}
            autoCapitalize="none"
            autoCorrect="off"
            spellcheck={false}
            value={text}
            aria-invalid={runs === null && text.trim() !== ""}
            onInput={(event) =>
              set(kind === "cron" ? { cron: event.currentTarget.value } : { rrule: event.currentTarget.value })
            }
          />
        </label>
      )}
      <p className="sheet-note">
        {kind === null
          ? "It runs once."
          : sentences([
              runs,
              problem,
              runs === null
                ? null
                : "The next run is queued when one finishes; cancelling any run ends the series. Times are this device's",
            ])}
      </p>
    </Sheet>
  );
}

/** Circular arrow, the stroke weight of the filter's magnifier beside it. */
function RescanIcon(): JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="M20 4v5h-5" />
    </svg>
  );
}

/** The filter text is component state; every open remounts the sheet (keyed by PromptScreen), so it starts empty. */
function RepoSheet(props: {
  actions: PromptActions;
  view: ViewModel;
  worktree: boolean;
  closing: boolean;
  onExited: () => void;
}): JSX.Element {
  const { actions, view, worktree, closing, onExited } = props;
  const [query, setQuery] = useState("");
  // The sheet remounts on every open, so this is the starred set at open: rows never move under a finger.
  const [first] = useState(() => view.stars.repos);
  const rows = repoRows(view.repos, first, view.stars.repos, view.repo?.origin ?? null).filter((row) =>
    matchesFilter(query, [row.label, row.origin]),
  );
  const menu = useMenu<HTMLElement>();
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const openStarMenu = (origin: string, anchor: HTMLElement): void => {
    setMenuFor(origin);
    menu.anchor.current = anchor;
    const panel = document.querySelector<HTMLElement>(`#${CSS.escape(menu.id)}`);
    if (panel !== null && !panel.matches(":popover-open")) panel.showPopover();
  };
  const { repoRescan } = view;
  const rescan = (
    <button
      type="button"
      className={repoRescan.scanning ? "sheet-search-action sheet-search-action-busy" : "sheet-search-action"}
      onClick={actions.rescan}
      disabled={repoRescan.disabled}
      aria-label={repoRescan.scanning ? "Rescanning all machines" : "Rescan all machines"}
      title="Rescan all machines"
    >
      <RescanIcon />
    </button>
  );
  return (
    <Sheet
      title={SHEET_TITLES.repo}
      closing={closing}
      onExited={onExited}
      onClose={() => {
        // Escape with the star menu open closes the menu alone.
        if (!menu.open) actions.dismissLayer();
      }}
      search={{ label: "Filter repos", query, onQuery: setQuery, action: rescan }}
      footer={
        <SheetSetting title="Fresh worktree" hint={view.worktreeHint} on={worktree} onToggle={actions.toggleWorktree} />
      }
    >
      {rows.map((row) => (
        <RepoRow
          key={row.origin}
          row={row}
          match={splitMatch(row.label, query)}
          offered={view.stars.offered}
          onPick={() => actions.selectRepo(row.origin)}
          onToggle={() => actions.toggleStar(row.origin)}
          onMenu={(anchor) => openStarMenu(row.origin, anchor)}
        />
      ))}
      {/* Always mounted: unmounting it while open hides it with no toggle event, leaving `menu.open` stuck true. */}
      <Menu menu={menu} label="Repository actions">
        {view.stars.offered && menuFor !== null && (
          <MenuItem
            label={view.stars.repos.includes(menuFor) ? "Unstar" : "Star"}
            icon={<StarIcon filled={view.stars.repos.includes(menuFor)} size={18} />}
            onClick={() => actions.toggleStar(menuFor)}
          />
        )}
      </Menu>
      {view.stars.note !== null && <p className="sheet-note">{view.stars.note}</p>}
      {view.stars.notice !== null && (
        <p className="sheet-note" role="status">
          {view.stars.notice}
        </p>
      )}
      {repoRescan.failure !== null && (
        <p className="sheet-note" role="status">
          {repoRescan.failure}
        </p>
      )}
      {view.repos.length === 0 ? (
        <p className="sheet-note">No clone with an origin is in scope of the pinned machine and account.</p>
      ) : (
        rows.length === 0 && (
          <p className="sheet-note" role="status">
            No repo matches that filter.
          </p>
        )
      )}
    </Sheet>
  );
}

/**
 * Each unfinished task as a row to tick; a ticked one shows when its edge
 * releases. `Done` is offered only to a leader that takes it, but a held one
 * stays selectable so it can be changed back.
 */
function AfterSheet(props: {
  actions: PromptActions;
  view: ViewModel;
  sheet: AfterSheetView;
  until: TaskUntil;
  closing: boolean;
  onExited: () => void;
}): JSX.Element {
  const { actions, view, sheet, until, closing, onExited } = props;
  const [query, setQuery] = useState("");
  const options = sheet.options.filter((option) => matchesFilter(query, [option.title, option.headline]));
  const reported = until === "reported";
  return (
    <Sheet
      title={SHEET_TITLES.after}
      closing={closing}
      onExited={onExited}
      onClose={actions.dismissLayer}
      search={{ label: "Filter tasks", query, onQuery: setQuery }}
      footer={
        <SheetSetting
          title="Settle this task on its done report"
          hint={view.reportedHint}
          on={reported}
          disabled={!view.reportedAvailable && !reported}
          onToggle={() => actions.setUntil(reported ? "merged" : "reported")}
        />
      }
    >
      {options.map((option) => {
        const { when } = option;
        const whens: readonly DepAfter[] =
          sheet.doneAvailable || when === "done" ? ["opened", "merged", "done"] : ["opened", "merged"];
        return (
          <div key={option.id}>
            <SheetItem
              label={option.title}
              match={splitMatch(option.title, query)}
              sub={option.headline}
              selected={when !== null}
              disabled={when === null && sheet.full}
              onClick={() => (when === null ? actions.addAfter(option.id, "opened") : actions.removeAfter(option.id))}
            />
            {when !== null && (
              <div className="after-when">
                <Seg
                  label={`When ${option.title} releases it`}
                  options={whens}
                  value={when}
                  render={(choice) => WHEN_LABELS[choice]}
                  onChange={(choice) => actions.addAfter(option.id, choice)}
                />
              </div>
            )}
          </div>
        );
      })}
      {sheet.options.length > 0 && options.length === 0 && (
        <p className="sheet-note" role="status">
          No task matches that filter.
        </p>
      )}
      {sheet.note !== null && <p className="sheet-note">{sheet.note}</p>}
      {sheet.full && <p className="sheet-note">A task waits on at most {TASK_SPEC_LIMITS.deps} others.</p>}
      <p className="sheet-note">
        Opened: it has a PR. Merged: its branch merged. Done: it is finished
        {sheet.doneAvailable ? "" : " (the scheduler's leader doesn't take this yet)"}.
      </p>
    </Sheet>
  );
}

/**
 * What `auto` would do with the form as it stands, before anything is queued
 * (DESIGN.md, PWA). Shown only while the form is on `auto`, and only where the
 * Queue button has no Start now menu to show it in (`PreviewBlock`).
 */
function PreviewCard(props: {
  preview: PreviewState | null;
  machines: readonly Machine[];
  now: number;
  onLooked: () => void;
}): JSX.Element | null {
  const { preview, machines, now, onLooked } = props;
  const card = useRef<HTMLDivElement>(null);
  const shown = preview !== null;
  // Below the tiles it is often under the fold: scrolled into view, it asks again, as the menu does on opening.
  useEffect(() => {
    const el = card.current;
    if (!shown || el === null || typeof IntersectionObserver === "undefined") return;
    let wasInView = false;
    const watch = new IntersectionObserver(([entry]) => {
      const inView = entry?.isIntersecting === true;
      if (inView && !wasInView) onLooked();
      wasInView = inView;
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [shown, onLooked]);
  if (preview === null) return null;
  const pending = preview.kind === "loading";
  const decision = preview.kind === "ok" ? preview.decision : pending ? preview.previous : undefined;
  if (decision !== undefined) {
    // Same tree for a re-ask as for its answer, so the card neither collapses nor closes its candidates.
    return (
      <div ref={card} className={pending ? "preview preview-pending" : "preview"} aria-busy={pending}>
        <DecisionCard
          summary={describeDecision(decision, machines, now, "would")}
          title="PLACEMENT PREVIEW"
          quota={false}
          age={seen(decision.at, now)}
        />
      </div>
    );
  }
  return (
    <div ref={card} className="preview">
      <section className="decision card" aria-label="PLACEMENT PREVIEW">
        <span className="label">PLACEMENT PREVIEW</span>
        <p className={preview.kind === "failed" ? "decision-headline decision-failed" : "decision-headline"}>
          {preview.kind === "failed" ? preview.message : "Asking the scheduler…"}
        </p>
      </section>
    </div>
  );
}

/**
 * The placement preview at the top of the Queue button's menu, above Start now:
 * no command, so nothing in it is focusable and roving focus passes it by. The
 * menu names the block and the chevron names the headline (`aria-describedby`,
 * computed from the node even while the menu is closed). The headline is the
 * one status region, so an answer landing while open is spoken and the ticking
 * age is not.
 */
function PreviewBlock(props: {
  id: string;
  preview: PreviewState;
  machines: readonly Machine[];
  now: number;
}): JSX.Element {
  const block = previewBlock(props.preview, props.machines, props.now);
  const decided = block.kind === "decided";
  // One tree for every kind, so a re-ask and its answer neither collapse nor move the menu and the headline's node
  // survives for its status role to announce a change. The role is on the headline alone: the age ticks and must
  // not be re-read. The group keeps the list and `<time>` legal inside `role="menu"`.
  return (
    <div
      id={props.id}
      className={decided && block.pending ? "menu-preview menu-preview-pending" : "menu-preview"}
      role="group"
      aria-label="PLACEMENT PREVIEW"
    >
      <span className="label">
        PLACEMENT PREVIEW
        {decided && (
          <span className="decision-age">
            {" "}
            · decided <Time moment={block.age} />
          </span>
        )}
      </span>
      <p
        id={previewHeadlineId(props.id)}
        className={block.kind === "failed" ? "decision-headline decision-failed" : "decision-headline"}
        role="status"
      >
        {decided ? block.headline : block.kind === "failed" ? block.message : "Asking the scheduler…"}
      </p>
      {decided && (block.others.length > 0 || block.more !== null) && (
        <ul className="decision-lines">
          {block.others.map((line) => (
            <DecisionLineItem key={line.id} line={line} quota={false} />
          ))}
          {block.more !== null && <li className="decision-omitted">{block.more}</li>}
        </ul>
      )}
    </div>
  );
}

const previewHeadlineId = (blockId: string): string => `${blockId}-headline`;

/**
 * The composer's Queue, split when the leader answers `run-now`: two sibling
 * buttons in one pill, never nested, so Tab reaches both and a press on one
 * never fires the other. Without `run-now` it is the one button, unchanged.
 */
function QueueButton(props: {
  view: ViewModel;
  preview: PreviewState | null;
  machines: readonly Machine[];
  now: number;
  onQueue: () => void;
  onStartNow: () => void;
  onPreviewLooked: () => void;
}): JSX.Element {
  const { button, startNow } = props.view;
  const face = (
    <button
      type="button"
      className={button.busy ? "primary primary-busy" : "primary"}
      disabled={!button.enabled}
      onClick={props.onQueue}
    >
      {button.label}
    </button>
  );
  if (!startNow) return face;
  return (
    <SplitQueueButton
      face={face}
      blocked={button.enabled ? null : button.label}
      busy={button.busy}
      preview={props.preview}
      machines={props.machines}
      now={props.now}
      pastPause={props.view.startNowPastPause}
      onStartNow={props.onStartNow}
      onPreviewLooked={props.onPreviewLooked}
    />
  );
}

/** Its own component so the menu's open state mounts and unmounts with the split: a popover removed while open fires no toggle. */
function SplitQueueButton(props: {
  face: JSX.Element;
  /** Why Queue is blocked (its own label), or null. The chevron stays openable then: the menu holds the preview. */
  blocked: string | null;
  busy: boolean;
  preview: PreviewState | null;
  machines: readonly Machine[];
  now: number;
  pastPause: boolean;
  onStartNow: () => void;
  onPreviewLooked: () => void;
}): JSX.Element {
  const { face, blocked, busy, preview, onPreviewLooked } = props;
  const menu = useMenu<HTMLDivElement>();
  // The menu is where the preview is read, so opening it asks again; the answer lands in the same block, which the
  // menu re-pins for on a height change rather than closing.
  useEffect(() => {
    if (menu.open) onPreviewLooked();
  }, [menu.open, onPreviewLooked]);
  const previewId = `${menu.id}-preview`;
  const item = blocked === null ? startNowItem(preview, props.pastPause) : { sub: blocked, enabled: false };
  return (
    <>
      <div ref={menu.anchor} className={busy ? "split split-busy" : "split"}>
        {face}
        <span className="split-divider" aria-hidden="true" />
        <button
          type="button"
          className="split-more"
          disabled={busy}
          popovertarget={menu.id}
          aria-label="More ways to start"
          aria-describedby={preview === null ? undefined : previewHeadlineId(previewId)}
          aria-haspopup="menu"
          aria-expanded={menu.open}
        >
          <svg
            className="split-chevron"
            viewBox="0 0 24 24"
            width="20"
            height="20"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
      </div>
      <Menu menu={menu} label="More ways to start" describedBy={preview === null ? undefined : previewId}>
        {preview !== null && (
          <>
            <PreviewBlock id={previewId} preview={preview} machines={props.machines} now={props.now} />
            <MenuDivider />
          </>
        )}
        <MenuItem
          label="Start now"
          icon={<StartNowIcon />}
          sub={item.sub}
          disabled={!item.enabled}
          onClick={props.onStartNow}
        />
      </Menu>
    </>
  );
}

function StartNowIcon(): JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3 6l8 6-8 6z" />
      <path d="M12 6l8 6-8 6z" />
    </svg>
  );
}

/** The prompt screen's title block; the app puts it in a header (the phone's fixed one, or the desk column's). */
export function PromptHeading(props: { meta: string }): JSX.Element {
  return (
    <div>
      <h1 className="header-title">Séance</h1>
      <p className="header-meta">{props.meta}</p>
    </div>
  );
}

export function PromptScreen(props: {
  actions: PromptActions;
  view: ViewModel;
  form: PersistedForm;
  autonomy: AutonomyLevel;
  notBefore: NotBeforeChoice | null;
  /** Text a CLEAR stashed; non-null for as long as UNDO is on offer. */
  promptUndo: string | null;
  sheet: SheetKind | null;
  machines: readonly Machine[];
  now: number;
  preview: PreviewState | null;
  /** The After sheet's list; non-null only while that sheet is open. */
  afterSheet: AfterSheetView | null;
}): JSX.Element {
  const { actions, view, form, autonomy, notBefore, promptUndo, sheet, machines, now, preview, afterSheet } = props;
  const [dropping, setDropping] = useState(false);
  const attachOffered = view.attachments.offered;
  const offline = view.machine !== null && !view.machine.connected;
  const [renderedSheet, sheetClosing, unmountSheet] = useSheetExit(sheet);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  // The list is derived only while its sheet is open; the exit animation still needs it.
  const lastAfterSheet = useRef(afterSheet);
  if (afterSheet !== null) lastAfterSheet.current = afterSheet;
  // Keys the sheet so a reopen during the exit animation remounts it: filter text, locked height and focus start over.
  const opens = useRef({ count: 0, wasOpen: false });
  if (sheet !== null && !opens.current.wasOpen) opens.current.count += 1;
  opens.current.wasOpen = sheet !== null;
  const moreButton = useRef<HTMLButtonElement>(null);
  // A sheet that replaces another one (More options -> a row) skips the enter animation: stable for that sheet's life.
  const shown = useRef<{ count: number; kind: SheetKind | null; swapped: boolean }>({
    count: 0,
    kind: null,
    swapped: false,
  });
  if (renderedSheet === null) shown.current = { count: 0, kind: null, swapped: false };
  else if (shown.current.kind !== renderedSheet || shown.current.count !== opens.current.count) {
    const swapped = shown.current.kind !== null && shown.current.count === opens.current.count;
    shown.current = { count: opens.current.count, kind: renderedSheet, swapped };
  }

  // A chip cleared from its own sheet takes the focus the sheet would have returned to; land on the More button.
  useEffect(() => {
    if (renderedSheet !== null) return;
    const active = document.activeElement;
    if (active === null || active === document.body) moreButton.current?.focus({ preventScroll: true });
  }, [renderedSheet]);

  // Open from the prompt text and caret, never focus: a tap on a row blurs the
  // textarea before its click lands on some browsers, and a focus-driven picker
  // would be gone by then. Escape hides it until the prompt next changes.
  const skills = useMemo(() => skillIndex(machines), [machines]);
  // Read against the prompt it was taken from: text written from elsewhere
  // (UNDO, "Reuse this prompt", a reload) leaves the browser's caret at the end.
  const [caret, setCaret] = useState<{ prompt: string; at: number | null }>(() => ({
    prompt: form.prompt,
    at: form.prompt.length,
  }));
  const caretAt = caret.prompt === form.prompt ? caret.at : form.prompt.length;
  const token = skillToken(form.prompt, caretAt);
  const query = token?.query ?? null;
  const readCaret = (): void => {
    const field = promptInput.current;
    if (field === null) return;
    const prompt = field.value;
    const at = field.selectionStart === field.selectionEnd ? field.selectionStart : null;
    setCaret((prev) => (prev.prompt === prompt && prev.at === at ? prev : { prompt, at }));
  };
  // Arrow keys, taps and IME moves all end here; the element-level events below
  // cover browsers that fire selectionchange on the document only for some of them.
  useEffect(() => {
    const onSelection = (): void => {
      if (document.activeElement === promptInput.current) readCaret();
    };
    document.addEventListener("selectionchange", onSelection);
    return () => document.removeEventListener("selectionchange", onSelection);
  }, []);
  const [dismissed, setDismissed] = useState<{ prompt: string; start: number } | null>(null);
  // Escape hides only until the next edit or another token: once either
  // differs, forget it, or coming back to the same text would stay hidden.
  // The caret stepping off the token (null) keeps it, so stepping back stays hidden.
  if (dismissed !== null && (dismissed.prompt !== form.prompt || (token !== null && dismissed.start !== token.start))) {
    setDismissed(null);
  }
  const pickerOpen = token !== null && skills.length > 0 && dismissed === null;
  const matches = useMemo(
    () => (pickerOpen && query !== null ? matchSkills(skills, query) : []),
    [pickerOpen, query, skills],
  );
  // Reset to the top on every query change (render-time, no effect), so editing
  // away and back never restores an old highlight; clamped if the list shrinks.
  const [cursor, setCursor] = useState<{ query: string | null; index: number }>({ query, index: 0 });
  if (cursor.query !== query) setCursor({ query, index: 0 });
  const active = cursor.query === query && cursor.index < matches.length ? cursor.index : 0;
  // A textarea can't style a run of its own text, so the highlight is painted
  // by a mirror behind it (same box and metrics, text drawn there instead) that
  // follows its scroll. The scroll event covers user scrolling; the layout
  // effect covers an edit that moves the caret without one.
  const segments = promptSegments(form.prompt, skills, pickerOpen && token !== null ? token : null);
  const promptBackdrop = useRef<HTMLDivElement>(null);
  const tokenAnchor = useRef<HTMLElement>(null);
  const syncBackdrop = (): void => {
    if (promptBackdrop.current === null || promptInput.current === null) return;
    promptBackdrop.current.scrollTop = promptInput.current.scrollTop;
  };
  // A pick rewrites the value, which puts the browser's caret at the end;
  // it belongs after the inserted space, set once the new value is in the DOM.
  const pendingCaret = useRef<{ prompt: string; caret: number } | null>(null);
  useLayoutEffect(() => {
    const field = promptInput.current;
    const pending = pendingCaret.current;
    if (field !== null && pending !== null && field.value === pending.prompt) {
      pendingCaret.current = null;
      field.setSelectionRange(pending.caret, pending.caret);
    }
    if (field !== null) fitPrompt(field, promptBackdrop.current, pickerOpen);
    // Collapsing to one row keeps the scroll offset clamped to the last line,
    // not the caret's, so a token edited mid-prompt would be off view: scroll
    // to where the mirror draws it.
    const anchor = tokenAnchor.current;
    if (pickerOpen && field !== null && anchor !== null) {
      const top = anchor.offsetTop;
      const bottom = top + anchor.offsetHeight;
      if (top < field.scrollTop) field.scrollTop = top;
      else if (bottom > field.scrollTop + field.clientHeight) field.scrollTop = bottom - field.clientHeight;
    }
    syncBackdrop();
  }, [form.prompt, pickerOpen, token?.start]);
  // A rewrap stales the fitted height: a width change (window, column layout) or
  // a web font landing after the first fit. Width only, since the fit itself
  // changes the height and would otherwise observe its own write.
  useEffect(() => {
    const field = promptInput.current;
    if (field === null) return;
    const refit = (): void => {
      fitPrompt(field, promptBackdrop.current, pickerOpen);
      syncBackdrop();
    };
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === width) return;
      width = field.clientWidth;
      refit();
    });
    observer.observe(field);
    document.fonts.addEventListener("loadingdone", refit);
    return () => {
      observer.disconnect();
      document.fonts.removeEventListener("loadingdone", refit);
    };
  }, [pickerOpen]);
  const pickSkill = (name: string): void => {
    if (token === null) return;
    const next = completeSkill(form.prompt, token, name);
    pendingCaret.current = next;
    setCaret({ prompt: next.prompt, at: next.caret });
    actions.setPrompt(next.prompt);
    promptInput.current?.focus();
  };
  const pickerKey = (event: TargetedKeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!pickerOpen || event.isComposing) return false;
    if (event.key === "Escape") {
      if (token !== null) setDismissed({ prompt: form.prompt, start: token.start });
      return true;
    }
    // With nothing to pick the prompt goes as typed: Enter is a newline and
    // Cmd/Ctrl+Enter still spawns.
    if (matches.length === 0 || query === null) return false;
    const plain = !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey);
    if (plain && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const step = event.key === "ArrowDown" ? 1 : -1;
      setCursor({ query, index: (active + step + matches.length) % matches.length });
      return true;
    }
    // Cmd/Ctrl+Enter falls through to spawn, Shift+Enter to a newline.
    const pick =
      (event.key === "Enter" && !(event.metaKey || event.ctrlKey || event.shiftKey)) ||
      (event.key === "Tab" && !event.shiftKey);
    if (pick) {
      const name = matches[active];
      if (name !== undefined) pickSkill(name);
      return true;
    }
    return false;
  };

  // CLEAR leaves nothing to type into, so it drops focus (and the keyboard with
  // it); UNDO hands the field straight back. Focusing before the restore lands
  // leaves the caret at the end of the text, ready to keep writing.
  const clearPrompt = (): void => {
    actions.clearPrompt();
    promptInput.current?.blur();
  };
  const undoClear = (): void => {
    promptInput.current?.focus();
    // Same text as before the CLEAR, so the stale caret would still match it.
    if (promptUndo !== null) setCaret({ prompt: promptUndo, at: promptUndo.length });
    actions.undoClear();
  };

  return (
    <>
      <div
        className="column column-last"
        onKeyDown={(event) => {
          // Cmd/Ctrl+Enter starts from any control on the page (prompt, tile, button), not only the
          // prompt. An open sheet or menu is its own context, so the key stays theirs there.
          if (event.defaultPrevented || event.isComposing) return;
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
          if (renderedSheet !== null) return;
          if (event.target instanceof Element && event.target.closest("[popover]") !== null) return;
          if (!view.button.enabled) return;
          event.preventDefault();
          actions.spawn();
        }}
      >
        <div
          className={dropping ? "prompt-card card prompt-card-drop" : "prompt-card card"}
          onDragOver={(event) => {
            if (!carriesFiles(event)) return;
            // Cancelled even when attaching isn't offered: an uncancelled file drop navigates away from the PWA.
            event.preventDefault();
            setDropping(true);
          }}
          onDragLeave={(event) => {
            // Leaving for a child is still inside the card.
            if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
            setDropping(false);
          }}
          onDrop={(event) => {
            setDropping(false);
            if (!carriesFiles(event)) return;
            event.preventDefault();
            // Not gated on `offered`, which drops during a re-dial; the status line says if they can't go.
            actions.addFiles([...(event.dataTransfer?.files ?? [])]);
          }}
        >
          <div className="prompt-head">
            <span className="label" id="prompt-label">
              PROMPT
            </span>
            <PromptAction onClear={clearPrompt} onUndo={undoClear} prompt={form.prompt} undo={promptUndo} />
          </div>
          <AttachmentChips view={view.attachments} onRemove={actions.removeFile} />
          <div
            className={pickerOpen ? "prompt-field prompt-field-compact" : "prompt-field"}
            onClick={(event) => {
              // A stretched card leaves the field taller than the fitted textarea; a tap
              // on that blank stretch is still a tap on the prompt.
              const input = promptInput.current;
              if (event.target !== event.currentTarget || input === null) return;
              input.focus();
              input.setSelectionRange(input.value.length, input.value.length);
            }}
          >
            <div ref={promptBackdrop} className="prompt-input prompt-backdrop" aria-hidden="true">
              {segments.map((segment) => {
                const ref = segment.anchor ? tokenAnchor : undefined;
                if (segment.skill) {
                  return (
                    <mark key={segment.start} ref={ref} className="prompt-skill">
                      {segment.text}
                    </mark>
                  );
                }
                return segment.anchor ? (
                  <span key={segment.start} ref={ref}>
                    {segment.text}
                  </span>
                ) : (
                  segment.text
                );
              })}
              {/* A trailing newline adds no line box in a div; the textarea gives it one. */}
              {form.prompt.endsWith("\n") && " "}
            </div>
            <textarea
              ref={promptInput}
              className="prompt-input prompt-text"
              onScroll={syncBackdrop}
              rows={pickerOpen ? 1 : undefined}
              aria-labelledby="prompt-label"
              aria-autocomplete="list"
              aria-controls={pickerOpen && matches.length > 0 ? SKILL_LIST_ID : undefined}
              aria-activedescendant={
                pickerOpen && matches.length > 0 ? skillOptionId(SKILL_LIST_ID, active) : undefined
              }
              placeholder="Describe the work — or leave it blank and start empty."
              value={form.prompt}
              onInput={(event) => {
                actions.setPrompt(event.currentTarget.value);
                readCaret();
              }}
              onPaste={(event) => {
                // A screenshot pastes as a file with no text; text keeps its normal paste.
                const files = [...(event.clipboardData?.files ?? [])];
                if (files.length === 0) return;
                if (event.clipboardData?.getData("text/plain") === "") event.preventDefault();
                actions.addFiles(files);
              }}
              onKeyUp={readCaret}
              onClick={readCaret}
              onPointerUp={readCaret}
              onSelect={readCaret}
              onKeyDown={(event) => {
                if (pickerKey(event)) event.preventDefault();
              }}
            />
          </div>
          {pickerOpen && query !== null && (
            <SkillPicker id={SKILL_LIST_ID} query={query} items={matches} active={active} onPick={pickSkill} />
          )}
          <div className="compose-bar">
            <AttachButton offered={attachOffered} locked={view.attachments.addLocked} onAdd={actions.addFiles} />
            <QueueButton
              view={view}
              preview={view.previewShown ? preview : null}
              machines={machines}
              now={now}
              onQueue={actions.spawn}
              onStartNow={actions.startNow}
              onPreviewLooked={actions.previewLooked}
            />
          </div>
        </div>

        <OptionChips chips={view.optionChips} actions={actions} moreButton={moreButton} />

        {view.formStatus !== null && <p className="compose-status">{view.formStatus}</p>}

        {view.banner !== null &&
          (view.banner.opensSettings ? (
            <button
              type="button"
              className={view.banner.tone === "err" ? "banner card banner-err" : "banner card"}
              onClick={actions.openSettings}
            >
              <span className="banner-rule" />
              <span className="banner-text">
                <span className="banner-title">{view.banner.title}</span>
                <span className="banner-body">{view.banner.body}</span>
              </span>
              <span className="banner-chevron" aria-hidden="true">
                ›
              </span>
            </button>
          ) : (
            <div className={view.banner.tone === "err" ? "banner card banner-err" : "banner card"}>
              <span className="banner-rule" />
              <span className="banner-text">
                <span className="banner-title">{view.banner.title}</span>
                <span className="banner-body">{view.banner.body}</span>
              </span>
            </div>
          ))}

        {(view.held.length > 0 || view.heldDropped !== null) && (
          <HeldList
            rows={view.held}
            dropped={view.heldDropped}
            onRetry={actions.retryHeld}
            onDiscard={actions.discardHeld}
            onDismissDropped={actions.dismissHeldDropped}
          />
        )}

        <div className="grid prompt-grid">
          <TileButton
            tile={view.machineAccountTile}
            offline={offline}
            onClick={() => actions.openSheet("machineAccount")}
          />
          <TileButton tile={view.modelEffortTile} onClick={() => actions.openSheet("modelEffort")} />
          <TileButton tile={view.repoTile} onClick={() => actions.openSheet("repo")} />
        </div>

        <MoreButton set={view.optionChips.length} onOpen={() => actions.openSheet("more")} buttonRef={moreButton} />

        {view.ignoredNote !== null && <p className="ignored-note">{view.ignoredNote}</p>}

        {view.previewCard && (
          <PreviewCard preview={preview} machines={machines} now={now} onLooked={actions.previewLooked} />
        )}
      </div>

      {renderedSheet !== null && (
        <div className={shown.current.swapped ? "sheet-swap sheet-swap-in" : "sheet-swap"}>
          <ActiveSheet
            // The kind too: a More options row swaps sheets in place, and the next one must mount afresh (focus, scroll).
            key={`${opens.current.count}:${renderedSheet}`}
            actions={actions}
            view={view}
            kind={renderedSheet}
            autonomy={autonomy}
            notBefore={notBefore}
            afterSheet={lastAfterSheet.current}
            worktree={view.worktree}
            until={form.until}
            closing={sheetClosing}
            onExited={unmountSheet}
          />
        </div>
      )}
    </>
  );
}
