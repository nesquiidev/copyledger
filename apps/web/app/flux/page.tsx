import { listRecentEvents } from '@copyledger/core/db';
import { LiveFeed } from '@/components/LiveFeed';
import { getDb } from '@/lib/db';

export const dynamic = 'force-dynamic';

export default function FluxPage() {
  return <LiveFeed initial={listRecentEvents(getDb(), 200)} title="Flux en direct" />;
}
