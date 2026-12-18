import { reviewEvents, reviewInboxItems } from '@kortix/db';
import { sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';

/**
 * Release expired inbox slots only. A separate source lifecycle owns closure,
 * branch retention, waiting tools and execution. Parallel workers claim disjoint
 * rows. A revision under edit or decision is left for the following sweep.
 */
export async function expireReviewInboxItems(): Promise<number> {
  const changed = await db.execute(sql`
    with due as (
      select r.id from ${reviewInboxItems} r
      join ${projectsView} p on p.project_id = r.project_id and p.account_id = r.account_id
      where p.metadata #> '{experimental,review_v2}' = 'true'::jsonb
        and r.kind in ('output', 'change_request') and r.risk = 'low'
        and r.phase in ('human_review', 'agent_review', 'changes_requested')
        and r.expires_at <= now()
      order by r.expires_at, r.id limit 100 for update of r skip locked
    ), retired as (
      update ${reviewInboxItems} r set phase = 'expired', outcome = 'expired', updated_at = now()
      from due where r.id = due.id returning r.id, r.current_revision
    )
    insert into ${reviewEvents} (item_id, revision, event_type)
    select id, current_revision, 'expired' from retired returning id
  `);
  return changed.length;
}
