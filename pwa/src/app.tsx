import type { SessionViewEvent, SessionViewOp } from "@seance/shared";
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { HeaderMenu } from "./components/header-menu.tsx";
import { FleetHeading, FleetScreen } from "./components/fleet.tsx";
import { WorkHeading, WorkScreen, type OlderActions } from "./components/work.tsx";
import { RelaySettings } from "./components/relay-dot.tsx";
import { Settings } from "./components/settings.tsx";
import { PromptHeading, PromptScreen, type PromptActions } from "./components/prompt-screen.tsx";
import { VerdictView } from "./components/verdict.tsx";
import { WorkDrawer, WorkToggle } from "./components/work-toggle.tsx";
import type { PushClient } from "./push.ts";
import { readRelayUrl } from "./relay/keys.ts";
import { deriveArchivist, deriveCloseSheet, deriveDrainSheet, deriveFleet, type DrainInputs } from "./fleet-view.ts";
import { deriveOlder } from "./older-view.ts";
import { archiveCharts } from "./state.ts";
import { deriveAfterSheet, deriveWork, type SessionDigestTarget } from "./work-view.ts";
import "./screen.css";
import type { Store } from "./store.ts";
import { screenKey, TransitionRunner, visibleFocus } from "./transition.ts";
import { deriveDrainAvailability, deriveView, type AppState } from "./view.ts";
import { WIDE_QUERY } from "./wide.ts";

