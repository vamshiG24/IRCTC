const { catalogKey } = require('../../shared/catalog');

function createCatalogPublisher({pool,send,logger}) {
  async function publishPending({limit=20}={}) {
    let processed=0;
    for(let index=0;index<limit;index++) {
      const client=await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL statement_timeout = '5s'");
        const {rows:[row]}=await client.query(`SELECT e.* FROM admin_outbox_events e
          WHERE e.published_at IS NULL AND e.next_attempt_at <= NOW()
            AND NOT EXISTS (SELECT 1 FROM admin_outbox_events earlier
              WHERE earlier.entity_type=e.entity_type AND earlier.entity_id=e.entity_id
                AND earlier.entity_version < e.entity_version AND earlier.published_at IS NULL)
          ORDER BY e.occurred_at,e.event_id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`);
        if(!row) {await client.query('COMMIT');break;}
        try {
          await send(row.payload,catalogKey(row.payload));
        } catch {
          const attempts=row.attempts+1;
          const waitMs=Math.min(60000,1000*2**Math.min(attempts,6));
          await client.query('UPDATE admin_outbox_events SET attempts=$2,next_attempt_at=$3 WHERE event_id=$1',
            [row.event_id,attempts,new Date(Date.now()+waitMs)]);
          await client.query('COMMIT');
          logger.warn('Catalogue publication will be retried',{eventId:row.event_id,attempts});
          processed++;continue;
        }
        // A crash after broker acknowledgement can republish the same event ID.
        // Search/inventory consumers must deduplicate IDs and apply entity revisions.
        await client.query('UPDATE admin_outbox_events SET published_at=NOW() WHERE event_id=$1',[row.event_id]);
        await client.query('COMMIT');processed++;
      } catch(error) {await client.query('ROLLBACK').catch(()=>{});throw error;}
      finally {client.release();}
    }
    return processed;
  }
  function start() {
    let stopped=false;let timer;let pending;
    function tick() {
      pending=publishPending().catch(()=>logger.error('Catalogue outbox polling failed')).finally(()=>{
        if(!stopped) timer=setTimeout(tick,1000);
      });
    }
    tick();
    return async ()=>{stopped=true;clearTimeout(timer);await pending;};
  }
  return {publishPending,start};
}
module.exports = {createCatalogPublisher};
