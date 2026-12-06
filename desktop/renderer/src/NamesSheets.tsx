// The name-list sheets (Paste names, Import names from a file) and Import iPad recovery file, as locked in names-paste,
// names-preview and recovery-import. The window shows what main previews; it never reads a file or writes the register itself.
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { Result, SheetAnswer } from '../../shared/ipc.ts';
import {
  addBlocked, addLabel, importTally, pasteTally, previewRows, recoveryLine, recoveryReason, resultText, sameNameText,
  type NamesMapping, type NamesPlan, type NamesSheetView, type RecoverySheetView, type TallyLine,
} from '../../shared/names-model.ts';
import { Icon } from './icons.tsx';
import { Sheet } from './SessionSheets.tsx';

type Answer = Promise<Result<SheetAnswer>>;
const asNames = (r: Result<SheetAnswer>): NamesSheetView | null => (r.ok && r.value && 'source' in r.value ? r.value : null);
const asRecovery = (r: Result<SheetAnswer>): RecoverySheetView | null => (r.ok && r.value && 'report' in r.value ? r.value : null);

const EMPTY_PASTE: NamesSheetView = { source: 'paste', filename: null, columns: null, mapping: null, plan: null, token: null, written: false, updateBookings: false, canUpdateBookings: false, error: null };
const TALLY_ICON: Record<TallyLine['tone'], string> = { good: 'user-check', info: 'users', warn: 'circle-alert', neutral: 'x' };

function Tally({ lines, variant }: { lines: TallyLine[]; variant: 'stack' | 'cards' }): JSX.Element {
  return (
    <div className={`tally ${variant}`}>
      {lines.map((t, i) => (
        <div key={i} className={`tally-line ${t.tone}`}><Icon name={TALLY_ICON[t.tone]} size={18} /><b>{t.figure}</b><span>{t.text}</span></div>
      ))}
    </div>
  );
}

function Notes({ view }: { view: NamesSheetView | null }): JSX.Element | null {
  const plan = view?.plan;
  const items: string[] = [];
  if (view?.error) items.push(view.error);
  if (view?.notice) items.push(view.notice);
  if (plan?.alreadyAdded) {
    const from = plan.alreadyAdded.filename ? ` from ${plan.alreadyAdded.filename}` : '';
    // Applying it again adds nobody; it can still change bookings, and then the replay is not "nothing".
    if (plan.counts.updated) items.push(`This list was already added${from}. Applying it again adds nobody; it only makes the booking changes shown.`);
    else if (view?.canUpdateBookings && !view.updateBookings) items.push(`This list was already added${from}. Adding it again adds nobody. Tick "Update booking status" to see whether it changes any bookings.`);
    else items.push(`This list was already added${from}. Adding it again changes nothing.`);
  }
  if (plan?.full) items.push(`The register holds up to 500 people; with this list it would hold ${plan.total}.`);
  return (
    <>
      {plan?.sameName.map((n) => <div key={n} className="warn-card" role="note"><Icon name="circle-alert" size={16} /><span><b>{n}</b>{sameNameText(n).slice(n.length)}</span></div>)}
      {items.map((t) => <div key={t} className="warn-card" role="alert"><Icon name="circle-alert" size={16} /><span>{t}</span></div>)}
    </>
  );
}

function Foot({ note, view, busy, onClose, onAdd }: { note: string; view: NamesSheetView | null; busy: boolean; onClose(): void; onAdd(): void }): JSX.Element {
  const blocked = addBlocked(view?.plan ?? null) ?? (view?.token ? null : 'Wait for the preview.');
  return (
    <>
      <span className="foot-note"><Icon name="lock" size={14} />{note}</span>
      <button type="button" className="btn" onClick={onClose}>Cancel</button>
      <button type="button" className="btn primary" disabled={busy || blocked !== null || !!view?.error} title={blocked ?? undefined} onClick={onAdd}>{addLabel(view?.plan ?? null)}</button>
    </>
  );
}

type PastePreview =
  | { kind: 'pending' }
  | { kind: 'failed'; error: string }
  | { kind: 'ready'; view: NamesSheetView | null };

