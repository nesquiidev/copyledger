import type { EventType } from '@copyledger/core/types';
import type { BadgeTone } from '@/components/ui/Badge';

/** Couleur de la pastille de chaque type d'événement ; les ajustements, presque tout le flux, restent neutres (le bleu veut dire long). */
export const EVENT_TONE: Record<EventType, BadgeTone> = {
  OPEN: 'green', CLOSE: 'zinc', INCREASE: 'zinc', DECREASE: 'zinc', FLIP: 'fuchsia', LIQUIDATION: 'red',
  ENTER_TRACKING: 'zinc', EXIT_TRACKING: 'zinc',
};
