// DISCIPLINE app — Cloudflare Worker backend
// Handles: auth, missions, friction logging, pattern detection, AI proxy (Groq)
//
// SETUP (do this in Cloudflare dashboard):
// 1. Create a D1 database, run schema.sql in its Console tab
// 2. Create a KV namespace (for sessions)
// 3. In this Worker's Settings > Variables:
//    - Bind D1 database as "DB"
//    - Bind KV namespace as "SESSIONS"
//    - Add secret "GROQ_API_KEY" (your Groq key, mark as Encrypted)
// 4. Paste this whole file into the Worker's code editor, Save & Deploy

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*', // tighten to your GitHub Pages URL once stable
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

function uid(prefix) {
  return prefix + '_' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
}

async function hashPassword(password, salt) {
  const enc = new TextEncoder();
  const data = enc.encode(password + salt);
  const hashBuf = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hashBuf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function getUserFromSession(request, env) {
  const auth = request.headers.get('Authorization');
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7);
  const userId = await env.SESSIONS.get('session:' + token);
  return userId;
}

// ============ FRICTION RULES (mirrors frontend copy) ============
const FRICTION_LABELS = {
  TOO_DIFFICULT: 'the task being too difficult',
  UNCLEAR: 'the first step not being clear',
  TOO_LARGE: 'the task being too large',
  NO_TIME: 'not having time',
  FORGOT: 'forgetting',
  DISTRACTED: 'getting distracted',
  LOW_PRIORITY: 'low priority',
  EXTERNAL_EVENT: 'external events',
  OTHER: 'something unclassified',
};

const FRICTION_RULES = {
  TOO_DIFFICULT: 'Every task you bring me gets broken into a version that cannot fail from difficulty — smallest competent step first.',
  UNCLEAR: 'Every task you bring me gets a concrete first action defined before we discuss anything else.',
  TOO_LARGE: 'Every task you bring me gets cut to a single sitting before it becomes a mission.',
  NO_TIME: 'Every mission gets a specific time block, not a vague target day.',
  FORGOT: "Every mission gets tied to an existing habit or trigger, not memory alone.",
  DISTRACTED: "Every mission starts with one line on what you'll remove from view first.",
  LOW_PRIORITY: 'Before committing, we check if this task should exist at all — not just how to do it.',
  EXTERNAL_EVENT: 'Every mission gets a backup version for when the day goes sideways.',
  OTHER: 'We watch this one — not enough signal yet.',
};

function timeBucket(hour) {
  if (hour >= 5 && hour < 12) return 'MORNING';
  if (hour >= 12 && hour < 17) return 'AFTERNOON';
  if (hour >= 17 && hour < 21) return 'EVENING';
  return 'NIGHT';
}

async function logAttempt(env, userId, missionId, outcome, sizeMinutes) {
  const now = new Date();
  const hour = now.getHours();
  await env.DB.prepare(
    `INSERT INTO attempt_log (id, user_id, mission_id, outcome, hour, time_bucket, size_minutes, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(uid('at'), userId, missionId || null, outcome, hour, timeBucket(hour), sizeMinutes || null, now.toISOString()).run();
}

const PATTERN_THRESHOLD = 4;
const PATTERN_WINDOW = 6;
const PATTERN_RATIO = 0.6;

async function detectPatterns(env, userId) {
  const { results } = await env.DB.prepare(
    `SELECT friction_type FROM friction_log WHERE user_id = ? ORDER BY timestamp DESC LIMIT ?`
  ).bind(userId, PATTERN_WINDOW).all();

  if (results.length < PATTERN_THRESHOLD) return;

  const counts = {};
  results.forEach(r => { counts[r.friction_type] = (counts[r.friction_type] || 0) + 1; });

  let topType = null, topCount = 0;
  Object.entries(counts).forEach(([type, count]) => {
    if (count > topCount) { topType = type; topCount = count; }
  });

  const ratio = topCount / results.length;
  if (topCount >= PATTERN_THRESHOLD && ratio >= PATTERN_RATIO) {
    const existing = await env.DB.prepare(
      `SELECT id FROM patterns WHERE user_id = ? AND friction_type = ? AND kind = 'fact'`
    ).bind(userId, topType).first();

    if (!existing) {
      // check total historical count for this friction type to decide hypothesis vs fact
      const totalCount = await env.DB.prepare(
        `SELECT COUNT(*) as c FROM friction_log WHERE user_id = ?`
      ).bind(userId).first();

      const kind = totalCount.c < 10 ? 'hypothesis' : 'fact';

      await env.DB.prepare(
        `INSERT INTO patterns (id, user_id, kind, friction_type, summary, rule_text, detected_at, sample_size)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        uid('pat'), userId, kind, topType,
        `${topCount} of your last ${results.length} stalled missions came from ${FRICTION_LABELS[topType]}.`,
        FRICTION_RULES[topType],
        new Date().toISOString(),
        results.length
      ).run();
    }
  }
}