/** Paste names: one person per line, a live tally on the right, nothing written until Add. */
export function PasteNamesSheet({ onPreview, onAdd, onWritten, onClose }: { onPreview(text: string): Answer; onAdd(token: string): Answer; onWritten(plan: NamesPlan | null): void; onClose(): void }): JSX.Element {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<PastePreview>({ kind: 'pending' });
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  const requestPreview = useCallback((input: string, wait: number): void => {
    const request = ++revision.current;
    clearTimeout(timer.current);
    setPreview({ kind: 'pending' });
    timer.current = setTimeout(async () => {
      let next: PastePreview;
      try {
        const result = await onPreview(input);
        next = result.ok ? { kind: 'ready', view: asNames(result) } : { kind: 'failed', error: result.error };
      } catch {
        next = { kind: 'failed', error: 'The preview could not be loaded. Try again.' };
      }
      if (request === revision.current) setPreview(next);
    }, wait);
  }, [onPreview]);

  useLayoutEffect(() => {
    requestPreview('', 0);
    return () => {
      // Retire the reply when the sheet leaves, including when another command replaces the overlay.
      ++revision.current;
      clearTimeout(timer.current);
    };
  }, [requestPreview]);

  const view = preview.kind === 'ready' ? preview.view : null;
  const shown = preview.kind === 'failed' ? { ...EMPTY_PASTE, error: preview.error } : view;
  const add = async (): Promise<void> => {
    if (busy || !view?.token || view.error || addBlocked(view.plan)) return;
    const request = revision.current;
    setBusy(true);
    let result: Result<SheetAnswer> | null;
    try {
      result = await onAdd(view.token);
    } catch {
      result = null;
    }
    if (request !== revision.current) return;
    setBusy(false);
    if (result && !result.ok) {
      setPreview({ kind: 'ready', view: { ...view, error: result.error } });
      return;
    }
    const next = result && asNames(result);
    if (!next) {
      setPreview({ kind: 'failed', error: 'Could not confirm whether the names were added. Retry the preview to check the register.' });
    } else if (next.written) {
      onWritten(next.plan);
    } else {
      // Main supplied a fresh preview when the register changed during Add.
      setPreview({ kind: 'ready', view: next });
    }
  };
  const plan = view?.plan ?? null;
  return (
    <Sheet label="Paste names" title="Paste names" icon="clipboard-paste" onClose={onClose} width={960}
      foot={<Foot note="Kept only on this laptop." view={shown} busy={busy || preview.kind === 'pending'} onClose={onClose} onAdd={() => void add()} />}>
      <div className="names-grid">
        <div className="field">
          <label htmlFor="names-text">One person per line. An email address after a comma is optional.</label>
          <textarea id="names-text" className="paste mono" value={text} readOnly={busy} spellCheck={false} onChange={(e) => {
            const input = e.target.value;
            setText(input);
            requestPreview(input, input ? 200 : 0);
          }} placeholder={'River Example, river@example.org\nMorgan Example'} />
        </div>
        <div className="names-side" aria-live="polite">
          <div className="lab">What will be added</div>
          {preview.kind === 'pending' ? <p className="none" role="status">Updating preview…</p>
            : plan ? <Tally variant="stack" lines={pasteTally(plan)} />
            : preview.kind === 'ready' ? <p className="none">Paste a list to see who will be added.</p> : null}
          <Notes view={shown} />
          {preview.kind === 'failed' ? <div><button type="button" className="btn" onClick={() => requestPreview(text, 0)}>Retry preview</button></div> : null}
        </div>
      </div>
    </Sheet>
  );
}

function ColumnSelect({ id, label, columns, value, none, onChange }: { id: string; label: string; columns: string[]; value: number | null; none: string; onChange(v: number | null): void }): JSX.Element {
  return (
    <label className="map-field" htmlFor={id}>
      <span>{label}</span>
      <select id={id} value={value === null ? '' : String(value)} onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}>
        <option value="">{none}</option>
        {columns.map((c, i) => <option key={i} value={i}>{c}</option>)}
      </select>
    </label>
  );
}

