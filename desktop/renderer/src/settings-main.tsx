// The Settings window's page: the shared @app-patterns/settings-react window over this app's schema and command registry, with the
// app's own Connection page and the update card in About. State and every action come from the main process through the preload.
import '@app-patterns/settings-react/settings.css';
import './settings-page.css';
import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SettingsWindow, type CustomPage, type SheetState } from '@app-patterns/settings-react';
import { SettingsUpdatesCard } from '@app-patterns/settings-react/updates';
import type { SectionRequest, SettingsBridge, SettingsView } from '@app-patterns/settings-electron';
import type { UpdateSnapshot } from '@app-patterns/updates';
import { MENU_DECLS, registry } from '../../shared/commands.ts';
import type { UpdatesApi } from '../../shared/ipc.ts';
import { ROW_HINTS, schema } from '../../shared/settings-schema.ts';
import { ConnectionPage } from './ConnectionPage.tsx';
import { updateActionsFor } from './updateActions.ts';

declare global { interface Window { attendwellUpdates: UpdatesApi; bridleSettings: SettingsBridge } }

type Opened = { section: string; sheet?: SheetState; retryImport?: () => void; n: number };

type ReadPhase = 'loading' | 'failed';
type ReadState<T> = { phase: ReadPhase } | { phase: 'ready'; value: T };
const root = document.getElementById('root')!;

function ReadStatus({ phase, loading, failure, retryLabel, onRetry }: {
  phase: ReadPhase; loading: string; failure: string; retryLabel: string; onRetry: () => void;
}): JSX.Element {
  const failed = phase === 'failed';
  return (
    <div className="aw-row between">
      <p role={failed ? 'alert' : 'status'} className={failed ? 'aw-bad' : undefined}>{failed ? failure : loading}</p>
      {failed && <button type="button" className="aw-btn" onClick={onRetry}>{retryLabel}</button>}
    </div>
  );
}