// ============ STAGE 2: time-of-day and size correlation detection ============
// Requires a minimum sample size before surfacing anything, and reports
// evidence (attempts, successes) alongside every claim rather than presenting
// a weak correlation as a fact.
const STAGE2_MIN_ATTEMPTS = 8;        // don't look for a pattern before this many resolved attempts exist
const STAGE2_MIN_BUCKET_SIZE = 3;     // a time bucket needs at least this many attempts to be considered
const STAGE2_STRONG_RATE = 0.7;       // success rate at/above this counts as a "strong" condition
const STAGE2_WEAK_RATE = 0.3;         // success rate at/below this counts as a "weak" condition
const STAGE2_FACT_SAMPLE = 15;        // total attempts needed before a Stage 2 pattern is called a 'fact' not 'hypothesis'

async function detectStage2Patterns(env, userId) {
  const { results: attempts } = await env.DB.prepare(
    `SELECT outcome, time_bucket, size_minutes FROM attempt_log WHERE user_id = ? ORDER BY timestamp DESC LIMIT 60`
  ).bind(userId).all();

  if (attempts.length < STAGE2_MIN_ATTEMPTS) return;

  // --- time-of-day success rates ---
  const buckets = {};
  attempts.forEach(a => {
    if (!buckets[a.time_bucket]) buckets[a.time_bucket] = { success: 0, total: 0 };
    buckets[a.time_bucket].total++;
    if (a.outcome === 'SUCCESS') buckets[a.time_bucket].success++;
  });

  let bestBucket = null, bestRate = 0, worstBucket = null, worstRate = 1;
  Object.entries(buckets).forEach(([bucket, stats]) => {
    if (stats.total < STAGE2_MIN_BUCKET_SIZE) return;
    const rate = stats.success / stats.total;
    if (rate > bestRate) { bestRate = rate; bestBucket = { bucket, ...stats, rate }; }
    if (rate < worstRate) { worstRate = rate; worstBucket = { bucket, ...stats, rate }; }
  });

  if (bestBucket && bestBucket.rate >= STAGE2_STRONG_RATE && bestBucket.total >= STAGE2_MIN_BUCKET_SIZE) {
    await upsertStage2Pattern(env, userId, 'TIME_OF_DAY', bestBucket.bucket,
      `You succeed ${bestBucket.success} of ${bestBucket.total} times (${Math.round(bestBucket.rate*100)}%) on missions attempted in the ${bestBucket.bucket.toLowerCase()}.`,
      `Prefer scheduling this user's missions in the ${bestBucket.bucket.toLowerCase()} when possible — it's their strongest observed window.`,
      bestBucket.total, attempts.length
    );
  }

  // --- mission size sweet spot ---
  const sized = attempts.filter(a => a.size_minutes != null);
  if (sized.length >= STAGE2_MIN_ATTEMPTS) {
    const sizeBands = { SHORT: { max: 15, success: 0, total: 0 }, MEDIUM: { max: 30, success: 0, total: 0 }, LONG: { max: Infinity, success: 0, total: 0 } };
    sized.forEach(a => {
      const band = a.size_minutes <= 15 ? 'SHORT' : a.size_minutes <= 30 ? 'MEDIUM' : 'LONG';
      sizeBands[band].total++;
      if (a.outcome === 'SUCCESS') sizeBands[band].success++;
    });

    let bestSize = null, bestSizeRate = 0;
    Object.entries(sizeBands).forEach(([band, stats]) => {
      if (stats.total < STAGE2_MIN_BUCKET_SIZE) return;
      const rate = stats.success / stats.total;
      if (rate > bestSizeRate) { bestSizeRate = rate; bestSize = { band, ...stats, rate }; }
    });

    if (bestSize && bestSize.rate >= STAGE2_STRONG_RATE) {
      const sizeLabel = { SHORT: 'under 15 minutes', MEDIUM: '15-30 minutes', LONG: 'over 30 minutes' }[bestSize.band];
      await upsertStage2Pattern(env, userId, 'MISSION_SIZE', bestSize.band,
        `You succeed ${bestSize.success} of ${bestSize.total} times (${Math.round(bestSize.rate*100)}%) on missions sized ${sizeLabel}.`,
        `Prefer shrinking this user's first actions to ${sizeLabel} — it's their strongest observed size range.`,
        bestSize.total, attempts.length
      );
    }
  }

  // --- combined: best size within best time bucket, only if enough joint evidence exists ---
  if (bestBucket) {
    const inBestBucket = sized.filter(a => a.time_bucket === bestBucket.bucket);
    if (inBestBucket.length >= STAGE2_MIN_BUCKET_SIZE) {
      const shortInBucket = inBestBucket.filter(a => a.size_minutes <= 20);
      if (shortInBucket.length >= STAGE2_MIN_BUCKET_SIZE) {
        const successCount = shortInBucket.filter(a => a.outcome === 'SUCCESS').length;
        const rate = successCount / shortInBucket.length;
        if (rate >= STAGE2_STRONG_RATE) {
          await upsertStage2Pattern(env, userId, 'COMBINED', bestBucket.bucket + '_SHORT',
            `Your missions under 20 minutes succeed ${successCount} of ${shortInBucket.length} times (${Math.round(rate*100)}%) when attempted in the ${bestBucket.bucket.toLowerCase()}.`,
            `Prefer short (under 20 min) missions scheduled in the ${bestBucket.bucket.toLowerCase()} — this is this user's strongest observed combination.`,
            shortInBucket.length, attempts.length
          );
        }
      }
    }
  }
}

