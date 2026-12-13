// Voice-first study partner: a small Node server with no npm dependencies.
// Modes: demo (no keys needed) and Claude grading (ANTHROPIC_API_KEY set).
// Speech: browser recognition by default; Sarvam speech-to-text when SARVAM_API_KEY is set.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const PROGRESS_FILE = process.env.PROGRESS_FILE || path.join(DATA_DIR, 'progress.json');
const API_KEY = (process.env.ANTHROPIC_API_KEY || '').trim();
const MODEL = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
const SARVAM_KEY = (process.env.SARVAM_API_KEY || '').trim();
const SARVAM_MODEL = process.env.SARVAM_MODEL || 'saaras:v4';
// Email sign-in is optional. Without RESEND_API_KEY the app runs as a guest, and sign-in links are logged to the console for local testing.
const RESEND_API_KEY = (process.env.RESEND_API_KEY || '').trim();
// Demo sign-in: name and email sign the student in at once, with no link. For judges and testing only.
// It is also used when no email service is set up, so the app is usable with no keys at all.
const DEMO_SIGNIN = /^(1|true)$/i.test(process.env.DEMO_SIGNIN || '') || !RESEND_API_KEY;
const MAIL_FROM = process.env.MAIL_FROM || 'Study Partner <onboarding@resend.dev>';
const SESSION_DAYS = 30;
const LINK_MINUTES = 15;
const pendingLinks = new Map(); // hash of one-time token -> { emailHash, name, expires }
const sendLimits = new Map(); // email hash -> timestamps of recent requests
// token -> { studentId, name, createdAt }. Only a hashed Google id is kept; no email is stored.
const sessions = new Map();
const RECALL_PASS = 70;
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const CHAPTER_SOURCE =
  'NCERT Class 8 Science, Chapter 8: Cell - Structure and Functions (check against your textbook edition)';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const LANGUAGES = ['Hindi', 'Tamil', 'Telugu', 'Kannada', 'Malayalam'];
const LANG_CODES = { Hindi: 'hi-IN', Tamil: 'ta-IN', Telugu: 'te-IN', Kannada: 'kn-IN', Malayalam: 'ml-IN', English: 'en-IN' };

const chapter = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'class8-science.json'), 'utf8'));
// The built-in syllabus: every concept of NCERT Class 8 Science, chapter by chapter (see tools/build-syllabus.js).
const syllabus = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'syllabus-class8-science.json'), 'utf8'));
const ALL_CONCEPTS = syllabus.chapters.flatMap((ch) =>
  ch.concepts.map((c) => ({ ...c, chapter: ch.number, chapterTitle: ch.title }))
);
// Accept the address even when it was pasted with quotes or as a whole "psql '...'" command.
const DATABASE_URL_RAW = (process.env.DATABASE_URL || '').trim();
const DATABASE_URL = (DATABASE_URL_RAW.match(/postgres(?:ql)?:\/\/[^\s'"]+/) || [''])[0];
// Regional-language words for each key term. Matching accepts them as correct. Needs teacher review.
const aliases = readOptionalJson(path.join(DATA_DIR, 'aliases.json'), {});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function readOptionalJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return fallback;
  }
}

// ---------- progress storage, one record per student ----------

// Progress lives in memory while the server runs. It is saved to Postgres when DATABASE_URL is set
// (so it survives restarts and deploys), and to a local file otherwise.
const store = { students: {}, pool: null, kind: 'file', note: 'DATABASE_URL is not set' };

// A short reason that is safe to show publicly: no address, user name or password.
function databaseProblem(err) {
  const code = String(err.code || '');
  const text = String(err.message || '');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'the host name in DATABASE_URL was not found';
  if (code === '28P01' || /password authentication/i.test(text)) return 'the password in DATABASE_URL was refused';
  if (code === '3D000') return 'the database named in DATABASE_URL does not exist';
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || /timeout/i.test(text)) return 'the database did not answer in time';
  if (/ssl|tls|certificate|channel binding|SASL/i.test(text)) return 'the secure connection failed (' + (code || 'ssl') + ')';
  if (/endpoint/i.test(text)) return 'Neon did not recognise the endpoint in DATABASE_URL';
  return 'connection failed' + (code ? ' (code ' + code + ')' : '');
}

