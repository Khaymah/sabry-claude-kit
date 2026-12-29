import { useTranslation } from 'react-i18next';
import type { StateSet } from '@/components/ops';
import { STAGE_TONE, TIER_TONE } from './look';
import { STAGES, TIERS } from './types';

export function useStates(): StateSet[] {
  const { t } = useTranslation();
  return [
    { id: 'stage', title: t('requests.stageTitle'), rows: STAGES.map((id) => ({ label: t(`requests.stage.${id}`), tone: STAGE_TONE[id], meaning: t(`requests.stageHelp.${id}.meaning`), next: t(`requests.stageHelp.${id}.next`) })) },
    { id: 'tier', title: t('requests.tierTitle'), rows: TIERS.map((id) => ({ label: t(`requests.tier.${id}`), tone: TIER_TONE[id], meaning: t(`requests.tierHelp.${id}.meaning`), next: t(`requests.tierHelp.${id}.next`) })) },
  ];
}
