// Operator-only control; no public endpoint can stop another user's refund.
const config = require('../config');
const prisma = require('../config/prisma');
const { createPayments } = require('../services/payments');

// Pauses or resumes one refund from the command line. Useful for showing how a delayed refund
// looks.
async function main() {
  const [action, bookingId, ...extra] = process.argv.slice(2);
  if (!['pause', 'resume'].includes(action) || !bookingId || extra.length) {
    throw new Error('Usage: node scripts/controlRefund.js <pause|resume> <booking UUID>');
  }

  const payments = createPayments({ prisma, config });
  console.log(JSON.stringify(await payments.setRefundPaused(bookingId, action === 'pause')));
}

main()
  .catch((error) => {
    console.error(
      error.statusCode
        ? error.message
        : 'Refund control failed; check the booking UUID and database migrations.',
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