function SettingsApp(): JSX.Element {
  const bridge = window.bridleSettings;
  const updatesApi = window.attendwellUpdates;
  const [view, setView] = useState<ReadState<SettingsView>>({ phase: 'loading' });
  const [opened, setOpened] = useState<Opened>({ section: 'general', n: 0 });
  const [seenAt, setSeenAt] = useState(() => Date.now());
  const [update, setUpdate] = useState<ReadState<UpdateSnapshot>>({ phase: 'loading' });
  const requests = useRef<{ settings: () => void; update: () => void; importPick: SettingsBridge['importPick'] } | null>(null);

  useEffect(() => {
    let active = true;
    let viewRevision = 0;
    let updateRevision = 0;
    let sectionRevision = 0;

    const settingsPane = () => root.querySelector<HTMLElement>('.aw-settings[data-section]');
    const onManualSection = (changes: MutationRecord[]): void => {
      if (changes.length === 0) return;
      const pane = settingsPane();
      const section = pane?.dataset.section;
      if (!section || !changes.some((change) => change.target === pane)) return;
      sectionRevision++;
      setOpened((o) => ({ section, n: o.n }));
    };
    // SettingsWindow owns navigation. Its root reflects both sidebar and in-page section changes.
    const sectionObserver = new MutationObserver(onManualSection);
    sectionObserver.observe(root, { subtree: true, attributeFilter: ['data-section'] });
    const syncSection = () => onManualSection(sectionObserver.takeRecords());

    const pickImport = async (section: string, previewIn: 'pane' | 'window') => {
      syncSection();
      const revision = ++sectionRevision;
      const isCurrent = () => {
        syncSection();
        return active && revision === sectionRevision;
      };
      setOpened((o) => o.retryImport || o.sheet ? { section, n: o.n } : o);

      try {
        const picked = await bridge.importPick();
        if (!isCurrent() || !picked) return null;
        // An in-pane picker can open its own sheet and restore focus to its opener on Cancel.
        if (previewIn === 'pane') return picked;
        const sheet: SheetState = { kind: picked.preview.refused ? 'refused' : 'import', fileName: picked.fileName, preview: picked.preview };
        setOpened((o) => ({ section, sheet, n: o.n + 1 }));
      } catch {
        if (!isCurrent()) return null;
        const retryImport = () => {
          if (isCurrent()) void pickImport(section, 'window');
        };
        setOpened((o) => ({ ...o, retryImport }));
      }
      return null;
    };

    const open = (req: SectionRequest): void => {
      syncSection();
      setOpened((o) => ({ section: req.section, n: o.n + 1 }));
      if (req.action === 'import') void pickImport(req.section, 'window');
      else sectionRevision++;
    };

    const loadView = async (initial: boolean): Promise<void> => {
      const revision = ++viewRevision;
      setView({ phase: 'loading' });
      try {
        const value = await bridge.view();
        if (!active) return;
        if (revision === viewRevision) setView({ phase: 'ready', value });
        // A newer visit wins over any one-shot request returned with the view.
        syncSection();
        if (value.request && sectionRevision === 0) {
          open(initial ? value.request : { section: value.request.section });
        }
      } catch {
        if (active && revision === viewRevision) setView({ phase: 'failed' });
      }
    };

    const loadUpdate = async (): Promise<void> => {
      const revision = ++updateRevision;
      setUpdate({ phase: 'loading' });
      try {
        const value = await updatesApi.snapshot();
        if (active && revision === updateRevision) setUpdate({ phase: 'ready', value });
      } catch {
        if (active && revision === updateRevision) setUpdate({ phase: 'failed' });
      }
    };

    const offChanged = bridge.onChanged((value) => {
      viewRevision++;
      setView({ phase: 'ready', value });
    });
    const offSection = bridge.onSection(open);
    const offUpdate = updatesApi.onChanged((value) => {
      updateRevision++;
      setUpdate({ phase: 'ready', value });
    });
    requests.current = {
      settings: () => void loadView(false),
      update: () => void loadUpdate(),
      importPick: () => {
        const section = settingsPane()?.dataset.section;
        return section ? pickImport(section, 'pane') : null;
      },
    };

    // Wait for Strict Mode's effect replay before consuming the initial section request.
    queueMicrotask(() => {
      if (!active) return;
      void loadView(true);
      void loadUpdate();
    });
    return () => {
      active = false;
      requests.current = null;
      sectionObserver.disconnect();
      offChanged();
      offSection();
      offUpdate();
    };
  }, [bridge, updatesApi]);

  const actions = useMemo(() => updateActionsFor((a) => updatesApi.action(a), (v) => updatesApi.loadNotes(v), (version) => { void updatesApi.showNotes(version); }), [updatesApi]);
  const title = <div className="aw-settings-titlebar">Settings</div>;
  if (view.phase !== 'ready') {
    return (
      <>
        {title}
        <main className="aw-settings-startup">
          <div className="aw-card">
            <ReadStatus phase={view.phase} loading="Loading settings…" failure="Could not load settings." retryLabel="Retry settings" onRetry={() => requests.current?.settings()} />
          </div>
        </main>
      </>
    );
  }

  const settings = view.value;
  const updateCard = update.phase === 'ready' ? <SettingsUpdatesCard snapshot={update.value} actions={actions} /> : (
    <section className="aw-card">
      <h3>About and updates</h3>
      <div className="aw-row">
        <div>
          <b>{settings.appInfo.name}</b>
          <p>Version {settings.appInfo.version}</p>
        </div>
      </div>
      <ReadStatus phase={update.phase} loading="Loading update status…" failure="Could not load update status." retryLabel="Retry update status" onRetry={() => requests.current?.update()} />
    </section>
  );
  const customPages: CustomPage[] = [{ id: 'connection', label: 'Connection', icon: 'globe', render: () => <ConnectionPage /> }];
  return (
    <>
      {title}
      {opened.retryImport && (
        <div className="aw-row between aw-settings-import-status">
          <p role="alert" className="aw-bad">Could not open or preview a settings file for import.</p>
          <button type="button" className="aw-btn" onClick={opened.retryImport}>Retry import</button>
        </div>
      )}
      <SettingsWindow
        key={opened.n}
        className="aw-settings"
        schema={schema}
        state={settings.state}
        registry={registry}
        menus={MENU_DECLS}
        appInfo={settings.appInfo}
        actions={{ ...bridge, importPick: () => requests.current?.importPick() ?? null }}
        slots={settings.slots}
        rowHints={ROW_HINTS}
        customPages={customPages}
        updateCard={updateCard}
        changesSeenAt={seenAt}
        onChangesSeen={setSeenAt}
        initial={{ section: opened.section, ...(opened.sheet ? { sheet: opened.sheet } : {}) }}
      />
    </>
  );
}

createRoot(root).render(<StrictMode><SettingsApp /></StrictMode>);
