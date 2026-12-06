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

type Opened = { section: string; sheet?: SheetState; n: number };

type ReadPhase = 'loading' | 'failed';
type ReadState<T> = { phase: ReadPhase } | { phase: 'ready'; value: T };

function ReadStatus({ phase, loading, failure, onRetry }: {
  phase: ReadPhase; loading: string; failure: string; onRetry: () => void;
}): JSX.Element {
  const failed = phase === 'failed';
  return (
    <div className="aw-row between">
      <p role={failed ? 'alert' : 'status'} className={failed ? 'aw-bad' : undefined}>{failed ? failure : loading}</p>
      {failed && <button type="button" className="aw-btn" onClick={onRetry}>Retry</button>}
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
  const retry = useRef<{ settings: () => void; update: () => void } | null>(null);

  useEffect(() => {
    let active = true;
    let viewRevision = 0;
    let updateRevision = 0;
    let sectionRevision = 0;

    const open = async (req: SectionRequest): Promise<void> => {
      const revision = ++sectionRevision;
      let sheet: SheetState | undefined;
      if (req.action === 'import') {
        const picked = await Promise.resolve().then(() => bridge.importPick()).catch(() => null);
        if (picked) sheet = { kind: picked.preview.refused ? 'refused' : 'import', fileName: picked.fileName, preview: picked.preview };
      }
      if (active && revision === sectionRevision) {
        setOpened((o) => ({ section: req.section, ...(sheet ? { sheet } : {}), n: o.n + 1 }));
      }
    };

    const loadView = async (initial: boolean): Promise<void> => {
      const revision = ++viewRevision;
      setView({ phase: 'loading' });
      try {
        const value = await bridge.view();
        if (!active) return;
        if (revision === viewRevision) setView({ phase: 'ready', value });
        // A live section request wins over any one-shot request returned with the view.
        if (value.request && sectionRevision === 0) {
          void open(initial ? value.request : { section: value.request.section });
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
    const offSection = bridge.onSection((req) => void open(req));
    const offUpdate = updatesApi.onChanged((value) => {
      updateRevision++;
      setUpdate({ phase: 'ready', value });
    });
    retry.current = { settings: () => void loadView(false), update: () => void loadUpdate() };

    // Wait for Strict Mode's effect replay before consuming the initial section request.
    queueMicrotask(() => {
      if (!active) return;
      void loadView(true);
      void loadUpdate();
    });
    return () => {
      active = false;
      retry.current = null;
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
            <ReadStatus phase={view.phase} loading="Loading settings…" failure="Could not load settings." onRetry={() => retry.current?.settings()} />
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
      <ReadStatus phase={update.phase} loading="Loading update status…" failure="Could not load update status." onRetry={() => retry.current?.update()} />
    </section>
  );
  const customPages: CustomPage[] = [{ id: 'connection', label: 'Connection', icon: 'globe', render: () => <ConnectionPage /> }];
  return (
    <>
      {title}
      <SettingsWindow
        key={opened.n}
        className="aw-settings"
        schema={schema}
        state={settings.state}
        registry={registry}
        menus={MENU_DECLS}
        appInfo={settings.appInfo}
        actions={bridge}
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

createRoot(document.getElementById('root')!).render(<StrictMode><SettingsApp /></StrictMode>);
