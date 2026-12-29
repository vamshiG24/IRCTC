const { Router } = require('express');
const { timingSafeEqual } = require('node:crypto');
const { z } = require('zod');
const { snapshotsForRun } = require('../services/searchSnapshot');

// Lets the search service copy all seat counts page by page. Protected by its own key.
module.exports = ({ prisma, config }) => {
  const router = Router();
  // Returns one page of runs. It refuses while a run is still being updated, so search never
  // copies half-finished data.
  router.get('/snapshot', async (req, res, next) => {
    const actual = req.get('X-Inventory-Sync-Key');
    const expected = config.inventorySyncSecret;
    if (!expected || expected.length < 32) {
      return res
        .status(503)
        .json({ error: { message: 'Inventory synchronization is not configured' } });
    }

    if (
      typeof actual !== 'string' ||
      Buffer.byteLength(actual) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
    ) {
      return res
        .status(403)
        .json({ error: { message: 'Inventory synchronization access denied' } });
    }

    try {
      const query = z
        .object({
          cursor: z.uuid().optional(),
          limit: z.coerce.number().int().min(1).max(2).default(1),
        })
        .strict()
        .parse(req.query);
      const result = await prisma.$transaction(
        async (db) => {
          const now = new Date();

          const rows = await db.trainRun.findMany({
            where: {
              arrivalAt: { gt: now },
              ...(query.cursor ? { id: { gt: query.cursor } } : {}),
            },
            orderBy: { id: 'asc' },
            take: query.limit,
          });

          const events = [];
          for (const run of rows) {
            if (
              await db.inventoryJob.findUnique({
                where: {
                  scheduleId_originDate: { scheduleId: run.scheduleId, originDate: run.originDate },
                },
              })
            ) {
              throw Object.assign(new Error('Inventory update pending'), { statusCode: 503 });
            }

            events.push(...(await snapshotsForRun(db, run, now)));
          }

          return { events, nextCursor: rows.length < query.limit ? null : rows.at(-1).id };
        },
        { isolationLevel: 'RepeatableRead', timeout: 30000 },
      );

      res.set('Cache-Control', 'no-store');
      res.json(result);
    } catch (error) {
      next(error);
    }
  });
  return router;
};
