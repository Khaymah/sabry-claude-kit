import type { ComponentType, ReactNode } from 'react';
import type { NavItemDef } from '@/components/layout';
import type { PageSkeletonProps } from '@/components/skeleton';
import type { LoadedPage } from '@/lib/retryLazy';
import type { DataSet, ImportTarget } from './datasets';
import type { OpenSheet } from './sheets';

export interface ModulePage extends NavItemDef {
  section: string;
  sectionLabelKey: string;
  Component: LoadedPage<object>;
  skeleton?: PageSkeletonProps;
}

export interface SheetDef {
  View: ComponentType<{ sheet: OpenSheet }>;
  edits?: string;
  views?: string;
}

export interface AppModule {
  id: string;
  pages?: ModulePage[];
  sheets?: Record<string, SheetDef>;
  datasets?: DataSet[];
  targets?: ImportTarget[];
  Gate?: ComponentType<{ children: ReactNode }>;
  TopBar?: ComponentType;
  Account?: ComponentType;
  Overlay?: ComponentType;
  SheetFrame?: ComponentType<{ sheet: OpenSheet; def: SheetDef; children: ReactNode }>;
}