/** Import names from a file: column matching, the three figures, the rows that matter, nothing written until Add. */
export function ImportNamesSheet({ initial, onMap, onUpdateBookings, onAdd, onClose }: { initial: NamesSheetView; onMap(m: NamesMapping): Answer; onUpdateBookings(on: boolean): Answer; onAdd(token: string): Answer; onClose(): void }): JSX.Element {
  const [view, setView] = useState<NamesSheetView>(initial);
  const [busy, setBusy] = useState<'preview' | 'add' | null>(null);
  const intendedMapping = useRef(initial.mapping);
  const previewRevision = useRef(0);
  const columns = view.columns ?? [];
  const m = view.mapping;
  const split = m !== null && m.name === null && (m.first !== null || m.last !== null);

  const refreshPreview = async (request: () => Answer): Promise<void> => {
    const revision = ++previewRevision.current;
    const mapping = intendedMapping.current;
    setBusy('preview');
    setView((previous) => ({ ...previous, mapping, plan: null, token: null, notice: null, error: null }));
    try {
      const result = await request();
      if (revision !== previewRevision.current) return;
      const next = asNames(result);
      if (next) {
        intendedMapping.current = next.mapping;
        setView(next);
      } else if (!result.ok) {
        setView((previous) => ({ ...previous, error: result.error }));
      }
    } catch {
      if (revision === previewRevision.current) {
        setView((previous) => ({ ...previous, error: 'The preview could not be updated. Try again.' }));
      }
    } finally {
      if (revision === previewRevision.current) setBusy(null);
    }
  };

  const remap = (patch: Partial<NamesMapping>): void => {
    if (!intendedMapping.current || busy === 'add') return;
    const mapping = { ...intendedMapping.current, ...patch };
    intendedMapping.current = mapping;
    void refreshPreview(() => onMap(mapping));
  };

  const add = async (): Promise<void> => {
    if (busy || !view.token) return;
    setBusy('add');
    try {
      const result = await onAdd(view.token);
      if (!result.ok) { setView((previous) => ({ ...previous, error: result.error })); return; }
      const next = asNames(result);
      if (next && !next.written) {
        intendedMapping.current = next.mapping;
        setView(next);
      }
    } catch {
      setView((previous) => ({ ...previous, error: 'The names could not be added. Try again.' }));
    } finally {
      setBusy(null);
    }
  };
  const plan = view.plan;
  const shown = plan ? previewRows(plan) : null;
  return (
    <Sheet label="Import names" title={`Import names from ${view.filename ?? 'a file'}`} icon="file-up" onClose={onClose} width={1000}
      foot={<Foot note="Kept only on this laptop. AttendWell records the file name and its checksum, not a copy of the file." view={view} busy={busy !== null} onClose={onClose} onAdd={() => void add()} />}>
      {m ? (
        <fieldset className="map-row" aria-label="Columns" disabled={busy === 'add'}>
          <b>Columns</b>
          <label className="map-field" htmlFor="map-name">
            <span>Name from</span>
            <select id="map-name" value={split ? 'split' : m.name === null ? '' : String(m.name)}
              onChange={(e) => remap(e.target.value === 'split' ? { name: null, first: m.first ?? 0, last: m.last ?? Math.min(1, columns.length - 1) } : { name: e.target.value === '' ? null : Number(e.target.value), first: null, last: null })}>
              <option value="">Choose a column</option>
              {columns.map((c, i) => <option key={i} value={i}>{c}</option>)}
              {columns.length > 1 ? <option value="split">First name and last name columns</option> : null}
            </select>
          </label>
          {split ? <ColumnSelect id="map-first" label="First name from" columns={columns} value={m.first} none="None" onChange={(v) => remap({ first: v })} /> : null}
          {split ? <ColumnSelect id="map-last" label="Last name from" columns={columns} value={m.last} none="None" onChange={(v) => remap({ last: v })} /> : null}
          <ColumnSelect id="map-email" label="Email from" columns={columns} value={m.email} none="No email column" onChange={(v) => remap({ email: v })} />
          <ColumnSelect id="map-status" label="Booking status from" columns={columns} value={m.status} none="No status column" onChange={(v) => remap({ status: v })} />
          <ColumnSelect id="map-date" label="Date from" columns={columns} value={m.date} none="No date column" onChange={(v) => remap({ date: v })} />
          <label className="check"><input type="checkbox" checked={m.header} onChange={(e) => remap({ header: e.target.checked })} />First row is a header</label>
        </fieldset>
      ) : null}
      {view.canUpdateBookings ? (
        <label className="check update-bookings">
          <input type="checkbox" checked={view.updateBookings} disabled={busy !== null || view.written} onChange={(e) => { const on = e.target.checked; void refreshPreview(() => onUpdateBookings(on)); }} />
          Update booking status for people already in the register (matched by email, cancellations included). Check-ins are never changed.
        </label>
      ) : null}
      {plan ? <Tally variant="cards" lines={importTally(plan)} /> : null}
      {busy === 'preview' ? <p className="none" role="status">Updating preview…</p> : null}
      <Notes view={view} />
      {shown ? (
        <div className="preview-table" role="table" aria-label="Rows">
          <div className="pt-row head" role="row"><span>Row</span><span>Name</span><span>Email</span><span>Result</span></div>
          {shown.rows.map((r) => (
            <div key={r.row} role="row" className={`pt-row ${r.result}`}>
              <span>{r.row}</span><span className={r.name ? '' : 'none'}>{r.name || '(empty)'}</span><span className="mono">{r.email}</span>
              <span><span className={`res ${r.result}`}><Icon name={r.result === 'added' ? 'check' : r.result === 'skipped' ? 'x' : r.result === 'updated' ? 'refresh-cw' : 'users'} size={13} />{resultText(r)}</span></span>
            </div>
          ))}
          {shown.moreAdded > 0 ? <div className="pt-row more" role="row"><span /><span>and {shown.moreAdded} more {shown.moreAdded === 1 ? 'row' : 'rows'} added</span></div> : null}
          {shown.moreChanges > 0 ? <div className="pt-row more" role="row"><span /><span>and {shown.moreChanges} more booking {shown.moreChanges === 1 ? 'change' : 'changes'}</span></div> : null}
          {shown.moreOther > 0 ? <div className="pt-row more" role="row"><span /><span>and {shown.moreOther} more {shown.moreOther === 1 ? 'row' : 'rows'} not listed</span></div> : null}
        </div>
      ) : null}
    </Sheet>
  );
}

