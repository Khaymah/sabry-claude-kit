import { Suspense, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { PersonFormSheet, PersonSheet } from './PersonSheets';
import type { SheetDef } from './module';
import { MODULES } from './modules';
import { closeAllSheets, useSheets } from './sheets';

const DEFS: Record<string, SheetDef> = Object.assign({ person: { View: PersonSheet, views: 'person' }, personForm: { View: PersonFormSheet, edits: 'person' } }, ...MODULES.map((m) => m.sheets ?? {}));
const FRAMES = MODULES.flatMap((m) => (m.SheetFrame ? [m.SheetFrame] : []));

export function SheetHost() {
  const { pathname } = useLocation();
  const sheets = useSheets();
  useEffect(() => closeAllSheets, [pathname]);
  return sheets.map((sheet) => {
    const def = DEFS[sheet.kind];
    if (!def) return null;
    const view = <Suspense fallback={null}><def.View sheet={sheet} /></Suspense>;
    return <div key={sheet.key} className="contents">{FRAMES.reduce((inside, Frame) => <Frame sheet={sheet} def={def}>{inside}</Frame>, view)}</div>;
  });
}
