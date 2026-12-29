const prisma = require('../config/prisma');
const { invalidateUserProfile } = require('../utils/userProfile');

// Makes a user an admin, or a normal user again, from the command line.
async function main() {
  const args = process.argv.slice(2);
  if (
    args.length !== 4 ||
    args[0] !== '--email' ||
    args[2] !== '--role' ||
    !['USER', 'ADMIN'].includes(args[3])
  ) {
    throw new Error('Usage: npm run role:set -- --email your@email.com --role ADMIN|USER');
  }

  const email = args[1].trim().toLowerCase();

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, isEmailVerified: true },
  });

  if (!user || (args[3] === 'ADMIN' && !user.isEmailVerified)) {
    throw new Error('An existing verified account is required for admin access');
  }

  await prisma.user.update({ where: { id: user.id }, data: { role: args[3] } });
  await invalidateUserProfile(user.id);
  console.log(
    JSON.stringify({
      userId: user.id,
      role: args[3],
      message: 'Role updated; the next admin request uses this role',
    }),
  );
}

main()
  .catch((error) => {
    console.error(
      ['Usage:', 'An existing'].some((prefix) => error.message.startsWith(prefix))
        ? error.message
        : 'Unable to update role; check database connectivity',
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    const { redisClient } = require('../config/redis');
    if (redisClient.isOpen) redisClient.destroy();
  });