export function App(props: { store: Store; push: PushClient }): JSX.Element {
  const { store, push } = props;
  const state = useStoreState(store);
  const { screen, settings: settingsOpen } = screenKey(state);
  const actions = usePromptActions(store);
  const olderActions = useOlderActions(store);
  const wide = useWide(store);
  // One object for the store's life: the panel's lease effect keys on it, so a new one per render would reopen it.
  const sessionView = useMemo(
    () => ({
      request: (target: SessionDigestTarget, op: SessionViewOp, lease: string) => store.sessionView(target, op, lease),
      listen: (target: SessionDigestTarget, lease: string, listener: (event: SessionViewEvent) => void) =>
        store.onSessionView(target, lease, listener),
    }),
    [store],
  );
  // Here, not in the store: the header's count and the Work screen's banner both open it, and it holds nothing to keep.
  const [limitsOpen, setLimitsOpen] = useState(false);

  useEffect(() => store.attach(), [store]);

  useEffect(() => {
    // Back closes a sheet, leaves settings, or leaves the verdict; without this
    // it exits the app, which on Android is the primary dismissal gesture.
    const onPopState = (): void => store.onPopState();
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [store]);

  const now = Date.now();
  // A local const: the verdict callbacks close over it, so a button acts on the verdict it was rendered with.
  const verdict = state.verdict;
  const view = deriveView(state, now);

  const formOrVerdict =
    verdict !== null ? (
      <VerdictView
        // A followed task is keyed on its id, so refreshes update the mounted
        // verdict (its stages animate) instead of remounting it. Every other
        // verdict stays keyed on the object, so a new one mounts fresh with its
        // entrance. transition.ts's screenKey mirrors this key.
        key={verdict.kind === "queued" ? `queued:${verdict.task.id}` : verdict}
        verdict={verdict}
        machines={state.relay.machines}
        aliases={state.accounts.aliases}
        now={now}
        onWork={wide && state.workColumn ? undefined : () => store.openWork()}
        waitingNote={view.autoAvailability.note}
        startNowRefusal={state.startNowRefusal}
        onRetry={() => store.retrySpawn(verdict)}
        onAnother={() => store.startAnother()}
        onBack={() => store.dismissLayer()}
      />
    ) : (
      <PromptScreen
        actions={actions}
        view={view}
        form={state.form}
        autonomy={state.autonomy}
        notBefore={state.notBefore}
        promptUndo={state.promptUndo}
        sheet={state.sheet}
        machines={state.relay.machines}
        now={now}
        preview={state.preview}
        afterSheet={state.sheet === "after" ? deriveAfterSheet(state, now) : null}
      />
    );
  // One toggle, leading whichever heading is leftmost: Work's own while it shows, else the screen's beside it.
  const workShown = wide ? state.workColumn : state.work;
  const workToggle = (
    <WorkToggle shown={workShown} attention={view.workAttention} onToggle={() => store.toggleWork()} />
  );
  const prompt = (): Pane => ({
    // The verdict is a full screen of its own, with no header.
    heading: verdict === null ? <PromptHeading meta={view.meta} /> : null,
    body: formOrVerdict,
  });
  const work = (): Pane => {
    const workView = deriveWork(state, now);
    return {
      heading: (
        <WorkHeading summary={workView.summary} onLimits={workView.limit === null ? null : () => setLimitsOpen(true)} />
      ),
      body: (
        <WorkScreen
          view={workView}
          notice={state.workNotice}
          onDismissNotice={() => store.dismissWorkNotice()}
          pausing={state.pausing}
          discarding={state.discarding}
          limitsOpen={limitsOpen}
          limiting={state.limiting}
          onOpenLimits={() => setLimitsOpen(true)}
          onCloseLimits={() => setLimitsOpen(false)}
          onSetLimit={(fleet) => {
            // Closed at once: a refusal is the screen's notice, as a pause's is.
            setLimitsOpen(false);
            void store.setSessionLimit(fleet);
          }}
          focusedTask={visibleFocus(state)}
          onFocused={() => store.clearFocus()}
          onCancel={(id) => void store.cancelTask(id)}
          onMarkDone={(id) => void store.markDone(id)}
          onRunNow={(id) => void store.runNow(id)}
          onContinue={(id) => void store.continueTask(id)}
          onPass={(id) => void store.passTask(id)}
          onFollowUp={(id) => store.followUp(id)}
          onCloseSession={(target) => store.closeSession(target.deviceId, target.pane)}
          onRenameSession={(deviceId, pane, session, text) => store.renameSession(deviceId, pane, session, text)}
          onReadSessionDigest={(target) => store.readSessionDigest(target)}
          onReply={(target, id, text) => store.ownerReply(target, id, text)}
          sessionView={sessionView}
          labelling={state.labelling}
          onOpenLabel={(id) => store.openLabel(id)}
          onStopRepeating={(id) => void store.stopRepeating(id)}
          onCloseLabel={() => store.closeLabel()}
          onLabel={(id, label) => store.labelTask(id, label)}
          onPause={() => void store.pauseQueue()}
          onResume={(account) => void store.resumeQueue(account)}
          onDiscard={() => void store.discardUnreadable()}
          older={deriveOlder(state, now)}
          olderActions={olderActions}
        />
      ),
    };
  };
  // A modal dialog rather than a screen: full-screen on a phone, centred over
  // the columns on a desk.
  const settings = settingsOpen && (
    <SettingsDialog key="settings" wide={wide} onDismiss={actions.dismissLayer}>
      <main className={wide ? "screen stage-panel" : "screen stage-panel screen-layer-host"}>
        <Settings
          relayUrl={readRelayUrl()}
          relayLine={view.relayLine}
          relayState={view.relayState}
          connected={state.relay.status === "open"}
          closeStyle={wide ? "close" : "back"}
          onDismiss={actions.dismissLayer}
          onReconnect={() => store.reconnect()}
          push={push}
        />
      </main>
    </SettingsDialog>
  );
  const drainInputs = (): DrainInputs => ({
    passes: deriveDrainAvailability(state.relay),
    tasks: state.queueView?.kind === "ok" ? state.queueView.tasks : null,
    sessions: state.sessions,
  });
  const fleet = (): Pane => {
    const fleetView = deriveFleet(
      state.relay.machines,
      now,
      state.relay.scheduler,
      state.accounts.aliases,
      state.relay.fleetQuota,
      archiveCharts(state.relay.archivist, state.accounts.nameable),
      state.relay.status === "open",
      drainInputs(),
      state.queueView?.kind === "ok" ? state.queueView.holds : null,
    );
    return {
      heading: (
        <FleetHeading
          relayLine={view.relayLine}
          relayState={view.relayState}
          settled={state.relay.registrySettled}
          scheduler={fleetView.scheduler}
        />
      ),
      body: (
        <FleetScreen
          view={fleetView}
          archivist={deriveArchivist(state.relay.archivist, state.archiveStatus, now)}
          settled={state.relay.registrySettled}
          history={state.history}
          accounts={state.accounts}
          availability={state.availability}
          custodian={state.custodian}
          onCustodian={(deviceId, request) => void store.custodianControl(deviceId, request)}
          closeSheet={(machine, soft) => deriveCloseSheet(machine, drainInputs(), state.relay.scheduler, soft)}
          drainSheet={(machine) => deriveDrainSheet(machine, drainInputs())}
          machines={state.relay.machines}
          onReadDrain={(deviceId) => store.readDrain(deviceId)}
          onOpenSession={(row) => {
            // A notification's sequence (`openDeepLink`): the mark first, so the screen finds it as it opens.
            store.focusTask(row);
            store.openWork();
          }}
          onSetOpen={(deviceId, open, close) => void store.setMachineOpen(deviceId, open, close)}
          accountOpen={state.accountOpen}
          pausing={state.pausing}
          onSetAccountOpen={(accountId, open) => void store.setAccountOpen(accountId, open)}
          onShowHistory={(target, range) => void store.showHistory(target, range)}
          onHideHistory={() => store.hideHistory()}
          onOpenRename={(accountId) => store.openAccountRename(accountId)}
          onCloseRename={() => store.closeAccountRename()}
          onRename={(accountId, text) => store.renameAccount(accountId, text)}
        />
      ),
    };
  };

  // Settings stays a layer, a dialog over the columns; queue and fleet no
  // longer need to be one.
  if (wide) {
    const form = prompt();
    const fleetPane = fleet();
    // Derived only while its column shows.
    const tasks = state.workColumn ? work() : null;
    // Work, prompt, fleet: the session list left of the composer, as other agent tools lay it out.
    return (
      <div className={state.workColumn ? "desk" : "desk desk-work-hidden"}>
        {tasks !== null && (
          <main key="work" className="screen desk-col">
            <header className="header">
              {workToggle}
              <div className="heading">{tasks.heading}</div>
            </header>
            {tasks.body}
          </main>
        )}
        <main key="form" className="screen desk-col screen-base-host">
          {form.heading !== null && (
            <header className="header">
              {!state.workColumn && workToggle}
              <div className="heading">{form.heading}</div>
            </header>
          )}
          {form.body}
        </main>
        <main key="fleet" className="screen desk-col">
          <header className="header">
            <div className="heading">{fleetPane.heading}</div>
            {/* The rightmost column, so the settings pill sits in its header. */}
            <div className="header-actions">
              <RelaySettings state={view.relayState} onClick={actions.openSettings} />
            </div>
          </header>
          {fleetPane.body}
        </main>
        {settings}
      </div>
    );
  }

  // One header for the two peer screens, outside the keyed body, so its menu
  // never re-mounts and a switch fades only what changed (screen.css, `switch`).
  // Only the current screen's body renders: a view transition's old screen is a
  // snapshot. Under Settings the page is hidden rather than unmounted, so the
  // push captures it giving way and closing Settings finds it as it was.
  const pane = screen === "fleet" ? fleet() : prompt();
  return (
    <div className="stage">
      <main className="screen stage-panel screen-base-host" hidden={settingsOpen}>
        {pane.heading !== null && (
          <header className="header phone-header">
            {workToggle}
            <div key={screen} className="heading">
              {pane.heading}
            </div>
            <div className="header-actions">
              <HeaderMenu
                state={view.relayState}
                current={screen}
                onPrompt={() => store.showPrompt()}
                onFleet={() => store.openFleet()}
                onSettings={actions.openSettings}
              />
            </div>
          </header>
        )}
        <div key={screen} className="screen phone-body">
          {pane.body}
        </div>
      </main>
      {/* Not under Settings: a dialog shown later would stand over it, and the drawer opens beneath (a link). */}
      <WorkDrawer open={state.work && !settingsOpen} onDismiss={() => store.toggleWork()}>
        {() => {
          const tasks = work();
          return (
            <>
              <header className="header phone-header">
                {workToggle}
                <div className="heading">{tasks.heading}</div>
              </header>
              <div className="screen phone-body">{tasks.body}</div>
            </>
          );
        }}
      </WorkDrawer>
      {settings}
    </div>
  );
}

/** One screen as the app frames it: its header's title block, an optional header control, and the body. */
interface Pane {
  readonly heading: JSX.Element | null;
  readonly body: JSX.Element;
}

/** Tracks the desktop breakpoint and tells the store, which then reads the queue for a column nobody opened. */
function useWide(store: Store): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE_QUERY).matches);
  useLayoutEffect(() => {
    const media = window.matchMedia(WIDE_QUERY);
    const sync = (): void => setWide(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  useEffect(() => store.setWide(wide), [store, wide]);
  return wide;
}

/**
 * Settings' layer in a native modal dialog: the top layer makes the page behind
 * it inert and turns Escape — and Android's back, which Chrome routes to an open
 * modal before history — into `cancel`. That is cancelled and sent through the
 * store as a history pop, so every way out takes the same path.
 */
function SettingsDialog(props: { wide: boolean; onDismiss: () => void; children: ComponentChildren }): JSX.Element {
  const { wide, onDismiss, children } = props;
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const node = dialog.current;
    if (node === null) return;
    node.showModal();
    // Before removal, so focus goes back to the button that opened it.
    return () => node.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      // On a desk the dialog itself is the transition's layer, so its border and shadow move with the panel.
      className={wide ? "layer-dialog layer-modal screen-layer-host" : "layer-dialog layer-full"}
      aria-label="Settings"
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
      onClick={(event) => {
        // The panel fills the dialog, so only a backdrop click lands on it.
        if (wide && event.target === event.currentTarget) onDismiss();
      }}
    >
      {children}
    </dialog>
  );
}

/**
 * The store's own methods are unbound prototype members, so each one is wrapped
 * here rather than handed over directly. Memoized on the store so the spawn
 * screen's props stay referentially stable across the renders every keystroke
 * causes.
 */
function usePromptActions(store: Store): PromptActions {
  return useMemo(
    () => ({
      setPrompt: (prompt) => store.setPrompt(prompt),
      clearPrompt: () => store.clearPrompt(),
      undoClear: () => store.undoClear(),
      openSettings: () => store.openSettings(),
      openSheet: (sheet) => store.openSheet(sheet),
      toggleWorktree: () => store.toggleWorktree(),
      spawn: () => void store.spawn(),
      startNow: () => void store.startNow(),
      previewLooked: () => store.previewLooked(),
      dismissLayer: () => store.dismissLayer(),
      pickMachine: (deviceId) => store.pickMachine(deviceId),
      pickAccount: (accountId) => store.pickAccount(accountId),
      removeMachine: (deviceId) => store.removeMachine(deviceId),
      selectRepo: (repo) => store.selectRepo(repo),
      toggleStar: (origin) => store.toggleStar(origin),
      rescan: () => void store.rescan(),
      setModel: (model, effort) => store.setModel(model, effort),
      setAutonomy: (autonomy) => store.setAutonomy(autonomy),
      addAfter: (taskId, after) => store.addAfter(taskId, after),
      removeAfter: (taskId) => store.removeAfter(taskId),
      setUntil: (until) => store.setUntil(until),
      toggleRequires: (trait) => store.toggleRequires(trait),
      setRef: (ref, url) => store.setRef(ref, url),
      setNotBefore: (choice) => store.setNotBefore(choice),
      setRepeat: (draft) => store.setRepeat(draft),
      addFiles: (files) => store.addFiles(files),
      removeFile: (key) => store.removeFile(key),
      retryHeld: (taskId) => store.retryHeld(taskId),
      discardHeld: (taskId) => store.discardHeld(taskId),
      dismissHeldDropped: () => store.dismissHeldDropped(),
    }),
    [store],
  );
}

/** The Work screen's Older acts, wrapped and memoized as `usePromptActions` is. */
function useOlderActions(store: Store): OlderActions {
  return useMemo(
    () => ({
      toggle: () => store.toggleOlder(),
      search: (title) => store.searchOlder(title),
      openSheet: (sheet) => store.openOlderSheet(sheet),
      closeSheet: () => store.closeOlderSheet(),
      pick: (pick) => store.pickOlder(pick),
      clear: () => store.clearOlderFilters(),
      loadMore: () => store.loadOlder(),
    }),
    [store],
  );
}

/**
 * Stands in for React's useSyncExternalStore, which preact/hooks has no
 * equivalent of. Preact defers a setState render to a microtask but never
 * renders concurrently, so there is still no torn read to guard; the only gap
 * is a notification landing between render and effect attach, which the offer
 * inside the effect closes.
 *
 * Every store change goes through the transition runner, which is why screen
 * motion starts here rather than in click handlers: closes arrive by popstate
 * and verdicts by the network. `apply` resolves once Preact has committed the
 * DOM (children's layout effects, the dialog's showModal among them, run
 * before this one's), which is the promise a view transition's update
 * callback returns.
 */
function useStoreState(store: Store): AppState {
  const [snap, setSnap] = useState(() => ({ state: store.getState(), seq: 0 }));
  // A list, not one slot: an instant apply landing in the same render must not
  // leave a transition's commit to its backstop.
  const committed = useRef<(() => void)[]>([]);

  useLayoutEffect(() => {
    const waiting = committed.current;
    committed.current = [];
    for (const resolve of waiting) resolve();
  }, [snap.seq]);

  useEffect(() => {
    const apply = (state: AppState): Promise<void> =>
      new Promise<void>((resolve) => {
        committed.current.push(resolve);
        // seq forces a render even for an identical state, so the promise always settles.
        setSnap((current) => ({ state, seq: current.seq + 1 }));
        // Backstop for a render that throws or is dropped: the browser would
        // otherwise hold the screen frozen until its own update timeout.
        setTimeout(resolve, 100);
      });
    const runner = new TransitionRunner<AppState>(screenKey(store.getState()), {
      start: typedViewTransitions()
        ? (options) => document.startViewTransition({ update: options.update, types: options.types })
        : undefined,
      reducedMotion: () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      hidden: () => document.visibilityState === "hidden",
      apply,
    });
    const offer = (): void => {
      const state = store.getState();
      runner.offer(state, screenKey(state));
    };
    offer();
    return store.subscribe(offer);
  }, [store]);

  return snap.state;
}

/**
 * One test for both things screen.css relies on: the object form of
 * startViewTransition and the type selectors ship together. A browser with
 * only the Level 1 callback form gets an instant swap rather than the
 * browser's unstyled default crossfades.
 */
function typedViewTransitions(): boolean {
  return typeof CSS !== "undefined" && CSS.supports("selector(:active-view-transition-type(x))");
}