async function initStorage() {
  if (DATABASE_URL_RAW && !DATABASE_URL) {
    store.note = 'DATABASE_URL is set but does not contain an address starting with postgresql://';
    console.error('Database: ' + store.note);
  }
  if (DATABASE_URL) {
    const { Pool } = require('pg');
    // A sleeping Neon database can take a few seconds to wake, so try three times.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const pool = new Pool({ connectionString: DATABASE_URL, max: 3, connectionTimeoutMillis: 15000 });
      pool.on('error', (err) => console.error('Database connection dropped:', err.message));
      try {
        await pool.query(
          'create table if not exists students (id text primary key, data jsonb not null, updated_at timestamptz not null default now())'
        );
        const { rows } = await pool.query('select id, data from students');
        for (const row of rows) store.students[row.id] = row.data;
        store.pool = pool;
        store.kind = 'database';
        store.note = 'connected';
        return;
      } catch (err) {
        store.note = databaseProblem(err);
        console.error(`Database is not reachable (try ${attempt} of 3), so progress is kept in a local file:`, err.message);
        pool.end().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }
  store.students = readOptionalJson(PROGRESS_FILE, { students: {} }).students || {};
}

function loadProgress(studentId) {
  const saved = store.students[studentId];
  return saved ? JSON.parse(JSON.stringify(saved)) : { attempts: [] };
}

function saveProgress(studentId, progress) {
  store.students[studentId] = progress;
  if (store.pool) {
    store.pool
      .query(
        'insert into students (id, data, updated_at) values ($1, $2, now()) on conflict (id) do update set data = excluded.data, updated_at = now()',
        [studentId, JSON.stringify(progress)]
      )
      .catch((err) => console.error('Could not save progress to the database:', err.message));
    return;
  }
  try {
    fs.mkdirSync(path.dirname(PROGRESS_FILE), { recursive: true });
    fs.writeFileSync(PROGRESS_FILE, JSON.stringify({ students: store.students }, null, 2));
  } catch (err) {
    console.error('Could not save progress:', err.message);
  }
}

// Sessions are signed tokens, so they survive a restart or redeploy as long as SESSION_SECRET stays the same.
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

function makeToken(data) {
  const body = Buffer.from(JSON.stringify(data)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function sessionFrom(req) {
  const token = String(req.headers['x-session'] || '');
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  let session;
  try {
    session = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch (err) {
    return null;
  }
  if (Date.now() - session.createdAt > SESSION_DAYS * 86400000) return null;
  return session;
}

// A signed-in student is identified by their Google account (hashed). Guests use a browser-held id.
function studentIdFrom(req) {
  const session = sessionFrom(req);
  if (session) return session.studentId;
  const raw = String(req.headers['x-student-id'] || '');
  return /^[A-Za-z0-9-]{8,64}$/.test(raw) ? raw : 'guest';
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function baseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

// Sends the confirmation link through Resend. With no key, the link goes to the console (local testing only).
async function sendSignInEmail(to, link) {
  if (!RESEND_API_KEY) {
    console.log(`[sign-in link, local testing only] ${link}`);
    return false;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${RESEND_API_KEY}` },
    body: JSON.stringify({
      from: MAIL_FROM,
      to: [to],
      subject: 'Confirm your Study Partner sign-in',
      html: `<p>Tap the link to confirm and start studying:</p>
             <p><a href="${link}">Confirm my sign-in</a></p>
             <p>The link works once and expires in ${LINK_MINUTES} minutes. If you did not ask for it, ignore this email.</p>`,
    }),
  });
  if (!res.ok) {
    // Log Resend's reason (never the key). The student sees only a generic message.
    const reason = await res.text().catch(() => '');
    console.error(`Resend rejected the email with status ${res.status}: ${reason}`);
    throw new Error(`Email sending failed with status ${res.status}`);
  }
  return true;
}

function withinSendLimit(emailHash) {
  const now = Date.now();
  const recent = (sendLimits.get(emailHash) || []).filter((t) => now - t < 10 * 60000);
  if (recent.length >= 3) return false;
  recent.push(now);
  sendLimits.set(emailHash, recent);
  return true;
}

// ---------- helpers ----------

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 100000) {
        reject(new Error('Request too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error('Body must be JSON'));
      }
    });
    req.on('error', reject);
  });
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Audio too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function findConcept(conceptId, progress) {
  return (progress ? conceptsFor(progress) : ALL_CONCEPTS).find((c) => c.id === conceptId);
}

function sourceFor(concept) {
  return typeof concept.chapter === 'number'
    ? `${syllabus.book}, Chapter ${concept.chapter}: ${concept.chapterTitle}`
    : `${concept.chapterTitle} (concept list drafted by AI; check with your textbook)`;
}

function clampScore(n) {
  return Math.max(0, Math.min(100, Math.round(n)));
}

// Demo feedback names what is missing, in plain words. No numbers are shown to the student.
function demoFeedback(concept, score, hits, missing) {
  const name = concept.name.toLowerCase();
  if (score >= 85) return `Correct. Your explanation of ${name} is complete.`;
  if (hits.length) return `Partly correct. You have not mentioned ${missing[0] || 'one key point'}. Explain again and include it.`;
  return `That is not yet correct. State clearly what ${name} is.`;
}

// Scores stay inside the app. Students see a plain phrase, never a number.
function phraseFor(score) {
  if (score >= 85) return 'You sound very confident. You are good to go.';
  if (score >= 60) return "You're getting there. Revise the part that is still missing.";
  return 'You need to study more on this. Try it again slowly.';
}

function average(list) {
  return list.length ? list.reduce((s, n) => s + Number(n || 0), 0) / list.length : 0;
}

function daysUntil(isoDate) {
  const ms = new Date(isoDate + 'T00:00:00+05:30') - Date.now();
  return Math.max(0, Math.ceil(ms / 86400000));
}

// ---------- term matching: English key terms and regional aliases ----------

function levenshtein(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return rows[a.length][b.length];
}

// A key term counts if it appears in English or as any regional alias.
// A word one letter away from an English key term is only flagged, so the app can ask "Did you mean...?".
function matchTerms(text, concept) {
  const lower = String(text || '').toLowerCase();
  const words = lower.match(/[a-z]+/g) || [];
  const conceptAliases = aliases[concept.id] || {};
  const hits = [];
  const maybe = [];
  for (const term of concept.keyTerms) {
    const candidates = [term, ...(conceptAliases[term] || [])].map((s) => s.toLowerCase());
    if (candidates.some((c) => lower.includes(c))) {
      hits.push(term);
      continue;
    }
    const termWords = term.toLowerCase().split(' ').filter((w) => w.length >= 4);
    const near = words.find((w) => w.length >= 4 && termWords.some((tw) => levenshtein(w, tw) === 1));
    if (near) maybe.push({ term, heard: near });
  }
  return { hits, maybe };
}

// ---------- demo grading (no key, deterministic) ----------

// The exam question for a concept. One mark for each key point, as in a school marking scheme.
function examQuestion(concept) {
  const marks = Math.max(1, Math.min(3, concept.keyTerms.length));
  return { text: `Write a short note on ${concept.name.charAt(0).toLowerCase() + concept.name.slice(1)}.`, marks };
}

// Marks the answer against the key points: one mark for each point the student states.
function demoGradeExplain(concept, answer) {
  const text = String(answer || '').toLowerCase();
  const { hits, maybe } = matchTerms(answer, concept);
  const missing = concept.keyTerms.filter((t) => !hits.includes(t));
  const trap = concept.misconceptions.find((m) => m.triggers.some((t) => text.includes(t.toLowerCase())));
  const maxMarks = examQuestion(concept).marks;
  let marks = Math.round((hits.length / concept.keyTerms.length) * maxMarks);
  if (trap) marks = Math.max(0, marks - 1);
  const feedback = trap
    ? trap.correction
    : !missing.length
      ? 'Every point is correct.'
      : hits.length
        ? `You stated ${hits.join(' and ')} correctly. You did not mention ${missing.join(' or ')}.`
        : `You did not mention ${missing.join(', ')}.`;
  return {
    marks,
    maxMarks,
    score: clampScore((marks / maxMarks) * 100),
    feedback,
    modelAnswer: concept.definition,
    didYouMean: maybe,
    source: 'demo',
  };
}

function demoGradeRecall(concept, answer) {
  const { hits, maybe } = matchTerms(answer, concept);
  const missing = concept.keyTerms.filter((t) => !hits.includes(t));
  const score = clampScore((hits.length / concept.keyTerms.length) * 100);
  return {
    score,
    passed: score >= RECALL_PASS,
    missing,
    hint: score >= RECALL_PASS ? '' : concept.hint,
    feedback: phraseFor(score),
    didYouMean: maybe,
    source: 'demo',
  };
}

// English practice: one sentence in English. Checks that key ideas are named in English.
function demoGradeEnglish(concept, sentence) {
  const lower = String(sentence || '').toLowerCase();
  const hits = concept.keyTerms.filter((t) => lower.includes(t.toLowerCase()));
  const score = clampScore((hits.length / concept.keyTerms.length) * 100);
  return {
    score,
    gotRight: hits.length ? `Good. You used ${hits.join(', ')} in English.` : 'Good try. Keep the English simple.',
    fix: hits.length < concept.keyTerms.length ? `Next, add the idea of ${concept.keyTerms.find((t) => !hits.includes(t))}.` : 'Clear and complete.',
    source: 'demo',
  };
}

// ---------- Claude grading (needs ANTHROPIC_API_KEY) ----------

async function claudeJson(system, user, maxTokens = 500) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content: user }],
    }),
  });
  if (!res.ok) {
    throw new Error(`Claude request failed with status ${res.status}`);
  }
  const data = await res.json();
  const text = (data.content || []).map((b) => b.text || '').join('');
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
}

// The same request, read as it is written. onText gets everything written so far, so the first fact can be used early.
async function claudeStream(system, user, maxTokens, onText) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, stream: true, messages: [{ role: 'user', content: user }] }),
  });
  if (!res.ok) throw new Error(`Claude request failed with status ${res.status}`);
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end = buffer.indexOf('\n');
    while (end !== -1) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line.startsWith('data:')) {
        try {
          const event = JSON.parse(line.slice(5));
          if (event.type === 'content_block_delta' && event.delta && event.delta.text) {
            text += event.delta.text;
            onText(text);
          }
        } catch (err) { /* a line that is not JSON is skipped */ }
      }
      end = buffer.indexOf('\n');
    }
  }
  return text;
}

// My notes: the student photographs a page of handwritten notes or the textbook.
// Claude reads the photo, explains it aloud in the home language, and asks one exam question about it.
const notesByStudent = new Map();
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;

async function claudeReadNotes(photo, mediaType, language) {
  const system =
    'You are a warm teacher helping a Class 8 student in an Indian government school study from a photo of their own notes or a textbook page. ' +
    'Read the photo carefully, including handwriting. ' +
    `"say" is a spoken explanation of what the page teaches, in clear natural spoken ${language}, in ${language} script: three or four short sentences, the way a good teacher explains aloud. Keep science words in English letters. No symbols, no lists. ` +
    '"question" is one short exam question in English about the main idea on the page. ' +
    '"points" are two or three short English marking points for that question, taken from the page. ' +
    '"title" is a two to four word English title for the page. "text" is the important text on the page, in English, under 80 words. ' +
    'If the photo has no readable study material, set "title" to "" and use "say" to ask kindly, in the same language, for a clearer photo of the notes. ' +
    'Reply ONLY with JSON: {"title":"...","say":"...","question":"...","points":["..."],"text":"..."}';
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1500,
      system,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: photo.toString('base64') } },
        { type: 'text', text: 'This is the photo of my notes.' },
      ] }],
    }),
  });
  if (!res.ok) throw new Error(`Claude request failed with status ${res.status}`);
  const data = await res.json();
  const written = (data.content || []).map((b) => b.text || '').join('');
  const out = JSON.parse(written.slice(written.indexOf('{'), written.lastIndexOf('}') + 1));
  return {
    title: String(out.title || '').slice(0, 60),
    say: String(out.say || '').slice(0, 900),
    question: String(out.question || '').slice(0, 200),
    points: (Array.isArray(out.points) ? out.points : []).slice(0, 3).map((p) => String(p).slice(0, 160)),
    text: String(out.text || '').slice(0, 700),
  };
}

async function claudeGradeNotes(note, answer, language) {
  const system =
    'You are a kind teacher marking a spoken answer from a Class 8 student about their own notes. ' +
    `The student may answer in ${language}, English or a mix; speech-to-text may have misheard words. Mark the meaning only. ` +
    `One mark for each marking point stated correctly, out of ${note.points.length}. ` +
    `"feedback" is ONE short sentence in clear spoken ${language}, in ${language} script, spoken to the student as "you": what was right and what is missing. Keep science words in English letters. No symbols. ` +
    `Reply ONLY with JSON, marks first: {"marks":0-${note.points.length},"feedback":"..."}`;
  const user = `Question: ${note.question}\nMarking points: ${note.points.join('; ')}\nWhat the notes say: ${note.text}\nStudent's answer: """${answer}"""`;
  const out = await claudeJson(system, user, 800);
  return {
    marks: Math.max(0, Math.min(note.points.length, Math.round(Number(out.marks) || 0))),
    maxMarks: note.points.length,
    feedback: String(out.feedback || '').slice(0, 400),
  };
}

// Feedback sentences still being written, kept for a minute so the app can collect them after the marks.
const pendingFeedback = new Map();

async function claudeGradeExplain(concept, answer, language, onMarks) {
  const question = examQuestion(concept);
  const system =
    'You are an experienced science teacher marking a spoken answer, to prepare an Indian government school student for the Class 8 Science exam. ' +
    `The student may answer in ${language}, in English, or in a mix; speech-to-text may have misheard words. ` +
    'Mark the MEANING only, never the pronunciation, grammar or language used. ' +
    `The question carries ${question.marks} marks: one mark for each marking point that the student states correctly. Be fair and exact. ` +
    `"feedback" is ONE sentence in clear, correct, standard spoken ${language}, in ${language} script, the way a good teacher speaks in class: ` +
    'speak directly to the student as "you" (never "the student"); say which point was correct and which point is missing or wrong; if nothing is missing, say that every point is correct. ' +
    'No slang, no fillers, no pet names, no exclamations, no numbers. Keep every science word in English letters, exactly as in the exam (force, push, pull): never translate a science word. ' +
    'Keep "feedback" short, under twenty words. It will be read aloud, so use no symbols. ' +
    `Reply ONLY with JSON, marks first: {"marks":0-${question.marks},"feedback":"..."}.`;
  const user =
    `Question: ${question.text} (${question.marks} marks)\n` +
    `Marking points: ${concept.keyTerms.join('; ')}\n` +
    `Textbook definition: ${concept.definition}\n` +
    (concept.misconceptions.length ? `Common mistakes: ${concept.misconceptions.map((m) => m.correction).join(' | ')}\n` : '') +
    `Student's answer: """${answer}"""`;
  // Indian scripts take many tokens, so allow room.
  // The marks are written first, and passed on the moment they appear; the feedback sentence follows.
  let told = false;
  const written = await claudeStream(system, user, 1200, (soFar) => {
    if (told || typeof onMarks !== 'function') return;
    const found = /"marks"\s*:\s*(\d)/.exec(soFar);
    if (found) {
      told = true;
      onMarks(Math.max(0, Math.min(question.marks, Number(found[1]))));
    }
  });
  const result = JSON.parse(written.slice(written.indexOf('{'), written.lastIndexOf('}') + 1));
  const marks = Math.max(0, Math.min(question.marks, Math.round(Number(result.marks) || 0)));
  return {
    marks,
    maxMarks: question.marks,
    score: clampScore((marks / question.marks) * 100),
    feedback: String(result.feedback || '').slice(0, 400),
    // The model answer is the textbook definition: the same every time, so the app can have it voiced before the marks arrive.
    modelAnswer: String(concept.definition).slice(0, 400),
    source: 'claude',
  };
}

async function claudeGradeRecall(concept, answer, language) {
  const system =
    'You check whether a student recited a definition correctly. Flag MISSING or WRONG key terms only, ' +
    'never word-for-word differences. Accept terms in either the home language or English. ' +
    `The student speaks ${language}. Reply ONLY with JSON: ` +
    '{"score":0-100,"missing":["key terms missing or wrong"],"hint":"one hint in the home language with English terms, under 20 words"}.';
  const user = `Concept: ${concept.name}\nKey terms: ${concept.keyTerms.join(', ')}\nStudent said: """${answer}"""`;
  const result = await claudeJson(system, user);
  const score = clampScore(result.score);
  return {
    score,
    passed: score >= RECALL_PASS,
    missing: result.missing || [],
    hint: score >= RECALL_PASS ? '' : result.hint || concept.hint,
    source: 'claude',
  };
}

// ---------- Sarvam speech-to-text (needs SARVAM_API_KEY) ----------

// When the voice service says it has no credits, the app uses the phone's own voice and listening for a few minutes, then tries again.
let sarvamOutUntil = 0;
const sarvamReady = () => Boolean(SARVAM_KEY) && Date.now() > sarvamOutUntil;
const noteSarvamStatus = (status) => { if (status === 402 || status === 429) sarvamOutUntil = Date.now() + 3 * 60 * 1000; };

async function sarvamTranscribe(audio, contentType, languageCode) {
  // iPhones record MP4 audio, so the file name must match the real format, or Sarvam rejects it.
  const type = String(contentType || 'audio/webm').split(';')[0].trim();
  const extension = /mp4|m4a|aac/.test(type) ? 'mp4' : /ogg/.test(type) ? 'ogg' : /wav/.test(type) ? 'wav' : 'webm';
  const form = new FormData();
  form.append('file', new Blob([audio], { type }), `speech.${extension}`);
  form.append('model', SARVAM_MODEL);
  form.append('mode', 'codemix'); // keeps English words in English alongside the regional language
  form.append('language_code', languageCode);
  const res = await fetch('https://api.sarvam.ai/speech-to-text', {
    method: 'POST',
    headers: { 'api-subscription-key': SARVAM_KEY },
    body: form,
  });
  if (!res.ok) {
    noteSarvamStatus(res.status);
    // Log Sarvam's reason (never the key) so the logs show what to fix.
    const reason = await res.text().catch(() => '');
    console.error(`Sarvam request failed with status ${res.status}: ${reason.slice(0, 300)}`);
    throw new Error(`Sarvam request failed with status ${res.status}`);
  }
  const data = await res.json();
  return {
    transcript: data.transcript || '',
    language: data.language_code || languageCode,
    probability: data.language_probability ?? null,
  };
}

// ---------- Sarvam text-to-speech: the app's own voice (needs SARVAM_API_KEY) ----------

const SARVAM_TTS_MODEL = process.env.SARVAM_TTS_MODEL || 'bulbul:v3';
const SARVAM_SPEAKER = process.env.SARVAM_SPEAKER || 'priya';

async function sarvamSpeak(text, languageCode, speaker) {
  const res = await fetch('https://api.sarvam.ai/text-to-speech', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'api-subscription-key': SARVAM_KEY },
    body: JSON.stringify({
      text,
      language_code: languageCode,
      model: SARVAM_TTS_MODEL,
      speaker: speaker || SARVAM_SPEAKER,
      output_audio_codec: 'mp3',
    }),
  });
  if (!res.ok) {
    noteSarvamStatus(res.status);
    const reason = await res.text().catch(() => '');
    console.error(`Sarvam voice failed with status ${res.status}: ${reason.slice(0, 300)}`);
    throw new Error(`Sarvam voice failed with status ${res.status}: ${reason.replace(/\s+/g, ' ').slice(0, 160)}`);
  }
  const data = await res.json();
  return Buffer.from((data.audios || []).join(''), 'base64');
}

// A two-word request that shows whether the voice service has credits. It runs at start-up and when a pause ends.
function probeSarvam() {
  if (!SARVAM_KEY) return;
  sarvamOutUntil = Date.now() + 20 * 1000;
  sarvamSpeak('Hello there.', 'en-IN', '').then(() => { sarvamOutUntil = 0; }, () => { if (sarvamOutUntil < Date.now() + 60 * 1000) sarvamOutUntil = 0; }); // a refusal for no credits has already set the longer pause
}
probeSarvam();

// Speech already made is kept in memory, so the same sentence is never voiced twice.
// A request in progress is shared too: a lesson prepared ahead and the lesson itself use one call.
const speechCache = new Map();
const SPEECH_CACHE_MAX = 150;
function cachedSpeech(text, languageCode, speaker) {
  const key = `${languageCode}|${speaker || ''}|${text}`;
  if (speechCache.has(key)) {
    const hit = speechCache.get(key);
    speechCache.delete(key);
    speechCache.set(key, hit); // most recently used last
    return hit;
  }
  const made = sarvamSpeak(text, languageCode, speaker)
    .catch(() => new Promise((resolve) => setTimeout(resolve, 300)).then(() => sarvamSpeak(text, languageCode, speaker)));
  speechCache.set(key, made);
  made.catch(() => speechCache.delete(key));
  if (speechCache.size > SPEECH_CACHE_MAX) speechCache.delete(speechCache.keys().next().value);
  return made;
}

// Teaching text is the same for every student, so it is written once per concept and language.
const teachCache = new Map();

// ---------- teaching text, and finding a concept from a question ----------

// What the app says to teach a concept: in the home language with Claude, the textbook definition without.
const TEACH_STORE = 'teach-texts'; // kept beside student records, so it survives restarts
function teachText(concept, language) {
  const key = `${concept.id}|${language}`;
  if (teachCache.has(key)) return teachCache.get(key);
  const kept = store.students[TEACH_STORE] && store.students[TEACH_STORE].texts;
  if (kept && kept[key]) {
    const ready = Promise.resolve({ say: kept[key], lang: language });
    teachCache.set(key, ready);
    return ready;
  }
  const made = writeTeachText(concept, language);
  teachCache.set(key, made);
  // A fallback to the English definition is not kept: the next request tries Claude again.
  made.then((t) => {
    if (API_KEY && t.lang === 'English') return teachCache.delete(key);
    if (t.lang !== language) return null;
    const all = store.students[TEACH_STORE] || { texts: {} };
    all.texts = all.texts || {};
    all.texts[key] = t.say;
    return saveProgress(TEACH_STORE, all);
  }, () => teachCache.delete(key)).catch(() => {});
  return made;
}

// The same sentence split the app uses, so speech voiced ahead here is the speech the app asks for.
function splitSentences(text) {
  const pieces = String(text).split(/([.!?।]+["')\]]*\s+)/);
  const out = [];
  let current = '';
  for (let i = 0; i < pieces.length; i += 2) {
    current += pieces[i] + (pieces[i + 1] || '');
    if (current.trim().length >= 30 || i + 2 >= pieces.length) {
      if (current.trim()) out.push(current.trim());
      current = '';
    }
  }
  if (out.length > 1 && out[out.length - 1].length < 30) out.splice(-2, 2, `${out[out.length - 2]} ${out[out.length - 1]}`);
  // A long opening sentence is cut at a comma, so the first words are voiced sooner.
  if (out.length && out[0].length > 90) {
    const first = out[0];
    let cut = -1;
    for (let i = first.indexOf(', '); i !== -1; i = first.indexOf(', ', i + 1)) {
      if (i >= 25 && first.length - i >= 25 && (cut === -1 || Math.abs(i - first.length / 2) < Math.abs(cut - first.length / 2))) cut = i;
    }
    if (cut !== -1) out.splice(0, 1, first.slice(0, cut + 1), first.slice(cut + 2));
  }
  return out.length ? out : [String(text)];
}

// Gets lessons ready before the student opens them: the text, and for the first ones the speech too.
function warmLessons(concepts, language, voiced = 1) {
  concepts.forEach((concept, i) => {
    teachText(concept, language).then((t) => {
      if (i >= voiced || !sarvamReady()) return;
      const code = LANG_CODES[t.lang] || 'en-IN';
      splitSentences(t.say).forEach((s) => cachedSpeech(s.slice(0, 700), code, '').catch(() => {}));
    }).catch(() => {});
  });
}

// The home mic: a short spoken conversation that also decides where the student goes next.
const TALK_ACTIONS = ['lesson', 'rapid', 'recall', 'exam', 'setup', 'ask', 'notes', 'none'];
async function claudeTalk(text, language, name, plan, history) {
  const exam = plan.hasExam ? plan.exams[0] : null;
  const today = plan.today.filter((t) => t.kind === 'learn').slice(0, 3).map((t) => t.name).join(', ');
  const context = exam
    ? `The student has a ${exam.subject} exam in ${exam.daysLeft} days. ${plan.totals.learned} of ${plan.totals.total} concepts are learned. Today's lesson: ${today || 'done for today'}.`
    : 'The student has not set up an exam yet.';
  const system =
    `You are Study Partner, a warm study companion for a Class 8 student in an Indian government school${name ? ` named ${name}` : ''}. You are speaking aloud, in a real conversation. ` +
    `Reply in clear, natural spoken ${language}, in ${language} script, the way a kind elder sibling who teaches would speak. Keep science words and the words "exam", "lesson" and "test" in English letters. ` +
    'One or two short sentences. No lists, no symbols, no emoji. Respond to what the student actually said: their day, their mood, their worry about the exam, a joke, a greeting. Then, when it fits, suggest one next step. ' +
    'Do not lecture. Do not ask for personal details. If the student sounds very upset or unsafe, be kind and suggest they talk to a parent or a teacher. ' +
    `${context} ` +
    'Choose "go": "lesson" to start today\'s lesson, "rapid" for a quick spoken test, "recall" to practise saying definitions from memory, "exam" to show their progress, "notes" when they want to study from a photo of their own notes or a page of their book, ' +
    '"setup" to set up or change an exam, "ask" when they ask about a science idea (put the idea in English in "topic"), or "none" to keep talking. ' +
    'When "go" is not "none", say only one short line that you are opening it: do not teach, do not answer the science question, and do not ask a question, because the next screen does that. ' +
    'Use "none" unless the student asked for it or clearly agreed to it. If no exam is set up and they want to study, use "setup" and ask them to say their class, subject, exam date and chapters. ' +
    'Reply ONLY with JSON: {"say":"...","go":"...","topic":""}';
  const past = history.map((h) => `${h.who === 'me' ? 'Student' : 'You'}: ${h.text}`).join('\n');
  const result = await claudeJson(system, `${past ? `${past}\n` : ''}Student: ${text}`, 600);
  return {
    say: String(result.say || '').slice(0, 600),
    go: TALK_ACTIONS.includes(result.go) ? result.go : 'none',
    topic: String(result.topic || '').slice(0, 200),
  };
}

async function writeTeachText(concept, language) {
  if (API_KEY) {
    try {
      const system =
        `You are an experienced science teacher preparing a Class 8 student for a school exam. The lesson is spoken. The student speaks ${language} at home. ` +
        `Speak in clear, correct, standard spoken ${language}, in ${language} script: the way a good teacher speaks in class. ` +
        'No slang, no fillers, no jokes, no greetings, no pet names, no praise. Keep every science word in English letters, exactly as it is written in the exam: never translate a science word. ' +
        'This will be read aloud, so use short, complete sentences and no lists or symbols. ' +
        'State the definition precisely. Give one everyday example. Repeat the key science words once. Do not ask a question and do not give an instruction at the end. Three or four short sentences in all. ' +
        'Reply ONLY with JSON: {"text":"..."}';
      // Indian scripts take many tokens, so allow room.
      const result = await claudeJson(system, `Concept: ${concept.name}. Reference: ${concept.definition}`, 1500);
      if (result.text) return { say: String(result.text), lang: language };
    } catch (err) {
      console.error('Teaching text failed:', err.message);
    }
  }
  return { say: concept.definition, lang: 'English' };
}

function plainWords(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// The question names a concept outright ("what is the unit of force"). The longest name found wins.
function matchConceptByName(text, concepts) {
  const asked = ' ' + plainWords(text) + ' ';
  let best = null;
  for (const c of concepts) {
    const name = plainWords(c.name);
    if (name && asked.includes(' ' + name + ' ') && (!best || name.length > plainWords(best.name).length)) best = c;
  }
  return best;
}

// A looser match for when there is no AI key: most of the words of a concept's name, allowing one wrong letter.
function matchConceptByWords(text, concepts) {
  const words = plainWords(text).split(' ').filter((w) => w.length >= 4);
  let best = null;
  let bestScore = 0;
  for (const c of concepts) {
    const nameWords = plainWords(c.name).split(' ').filter((w) => w.length >= 4);
    if (!nameWords.length) continue;
    const hits = nameWords.filter((n) => words.some((w) => w === n || levenshtein(w, n) <= 1 || (n.length >= 5 && (w.startsWith(n.slice(0, 5)))))).length;
    const score = hits / nameWords.length + hits * 0.01;
    if (hits && score > bestScore) { best = c; bestScore = score; }
  }
  return bestScore >= 0.6 ? best : null;
}

// With Claude: the question may be in the home language, misheard, or describe the idea without naming it.
async function claudeFindConcept(text, concepts, language) {
  const list = concepts.map((c) => `${c.id} | ${c.name}`).join('\n');
  const system =
    `A Class 8 student asked a question aloud, in ${language}, in English, or in a mix; speech-to-text may have misheard words. ` +
    'First work out, in English, what science idea the question is about. Then, from the list of concepts in their science book, ' +
    'pick the ONE concept that best answers it. A question about everyday science almost always matches a concept: choose the closest one. ' +
    'Use null only when the question has nothing to do with school science. ' +
    'Reply ONLY with JSON: {"meaning":"the question in a few English words","id":"..."} or {"meaning":"...","id":null}.';
  const user = `Concepts (id | name):\n${list}\n\nThe student asked: """${text}"""`;
  // The small model sometimes answers "none" to a question it matches a moment later, so ask a second time before giving up.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const result = await claudeJson(system, user, 200);
      const concept = concepts.find((c) => c.id === result.id);
      if (concept) return concept;
    } catch (err) {
      if (attempt === 2) throw err;
    }
  }
  return null;
}

// ---------- exam setup (by voice or text) ----------

// Demo parser: reads the common phrasing from a spoken description. Claude mode uses claudeParseExam.
// "asked" is the question the app last put to the student, so a short answer such as "eight" or "5 to 10" is understood.
const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13 };

function parseExamDemo(text, asked) {
  let t = ' ' + text.toLowerCase() + ' ';
  for (const [word, n] of Object.entries(NUMBER_WORDS)) t = t.replace(new RegExp('\\b' + word + '\\b', 'g'), String(n));
  const about = String(asked || '').toLowerCase();
  const subjects = { science: 'Science', maths: 'Maths', math: 'Maths', english: 'English', social: 'Social Science', hindi: 'Hindi' };
  const subjectKey = Object.keys(subjects).find((k) => t.includes(k));
  const month = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
  const dayFirst = t.match(new RegExp('(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?' + month));
  const monthFirst = t.match(new RegExp('\\b' + month + '\\s+(\\d{1,2})(?:st|nd|rd|th)?'));
  const pct = t.match(/(\d{1,3})\s*(?:%|percent)/);

  let examDate = null;
  const day = dayFirst ? Number(dayFirst[1]) : monthFirst ? Number(monthFirst[2]) : null;
  const monthName = dayFirst ? dayFirst[2] : monthFirst ? monthFirst[1] : null;
  if (day && monthName) {
    const m = MONTHS.indexOf(monthName);
    const [y, mm, dd] = todayKey().split('-').map(Number);
    let year = y;
    if (m + 1 < mm || (m + 1 === mm && day < dd)) year += 1;
    examDate = `${year}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  // Take the date words out, so "12" in "12 December" is not read as a class or a chapter.
  const rest = t.replace(dayFirst ? dayFirst[0] : monthFirst ? monthFirst[0] : '', ' ');

  let cls = rest.match(/(?:class|grade|standard)\s*(\d{1,2})/) || rest.match(/(\d{1,2})(?:st|nd|rd|th)\s*(?:class|grade|standard)/);
  let chapters = rest.match(/(?:chapters?|lessons?|units?)\s*(\d{1,2})\s*(?:to|-|through|till|until|and)\s*(\d{1,2})/);
  if (!chapters) {
    const single = rest.match(/(?:chapter|lesson|unit)\s*(\d{1,2})/);
    if (single) chapters = [null, single[1], single[1]];
  }
  // A bare answer to the app's question: "5 to 10" is the chapters; a single number is the class if that was asked, else the chapter.
  if (!chapters && about.includes('chapter')) {
    const range = rest.match(/(\d{1,2})\s*(?:to|-|through|till|until|and)\s*(\d{1,2})/);
    const one = rest.match(/\b(\d{1,2})\b/);
    if (range) chapters = [null, range[1], range[2]];
    else if (one && !cls && !about.includes('class')) chapters = [null, one[1], one[1]];
  }
  if (!cls && !chapters && about.includes('class')) cls = rest.match(/\b(\d{1,2})\b/);

  return {
    class: cls ? Number(cls[1]) : null,
    subject: subjectKey ? subjects[subjectKey] : null,
    chapters: chapters ? [Number(chapters[1]), Number(chapters[2])].sort((x, y) => x - y) : null,
    topics: null,
    examDate,
    preparedPct: pct ? Number(pct[1]) : null,
  };
}

async function claudeParseExam(text, known, asked) {
  const system =
    "Extract exam details from what a student just said. Speech-to-text may have misheard words, so read for meaning. Reply ONLY with JSON: " +
    '{"class":number|null,"subject":string|null,"chapters":[from,to]|null,"topics":["chapter or topic names, if the student named any"]|null,' +
    '"examDate":"YYYY-MM-DD"|null,"preparedPct":number|null}. ' +
    `Today is ${todayKey()}; a date with no year means the next such date. Use null for anything the student did not state. Do not guess.` +
    (asked ? ` The app had just asked the student: "${asked}". A short reply answers that question.` : '') +
    (known ? ` Already known from earlier (do not repeat it, use null): ${JSON.stringify(known)}.` : '');
  return claudeJson(system, text);
}

// Keeps only well-formed details. Used on what the model returns and on what the app sends back as already known.
function cleanExam(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const cls = Number(r.class);
  const ch = Array.isArray(r.chapters) ? r.chapters.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 100) : [];
  const topics = Array.isArray(r.topics) ? r.topics.map((x) => String(x).slice(0, 80)).filter(Boolean).slice(0, 30) : [];
  const pct = Number(r.preparedPct);
  return {
    class: Number.isInteger(cls) && cls >= 1 && cls <= 12 ? cls : null,
    subject: typeof r.subject === 'string' && r.subject.trim() ? r.subject.trim().slice(0, 40).replace(/^./, (c) => c.toUpperCase()) : null,
    chapters: ch.length ? [Math.min(...ch), Math.max(...ch)] : null,
    topics: topics.length ? topics : null,
    examDate: typeof r.examDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.examDate) ? r.examDate : null,
    preparedPct: r.preparedPct != null && pct >= 0 && pct <= 100 ? pct : null,
  };
}

// What the student said now replaces an earlier detail; anything not mentioned now is kept.
function mergeExam(known, fresh) {
  const merged = {};
  for (const key of ['class', 'subject', 'chapters', 'topics', 'examDate', 'preparedPct']) {
    merged[key] = fresh[key] != null ? fresh[key] : known[key];
  }
  return merged;
}

function examQuestions(parsed) {
  const questions = [];
  if (!parsed.class) questions.push('Which class is it?');
  if (!parsed.subject) questions.push('Which subject?');
  if (!parsed.chapters && !(parsed.topics && parsed.topics.length)) questions.push('Which chapters does the exam cover?');
  if (!parsed.examDate) questions.push('When is the exam?');
  return questions;
}

// One question that names everything still missing, so the student is asked once.
function examAsk(parsed) {
  const need = [];
  if (!parsed.class) need.push('your class');
  if (!parsed.subject) need.push('the subject');
  if (!parsed.chapters && !(parsed.topics && parsed.topics.length)) need.push('the chapters');
  if (!parsed.examDate) need.push('the exam date');
  if (need.length <= 1) return examQuestions(parsed)[0] || '';
  return `I still need ${need.slice(0, -1).join(', ')} and ${need[need.length - 1]}.`;
}

// A short line of what is understood so far, shown on the Setup screen.
function examHave(parsed) {
  const parts = [];
  if (parsed.class) parts.push(`Class ${parsed.class}`);
  if (parsed.subject) parts.push(parsed.subject);
  if (parsed.chapters) parts.push(parsed.chapters[0] === parsed.chapters[1] ? `Chapter ${parsed.chapters[0]}` : `Chapters ${parsed.chapters[0]} to ${parsed.chapters[1]}`);
  else if (parsed.topics && parsed.topics.length) parts.push(parsed.topics.join(', '));
  if (parsed.examDate) {
    const [, m, d] = parsed.examDate.split('-').map(Number);
    parts.push(`${d} ${MONTHS[m - 1].replace(/^./, (c) => c.toUpperCase())}`);
  }
  return parts.join(' · ');
}

// ---------- learner memory, review, rapid-fire, adaptive language ----------

// Spaced review: a correct answer doubles the wait, a hesitant one keeps it, a failure resets it to one day.
function updateMemory(progress, conceptId, score) {
  progress.memory = progress.memory || {};
  // The first time a concept is explained well enough, note the day. The plan counts it as learned.
  progress.learnedOn = progress.learnedOn || {};
  if (score >= LEARNED_SCORE && !progress.learnedOn[conceptId]) progress.learnedOn[conceptId] = todayKey();
  const prev = progress.memory[conceptId] || { interval: 1 };
  const correct = score >= 85;
  const hesitant = score >= 60 && score < 85;
  const interval = correct ? Math.max(1, prev.interval * 2) : hesitant ? Math.max(1, prev.interval) : 1;
  progress.memory[conceptId] = {
    interval,
    lastResult: correct ? 'correct' : hesitant ? 'hesitant' : 'failed',
    lastScore: score,
    nextReview: Date.now() + interval * 86400000,
  };
}

// ---------- exams, scope and the study plan ----------

const LEARNED_SCORE = 60;

function todayKey() {
  // The study day follows Indian time.
  return new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
}

function conceptsFor(progress) {
  return ALL_CONCEPTS.concat(progress.custom || []);
}

function isLearned(memory, id) {
  return Boolean(memory[id] && memory[id].lastScore >= LEARNED_SCORE);
}

// Exams still ahead, soonest first. With no exam set up, a small demo exam on Chapter 2 is used.
function examsOf(progress) {
  const upcoming = (progress.exams || []).filter((e) => e.examDate >= todayKey());
  if (upcoming.length) return upcoming.sort((a, b) => a.examDate.localeCompare(b.examDate));
  return [{
    id: 'demo',
    isDefault: true,
    class: 8,
    subject: 'Science',
    chapters: [2, 2],
    examDate: chapter.examDate,
    conceptIds: ALL_CONCEPTS.filter((c) => c.chapter === 2).map((c) => c.id),
  }];
}

// Every concept the student must know, in the order to learn it: soonest exam first, then book order.
function scopeConcepts(progress) {
  const byId = new Map(conceptsFor(progress).map((c) => [c.id, c]));
  const seen = new Set();
  const list = [];
  for (const exam of examsOf(progress)) {
    for (const id of exam.conceptIds) {
      if (seen.has(id) || !byId.has(id)) continue;
      seen.add(id);
      list.push(byId.get(id));
    }
  }
  return list;
}

// The plan is worked out fresh each day, so a missed day is caught up automatically:
// what is still unlearned is spread over the learning days left before each exam.
// The last days before an exam (up to five) are kept for revision.
function buildPlan(progress) {
  const memory = progress.memory || {};
  const scope = scopeConcepts(progress);
  const byId = new Map(scope.map((c) => [c.id, c]));
  const counted = new Set();
  let stillToLearn = 0;
  let quota = 0;

  const exams = examsOf(progress).map((exam) => {
    const daysLeft = daysUntil(exam.examDate);
    const revisionDays = Math.min(5, Math.floor(daysLeft * 0.2));
    const learnDays = Math.max(1, daysLeft - revisionDays);
    for (const id of exam.conceptIds) {
      if (counted.has(id) || !byId.has(id)) continue;
      counted.add(id);
      if (!isLearned(memory, id)) stillToLearn += 1;
    }
    const needPerDay = Math.ceil(stillToLearn / learnDays);
    quota = Math.max(quota, needPerDay);
    const ids = exam.conceptIds.filter((id) => byId.has(id));
    return {
      id: exam.id,
      isDefault: Boolean(exam.isDefault),
      generated: Boolean(exam.generated),
      class: exam.class,
      subject: exam.subject,
      chapters: exam.chapters || null,
      topics: exam.topics || null,
      examDate: exam.examDate,
      daysLeft,
      revisionDays,
      total: ids.length,
      learned: ids.filter((id) => isLearned(memory, id)).length,
      needPerDay,
    };
  });

  const unlearned = scope.filter((c) => !isLearned(memory, c.id));
  const learnedToday = Object.values(progress.learnedOn || {}).filter((day) => day === todayKey()).length;
  const learnNow = unlearned.slice(0, Math.max(0, quota - learnedToday));
  const reviewNow = scope
    .filter((c) => isLearned(memory, c.id) && memory[c.id].nextReview <= Date.now())
    .slice(0, 5);
  const item = (c, kind) => ({ conceptId: c.id, name: c.name, chapter: c.chapter, kind });

  // A day-by-day view of what is left, at today's pace.
  const days = [];
  let cursor = 0;
  for (let d = 0; cursor < unlearned.length && d < 120; d += 1) {
    const take = d === 0 ? learnNow.length : quota;
    const slice = unlearned.slice(cursor, cursor + take);
    cursor += take;
    if (!slice.length) continue;
    const date = new Date(Date.now() + 5.5 * 3600000 + d * 86400000).toISOString().slice(0, 10);
    days.push({ day: d + 1, date, concepts: slice.map((c) => c.name), chapter: slice[0].chapter });
  }

  return {
    exams,
    quota,
    learnedToday,
    today: learnNow.map((c) => item(c, 'learn')).concat(reviewNow.map((c) => item(c, 'review'))),
    days,
    totals: { total: scope.length, learned: scope.length - unlearned.length },
    heavy: quota > 8,
    hasExam: !exams[0].isDefault,
  };
}

// A short spoken summary of the plan.
function planSummary(plan) {
  const first = plan.exams[0];
  const left = plan.totals.total - plan.totals.learned;
  const todayNames = plan.today.filter((t) => t.kind === 'learn').slice(0, 3).map((t) => t.name).join(', ');
  return (
    `You have ${first.daysLeft} day${first.daysLeft === 1 ? '' : 's'} to your ${first.subject} exam, and ${left} concept${left === 1 ? '' : 's'} to learn. ` +
    `We will do ${plan.quota} a day` +
    (first.revisionDays ? ` and keep the last ${first.revisionDays} day${first.revisionDays === 1 ? '' : 's'} for revision. ` : '. ') +
    (plan.heavy ? 'That is a heavy plan, so start today. ' : '') +
    (todayNames ? `Today we start with ${todayNames}.` : 'You are done for today.')
  );
}

// Concepts for an exam on the built-in syllabus, by chapter range.
function builtInConceptIds(parsed) {
  if (parsed.class !== 8 || !/science/i.test(parsed.subject || '') || !parsed.chapters) return null;
  const [from, to] = parsed.chapters;
  const ids = ALL_CONCEPTS.filter((c) => c.chapter >= from && c.chapter <= to).map((c) => c.id);
  return ids.length ? ids : null;
}

// For any other class or subject, Claude drafts the concept list from the chapter names the student gives.
async function claudeDraftConcepts(parsed) {
  const system =
    `List what a Class ${parsed.class} student in India must know for a ${parsed.subject} exam on the given chapters. ` +
    'Give 5 to 9 concepts for each chapter, covering the whole chapter. Reply ONLY with JSON: ' +
    '{"chapters":[{"title":"...","concepts":[{"name":"...","definition":"one or two plain sentences","keyTerms":["three","short","terms"],"followUp":"one short question"}]}]}';
  const result = await claudeJson(system, `Chapters: ${parsed.topics.join('; ')}`, 6000);
  const stamp = Date.now().toString(36);
  return (result.chapters || []).flatMap((ch, ci) =>
    (ch.concepts || []).map((c, i) => ({
      id: `x${stamp}-${ci}-${i}`,
      name: String(c.name || '').slice(0, 80),
      definition: String(c.definition || '').slice(0, 400),
      keyTerms: (c.keyTerms || []).slice(0, 4).map((t) => String(t).slice(0, 40)),
      hint: `Think about these words: ${(c.keyTerms || []).slice(0, 2).join(' and ')}.`,
      followUp: String(c.followUp || 'Can you give an example?').slice(0, 200),
      misconceptions: [],
      chapter: String(ch.title || parsed.subject).slice(0, 60),
      chapterTitle: String(ch.title || parsed.subject).slice(0, 60),
    }))
  );
}

function dueConcepts(progress) {
  const memory = progress.memory || {};
  return scopeConcepts(progress).filter((c) => isLearned(memory, c.id) && memory[c.id].nextReview <= Date.now());
}

// Adaptive language: home language first, then mixed, then English, as the student's English share rises.
function languageMode(progress, conceptId) {
  const recent = (progress.attempts || [])
    .filter((a) => a.type === 'explain' && a.conceptId === conceptId && a.meta)
    .slice(-3);
  if (!recent.length) return 'home';
  const share = average(recent.map((a) => a.meta.englishShare));
  return share < 0.3 ? 'home' : share < 0.7 ? 'mixed' : 'english';
}

// Rapid-fire: weak and due concepts first, then the rest in a varied order.
function rapidFireQueue(progress) {
  const memory = progress.memory || {};
  const scope = scopeConcepts(progress);
  const weak = scope.filter((c) => memory[c.id] && memory[c.id].lastResult !== 'correct').map((c) => c.id);
  const due = dueConcepts(progress).map((c) => c.id);
  // Concepts already studied come before ones not yet started.
  const studied = scope.filter((c) => memory[c.id]).map((c) => c.id).sort(() => Math.random() - 0.5);
  const rest = scope.map((c) => c.id);
  return [...new Set([...weak, ...due, ...studied, ...rest])].slice(0, 5);
}

// Daily history for the dashboard chart: one point per day, the last 14 days with answers.
function dailyHistory(explains) {
  const days = {};
  for (const a of explains) {
    const day = new Date(a.at).toISOString().slice(0, 10);
    (days[day] = days[day] || []).push(a.score);
  }
  return Object.keys(days)
    .sort()
    .slice(-14)
    .map((day) => ({ day, answers: days[day].length, avgScore: Math.round(average(days[day])) }));
}

// ---------- dashboard ----------

function buildDashboard(progress) {
  const attempts = progress.attempts;
  const plan = buildPlan(progress);
  const scope = scopeConcepts(progress);
  const memory = progress.memory || {};
  const explains = attempts.filter((a) => a.type === 'explain');
  const recalls = attempts.filter((a) => a.type === 'recall');
  const englishPractice = attempts.filter((a) => a.type === 'english');
  const total = scope.length;
  const learned = plan.totals.learned;

  const bestByConcept = {};
  for (const a of explains) {
    bestByConcept[a.conceptId] = Math.max(bestByConcept[a.conceptId] || 0, a.score);
  }
  const scopeScores = scope.filter((c) => bestByConcept[c.id] !== undefined).map((c) => bestByConcept[c.id]);
  const mastery = Math.round(average(scopeScores));
  const retention = recalls.length ? Math.round((recalls.filter((a) => a.passed).length / recalls.length) * 100) : 0;

  // Confidence: concepts not yet practised count as zero, so it only rises as the syllabus is covered.
  const readiness = Math.round(scope.reduce((s, c) => s + (bestByConcept[c.id] || 0), 0) / Math.max(1, total));
  // The range narrows as more explanations are graded (about 1/sqrt(n), kept between 5 and 30 points).
  const spread = Math.max(5, Math.min(30, Math.round(40 / Math.sqrt(explains.length + 1))));

  const first = plan.exams[0];
  const weekAgo = Date.now() - 7 * 86400000;
  const learnedThisWeek = Object.values(progress.learnedOn || {}).filter((d) => new Date(d).getTime() >= weekAgo).length;

  // Fluency: filler words and response delay from the browser's timing. Estimate only.
  const withMeta = explains.filter((a) => a.meta);
  const fluency = withMeta.length
    ? clampScore(
        100 -
          average(withMeta.map((a) => a.meta.fillers)) * 10 -
          Math.max(0, average(withMeta.map((a) => a.meta.responseMs)) / 1000 - 3) * 5
      )
    : null;
  // English readiness: share of each answer's words that are English.
  const englishReadiness = explains.length
    ? Math.round(average(explains.map((a) => (a.meta ? a.meta.englishShare : 0))) * 100)
    : null;
  const termsLearned = new Set(explains.flatMap((a) => a.termsHit || [])).size;

  // Return: on how many of the last 7 days the student came back and answered something.
  const dayOf = (at) => new Date(at + 5.5 * 3600000).toISOString().slice(0, 10);
  const returnDays = new Set(attempts.filter((a) => a.at >= weekAgo).map((a) => dayOf(a.at))).size;
  // Decision: are marks rising? The later half of the graded answers is compared with the earlier half.
  let decision = { state: 'none', change: 0, text: 'Answer at least 4 questions and I will tell you if your marks are rising.' };
  if (explains.length >= 4) {
    const half = Math.floor(explains.length / 2);
    const before = average(explains.slice(0, half).map((a) => a.score));
    const after = average(explains.slice(-half).map((a) => a.score));
    const change = Math.round(after - before);
    decision = change >= 5
      ? { state: 'up', change, text: `Marks are rising, up ${change} points. Keep going with the plan.` }
      : change <= -5
        ? { state: 'down', change, text: `Marks have dropped ${-change} points. Slow down and use Recall on the weak concepts.` }
        : { state: 'flat', change, text: 'Marks are steady. Use Recall and the Rapid-fire test to push them up.' };
  }

  const strong = scope.filter((c) => (bestByConcept[c.id] || 0) >= 85).map((c) => c.name);
  const weak = scope.filter((c) => bestByConcept[c.id] !== undefined && bestByConcept[c.id] < LEARNED_SCORE).map((c) => c.name);
  const chaptersLeft = new Set(scope.filter((c) => !isLearned(memory, c.id)).map((c) => c.chapter)).size;

  return {
    chapter: plan.exams.map((e) => `${e.subject}, Class ${e.class}`).join(' · '),
    exam: { class: first.class, subject: first.subject, preparedPct: null },
    exams: plan.exams,
    examDate: first.examDate,
    daysLeft: first.daysLeft,
    coverage: { practised: learned, total, pct: Math.round((learned / Math.max(1, total)) * 100), chaptersLeft },
    mastery,
    retention,
    fluency,
    englishReadiness,
    englishPractice: englishPractice.length,
    returnDays,
    decision,
    termsLearned,
    pace: { needPerDay: plan.quota, actualPerDay: Math.round((learnedThisWeek / 7) * 10) / 10 },
    readiness: {
      score: readiness,
      low: Math.max(0, readiness - spread),
      high: Math.min(100, readiness + spread),
      label: 'Estimate, not a guarantee.',
    },
    due: plan.today.length,
    history: dailyHistory(explains),
    todayPlan: plan.today.map((t) => `${t.kind === 'learn' ? 'Learn' : 'Review'}: ${t.name}`),
    strong: strong.slice(0, 5),
    weak: weak.slice(0, 5),
    lastLanguage: progress.lastLanguage || null,
    mode: API_KEY ? 'claude' : 'demo',
  };
}
// ---------- routes ----------

async function handleApi(req, res, url) {
  const studentId = studentIdFrom(req);

  if (req.method === 'GET' && url.pathname === '/api/status') {
    if (sarvamOutUntil && Date.now() > sarvamOutUntil) probeSarvam();
    return sendJson(res, 200, {
      mode: API_KEY ? 'claude' : 'demo',
      model: API_KEY ? MODEL : null,
      stt: sarvamReady() ? 'sarvam' : 'browser',
      tts: SARVAM_KEY ? 'sarvam' : 'browser', // with Sarvam set up, the phone's own voice is never used
      voiceNote: SARVAM_KEY && !sarvamReady() ? 'Sarvam has no credits; using the phone voice' : '',
      storage: store.kind,
      storageNote: store.note,
      sttModel: SARVAM_KEY ? SARVAM_MODEL : null,
      languages: LANGUAGES,
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/config') {
    // directSignIn: no email is sent; a name and email sign the student in at once.
    return sendJson(res, 200, { signInReady: true, emailReady: Boolean(RESEND_API_KEY), directSignIn: DEMO_SIGNIN });
  }

  if (req.method === 'GET' && url.pathname === '/api/me') {
    const progress = loadProgress(studentId);
    const session = sessionFrom(req);
    return sendJson(res, 200, {
      studentId,
      signedIn: Boolean(session),
      name: session ? session.name : null,
      lastLanguage: progress.lastLanguage || null,
      examSet: Boolean((progress.exams || []).length),
    });
  }

  // Step 1: the student enters an email and first name. We email a one-time link.
  if (req.method === 'POST' && url.pathname === '/api/auth/request') {
    const body = await readJsonBody(req);
    const email = String(body.email || '').trim().toLowerCase().slice(0, 120);
    const name = String(body.name || '').trim().slice(0, 30) || 'Student';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { error: 'Enter a valid email address.' });
    const emailHash = sha256(email);
    if (DEMO_SIGNIN) {
      const demoToken = makeToken({ studentId: `d-${emailHash.slice(0, 24)}`, name, createdAt: Date.now() });
      return sendJson(res, 200, { token: demoToken, name, demo: true });
    }
    if (!withinSendLimit(emailHash)) {
      return sendJson(res, 429, { error: 'Too many links requested. Wait ten minutes and try again.' });
    }
    const token = crypto.randomBytes(24).toString('hex');
    pendingLinks.set(sha256(token), { emailHash, name, expires: Date.now() + LINK_MINUTES * 60000 });
    try {
      await sendSignInEmail(email, `${baseUrl(req)}/?verify=${token}`);
    } catch (err) {
      console.error(err.message);
      return sendJson(res, 502, { error: 'We could not send the email. Try again in a few minutes.' });
    }
    return sendJson(res, 200, { sent: true, emailReady: Boolean(RESEND_API_KEY) });
  }

  // Step 2: the student taps the link, and the page sends the token here. The token works once.
  if (req.method === 'POST' && url.pathname === '/api/auth/verify') {
    const body = await readJsonBody(req);
    const key = sha256(String(body.token || ''));
    const pending = pendingLinks.get(key);
    pendingLinks.delete(key);
    if (!pending || pending.expires < Date.now()) {
      return sendJson(res, 401, { error: 'This link has expired or was already used. Request a new one.' });
    }
    const sessionToken = makeToken({
      studentId: `e-${pending.emailHash.slice(0, 24)}`,
      name: pending.name,
      createdAt: Date.now(),
    });
    return sendJson(res, 200, { token: sessionToken, name: pending.name });
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
    sessions.delete(String(req.headers['x-session'] || ''));
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/chapter') {
    const progress = loadProgress(studentId);
    const exams = examsOf(progress);
    return sendJson(res, 200, {
      title: exams.map((e) => `${e.subject}, Class ${e.class}`).join(' · '),
      examDate: exams[0].examDate,
      concepts: scopeConcepts(progress).map((c) => ({ id: c.id, name: c.name, definition: c.definition, chapter: c.chapter })),
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/transcribe') {
    if (!sarvamReady()) return sendJson(res, 404, { error: 'Sarvam is not available. Use browser speech.' });
    const audio = await readRawBody(req, MAX_AUDIO_BYTES);
    if (!audio.length) return sendJson(res, 400, { error: 'No audio received' });
    const requested = url.searchParams.get('lang') || 'Hindi';
    const languageCode = LANG_CODES[requested] || 'unknown';
    try {
      const result = await sarvamTranscribe(audio, req.headers['content-type'], languageCode);
      return sendJson(res, 200, result);
    } catch (err) {
      console.error(err.message);
      return sendJson(res, 502, { error: 'Speech service unavailable. Try again or type your answer.' });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/explain') {
    const body = await readJsonBody(req);
    const concept = findConcept(body.conceptId, loadProgress(studentId));
    if (!concept) return sendJson(res, 404, { error: 'Unknown concept' });
    const answer = String(body.answer || '').slice(0, 2000);
    if (!answer.trim()) return sendJson(res, 400, { error: 'Empty answer' });

    const language = LANGUAGES.includes(body.language) ? body.language : 'Hindi';
    let result;
    if (API_KEY) {
      let tellMarks;
      const early = new Promise((resolve) => { tellMarks = resolve; });
      const full = claudeGradeExplain(concept, answer, language, tellMarks).catch((err) => {
        console.error(err.message);
        return { ...demoGradeExplain(concept, answer), source: 'demo-fallback', fallbackReason: String(err.message || '').slice(0, 160) };
      });
      const first = await Promise.race([early.then((marks) => ({ earlyMarks: marks })), full]);
      if (first.earlyMarks === undefined) {
        result = first;
      } else {
        // The marks are known: answer now, and let the app collect the feedback sentence when it is written.
        const question = examQuestion(concept);
        const key = require('crypto').randomUUID();
        pendingFeedback.set(key, full);
        setTimeout(() => pendingFeedback.delete(key), 60000);
        result = {
          marks: first.earlyMarks,
          maxMarks: question.marks,
          score: clampScore((first.earlyMarks / question.marks) * 100),
          feedback: '',
          feedbackKey: key,
          modelAnswer: String(concept.definition).slice(0, 400),
          source: 'claude',
        };
      }
    } else {
      result = demoGradeExplain(concept, answer);
    }

    // Grounded feedback: name the concept and its source so the student can see where it comes from.
    result.citation = { concept: concept.name, source: sourceFor(concept) };
    result.question = examQuestion(concept);

    const meta = body.meta && typeof body.meta === 'object' ? body.meta : {};
    const progress = loadProgress(studentId);
    progress.attempts.push({
      type: 'explain',
      conceptId: concept.id,
      score: result.score,
      marks: result.marks,
      maxMarks: result.maxMarks,
      at: Date.now(),
      language,
      meta: {
        responseMs: Number(meta.responseMs) || 0,
        fillers: Number(meta.fillers) || 0,
        englishShare: Math.min(1, Math.max(0, Number(meta.englishShare) || 0)),
      },
      termsHit: matchTerms(answer, concept).hits,
    });
    progress.lastLanguage = language;
    updateMemory(progress, concept.id, result.score);
    result.languageMode = languageMode(progress, concept.id);
    saveProgress(studentId, progress);
    // Tell the app what comes next in today's plan, so the session can move on by voice.
    const todayLeft = buildPlan(progress).today.filter((t) => t.conceptId !== concept.id);
    result.learned = isLearned(progress.memory, concept.id);
    result.next = todayLeft[0] || null;
    result.leftToday = todayLeft.length;
    return sendJson(res, 200, result);
  }

  // The app's voice: turns a reply into speech with Sarvam, so it sounds natural in Indian languages.
  if (req.method === 'POST' && url.pathname === '/api/speak') {
    if (!sarvamReady()) return sendJson(res, 404, { error: 'Voice service is not available.' });
    const body = await readJsonBody(req);
    const text = String(body.text || '').trim().slice(0, 700);
    if (!text) return sendJson(res, 400, { error: 'Nothing to say' });
    try {
      // An optional voice name lets a second voice be used, for example for a narrator. Anything else falls back to the default.
      const speaker = /^[a-z]{2,20}$/.test(String(body.speaker || '')) ? body.speaker : '';
      const audio = await cachedSpeech(text, LANG_CODES[body.language] || 'en-IN', speaker);
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
      return res.end(audio);
    } catch (err) {
      return sendJson(res, 502, { error: 'Voice service unavailable.', detail: String(err.message || '').slice(0, 220) });
    }
  }

  // My notes: a photo of the student's notes, read and explained aloud.
  if (req.method === 'POST' && url.pathname === '/api/notes') {
    if (!API_KEY) return sendJson(res, 503, { error: 'Reading notes needs Claude to be connected.' });
    const type = String(req.headers['content-type'] || '').split(';')[0].trim();
    if (!/^image\/(jpeg|png|webp)$/.test(type)) return sendJson(res, 400, { error: 'Send a photo.' });
    const photo = await readRawBody(req, MAX_PHOTO_BYTES);
    if (!photo.length) return sendJson(res, 400, { error: 'No photo received' });
    const requested = url.searchParams.get('language');
    const language = LANGUAGES.includes(requested) ? requested : 'Hindi';
    try {
      const note = await claudeReadNotes(photo, type, language);
      const usable = Boolean(note.title && note.question && note.points.length);
      if (usable) notesByStudent.set(studentId, note); // kept in memory only; the photo itself is not stored
      if (notesByStudent.size > 300) notesByStudent.delete(notesByStudent.keys().next().value);
      return sendJson(res, 200, { title: note.title, say: note.say, question: usable ? note.question : '', marks: note.points.length, lang: language });
    } catch (err) {
      console.error('Notes failed:', err.message);
      return sendJson(res, 502, { error: 'I could not read that photo. Try again.' });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/notes-answer') {
    const body = await readJsonBody(req);
    const note = notesByStudent.get(studentId);
    if (!note || !API_KEY) return sendJson(res, 404, { error: 'Take a photo of your notes first.' });
    const language = LANGUAGES.includes(body.language) ? body.language : 'Hindi';
    try {
      const result = await claudeGradeNotes(note, String(body.answer || '').slice(0, 2000), language);
      return sendJson(res, 200, { ...result, lang: language, answer: note.points.join('. ') });
    } catch (err) {
      console.error('Notes marking failed:', err.message);
      return sendJson(res, 502, { error: 'I could not mark that. Say it again.' });
    }
  }

  // The feedback sentence for an answer whose marks were already sent.
  if (req.method === 'GET' && url.pathname === '/api/explain-feedback') {
    const waiting = pendingFeedback.get(String(url.searchParams.get('key') || ''));
    if (!waiting) return sendJson(res, 404, { error: 'No feedback is waiting' });
    const done = await waiting;
    return sendJson(res, 200, { feedback: String(done.feedback || '') });
  }

  // Learn first: the app explains the concept aloud before the student explains it back.
  if (req.method === 'GET' && url.pathname === '/api/learn') {
    const concept = findConcept(url.searchParams.get('conceptId'), loadProgress(studentId));
    if (!concept) return sendJson(res, 404, { error: 'Unknown concept' });
    const requested = url.searchParams.get('language');
    const language = LANGUAGES.includes(requested) ? requested : 'Hindi';
    const memory = loadProgress(studentId).memory || {};
    const learned = Boolean(memory[concept.id] && memory[concept.id].lastResult === 'correct');
    const question = examQuestion(concept);
    // A concept already answered well is not taught again: the question comes straight away.
    const taught = learned ? { say: '', lang: 'English' } : await teachText(concept, language);
    return sendJson(res, 200, { ...taught, learned, question, modelAnswer: String(concept.definition).slice(0, 400), source: taught.lang === 'English' ? 'demo' : 'claude' });
  }

  // The home mic: the student says anything; the app answers aloud and says where to go next.
  if (req.method === 'POST' && url.pathname === '/api/talk') {
    const body = await readJsonBody(req);
    const text = String(body.text || '').slice(0, 400);
    if (!text.trim()) return sendJson(res, 400, { error: 'Nothing was said' });
    if (!API_KEY) return sendJson(res, 200, { say: '', go: 'ask', topic: text, lang: 'English', source: 'demo' });
    const language = LANGUAGES.includes(body.language) ? body.language : 'Hindi';
    const name = String(body.name || '').replace(/[^\p{L} .'-]/gu, '').slice(0, 30);
    const history = (Array.isArray(body.history) ? body.history : []).slice(-6)
      .map((h) => ({ who: h && h.who === 'me' ? 'me' : 'app', text: String((h && h.text) || '').slice(0, 300) }));
    try {
      const reply = await claudeTalk(text, language, name, buildPlan(loadProgress(studentId)), history);
      return sendJson(res, 200, { ...reply, lang: language, source: 'claude' });
    } catch (err) {
      console.error('Talk failed:', err.message);
      return sendJson(res, 200, { say: '', go: 'ask', topic: text, lang: 'English', source: 'demo-fallback' });
    }
  }

  // Ask anything: the student asks about any concept in the book, by voice or text. The app finds it and explains it.
  if (req.method === 'POST' && url.pathname === '/api/ask') {
    const body = await readJsonBody(req);
    const text = String(body.text || '').slice(0, 300);
    if (!text.trim()) return sendJson(res, 400, { error: 'Empty question' });
    const language = LANGUAGES.includes(body.language) ? body.language : 'Hindi';
    const concepts = conceptsFor(loadProgress(studentId));
    // With the AI key, the model reads the question (any language, misheard words). Without it, the words are matched.
    // A question that names a concept outright ("what is friction") needs no search, so it is answered at once.
    let concept = matchConceptByName(text, concepts);
    if (!concept && API_KEY) {
      try {
        concept = await claudeFindConcept(text, concepts, language);
      } catch (err) {
        console.error('Concept search failed:', err.message);
      }
    }
    if (!concept) concept = matchConceptByWords(text, concepts);
    if (!concept) {
      const say = 'I could not find that in your Class 8 Science book. Ask about one concept from the book.';
      return sendJson(res, 200, { found: false, say, lang: 'English' });
    }
    const taught = await teachText(concept, language);
    return sendJson(res, 200, { found: true, conceptId: concept.id, name: concept.name, source: sourceFor(concept), ...taught });
  }

  if (req.method === 'POST' && url.pathname === '/api/english') {
    const body = await readJsonBody(req);
    const concept = findConcept(body.conceptId, loadProgress(studentId));
    if (!concept) return sendJson(res, 404, { error: 'Unknown concept' });
    const sentence = String(body.sentence || '').slice(0, 500);
    if (!sentence.trim()) return sendJson(res, 400, { error: 'Empty sentence' });
    const result = demoGradeEnglish(concept, sentence);
    const progress = loadProgress(studentId);
    progress.attempts.push({ type: 'english', conceptId: concept.id, score: result.score, at: Date.now() });
    saveProgress(studentId, progress);
    return sendJson(res, 200, result);
  }

  if (req.method === 'POST' && url.pathname === '/api/recall') {
    const body = await readJsonBody(req);
    const concept = findConcept(body.conceptId, loadProgress(studentId));
    if (!concept) return sendJson(res, 404, { error: 'Unknown concept' });
    const answer = String(body.answer || '').slice(0, 2000);
    if (!answer.trim()) return sendJson(res, 400, { error: 'Empty answer' });

    const language = LANGUAGES.includes(body.language) ? body.language : 'Hindi';
    let result;
    if (API_KEY) {
      try {
        result = await claudeGradeRecall(concept, answer, language);
      } catch (err) {
        console.error(err.message);
        result = { ...demoGradeRecall(concept, answer), source: 'demo-fallback' };
      }
    } else {
      result = demoGradeRecall(concept, answer);
    }

    const progress = loadProgress(studentId);
    progress.attempts.push({ type: 'recall', conceptId: concept.id, score: result.score, passed: result.passed, at: Date.now() });
    updateMemory(progress, concept.id, result.score);
    saveProgress(studentId, progress);
    return sendJson(res, 200, result);
  }

  if (req.method === 'POST' && url.pathname === '/api/exam-setup') {
    const body = await readJsonBody(req);
    const text = String(body.text || '').slice(0, 1000);
    if (!text.trim()) return sendJson(res, 400, { error: 'Empty description' });

    // Details understood in earlier turns come back from the app, so nothing already said is asked again.
    const known = cleanExam(body.known);
    const hasKnown = Object.values(known).some((v) => v != null);
    const asked = String(body.asked || '').slice(0, 200);
    const simple = parseExamDemo(text, asked);
    let fresh = simple;
    let source = 'demo';
    if (API_KEY) {
      try {
        fresh = cleanExam(await claudeParseExam(text, hasKnown ? known : null, asked));
        // If the model missed a detail that the plain reading found, keep the plain reading.
        fresh = mergeExam(parseExamDemo(text, ''), fresh);
        source = 'claude';
      } catch (err) {
        console.error(err.message);
        source = 'demo-fallback';
      }
    }
    const parsed = mergeExam(known, fresh);

    const missing = examQuestions(parsed);
    if (missing.length) {
      const say = examAsk(parsed);
      return sendJson(res, 200, { parsed, have: examHave(parsed), missing, saved: false, source, message: say, say });
    }
    if (parsed.examDate < todayKey()) {
      parsed.examDate = null;
      const say = 'That date has passed. When is the exam?';
      return sendJson(res, 200, { parsed, have: examHave(parsed), missing: [say], saved: false, source, message: say, say });
    }

    const progress = loadProgress(studentId);
    let conceptIds = builtInConceptIds(parsed);
    let generated = false;
    if (!conceptIds) {
      // Not in the built-in syllabus: draft the concept list from the chapter names, if the AI key is set.
      const hasTopics = parsed.topics && parsed.topics.length;
      if (!API_KEY) {
        const message = 'Without the AI key, I can plan Class 8 Science, chapters 1 to 13. Other classes and subjects need the AI key.';
        return sendJson(res, 200, { parsed, missing: [], saved: false, source, message, say: message });
      }
      if (!hasTopics) {
        const ask = 'Tell me the names of the chapters in this exam, so I can list every concept.';
        return sendJson(res, 200, { parsed, have: examHave(parsed), missing: [ask], saved: false, source, message: ask, say: ask });
      }
      try {
        const drafted = await claudeDraftConcepts(parsed);
        if (!drafted.length) throw new Error('No concepts drafted');
        progress.custom = (progress.custom || []).concat(drafted);
        conceptIds = drafted.map((c) => c.id);
        generated = true;
      } catch (err) {
        console.error(err.message);
        const message = 'I could not build the concept list just now. Please try again.';
        return sendJson(res, 200, { parsed, missing: [], saved: false, source, message, say: message });
      }
    }

    // One exam per subject and date: describing it again replaces it. Other exams are kept.
    const id = `${String(parsed.subject).toLowerCase()}-${parsed.class}-${parsed.examDate}`;
    progress.exams = (progress.exams || []).filter((e) => e.id !== id);
    progress.exams.push({
      id,
      class: parsed.class,
      subject: parsed.subject,
      chapters: generated ? null : parsed.chapters,
      topics: generated ? parsed.topics : null,
      examDate: parsed.examDate,
      preparedPct: parsed.preparedPct ?? null,
      conceptIds,
      generated,
      setAt: Date.now(),
    });
    saveProgress(studentId, progress);
    const plan = buildPlan(progress);
    const say = planSummary(plan);
    // Today's lessons are written now, while the plan is being read out.
    const homeLanguage = LANGUAGES.includes(body.language) ? body.language : progress.lastLanguage;
    if (API_KEY && homeLanguage) {
      const todays = plan.today.filter((t) => t.kind === 'learn').map((t) => findConcept(t.conceptId, progress)).filter(Boolean);
      warmLessons(todays.slice(0, 6), homeLanguage, 1);
    }
    return sendJson(res, 200, { parsed, missing: [], saved: true, source, message: say, say, plan });
  }

  if (req.method === 'POST' && url.pathname === '/api/exam-remove') {
    const body = await readJsonBody(req);
    const progress = loadProgress(studentId);
    progress.exams = (progress.exams || []).filter((e) => e.id !== String(body.id || ''));
    saveProgress(studentId, progress);
    return sendJson(res, 200, { plan: buildPlan(progress) });
  }

  if (req.method === 'GET' && url.pathname === '/api/plan') {
    const plan = buildPlan(loadProgress(studentId));
    return sendJson(res, 200, { ...plan, say: planSummary(plan) });
  }

  if (req.method === 'GET' && url.pathname === '/api/due') {
    // Kept for older pages: today's items from the plan.
    const due = buildPlan(loadProgress(studentId)).today.map((t) => ({ id: t.conceptId, name: t.name }));
    return sendJson(res, 200, { due });
  }

  if (req.method === 'GET' && url.pathname === '/api/rapid-fire') {
    const progress = loadProgress(studentId);
    const ids = rapidFireQueue(progress);
    return sendJson(res, 200, { questions: ids.map((id) => ({ conceptId: id, name: findConcept(id, progress).name })) });
  }

  if (req.method === 'GET' && url.pathname === '/api/dashboard') {
    return sendJson(res, 200, buildDashboard(loadProgress(studentId)));
  }

  return sendJson(res, 404, { error: 'Not found' });
}

function serveStatic(req, res, url) {
  const requested = url.pathname === '/' ? '/index.html' : url.pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, requested));
  // Stop path traversal: the resolved file must stay inside public/.
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      serveStatic(req, res, url);
    }
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 400, { error: err.message });
  }
});

initStorage().then(() => {
  server.listen(PORT, () => {
    console.log(
      `Study partner on port ${PORT}. Grading: ${API_KEY ? 'Claude' : 'demo'}. Speech: ${SARVAM_KEY ? 'Sarvam' : 'browser'}. Progress: ${store.kind}.`
    );
  });
});
