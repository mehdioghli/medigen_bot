import { neon } from '@neondatabase/serverless';
import { schedule } from '@netlify/functions';

const token = process.env.TELEGRAM_BOT_TOKEN || '';
const api = `https://api.telegram.org/bot${token}`;
const sql = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;
const log = (event, details = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...details }));

async function telegram(method, payload) {
  const response = await fetch(`${api}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000)
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    return result || { ok: false, description: `HTTP ${response.status}` };
  }
  return result;
}

export const handler = schedule('* * * * *', async () => {
  if (!sql) return { statusCode: 503, body: 'DATABASE_URL is not configured' };
  if (!token) return { statusCode: 503, body: 'TELEGRAM_BOT_TOKEN is not configured' };

  try {
    // Existing V2 seven-day retention policy remains unchanged.
    await sql.query('DELETE FROM tg_result_submissions WHERE expires_at <= NOW()');
    await sql.query("DELETE FROM tg_result_exams e WHERE e.expires_at <= NOW() OR NOT EXISTS (SELECT 1 FROM tg_result_submissions s WHERE s.exam_id=e.id)");
    await sql.query("DELETE FROM tg_updates WHERE received_at < NOW() - INTERVAL '10 days'");

    // Recover abandoned claims if a previous serverless invocation timed out.
    await sql.query("UPDATE tg_channel_forward_queue SET status='pending',claimed_at=NULL WHERE status='processing' AND claimed_at < NOW()-INTERVAL '10 minutes'");
    await sql.query("UPDATE tg_broadcast_recipients SET status='pending',claimed_at=NULL WHERE status='sending' AND claimed_at < NOW()-INTERVAL '10 minutes'");

    // Atomically claim a bounded batch so concurrent scheduled invocations do not duplicate work.
    const forwards = await sql.query(`
      WITH claimed AS (
        UPDATE tg_channel_forward_queue
        SET status='processing', claimed_at=NOW()
        WHERE id IN (
          SELECT id FROM tg_channel_forward_queue
          WHERE status='pending' AND attempts < 5
          ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 5
        )
        RETURNING id,source_chat_id,source_message_id,target_chat_id
      ) SELECT * FROM claimed
    `);

    for (let i=0; i<forwards.length; i+=5) {
      await Promise.all(forwards.slice(i,i+5).map(async f => {
        const result = await telegram('forwardMessage', { chat_id:f.target_chat_id, from_chat_id:f.source_chat_id, message_id:f.source_message_id });
        if (result?.ok) await sql.query("UPDATE tg_channel_forward_queue SET status='sent',sent_at=NOW(),last_error=NULL,claimed_at=NULL WHERE id=$1", [f.id]);
        else await sql.query("UPDATE tg_channel_forward_queue SET attempts=attempts+1,last_error=$2,status=CASE WHEN attempts+1>=5 THEN 'failed' ELSE 'pending' END,claimed_at=NULL WHERE id=$1", [f.id, String(result?.description || 'forward failed').slice(0, 500)]);
      }));
    }

    const recipients = await sql.query(`
      WITH claimed AS (
        UPDATE tg_broadcast_recipients r
        SET status='sending', claimed_at=NOW()
        WHERE r.id IN (
          SELECT r2.id
          FROM tg_broadcast_recipients r2
          JOIN tg_broadcast_jobs j ON j.id=r2.job_id
          WHERE r2.status='pending' AND r2.attempts < 5 AND j.status IN ('queued','processing')
          ORDER BY r2.id FOR UPDATE OF r2 SKIP LOCKED LIMIT 10
        )
        RETURNING r.id,r.job_id,r.telegram_id
      )
      SELECT c.id,c.job_id,c.telegram_id,j.payload_chat_id,j.payload_message_id
      FROM claimed c JOIN tg_broadcast_jobs j ON j.id=c.job_id
    `);

    for (let i=0; i<recipients.length; i+=5) {
      await Promise.all(recipients.slice(i,i+5).map(async r => {
        await sql.query("UPDATE tg_broadcast_jobs SET status='processing' WHERE id=$1", [r.job_id]);
        const result = await telegram('copyMessage', { chat_id:r.telegram_id, from_chat_id:r.payload_chat_id, message_id:r.payload_message_id });
        if (result?.ok) await sql.query("UPDATE tg_broadcast_recipients SET status='sent',sent_at=NOW(),error_text=NULL,claimed_at=NULL WHERE id=$1", [r.id]);
        else await sql.query("UPDATE tg_broadcast_recipients SET attempts=attempts+1,error_text=$2,status=CASE WHEN attempts+1>=5 THEN 'failed' ELSE 'pending' END,claimed_at=NULL WHERE id=$1", [r.id, String(result?.description || 'copy failed').slice(0, 500)]);
      }));
    }

    await sql.query(`
      UPDATE tg_broadcast_jobs j
      SET status='completed',completed_at=NOW()
      WHERE j.status IN ('queued','processing')
        AND NOT EXISTS (
          SELECT 1 FROM tg_broadcast_recipients r
          WHERE r.job_id=j.id AND r.status IN ('pending','sending')
        )
    `);

    log('maintenance_completed', { forward_attempted: forwards.length, broadcast_attempted: recipients.length });
    return { statusCode: 200, body: 'Medigen maintenance completed' };
  } catch (error) {
    log('maintenance_error', { error: String(error?.message || error).slice(0, 500) });
    return { statusCode: 500, body: 'Medigen maintenance failed' };
  }
});
