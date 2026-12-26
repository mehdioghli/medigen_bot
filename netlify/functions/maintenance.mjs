import { neon } from '@neondatabase/serverless';
import { schedule } from '@netlify/functions';

const sql = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;

export const handler = schedule('*/15 * * * *', async () => {
  if (!sql) return { statusCode: 503, body: 'DATABASE_URL is not configured' };
  await sql.query('DELETE FROM tg_result_submissions WHERE expires_at <= NOW()');
  await sql.query("DELETE FROM tg_result_exams e WHERE e.expires_at <= NOW() OR NOT EXISTS (SELECT 1 FROM tg_result_submissions s WHERE s.exam_id=e.id)");
  await sql.query("DELETE FROM tg_updates WHERE received_at < NOW() - INTERVAL '10 days'");
  return { statusCode: 200, body: 'Medigen cleanup completed' };
});
