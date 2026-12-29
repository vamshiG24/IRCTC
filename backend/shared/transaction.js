// Runs `work` inside one PostgreSQL transaction. Everything is saved together when
// it succeeds, and nothing is saved when it throws.
async function withTransaction(pool, work, { begin = 'BEGIN' } = {}) {
  const client = await pool.connect();
  try {
    await client.query(begin);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { withTransaction };