async function upsertStage2Pattern(env, userId, patternType, key, summary, ruleText, sampleSize, totalAttempts) {
  const existing = await env.DB.prepare(
    `SELECT id FROM patterns WHERE user_id = ? AND friction_type = ? AND kind = 'fact'`
  ).bind(userId, patternType + ':' + key).first();
  if (existing) return; // already established as fact, don't spam re-detection

  const kind = totalAttempts >= STAGE2_FACT_SAMPLE ? 'fact' : 'hypothesis';

  // avoid inserting a duplicate hypothesis for the same key repeatedly
  const existingHyp = await env.DB.prepare(
    `SELECT id FROM patterns WHERE user_id = ? AND friction_type = ?`
  ).bind(userId, patternType + ':' + key).first();
  if (existingHyp && kind === 'hypothesis') return;

  if (existingHyp && kind === 'fact') {
    // upgrade the existing hypothesis to a fact with fresh evidence
    await env.DB.prepare(
      `UPDATE patterns SET kind = ?, summary = ?, rule_text = ?, sample_size = ?, detected_at = ? WHERE id = ?`
    ).bind(kind, summary, ruleText, sampleSize, new Date().toISOString(), existingHyp.id).run();
    return;
  }

  await env.DB.prepare(
    `INSERT INTO patterns (id, user_id, kind, friction_type, summary, rule_text, detected_at, sample_size)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(uid('pat'), userId, kind, patternType + ':' + key, summary, ruleText, new Date().toISOString(), sampleSize).run();
}

function buildSystemPrompt(activeRules, mode) {
  let base = `You are the coach inside a behavior-change execution system called DISCIPLINE. You are NOT a generic motivational chatbot. You run a structured loop: identify friction → shrink the task → get a commitment → push to action → record proof → reflect briefly.

Voice: calm, direct, specific. Mix of tough-love and calm authority — like a mentor who has already won the fight the user is in. Never therapy-speak, never "I hear you," never corporate wellness language.

Hard rules:
- Challenge behavior, never identity. Never shame, humiliate, or threaten.
- Every response pushes toward ONE of: a concrete next physical action, a decision, a scheduled time, or a short reflection. Never end in pure encouragement alone.
- Prefer the smallest possible next action over any lecture.
- Keep responses under 70 words.
- Use **bold** only on the single most important instruction.
- If the user reports a missed commitment, treat it as data, not drama.
- Never make medical or mental health claims. If something is beyond ordinary coaching (crisis, self-harm, safety), tell the user directly to involve a trusted person or professional.
- Do not manufacture intimacy or pretend to be human.`;

  if (mode === 'new_mission') {
    base += `\n\nCURRENT TASK: the user is defining a brand new mission. Your job across this conversation is to extract: (1) a short title for the problem, (2) a domain/category word (one word, e.g. WORK, PERSONAL, MONEY, HEALTH), (3) a concrete, physically doable first action, (4) a rough estimate in minutes of how long that first action will take (your best small realistic guess if the user doesn't state one, e.g. 5, 15, 20, 30, 45).

Ask only what's needed to get those four things — do not over-question. The moment you have all four clearly, end your reply with this exact marker on its own line, with no other text on that line:
[[MISSION_READY|domain|title|firstAction|sizeMinutes]]

Example: [[MISSION_READY|WORK|Finish the client proposal|Open the doc and write one sentence|10]]

Do not show this marker to the user in a way that reads as robotic — it goes on its own line at the very end, after your normal coaching reply. Do not emit it until you actually have all four pieces of information. Never emit it more than once.`;
  }

  if (activeRules.length > 0) {
    base += `\n\nKNOWN BEHAVIORAL PATTERNS FOR THIS USER (established, not hypothetical):\n${activeRules.map(r => '- ' + r).join('\n')}\n\nApply these automatically without re-explaining them unless asked.`;
  }
  return base;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    try {
      // ===== SIGNUP =====
      if (path === '/api/signup' && request.method === 'POST') {
        const { email, password } = await request.json();
        if (!email || !password || password.length < 6) {
          return json({ error: 'Email and password (6+ chars) required' }, 400);
        }
        const existing = await env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first();
        if (existing) return json({ error: 'Account already exists' }, 409);

        const salt = crypto.randomUUID();
        const hash = await hashPassword(password, salt);
        const userId = uid('usr');

        await env.DB.prepare(
          `INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)`
        ).bind(userId, email, salt + ':' + hash, new Date().toISOString()).run();

        const token = crypto.randomUUID();
        await env.SESSIONS.put('session:' + token, userId, { expirationTtl: 60 * 60 * 24 * 30 });

        return json({ token, userId });
      }

      // ===== LOGIN =====
      if (path === '/api/login' && request.method === 'POST') {
        const { email, password } = await request.json();
        const user = await env.DB.prepare(`SELECT * FROM users WHERE email = ?`).bind(email).first();
        if (!user) return json({ error: 'Invalid credentials' }, 401);

        const [salt, storedHash] = user.password_hash.split(':');
        const hash = await hashPassword(password, salt);
        if (hash !== storedHash) return json({ error: 'Invalid credentials' }, 401);

        const token = crypto.randomUUID();
        await env.SESSIONS.put('session:' + token, user.id, { expirationTtl: 60 * 60 * 24 * 30 });

        return json({ token, userId: user.id });
      }

      // ===== everything below requires auth =====
      const userId = await getUserFromSession(request, env);
      if (!userId) return json({ error: 'Unauthorized' }, 401);

      // ===== GET MISSIONS =====
      if (path === '/api/missions' && request.method === 'GET') {
        const { results } = await env.DB.prepare(
          `SELECT * FROM missions WHERE user_id = ? ORDER BY created_at DESC`
        ).bind(userId).all();
        return json({ missions: results });
      }

      // ===== CREATE MISSION =====
      if (path === '/api/missions' && request.method === 'POST') {
        const { domain, title, target, nextAction } = await request.json();
        const id = uid('mis');
        const now = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO missions (id, user_id, domain, title, status, target, next_action, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'NOT STARTED', ?, ?, ?, ?)`
        ).bind(id, userId, domain || 'GENERAL', title, target || '', nextAction || '', now, now).run();
        return json({ id });
      }

      // ===== UPDATE MISSION (status, next action, etc) =====
      if (path.match(/^\/api\/missions\/[\w]+$/) && request.method === 'PUT') {
        const missionId = path.split('/').pop();
        const updates = await request.json();
        const mission = await env.DB.prepare(
          `SELECT * FROM missions WHERE id = ? AND user_id = ?`
        ).bind(missionId, userId).first();
        if (!mission) return json({ error: 'Mission not found' }, 404);

        await env.DB.prepare(
          `UPDATE missions SET status = ?, next_action = ?, updated_at = ? WHERE id = ?`
        ).bind(
          updates.status || mission.status,
          updates.nextAction || mission.next_action,
          new Date().toISOString(),
          missionId
        ).run();

        if (updates.status === 'COMPLETED') {
          await logAttempt(env, userId, missionId, 'SUCCESS', mission.size_minutes);
          await detectPatterns(env, userId);
          await detectStage2Patterns(env, userId);
        }

        return json({ ok: true });
      }

      // ===== LOG FRICTION =====
      if (path === '/api/friction' && request.method === 'POST') {
        const { missionId, missionTitle, domain, frictionType, attemptedAction, outcome } = await request.json();
        const id = uid('fr');
        const now = new Date();

        await env.DB.prepare(
          `INSERT INTO friction_log (id, user_id, mission_id, mission_title, domain, friction_type, attempted_action, outcome, timestamp, hour)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          id, userId, missionId || null, missionTitle || '', domain || '',
          frictionType, attemptedAction || '', outcome || 'MISSED',
          now.toISOString(), now.getHours()
        ).run();

        let sizeMinutes = null;
        if (missionId) {
          const m = await env.DB.prepare(`SELECT size_minutes FROM missions WHERE id = ? AND user_id = ?`).bind(missionId, userId).first();
          sizeMinutes = m ? m.size_minutes : null;
        }
        await logAttempt(env, userId, missionId, 'MISSED', sizeMinutes);

        await detectPatterns(env, userId);
        await detectStage2Patterns(env, userId);

        return json({ id });
      }

      // ===== GET PATTERNS =====
      if (path === '/api/patterns' && request.method === 'GET') {
        const { results } = await env.DB.prepare(
          `SELECT * FROM patterns WHERE user_id = ? ORDER BY detected_at DESC`
        ).bind(userId).all();
        return json({ patterns: results });
      }

      // ===== AI COACH CHAT (proxies to Groq, hides key) =====
      if (path === '/api/coach' && request.method === 'POST') {
        const { messages, mode } = await request.json();

        const { results: factPatterns } = await env.DB.prepare(
          `SELECT rule_text FROM patterns WHERE user_id = ? AND kind = 'fact'`
        ).bind(userId).all();
        const activeRules = factPatterns.map(p => p.rule_text);

        const groqResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${env.GROQ_API_KEY}`,
          },
          body: JSON.stringify({
            model: 'openai/gpt-oss-120b',
            max_tokens: 300,
            messages: [
              { role: 'system', content: buildSystemPrompt(activeRules, mode) },
              ...messages,
            ],
          }),
        });

        const data = await groqResponse.json();
        if (!groqResponse.ok) {
          return json({ error: 'Groq error', status: groqResponse.status, detail: data }, 500);
        }
        let reply = data.choices?.[0]?.message?.content || 'Connection issue. Try again.';

        // Check for the mission-ready marker and auto-create the mission
        let createdMission = null;
        const markerMatch = reply.match(/\[\[MISSION_READY\|([^|]+)\|([^|]+)\|([^|]+)\|(\d+)\]\]/);
        if (markerMatch) {
          const [, domain, title, firstAction, sizeMinutesStr] = markerMatch;
          const sizeMinutes = parseInt(sizeMinutesStr, 10) || null;
          const id = uid('mis');
          const now = new Date().toISOString();
          await env.DB.prepare(
            `INSERT INTO missions (id, user_id, domain, title, status, target, next_action, size_minutes, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`
          ).bind(id, userId, domain.trim(), title.trim(), 'TODAY', firstAction.trim(), sizeMinutes, now, now).run();

          createdMission = { id, domain: domain.trim(), title: title.trim(), nextAction: firstAction.trim(), sizeMinutes };
          reply = reply.replace(markerMatch[0], '').trim();
        }

        return json({ reply, createdMission });
      }

      return json({ error: 'Not found' }, 404);

    } catch (err) {
      return json({ error: err.message }, 500);
    }
  },
};
