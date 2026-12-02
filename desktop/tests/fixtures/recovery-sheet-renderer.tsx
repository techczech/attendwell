import { createRoot } from 'react-dom/client';
import { RecoverySheet } from '../../renderer/src/NamesSheets.tsx';
import type { Result, SheetAnswer } from '../../shared/ipc.ts';

export type RecoveryAction = 'choose' | 'drop' | 'import';
declare const recoveryAction: (action: RecoveryAction, value?: string) => Promise<Result<SheetAnswer>>;

const container = document.body.appendChild(document.createElement('div'));
createRoot(container).render(<RecoverySheet
  onChoose={() => recoveryAction('choose')}
  onDropPath={(path) => recoveryAction('drop', path)}
  onImport={(token) => recoveryAction('import', token)}
  onClose={() => undefined}
  pathForFile={(file) => file.name}
/>);