/** Import iPad recovery file: drop or choose the file, see what it would record, record it; the same file twice records nothing new. */
export function RecoverySheet({ onChoose, onDropPath, onImport, onClose, pathForFile }: { onChoose(): Answer; onDropPath(path: string): Answer; onImport(token: string): Answer; onClose(): void; pathForFile(f: File): string }): JSX.Element {
  const [view, setView] = useState<RecoverySheetView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const seq = useRef(0);
  const importing = useRef(false);
  const take = async (p: Answer, pickingFile: boolean): Promise<void> => {
    const n = ++seq.current;
    setBusy(true);
    const r = await p;
    if (n !== seq.current) return;
    setBusy(false);
    if (!r.ok) {
      if (pickingFile) setView(null);
      setError(r.error);
      return;
    }
    const v = asRecovery(r);
    if (v) { setView(v); setError(null); }
  };
  const startImport = async (): Promise<void> => {
    if (busy || importing.current || !view) return;
    importing.current = true;
    try { await take(onImport(view.token), false); }
    finally { importing.current = false; }
  };
  const pick = (pickFile: () => Answer): void => {
    if (!importing.current) void take(pickFile(), true);
  };
  const report = view?.report ?? null;
  const done = report?.written === true;
  const notable = report?.rows.filter((r) => r.outcome === 'review' || r.outcome === 'refused') ?? [];
  return (
    <Sheet label="Import iPad recovery file" title="Import iPad recovery file" icon="file-input" onClose={onClose} wide
      foot={done ? <button type="button" className="btn primary" onClick={onClose}>Done</button> : (
        <>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="button" className="btn primary" disabled={busy || !report || report.counts.recorded + report.counts.review === 0} onClick={() => void startImport()}>Import check-ins</button>
        </>
      )}>
      <div className={`dropzone ${over ? 'over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          const f = e.dataTransfer.files[0];
          if (!f) return;
          const path = pathForFile(f);
          if (path) pick(() => onDropPath(path));
        }}>
        <Icon name="file-input" size={30} />
        <span>Drop the file here, or <button type="button" className="btn small" disabled={busy} onClick={() => pick(onChoose)}>Choose file</button></span>
      </div>
      {error ? <div className="warn-card" role="alert"><Icon name="circle-alert" size={16} /><span>{error}</span></div> : null}
      {report && view ? (
        <div className={`result-card ${done ? 'done' : ''}`} role="status">
          <Icon name={done ? 'circle-check' : 'info'} size={20} />
          <div><b>{view.filename}</b><span>{recoveryLine(report)}</span>
            {report.deviceLabel ? <span className="none">From {report.deviceLabel}.</span> : null}
          </div>
        </div>
      ) : null}
      {notable.length ? (
        <ul className="recips">{notable.slice(0, 8).map((r, i) => <li key={`${r.opId}-${i}`}><b>{r.name}</b> <span className="none">{recoveryReason(r)}</span></li>)}</ul>
      ) : null}
      <p className="none">Importing the same file twice records nothing new.</p>
    </Sheet>
  );
}
