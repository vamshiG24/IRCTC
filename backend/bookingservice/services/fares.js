const { z } = require('zod');
const classes = ['SL', '3A', '2A', '1A', 'CC', '2S', 'EC', '3E'];

const schema = z
  .object({
    classCode: z.enum(classes),
    basePaise: z.number().int().min(0).max(10000000),
    perKmPaise: z.number().int().min(0).max(100000),
    minimumPaise: z.number().int().min(100).max(10000000),
    taxBasisPoints: z.number().int().min(0).max(10000),
    effectiveFrom: z.iso.datetime({ offset: true }),
  })
  .strict();

// Lets admins add fare rules and see them.
function createFares({ prisma, now = () => new Date() }) {
  // Adds a fare rule. Rules are never edited; a newer rule replaces an older one from its start
  // date.
  async function create(userId, body) {
    const value = schema.parse(body);
    if (Date.parse(value.effectiveFrom) < +now() - 60000) {
      throw Object.assign(new Error('Use a current or future effectiveFrom'), { statusCode: 400 });
    }

    try {
      return {
        data: await prisma.fareRule.create({
          data: { ...value, effectiveFrom: new Date(value.effectiveFrom), createdBy: userId },
        }),
      };
    } catch (error) {
      if (error.code === 'P2002') {
        throw Object.assign(new Error('Fare version already exists'), { statusCode: 409 });
      }

      throw error;
    }
  }

  // Lists the newest fare rules.
  async function list() {
    return {
      data: await prisma.fareRule.findMany({ orderBy: { effectiveFrom: 'desc' }, take: 100 }),
    };
  }

  return { create, list };
}

// Calculates the fare from the rule in force at that time. Amounts are whole paise in BigInt,
// because decimal numbers cannot store money exactly.
async function quoteFare(db, classCode, distanceMeters, quantity, at) {
  const rule = await db.fareRule.findFirst({
    where: { classCode, effectiveFrom: { lte: at } },
    orderBy: { effectiveFrom: 'desc' },
  });

  if (!rule) return null;
  if (!Number.isSafeInteger(distanceMeters) || distanceMeters <= 0) {
    throw new Error('Invalid source distance');
  }

  const raw =
    BigInt(rule.basePaise) + (BigInt(distanceMeters) * BigInt(rule.perKmPaise) + 999n) / 1000n;

  const base = raw < BigInt(rule.minimumPaise) ? BigInt(rule.minimumPaise) : raw;
  const perPassenger = base + (base * BigInt(rule.taxBasisPoints) + 9999n) / 10000n;
  const total = perPassenger * BigInt(quantity);
  if (total > 2147483647n) throw new Error('Fare out of range');
  return {
    amountPaise: Number(total),
    pricingPolicy: 'ADMIN_DISTANCE_V1',
    fareRuleId: rule.id,
    perPassengerPaise: Number(perPassenger),
    basePaise: rule.basePaise,
    perKmPaise: rule.perKmPaise,
    minimumPaise: rule.minimumPaise,
    taxBasisPoints: rule.taxBasisPoints,
    quotedAt: at.toISOString(),
  };
}

module.exports = { createFares, quoteFare };
