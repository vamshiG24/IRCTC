const { Router } = require('express');
const { timingSafeEqual } = require('node:crypto');
const { z } = require('zod');
const { resources } = require('../services/catalog');
const { project } = require('../services/projections');
const { catalogEvent, snapshotEventId } = require('../../shared/catalog');

const params = z
  .object({
    resource: z.enum(['stations', 'trains', 'schedules']),
    cursor: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(20).default(10),
  })
  .strict();

// Lets search and inventory copy the whole catalogue page by page. Protected by its own key,
// because it is only for other services.
module.exports = ({ prisma, config }) => {
  const router = Router();
  // Returns one page of the catalogue, plus a cursor for the next page.
  router.get('/snapshot', async (req, res, next) => {
    const expected = config.catalogSyncSecret;
    const actual = req.get('X-Catalog-Sync-Key');
    if (!expected || expected.length < 32) {
      return res
        .status(503)
        .json({ error: { message: 'Catalogue synchronization is not configured' } });
    }

    if (
      typeof actual !== 'string' ||
      Buffer.byteLength(actual) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
    ) {
      return res
        .status(403)
        .json({ error: { message: 'Catalogue synchronization access denied' } });
    }

    try {
      const input = params.parse(req.query);
      const cfg = resources[input.resource];

      const rows = await prisma[cfg.model].findMany({
        where: input.cursor ? { id: { gt: input.cursor } } : {},
        orderBy: { id: 'asc' },
        take: input.limit,
        ...(cfg.include ? { include: cfg.include } : {}),
      });

      const events = [];
      let bytes = 0;
      for (const row of rows) {
        const verb =
          row.status === 'PUBLISHED'
            ? 'published'
            : row.status === 'ARCHIVED'
              ? 'archived'
              : row.revision === 1
                ? 'created'
                : 'updated';
        const event = catalogEvent({
          id: snapshotEventId(cfg.entity, row.id, row.revision),
          type: cfg.event + '.' + verb,
          entityType: cfg.entity,
          entityId: row.id,
          entityVersion: row.revision,
          occurredAt: row.updatedAt.toISOString(),
          data: project(input.resource, row),
        });

        const size = Buffer.byteLength(JSON.stringify(event));
        if (events.length && bytes + size > 1500000) break;
        events.push(event);
        bytes += size;
      }

      const complete = events.length === rows.length && rows.length < input.limit;
      res.set('Cache-Control', 'no-store');
      return res.json({
        events,
        nextCursor: complete ? null : events.at(-1)?.aggregate.id || null,
      });
    } catch (error) {
      return next(error);
    }
  });
  return router;
};
