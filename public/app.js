// Study Partner front end. Plain JavaScript, no build step.
// Voice uses the browser's speech APIs where available; typing is always available.

const LANG_CODES = {
  Hindi: 'hi-IN',
  Tamil: 'ta-IN',
  Telugu: 'te-IN',
  Kannada: 'kn-IN',
  Malayalam: 'ml-IN',
};
const CONFIDENCE_FLOOR = 0.5;   // below this, do not grade; ask the student to repeat
const MAX_VOICE_FAILURES = 2;   // after this many, nudge toward typing

const state = {
  language: 'Hindi',
  stt: 'browser',
  sttFailed: false,
  concepts: [],
  explain: { conceptId: null, failures: 0 },
  recall: { conceptId: null, failures: 0 },
  setup: { conceptId: null, failures: 0 },
  ask: { conceptId: null, failures: 0 },
  home: { conceptId: null, failures: 0, history: [], settingUp: false },
  rapid: { conceptId: null, failures: 0, queue: [], index: 0, scores: [] },
  notes: { conceptId: null, failures: 0, ready: false },
};

const $ = (id) => document.getElementById(id);

// Each browser gets its own student id, so progress and the dashboard follow that student across sessions.
const STUDENT_ID = (() => {
  try {
    let id = localStorage.getItem('studyPartnerId');
    if (!id || !/^[A-Za-z0-9-]{8,64}$/.test(id)) {
      id = (crypto.randomUUID ? crypto.randomUUID() : `s-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
      localStorage.setItem('studyPartnerId', id);
    }
    return id;
  } catch (err) {
    return 'guest-local';
  }
})();

const nativeFetch = window.fetch.bind(window);
window.fetch = (input, opts = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url.startsWith('/api/')) {
    const session = localStorage.getItem('studyPartnerSession');
    const headers = { ...(opts.headers || {}), 'x-student-id': STUDENT_ID };
    if (session) headers['x-session'] = session;
    opts = { ...opts, headers };
  }
  return nativeFetch(input, opts);
};

// ---------- screens ----------

function show(screen) {
  if (screen === 'continue' || screen === 'today') return continueStudy();
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.go === screen));
  document.body.classList.toggle('no-tabs', screen === 'signin');
  document.body.classList.toggle('fullscreen', screen === 'explain');
  stopSpeaking();
  if (screen === 'explain' && state.explain.conceptId) showLearnFirst(state.explain.conceptId);
  if (screen === 'home') renderHome();
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === `screen-${screen}`));
  if (screen === 'dashboard') loadDashboard();
  window.scrollTo(0, 0);
}

document.addEventListener('click', (event) => {
  const target = event.target.closest('[data-go]');
  if (target && !target.disabled) show(target.dataset.go);
});

// ---------- speech ----------

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;

// The app's voice. Uses Sarvam's natural voice when the server has it, and the phone's voice otherwise.
// One audio player is reused, and "unlocked" on the first tap, because phones block sound that no tap started.
const player = new Audio();
let playerUnlocked = false;
let speakTurn = 0;
document.addEventListener('pointerdown', () => {
  if (playerUnlocked) return;
  playerUnlocked = true;
  player.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
  player.play().catch(() => {});
}, { capture: true });

function stopSpeaking() {
  speakTurn += 1;
  try { player.pause(); } catch (err) { /* nothing playing */ }
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
}

// Splits what the app says into sentences, so the first one can start playing while the rest are still being voiced.
// A full stop inside a number (9.8) does not end a sentence, and a very short piece joins the one after it.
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

// Voiced sentences are kept for a while, so a lesson prepared ahead plays at once and "Hear it again" does not wait.
const speechClips = new Map();
const SPEECH_WAIT_MS = 8000; // a stalled voice service gives way to the phone's voice
function fetchSpeech(text, language) {
  const key = `${language}|${text}`;
  if (speechClips.has(key)) return speechClips.get(key);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SPEECH_WAIT_MS);
  const clip = nativeFetch('/api/speak', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, language }),
    signal: controller.signal,
  }).then((res) => {
    if (!res.ok) throw new Error('voice failed');
    return res.blob();
  }).finally(() => clearTimeout(timer));
  speechClips.set(key, clip);
  clip.catch(() => speechClips.delete(key));
  if (speechClips.size > 60) speechClips.delete(speechClips.keys().next().value);
  return clip;
}

// Starts voicing every sentence of a text now, without playing it.
function prepareSpeech(text, language) {
  if (state.tts !== 'sarvam' || !text) return;
  splitSentences(text).forEach((s) => fetchSpeech(s, language).catch(() => {}));
}

function playClip(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const end = (fn) => () => { URL.revokeObjectURL(url); fn(); };
    player.onended = end(resolve);
    player.onerror = end(() => reject(new Error('playback failed')));
    player.src = url;
    player.play().catch(end(() => reject(new Error('playback blocked'))));
  });
}

async function speak(text, language = 'English', onDone = () => {}) {
  if (!text) return onDone();
  stopSpeaking();
  const turn = speakTurn;
  if (state.tts === 'sarvam') {
    const sentences = splitSentences(text);
    // Every sentence is requested at once; they play in order, so only the first one is waited for.
    const clips = sentences.map((s) => fetchSpeech(s, language));
    clips.forEach((c) => c.catch(() => {}));
    for (let i = 0; i < sentences.length; i += 1) {
      try {
        // One voice only. A sentence that fails is asked for once more; the phone's own voice is never used here.
        const blob = await clips[i].catch(() => fetchSpeech(sentences[i], language));
        if (turn !== speakTurn) return; // something newer started, or the student tapped the mic
        await playClip(blob);
        if (turn !== speakTurn) return;
      } catch (err) {
        if (turn !== speakTurn) return;
        // Still no voice for this sentence: it stays on screen as text, and the next one is spoken.
      }
    }
    return onDone();
  }
  speakWithPhone(text, language, onDone);
}

function speakWithPhone(text, language, onDone) {
  if (!('speechSynthesis' in window)) return onDone();
  const utterance = new SpeechSynthesisUtterance(text);
  // Some phones never report that speech has ended, so the turn also ends on a timer.
  const turn = speakTurn;
  let finished = false;
  const done = () => {
    if (finished || turn !== speakTurn) return;
    finished = true;
    onDone();
  };
  utterance.onend = done;
  utterance.onerror = done;
  setTimeout(done, 3000 + text.length * 90);
  utterance.lang = language === 'English' ? 'en-IN' : (LANG_CODES[language] || 'en-IN');
  utterance.rate = 1;
  utterance.pitch = 1.05;
  // Prefer a natural-sounding voice for the language, when the device has one.
  const voices = window.speechSynthesis.getVoices();
  const wanted = (utterance.lang || '').toLowerCase();
  utterance.voice = voices.find((v) => v.lang.toLowerCase() === wanted && /google|natural|premium/i.test(v.name))
    || voices.find((v) => v.lang.toLowerCase().startsWith(wanted.slice(0, 2)))
    || null;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(utterance);
}

// Push-to-talk: the mic listens only while the button is held.
function attachPushToTalk(prefix) {
  if (state.stt === 'sarvam' && window.MediaRecorder && navigator.mediaDevices) {
    return attachSarvamPushToTalk(prefix);
  }
  const mic = $(`${prefix}-mic`);
  if (!Recognition) {
    mic.disabled = true;
    mic.title = 'Voice is not supported in this browser. Type instead.';
    $(`${prefix}-status`).textContent = 'Voice is not supported here. Please type your answer.';
    return;
  }

  // Tap once to start speaking, tap again when you finish. Listening continues through pauses.
  mic.addEventListener('click', () => {
    if (mic.classList.contains('busy')) return;
    stopSpeaking();
    hideTeaching();
    if (stopFallback) return stopFallback();
    listenWithPhoneSpeech(prefix, mic);
  });
}

// Low confidence means we do not grade. We show what was heard and ask again.
function handleHeard(prefix, heard) {
  const status = $(`${prefix}-status`);
  const heardLine = $(`${prefix}-heard`);
  const mode = state[prefix];

  if (!heard || !heard.text.trim() || heard.confidence < CONFIDENCE_FLOOR) {
    mode.failures += 1;
    status.textContent = "I didn't catch that, please say it again.";
    heardLine.textContent = heard && heard.text ? `I heard: "${heard.text}"` : '';
    speak("I didn't catch that, please say it again.");
    if (mode.failures >= MAX_VOICE_FAILURES) {
      status.textContent = 'Having trouble? Type your answer below.';
      if (prefix === 'explain') $('explain-form').hidden = false;
      const typed = $(`${prefix}-text`);
      if (typed) typed.focus();
    }
    return;
  }

  mode.failures = 0;
  heardLine.textContent = `You said: "${heard.text}"`;
  status.textContent = '';
  submitAnswer(prefix, heard.text);
}

// ---------- chapter and chips ----------

// Loads everything the student must know (the scope) and today's plan.
async function loadChapter() {
  const [chapter, plan] = await Promise.all([
    fetch('/api/chapter').then((r) => r.json()),
    fetch('/api/plan').then((r) => r.json()),
  ]);
  state.concepts = chapter.concepts;
  state.plan = plan;
  $('chapter-title').textContent = chapter.title;
  renderChips('explain');
  renderChips('recall');
  renderPlanViews();
  // Get today's first lesson ready, here and straight after an exam is set up.
  prepareAhead(null);
}

async function refreshPlan() {
  try {
    state.plan = await fetch('/api/plan').then((r) => r.json());
    renderPlanViews();
    // While the student is on the home screen, get today's first lesson ready.
    if ($('screen-home').classList.contains('active')) prepareAhead(null);
  } catch (err) {
    // Keep the last plan if the server is unreachable.
  }
}

// The chips show today's items from the study plan, not the whole syllabus.
function chipConcepts() {
  const ids = ((state.plan && state.plan.today) || []).map((t) => t.conceptId);
  const list = ids.map((id) => state.concepts.find((c) => c.id === id)).filter(Boolean);
  return list.length ? list : state.concepts.slice(0, 3);
}

function renderChips(prefix) {
  const wrap = $(`${prefix === 'explain' ? 'explain' : 'recall'}-chips`);
  const list = chipConcepts();
  wrap.innerHTML = '';
  list.forEach((concept) => {
    const button = document.createElement('button');
    button.textContent = concept.name;
    button.classList.toggle('selected', concept.id === state[prefix].conceptId);
    button.addEventListener('click', () => selectConcept(prefix, concept.id));
    wrap.appendChild(button);
  });
  if (list.length && !list.some((c) => c.id === state[prefix].conceptId)) selectConcept(prefix, list[0].id);
}

function selectConcept(prefix, conceptId) {
  state[prefix].conceptId = conceptId;
  state[prefix].failures = 0;
  state[prefix].promptedAt = Date.now();
  document.querySelectorAll(`#${prefix}-chips button`).forEach((b) => {
    b.classList.toggle('selected', b.textContent === state.concepts.find((c) => c.id === conceptId).name);
  });
  $(`${prefix}-result`).hidden = true;
  $(`${prefix}-status`).textContent = '';
  $(`${prefix}-heard`).textContent = '';
  if (prefix === 'explain') {
    $('explain-prompt').textContent = `Explain "${conceptName(conceptId)}" in your own words.`;
    $('hero-name').textContent = conceptName(conceptId);
    state.explain.followUp = '';
    state.explain.turns = 0;
    clearLog();
    // Teach the concept only when the student is on the Explain screen.
    if ($('screen-explain').classList.contains('active')) showLearnFirst(conceptId);
  } else {
    $('recall-prompt').textContent = `Say the definition of "${conceptName(conceptId)}" from memory.`;
  }
}

function conceptName(conceptId) {
  const concept = state.concepts.find((c) => c.id === conceptId);
  return concept ? concept.name : '';
}

// ---------- submitting answers ----------

async function submitAnswer(prefix, text) {
  if (prefix === 'setup') return submitSetup(text);
  if (prefix === 'ask') return submitAsk(text);
  if (prefix === 'home') return routeHome(text);
  if (prefix === 'rapid') return submitRapid(text);
  if (prefix === 'notes') return submitNotes(text);
  if (prefix === 'explain') {
    addLog('me', text);
    hideTeaching();
  }
  const conceptId = state[prefix].conceptId;
  const endpoint = prefix === 'explain' ? '/api/explain' : '/api/recall';
  const status = $(`${prefix}-status`);
  status.textContent = 'Thinking…';
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conceptId,
        answer: text,
        language: state.language,
        followUp: prefix === 'explain' ? state.explain.followUp : undefined,
        meta: prefix === 'explain' ? speechMeta(text, state[prefix].promptedAt) : undefined,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    status.textContent = '';
    if (prefix === 'explain') {
      await (state.explain.ack || Promise.resolve()); // lets "Okay, let me check." finish
      state.explain.ack = null;
      if (state.explain.conceptId !== conceptId) return;
      renderExplain(data);
    } else renderRecall(data);
  } catch (err) {
    status.textContent = `Something went wrong: ${err.message}`;
  }
}

// Explain is a spoken exam. The app teaches, asks one exam question, and the student answers aloud.
// The app then says the marks, what was missing, and the model answer. The screen shows only the question and the score.
// An answer below full marks gets one more attempt; then the session moves to the next item in today's plan.
// Lines the app says after an answer. They are fixed, so they are voiced ahead and play with no wait.
const CHECKING_LINE = 'Okay. Let me check that against the exam answer.';
const TRY_AGAIN_LINE = 'Now answer once more.';
const FULL_MARKS_LINE = 'Every point is correct. Well done.';
const marksLine = (marks, max) => `${marks} out of ${max}.`;
const modelAnswerLine = (answer) => `The model answer is: ${answer}`;

// Said the moment the student stops speaking, so there is no silence while the answer is being marked.
function sayChecking() {
  state.explain.ack = new Promise((resolve) => {
    speak(CHECKING_LINE, 'English', resolve);
    setTimeout(resolve, 4500);
  });
}

function renderExplain(result) {
  const ex = state.explain;
  const home = result.source === 'claude' ? state.language : 'English';
  ex.turns = (ex.turns || 0) + 1;
  ex.promptedAt = Date.now();
  refreshPlan();

  const full = result.marks >= result.maxMarks;
  const finished = full || ex.turns >= 2;
  const next = finished ? result.next : null;
  // The next lesson gets ready while the marks are being read out.
  if (next && next.conceptId) prepareLesson(next.conceptId).catch(() => {});
  const maybe = (result.didYouMean || []).map((m) => `Did you mean ${m.term}?`).join(' ');

  // On screen: the score only. Everything else is spoken, and kept under "Show conversation".
  $('explain-caption').textContent = finished ? '' : result.modelAnswer;
  ex.teachingOnScreen = !finished;
  $('explain-score').innerHTML = `${result.marks}<small>/${result.maxMarks}</small>`;
  $('explain-score').hidden = false;
  ex.scoreOnScreen = true;
  const verdict = full ? 'That is exam-ready.' : result.marks > 0 ? 'Nearly there.' : 'Not yet.';
  $('explain-feedback').textContent = `${verdict} ${result.feedback || ''}`.trim();
  $('explain-feedback').hidden = false;
  // The marks arrive first. The feedback sentence follows, and is voiced as soon as it lands.
  const shownFor = ex.conceptId;
  const feedback = (result.feedbackKey
    ? fetch(`/api/explain-feedback?key=${encodeURIComponent(result.feedbackKey)}`).then((r) => r.json()).then((d) => d.feedback || '', () => '')
    : Promise.resolve(result.feedback || '')
  ).then((line) => {
    const said = `${line} ${maybe}`.trim();
    if (said && !full) prepareSpeech(said, home);
    if (ex.conceptId === shownFor && ex.scoreOnScreen) $('explain-feedback').textContent = `${verdict} ${line}`.trim();
    addLog('app', `${result.marks} out of ${result.maxMarks} marks. ${line}`);
    return said;
  });
  addLog('app', `Model answer: ${result.modelAnswer}`);
  if (result.citation) addLog('note', `Based on: ${result.citation.concept}, ${result.citation.source}`);

  const closing = !finished
    ? TRY_AGAIN_LINE
    : next ? `Next: ${next.name}.` : "That completes today's lesson.";
  // The order keeps the voice going: the marks, then the model answer (both voiced ahead), and by then the feedback is ready.
  // With full marks the student has just said the model answer, so it is not repeated, and a ready line is used.
  const parts = full
    ? [
        { text: marksLine(result.marks, result.maxMarks), language: 'English' },
        { text: FULL_MARKS_LINE, language: 'English' },
        { text: closing, language: 'English' },
      ]
    : [
        { text: marksLine(result.marks, result.maxMarks), language: 'English' },
        { text: modelAnswerLine(result.modelAnswer), language: 'English' },
        { wait: feedback, language: home },
        { text: closing, language: 'English' },
      ];
  // Every line is asked for now, so each one is ready by the time the one before it ends.
  parts.forEach((p) => { if (p.text) prepareSpeech(p.text, p.language); });
  ex.lastSaid = { parts };
  const conceptId = ex.conceptId;
  $('explain-status').textContent = 'Listen to your marks…';
  speakParts(parts, () => {
    if (ex.conceptId !== conceptId) return;
    if (next) {
      // Choose the next concept first, so redrawing the chips does not choose (and teach) it a second time.
      selectConcept('explain', next.conceptId);
      renderChips('explain');
      return;
    }
    $('explain-status').textContent = finished ? "That completes today's lesson. Well done." : 'Read the answer once more. Tap the mic when you are ready to try again.';
  });
}

// Says several lines one after another; each may be in a different language.
async function speakParts(parts, done) {
  const [first, ...rest] = parts;
  if (!first) return done && done();
  if (first.wait) {
    // A line that is still being written: wait for it, unless something else has started speaking meanwhile.
    const turn = speakTurn;
    first.text = await Promise.race([first.wait, new Promise((r) => setTimeout(() => r(''), 6000))]);
    delete first.wait;
    if (turn !== speakTurn) return null;
  }
  if (!first.text) return speakParts(rest, done);
  return speak(first.text, first.language, () => speakParts(rest, done));
}

// Says a line aloud, shows it as a short caption, and keeps it in the conversation.
// A teaching explanation (options.teaching) is taken off the screen once it has been spoken,
// so the student answers from memory and cannot read the answer back.
function appSay(text, language, then, options = {}) {
  state.explain.lastSaid = { parts: [{ text, language }] };
  state.explain.teachingOnScreen = Boolean(options.teaching);
  $('explain-caption').textContent = text;
  addLog('app', options.teaching ? 'I explained the concept aloud.' : text);
  $('explain-status').textContent = options.teaching ? "Listen first. I'll ask you after." : 'Listen…';
  speak(text, language, () => {
    $('explain-status').textContent = 'Your turn. Tap the mic.';
    if (!options.teaching) hideTeaching();
    if (then) then();
  });
}

// Clears the screen before the student speaks: the teaching text, or the last score.
function hideTeaching() {
  const ex = state.explain;
  if (ex.scoreOnScreen) {
    ex.scoreOnScreen = false;
    $('explain-score').hidden = true;
    $('explain-feedback').hidden = true;
  }
  if (!ex.teachingOnScreen) return;
  ex.teachingOnScreen = false;
  $('explain-caption').textContent = '';
  showQuestion();
}

function showQuestion() {
  const q = state.explain.question;
  const line = $('explain-question');
  if (!q) { line.hidden = true; return; }
  line.innerHTML = `${escapeHtml(q.text)} <span>${q.marks} mark${q.marks === 1 ? '' : 's'}</span>`;
  line.hidden = false;
}

// Reads the exam question aloud, in English, as it would appear in the paper.
function questionLine(q) {
  return `Question, for ${q.marks} mark${q.marks === 1 ? '' : 's'}. ${q.text}`;
}

function askQuestion() {
  const q = state.explain.question;
  if (!q) return;
  showQuestion();
  const text = questionLine(q);
  state.explain.lastSaid = { parts: [{ text, language: 'English' }] };
  addLog('app', `Question (${q.marks} marks): ${q.text}`);
  $('explain-status').textContent = 'Here is your question…';
  speak(text, 'English', () => {
    $('explain-status').textContent = state.explain.teachingOnScreen
      ? 'Read it once more if you like. Tap the mic when you can say it without looking.'
      : 'Your turn. Tap the mic and answer.';
  });
}

function renderRecall(result) {
  const box = $('recall-result');
  box.hidden = false;
  const missing = result.missing && result.missing.length
    ? `<p class="fix">Missing: ${escapeHtml(result.missing.join(', '))}</p>`
    : '';
  const hint = result.passed
    ? '<p class="good">Well recalled. Keep it fresh.</p>'
    : `<p class="fix">Hint: ${escapeHtml(result.hint || '')}</p>`;
  box.innerHTML = `
    <p class="good">${escapeHtml(result.feedback || '')}</p>
    ${missing}${hint}${didYouMeanHtml(result)}
    <p class="note">${result.source === 'claude' ? 'Graded by Claude.' : 'Demo mode: graded by keywords, no AI key set.'}</p>`;
  if (result.passed) speak('Well recalled.');
  else speak(result.hint || 'Try once more.', result.source === 'claude' ? state.language : 'English');
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Typed answers go through the same path as spoken ones.
$('explain-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = $('explain-text').value.trim();
  if (!text) return;
  $('explain-text').value = '';
  submitAnswer('explain', text);
});
$('recall-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = $('recall-text').value.trim();
  if (!text) return;
  $('recall-text').value = '';
  submitAnswer('recall', text);
});

// ---------- dashboard ----------

async function loadDashboard() {
  const res = await fetch('/api/dashboard');
  const d = await res.json();
  renderExtra(d);
  $('d-days').textContent = d.daysLeft;
  $('d-due').textContent = d.due;
  $('d-coverage').textContent = `${d.coverage.practised}/${d.coverage.total}`;
  $('d-mastery').textContent = `${d.mastery}%`;
  $('d-retention').textContent = `${d.retention}%`;
  $('d-english').textContent = d.englishReadiness === null ? '-' : `${d.englishReadiness}%`;
  $('d-return').textContent = `${d.returnDays}/7`;
  $('d-decision').textContent = `${d.decision.state === 'up' ? '\u2191 ' : d.decision.state === 'down' ? '\u2193 ' : ''}${d.decision.text}`;
  $('d-decision-card').dataset.state = d.decision.state;
  $('d-readiness').textContent = `${d.readiness.score}%`;
  $('d-range').textContent = `Your confidence is likely between ${d.readiness.low}% and ${d.readiness.high}%. ${d.readiness.label}`;
  const plan = $('d-plan');
  plan.innerHTML = '';
  (d.todayPlan.length ? d.todayPlan : ['All caught up. Try a recall check.']).forEach((item) => {
    const li = document.createElement('li');
    li.textContent = item;
    plan.appendChild(li);
  });
}

// ---------- speech timing and fluency ----------

const FILLER_WORDS = ['um', 'uh', 'umm', 'hmm', 'ah', 'like', 'matlab', 'toh', 'arre'];

// Timing and word counts for fluency and English readiness. Measured on the transcript, not the audio.
function speechMeta(text, promptedAt) {
  const words = String(text).toLowerCase().split(/\s+/).filter(Boolean);
  const fillers = words.filter((w) => FILLER_WORDS.includes(w.replace(/[^a-z]/g, ''))).length;
  const english = words.filter((w) => /^[a-z']+$/.test(w)).length;
  return {
    responseMs: promptedAt ? Date.now() - promptedAt : 0,
    fillers,
    englishShare: words.length ? english / words.length : 0,
  };
}

// ---------- exam setup ----------

function insertExamScreen() {
  document.querySelector('main').insertAdjacentHTML('beforeend', `
    <section id="screen-setup" class="screen">
      <button class="back" data-go="home">&larr; Back</button>
      <h2>My exams and plan</h2>
      <div class="field" id="lang-field">
        <span>Your home language (chosen once)</span>
        <div class="lang-row">
        <select id="language">
          <option>Hindi</option>
          <option>Tamil</option>
          <option>Telugu</option>
          <option>Kannada</option>
          <option>Malayalam</option>
        </select>
        <button id="lang-save" type="button">Save</button>
        </div>
      </div>
      <button id="setup-mic" class="mic" aria-label="Hold to speak" hidden>&#127897;</button>
      <p class="status" id="setup-status"></p>
      <p class="heard" id="setup-heard"></p>
      <div id="setup-result" class="result" hidden></div>
      <div id="setup-plan"></div>
      <p class="note setup-how">To add or change an exam, go to Home, tap the mic and tell me. <button type="button" class="link" id="setup-type">Type it instead</button></p>
      <form id="setup-form" class="textform" hidden>
        <input id="setup-text" type="text" placeholder="Type your exam details here" autocomplete="off">
        <button type="submit">Save</button>
      </form>
    </section>`);
  document.getElementById('setup-type').addEventListener('click', () => {
    const form = document.getElementById('setup-form');
    form.hidden = !form.hidden;
    if (!form.hidden) document.getElementById('setup-text').focus();
  });
  document.getElementById('setup-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = document.getElementById('setup-text');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    submitSetup(text);
  });
  document.querySelector('main').insertAdjacentHTML('beforeend', `
    <section id="screen-rapid" class="screen">
      <button class="back" data-go="home">&larr; Back</button>
      <h2>Rapid-fire test</h2>
      <p class="muted">One question at a time. Weak and due concepts come first.</p>
      <button id="rapid-start" class="big">Start</button>
      <p class="muted" id="rapid-progress"></p>
      <p class="prompt" id="rapid-prompt"></p>
      <button id="rapid-mic" class="mic" aria-label="Hold to speak">&#127897;</button>
      <p class="status" id="rapid-status"></p>
      <p class="heard" id="rapid-heard"></p>
      <form id="rapid-form" class="textform">
        <input id="rapid-text" type="text" placeholder="Or type here" autocomplete="off">
        <button type="submit">Check</button>
      </form>
      <div id="rapid-result" class="result" hidden></div>
    </section>`);
  document.getElementById('rapid-start').addEventListener('click', startRapid);
  document.getElementById('rapid-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = document.getElementById('rapid-text');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    submitRapid(text);
  });
  attachPushToTalk('setup');
  attachPushToTalk('rapid');
}

// Exam setup by voice or text. The app keeps the details it has understood so far (class, subject, chapters, date).
// Each new answer only fills what is missing, so nothing already said is asked again.
async function submitSetup(text) {
  const status = $('setup-status');
  const box = $('setup-result');
  status.textContent = 'Reading your exam…';
  try {
    const res = await fetch('/api/exam-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, known: state.setup.known || null, asked: state.setup.asked || '', language: state.language }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    status.textContent = '';
    box.hidden = false;
    if (data.missing.length) {
      state.setup.known = data.parsed;
      state.setup.asked = data.say || data.missing[0];
      box.innerHTML = `${data.have ? `<p class="note">So far: <strong>${escapeHtml(data.have)}</strong></p>` : ''}
        <p class="fix">${escapeHtml(data.say || data.missing[0])}</p>
        <p class="note">Tap the mic and say only that. <button type="button" class="link" id="setup-reset">Start again</button></p>`;
      $('setup-reset').addEventListener('click', () => {
        state.setup.known = null;
        state.setup.asked = '';
        stopSpeaking();
        box.hidden = true;
        $('setup-heard').textContent = '';
      });
    } else {
      state.setup.known = null;
      state.setup.asked = '';
      box.innerHTML = `<p class="${data.saved ? 'good' : 'fix'}">${escapeHtml(data.message)}</p>`;
      if (data.saved) await loadChapter();
    }
    speak(data.say || data.message);
  } catch (err) {
    status.textContent = `Something went wrong: ${err.message}`;
  }
}

// Shows the plan on Setup and the count on the Today card.
function renderPlanViews() {
  const plan = state.plan;
  if (!plan) return;
  const learn = plan.today.filter((t) => t.kind === 'learn').length;
  const review = plan.today.length - learn;
  renderHomeHello(plan);
  const box = document.getElementById('setup-plan');
  if (!box) return;
  const examRows = plan.exams.map((e) => `
    <div class="row">
      <span>${escapeHtml(e.subject)}, Class ${e.class}<br><small>${e.chapters ? `Chapters ${e.chapters[0]} to ${e.chapters[1]}` : escapeHtml((e.topics || []).join(', '))}${e.generated ? ' · list drafted by AI' : ''}</small></span>
      <b>${e.examDate.slice(8)}/${e.examDate.slice(5, 7)} · ${e.daysLeft} days<br><small>${e.learned} of ${e.total} learned</small>
      ${e.isDefault ? '' : `<button class="link" data-remove-exam="${escapeHtml(e.id)}">Remove</button>`}</b>
    </div>`).join('');
  const shown = plan.days.slice(0, 7);
  const dayRows = shown.map((d) => `
    <div class="row"><span>${d.day === 1 ? 'Today' : `Day ${d.day}`}<br><small>${d.date.slice(8)}/${d.date.slice(5, 7)}</small></span><b>${escapeHtml(d.concepts.join(', '))}</b></div>`).join('');
  const more = plan.days.length - shown.length;
  const lead = plan.hasExam ? plan.exams[0] : null;
  const left = plan.totals.total - plan.totals.learned;
  const summary = lead
    ? `You have ${lead.daysLeft} day${lead.daysLeft === 1 ? '' : 's'} to your ${escapeHtml(lead.subject)} exam, and ${left} concept${left === 1 ? '' : 's'} to learn. We will do ${plan.quota} a day${lead.revisionDays ? ` and keep the last ${lead.revisionDays} day${lead.revisionDays === 1 ? '' : 's'} for revision` : ''}.`
    : 'No exam yet. Go to Home, tap the mic, and tell me your class, subject, exam date and chapters.';
  if (!plan.hasExam) {
    box.innerHTML = `<p class="plan-summary">${summary}</p>`;
    return;
  }
  box.innerHTML = `
    <p class="plan-summary">${summary}</p>
    <div class="card">
      <h3>My exams</h3>
      ${examRows}
    </div>
    <div class="card">
      <h3>My study plan</h3>
      <p>${plan.totals.learned} of ${plan.totals.total} concepts learned. ${plan.quota} new concept${plan.quota === 1 ? '' : 's'} a day.${plan.heavy ? ' This is a heavy plan, so start today.' : ''}</p>
      ${dayRows || '<p class="good">Every concept is learned. Keep reviewing.</p>'}
      ${more > 0 ? `<p class="muted">Then ${more} more day${more === 1 ? '' : 's'} of new concepts, and ${plan.exams[0].revisionDays} day${plan.exams[0].revisionDays === 1 ? '' : 's'} of revision before the exam.</p>` : ''}
      <p class="note">The plan updates every day. If you miss a day, the rest is spread over the days left.</p>
    </div>`;
}

// The greeting is written in the script of the home language the student chose.
const GREETINGS = { Hindi: 'नमस्ते', Tamil: 'வணக்கம்', Telugu: 'నమస్కారం', Kannada: 'ನಮಸ್ಕಾರ', Malayalam: 'നമസ്കാരം' };
const NATIVE_NAMES = { Hindi: 'हिन्दी', Tamil: 'தமிழ்', Telugu: 'తెలుగు', Kannada: 'ಕನ್ನಡ', Malayalam: 'മലയാളം' };

// The top of the home screen: a greeting, the days left, and how much of the syllabus is done.
function renderHomeHello(plan) {
  const greet = $('home-greet');
  if (!greet) return;
  const hello = GREETINGS[state.language] || 'Welcome';
  greet.textContent = state.name ? `${hello}, ${state.name}.` : `${hello}.`;
  const exam = plan.hasExam && plan.exams && plan.exams[0];
  const totals = plan.totals || { learned: 0, total: 0 };
  $('home-exam').textContent = exam
    ? '' // the days left and the count are on My exam, and are spoken; home stays clear
    : "Let's set up your exam first.";
  // "Start today's lesson" lives here and nowhere else. Before an exam is set up there is no button: the mic is the setup.
  const next = $('home-next');
  next.hidden = !plan.hasExam;
  next.dataset.go = plan.today.length ? 'today' : 'dashboard';
  next.innerHTML = plan.today.length ? "Start today's lesson &rarr;" : 'Done for today. Practise more &rarr;';
  // Until the first lesson has been opened, the only thing asked for is "Start my lesson". The other ideas come after.
  $('home-hints').textContent = !plan.hasExam
    ? 'For example: "Class 8 Science, half-yearly on 20 December, chapters 5 to 10."'
    : lessonStarted(plan) ? 'Say "Start my lesson", "Test me", "What is friction?", or just tell me how your day went.' : '';
}

// What the home screen says when nothing is happening: it always names the next thing to say.
function lessonStarted(plan) {
  return Boolean((plan && plan.totals && plan.totals.learned > 0) || localStorage.getItem('studyPartnerLessonStarted'));
}

function homeIdleLine() {
  if (state.home.settingUp) return 'Tap the mic and tell me only that';
  if (!(state.plan && state.plan.hasExam)) return 'Tap the mic and tell me about your exam';
  return lessonStarted(state.plan) ? 'Tap and talk to me' : 'Tap the mic and say "Start my lesson"';
}

// The top of a lesson: which concept of today's list this is, and the language to answer in.
function renderLessonStep(conceptId) {
  const list = chipConcepts();
  const at = list.findIndex((c) => c.id === conceptId);
  $('explain-step').textContent = at >= 0 ? `Concept ${at + 1} of ${list.length} today` : '';
  $('explain-bar').style.width = at >= 0 ? `${Math.round(((at + 1) / list.length) * 100)}%` : '0%';
  $('explain-lang').textContent = NATIVE_NAMES[state.language] || state.language;
}

document.addEventListener('click', async (event) => {
  const id = event.target.dataset && event.target.dataset.removeExam;
  if (!id) return;
  await fetch('/api/exam-remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) });
  await loadChapter();
});

function renderExtra(d) {
  let card = document.getElementById('extra-card');
  if (!card) {
    card = document.createElement('div');
    card.id = 'extra-card';
    card.className = 'card';
    document.getElementById('screen-dashboard').appendChild(card);
  }
  const show = (value, suffix = '') => (value === null || value === undefined ? 'not measured yet' : `${value}${suffix}`);
  card.innerHTML = `
    <h3>Plan details</h3>
    <ul>
      <li>Syllabus covered: ${d.coverage.pct}% (${d.coverage.practised} of ${d.coverage.total} concepts). Chapters left: ${d.coverage.chaptersLeft}.</li>
      <li>Pace needed: ${d.pace.needPerDay} concepts a day. Your pace this week: ${d.pace.actualPerDay} a day.</li>
      <li>Fluency (estimate): ${show(d.fluency, '/100')}</li>
      <li>English readiness: ${show(d.englishReadiness, '% of words in English')}</li>
      <li>English terms used so far: ${d.termsLearned}</li>
      <li>On today's plan: ${d.due} item${d.due === 1 ? '' : 's'}.</li>
      <li>Strong at: ${d.strong && d.strong.length ? escapeHtml(d.strong.join(', ')) : 'nothing yet'}</li>
      <li>Needs work: ${d.weak && d.weak.length ? escapeHtml(d.weak.join(', ')) : 'nothing yet'}</li>
      <li>${sparklineSvg(d.history)}</li>
      <li>Last 14 days: ${d.history.length ? d.history.map((h) => `${h.day.slice(5)} ${h.answers} answer${h.answers === 1 ? '' : 's'}, avg ${h.avgScore}`).join(' · ') : 'no answers yet'}</li>
      <li>${escapeHtml(d.exam.subject)}, Class ${d.exam.class}, ${d.daysLeft} days left${d.exam.preparedPct !== null ? `. You said you are ${d.exam.preparedPct}% prepared.` : '.'}</li>
    </ul>`;
}

// ---------- Email sign-in: type email and name, tap the link we send ----------

async function setupAuth() {
  $('signin-form').addEventListener('submit', requestSignIn);

  // The student may have arrived from the confirmation link.
  const token = new URLSearchParams(location.search).get('verify');
  if (token) {
    try {
      const res = await nativeFetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-student-id': STUDENT_ID },
        body: JSON.stringify({ token }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      localStorage.setItem('studyPartnerSession', data.token);
    } catch (err) {
      $('signin-note').textContent = err.message;
    }
    history.replaceState(null, '', '/');
  }

  // Ask the server who this is. If the server is waking up or mid-update, keep trying:
  // a failed check must never throw a signed-in student back to the sign-in page.
  const hasSession = Boolean(localStorage.getItem('studyPartnerSession'));
  let me = null;
  for (let attempt = 0; attempt < (hasSession ? 8 : 2) && !me; attempt += 1) {
    try {
      const res = await fetch('/api/me');
      if (res.ok) me = await res.json();
    } catch (err) {
      // Network error or a non-JSON "starting up" page: wait and retry.
    }
    if (!me) await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  if (!me && hasSession) {
    // Still unreachable: stay in the app. The next action will reach the server when it is back.
    $('auth').innerHTML = '<p class="muted">Reconnecting…</p>';
    show('home');
    return;
  }
  me = me || {};
  if (hasSession && !me.signedIn) localStorage.removeItem('studyPartnerSession');
  if (me.signedIn) {
    $('auth').innerHTML = `<p>Signed in as <strong>${escapeHtml(me.name)}</strong></p><button id="signout" class="link">Sign out</button>`;
    state.name = me.name;
    $('signout').addEventListener('click', signOut);
    show('home');
    return;
  }
  $('auth').innerHTML = '<button id="signin-go" class="link">Sign in</button>';
  $('signin-go').addEventListener('click', () => show('signin'));
  show('signin');
  // When the server sends no email, say so: a name and email sign the student in at once.
  try {
    const res = await nativeFetch('/api/config');
    const config = res.ok ? await res.json() : {};
    if (config.directSignIn) {
      directSignIn = true;
      $('signin-intro').textContent = 'Enter any first name and email address. You are signed in straight away. No password, and no email to check.';
      $('signin-submit').textContent = 'Sign in';
    }
  } catch (err) {
    // The page keeps its default wording.
  }
}

let directSignIn = false;

async function requestSignIn(event) {
  event.preventDefault();
  const note = $('signin-note');
  note.textContent = directSignIn ? 'Signing in…' : 'Sending…';
  try {
    const res = await nativeFetch('/api/auth/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-student-id': STUDENT_ID },
      body: JSON.stringify({ email: $('signin-email').value, name: $('signin-name').value }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not send the link');
    if (data.token) {
      localStorage.setItem('studyPartnerSession', data.token);
      location.reload();
      return;
    }
    note.textContent = data.emailReady
      ? 'Check your inbox. Tap the link within 15 minutes.'
      : 'Email is not set up on this server. The link was printed in the server log.';
  } catch (err) {
    note.textContent = err.message;
  }
}

async function signOut() {
  const token = localStorage.getItem('studyPartnerSession');
  localStorage.removeItem('studyPartnerSession');
  await nativeFetch('/api/auth/logout', { method: 'POST', headers: { 'x-session': token || '' } }).catch(() => {});
  location.reload();
}

// ---------- home: at-a-glance strip and the Continue card ----------

async function renderHome() {
  $('home-status').textContent = homeIdleLine();
  $('home-heard').textContent = '';
  if (!state.home.settingUp) $('home-reply').hidden = true;
  await refreshPlan();
}

// ---------- continue, rapid-fire, did-you-mean ----------

// Today: start with the first item on today's plan.
async function continueStudy() {
  if (state.plan && state.plan.hasExam) {
    localStorage.setItem('studyPartnerLessonStarted', '1');
    renderHomeHello(state.plan);
  }
  if (state.plan && state.plan.hasExam === false) {
    show('home');
    const line = 'First, tell me about your exam: your class, the subject, the date, and the chapters.';
    $('home-reply').textContent = line;
    $('home-reply').hidden = true; // home is voice only: replies are spoken, not written
    speak(line);
    return;
  }
  // The home screen has just loaded the plan, so the lesson opens without waiting for it again.
  if (state.plan && state.plan.today) refreshPlan(); else await refreshPlan();
  renderChips('explain');
  const first = chipConcepts()[0];
  if (first) {
    state.explain.conceptId = null;
    selectConcept('explain', first.id);
  }
  show('explain');
}

function didYouMeanHtml(result) {
  if (!result.didYouMean || !result.didYouMean.length) return '';
  return result.didYouMean
    .map((m) => `<p class="fix">Did you mean "${escapeHtml(m.term)}"? I heard "${escapeHtml(m.heard)}".</p>`)
    .join('');
}

function languageLabel(mode) {
  const labels = {
    home: `${state.language}`,
    mixed: `${state.language} with English exam terms`,
    english: 'English, with exam terms',
  };
  return labels[mode] || state.language;
}

async function startRapid() {
  const res = await fetch('/api/rapid-fire');
  const data = await res.json();
  Object.assign(state.rapid, { queue: data.questions, index: 0, scores: [], failures: 0 });
  $('rapid-start').hidden = true;
  askRapid();
}

function askRapid() {
  const r = state.rapid;
  $('rapid-result').hidden = true;
  $('rapid-status').textContent = '';
  $('rapid-heard').textContent = '';
  if (r.index >= r.queue.length) return rapidSummary();
  const q = r.queue[r.index];
  $('rapid-progress').textContent = `Question ${r.index + 1} of ${r.queue.length}`;
  $('rapid-prompt').textContent = `Say the definition of "${q.name}" from memory.`;
  speak(`Question ${r.index + 1}. Say the definition of ${q.name}.`);
}

async function submitRapid(text) {
  const r = state.rapid;
  const q = r.queue[r.index];
  if (!q) return;
  const status = $('rapid-status');
  status.textContent = 'Checking your answer…';
  try {
    const res = await fetch('/api/recall', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conceptId: q.conceptId, answer: text, language: state.language }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    status.textContent = '';
    r.scores.push({ name: q.name, score: data.score, passed: data.passed });
    const box = $('rapid-result');
    box.hidden = false;
    box.innerHTML = `
      <p class="good">${escapeHtml(data.feedback || '')}</p>
      <p class="${data.passed ? 'good' : 'fix'}">${data.passed ? 'Good, that is right.' : escapeHtml(`Almost. ${data.hint || ''}`)}</p>
      ${didYouMeanHtml(data)}
      <button id="rapid-next">Next</button>`;
    speak(data.passed ? 'Good, that is right.' : `Almost. ${data.hint || ''}`);
    document.getElementById('rapid-next').addEventListener('click', () => {
      r.index += 1;
      askRapid();
    });
  } catch (err) {
    status.textContent = `Something went wrong: ${err.message}`;
  }
}

function rapidSummary() {
  const r = state.rapid;
  const avg = r.scores.length ? Math.round(r.scores.reduce((s, x) => s + x.score, 0) / r.scores.length) : 0;
  const review = r.scores.filter((x) => !x.passed).map((x) => x.name);
  $('rapid-prompt').textContent = '';
  $('rapid-progress').textContent = 'Test complete.';
  $('rapid-start').hidden = false;
  const box = $('rapid-result');
  box.hidden = false;
  box.innerHTML = `
    <p class="good">${avg >= 80 ? 'You are good to go.' : avg >= 60 ? "You're getting there. Revise the items below." : 'You need to study more on this.'}</p>
    <p>${review.length ? `Review: ${escapeHtml(review.join(', '))}.` : 'Nothing to review. Well done.'}</p>
    <p class="note">Scores are kept, and review times adjust to how you did.</p>`;
  speak(review.length ? `Review ${review.join(', ')}.` : 'Nothing to review. Well done.');
}

// ---------- Mic control: tap to start, tap to finish, and fall back to the phone's speech if Sarvam fails ----------

let stopFallback = null;

function toggleMic(prefix, mic, start, stop) {
  // While the last answer is being sent, ignore taps; a tap now would start a second recording.
  if (mic.classList.contains('busy')) return;
  // The app stops talking the moment the student wants to speak, and the explanation leaves the screen.
  stopSpeaking();
  hideTeaching();
  if (stopFallback) {
    stopFallback();
    return;
  }
  if (state.sttFailed && Recognition) {
    listenWithPhoneSpeech(prefix, mic);
    return;
  }
  if (mic.classList.contains('listening')) stop();
  else start({ preventDefault() {} });
}

// Exam details (class, subject, chapter numbers, date) are said in English, so Setup listens in Indian English.
function speechLang(prefix) {
  return hearsExamDetails(prefix) ? 'en-IN' : (LANG_CODES[state.language] || 'en-IN');
}

function listenWithPhoneSpeech(prefix, mic) {
  const status = $(`${prefix}-status`);
  const heardLine = $(`${prefix}-heard`);
  let collected = '';   // finished stretches of speech
  let current = '';     // the stretch being spoken now
  let errored = '';
  let done = false;
  let stopping = false;
  let recognizer = null;

  const finish = () => {
    if (done) return;
    done = true;
    stopFallback = null;
    mic.classList.remove('listening');
    const text = `${collected} ${current}`.trim();
    if (!text && errored) {
      status.textContent = errored;
      return;
    }
    handleHeard(prefix, text ? { text, confidence: 1 } : null);
  };

  // The phone stops listening at the first pause. Until the student taps again, start listening again and keep the words.
  const listen = () => {
    recognizer = new Recognition();
    recognizer.lang = speechLang(prefix);
    recognizer.interimResults = true;
    recognizer.continuous = true;
    recognizer.maxAlternatives = 1;
    recognizer.onresult = (event) => {
      let text = '';
      for (let i = 0; i < event.results.length; i++) text += event.results[i][0].transcript + ' ';
      current = text.trim();
      heardLine.textContent = `${collected} ${current}`.trim();
    };
    recognizer.onerror = (event) => {
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        errored = 'The microphone is blocked. Allow it for this site, or type below.';
        stopping = true;
      } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
        errored = 'The microphone did not work. Try again, or type below.';
      } else if (!errored) {
        errored = "I didn't hear anything. Tap the mic and speak, or type below.";
      }
    };
    recognizer.onend = () => {
      collected = `${collected} ${current}`.trim();
      current = '';
      if (done) return;
      if (stopping) return finish();
      try { listen(); } catch (err) { finish(); }
    };
    recognizer.start();
  };

  // Some phones (iPhones especially) never report that listening has ended.
  // So finishing is forced: a second tap always ends the turn within 1.5 seconds.
  stopFallback = () => {
    stopping = true;
    status.textContent = 'Processing…';
    try { recognizer.stop(); } catch (err) { /* already stopped */ }
    setTimeout(() => {
      try { recognizer.abort(); } catch (err) { /* already stopped */ }
      finish();
    }, 1500);
  };
  // Never listen for more than 40 seconds.
  setTimeout(() => { if (!done && !stopping && stopFallback) stopFallback(); }, 40000);
  mic.classList.add('listening');
  status.textContent = "I'm listening. Tap the mic again when you finish.";
  try { listen(); } catch (err) { errored = 'The microphone did not work. Try again, or type below.'; finish(); }
}

// ---------- Sarvam recording (used when the server has a Sarvam key) ----------

function attachSarvamPushToTalk(prefix) {
  const mic = $(`${prefix}-mic`);
  let recorder = null;
  let chunks = [];

  const start = async (event) => {
    event.preventDefault();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      chunks = [];
      recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        transcribe(prefix, new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
      };
      recorder.start();
      // Sarvam accepts at most 30 seconds per recording, so stop at 25 and keep the answer short.
      setTimeout(() => { if (recorder && recorder.state === 'recording') stop(); }, 25000);
      mic.classList.add('listening');
      $(`${prefix}-status`).textContent = "I'm listening. Tap the mic again when you finish.";
    } catch (err) {
      $(`${prefix}-status`).textContent = 'The microphone is blocked. Please type your answer.';
    }
  };
  const stop = () => {
    if (!recorder || recorder.state !== 'recording') return;
    mic.classList.remove('listening');
    mic.classList.add('busy');
    $(`${prefix}-status`).textContent = 'Processing…';
    recorder.stop();
  };

  // Tap once to start speaking, tap again when you finish. No long-press.
  mic.addEventListener('click', () => toggleMic(prefix, mic, start, stop));
}

async function transcribe(prefix, blob) {
  const mic = $(`${prefix}-mic`);
  const status = $(`${prefix}-status`);
  if (prefix === 'explain' && state.tts === 'sarvam') sayChecking();
  try {
    const res = await fetch(`/api/transcribe?lang=${encodeURIComponent(hearsExamDetails(prefix) ? 'English' : state.language)}`, {
      method: 'POST',
      headers: { 'content-type': blob.type || 'audio/webm' },
      body: blob,
    });
    const data = await res.json();
    mic.classList.remove('busy');
    if (!res.ok) throw new Error(data.error || 'Speech failed');
    handleHeard(prefix, { text: data.transcript, confidence: data.probability ?? 1 });
  } catch (err) {
    mic.classList.remove('busy');
    // Speech service is down: switch to the phone's own speech for the rest of this visit.
    state.sttFailed = true;
    status.textContent = "Speech service is down, so I've switched to your phone's speech. Tap the mic and speak again.";
  }
}

// ---------- English practice: one sentence in English after each explanation ----------

function englishBoxHtml() {
  return `
    <div class="english-box">
      <p class="note">Now say the same idea in one English sentence. Use the exam words.</p>
      <form id="english-form" class="textform">
        <input id="english-text" type="text" placeholder="One English sentence" autocomplete="off">
        <button type="submit">Check</button>
      </form>
      <div id="english-result"></div>
    </div>`;
}

document.addEventListener('submit', async (event) => {
  if (event.target.id !== 'english-form') return;
  event.preventDefault();
  const input = $('english-text');
  const sentence = input.value.trim();
  if (!sentence) return;
  input.value = '';
  const out = $('english-result');
  out.innerHTML = '<p class="status">Checking…</p>';
  try {
    const res = await fetch('/api/english', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conceptId: state.explain.conceptId, sentence }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    out.innerHTML = `<p class="good">${escapeHtml(data.gotRight)}</p><p class="fix">${escapeHtml(data.fix)}</p>`;
    speak(`${data.gotRight} ${data.fix}`);
  } catch (err) {
    out.innerHTML = `<p class="fix">Something went wrong: ${escapeHtml(err.message)}</p>`;
  }
});

// ---------- dashboard chart: small, phone-width, one line for the last 14 days ----------

function sparklineSvg(history) {
  if (!history || !history.length) {
    return '<span class="muted">Answer a few questions to see your chart.</span>';
  }
  const width = 300;
  const height = 80;
  const step = history.length > 1 ? width / (history.length - 1) : 0;
  const points = history.map((h, i) => {
    const x = history.length > 1 ? i * step : width / 2;
    const y = height - 10 - (h.avgScore / 100) * (height - 20);
    return { x: x.toFixed(1), y: y.toFixed(1), label: `${h.day}: ${h.avgScore}` };
  });
  const line = points.map((p) => `${p.x},${p.y}`).join(' ');
  const dots = points.map((p) => `<circle cx="${p.x}" cy="${p.y}" r="3"><title>${escapeHtml(p.label)}</title></circle>`).join('');
  return `
    <div class="chart">
      <div class="muted">Average score by day, last ${history.length} day${history.length === 1 ? '' : 's'}</div>
      <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="Average score by day">
        <polyline fill="none" stroke="var(--accent)" stroke-width="2" points="${line}" />
        ${dots}
      </svg>
    </div>`;
}

// Learn first: the app teaches the concept in the home language, then asks the exam question in English.
// A concept the student has already answered well is not taught again; the question comes straight away.
// Lessons are prepared before the student asks for them: the text is written and its speech is voiced ahead,
// so the lesson starts the moment it is opened. A prepared lesson is used once, then prepared fresh.
const preparedLessons = new Map();
function prepareLesson(conceptId) {
  if (!conceptId) return Promise.reject(new Error('No concept'));
  const key = `${conceptId}|${state.language}`;
  if (preparedLessons.has(key)) return preparedLessons.get(key);
  const lesson = fetch(`/api/learn?conceptId=${encodeURIComponent(conceptId)}&language=${encodeURIComponent(state.language)}`)
    .then(async (res) => {
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not load');
      if (data.say) prepareSpeech(data.say, data.lang);
      if (data.question) {
        prepareSpeech(questionLine(data.question), 'English');
        for (let m = 0; m <= data.question.marks; m += 1) prepareSpeech(marksLine(m, data.question.marks), 'English');
      }
      if (data.modelAnswer) prepareSpeech(modelAnswerLine(data.modelAnswer), 'English');
      [CHECKING_LINE, TRY_AGAIN_LINE, FULL_MARKS_LINE].forEach((line) => prepareSpeech(line, 'English'));
      return data;
    });
  preparedLessons.set(key, lesson);
  lesson.catch(() => preparedLessons.delete(key));
  if (preparedLessons.size > 8) preparedLessons.delete(preparedLessons.keys().next().value);
  return lesson;
}

// Prepares the first lessons on today's plan (from the home screen), or the one after the current lesson.
function prepareAhead(afterConceptId) {
  if (!state.ready) return; // the language and the syllabus are not loaded yet
  try {
    const list = chipConcepts();
    const at = afterConceptId ? list.findIndex((c) => c.id === afterConceptId) : -1;
    const next = list[at + 1];
    if (next) prepareLesson(next.id).catch(() => {});
  } catch (err) {
    // Preparing ahead is only a speed-up.
  }
}

async function showLearnFirst(conceptId) {
  const ex = state.explain;
  ex.question = null;
  ex.scoreOnScreen = false;
  $('explain-question').hidden = true;
  $('explain-score').hidden = true;
  $('explain-caption').textContent = '';
  $('explain-status').textContent = `One moment, opening ${conceptName(conceptId)}…`;
  $('explain-feedback').hidden = true;
  renderLessonStep(conceptId);
  try {
    const lesson = prepareLesson(conceptId);
    // If the lesson is not ready at once, the app says which concept is coming, so there is no silence.
    let leadIn = Promise.resolve();
    const quick = await Promise.race([lesson.then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), 350))]);
    if (!quick && ex.conceptId === conceptId && $('screen-explain').classList.contains('active')) {
      leadIn = new Promise((resolve) => {
        speak(`Let us begin with ${conceptName(conceptId)}. Listen carefully.`, 'English', resolve);
        setTimeout(resolve, 6000);
      });
    }
    const data = await lesson;
    await leadIn;
    preparedLessons.delete(`${conceptId}|${state.language}`);
    prepareAhead(conceptId);
    if (ex.conceptId !== conceptId) return; // the student moved to another concept
    if (!$('screen-explain').classList.contains('active')) return; // the student left the lesson; do not start speaking on another screen
    ex.question = data.question;
    if (data.say) appSay(data.say, data.lang, askQuestion, { teaching: true });
    else askQuestion();
  } catch (err) {
    $('explain-status').textContent = 'Could not load this concept. Check your connection and try again.';
  }
}

$('explain-replay').addEventListener('click', () => {
  const last = state.explain.lastSaid;
  if (!last) return;
  $('explain-status').textContent = 'Listen…';
  speakParts(last.parts, () => { $('explain-status').textContent = 'Your turn. Tap the mic.'; });
});
$('explain-show-text').addEventListener('click', () => {
  const log = $('explain-log');
  log.hidden = !log.hidden;
  $('explain-show-text').textContent = log.hidden ? 'Show conversation' : 'Hide conversation';
});
$('explain-type-toggle').addEventListener('click', () => {
  const form = $('explain-form');
  form.hidden = !form.hidden;
  if (!form.hidden) $('explain-text').focus();
});

function clearLog() {
  const log = $('explain-log');
  if (log) log.innerHTML = '';
}

// Conversation log under Explain: every app reply and every student reply appears as text.
function addLog(role, text) {
  const log = $('explain-log');
  if (!log || !text) return;
  log.insertAdjacentHTML('beforeend', `<div class="bub ${role === 'me' ? 'me' : role === 'note' ? 'note' : 'app'}">${escapeHtml(text)}</div>`);
  log.scrollTop = log.scrollHeight;
}

// Settings menu (top right): home language, about, version, updates.
$('menu-btn').addEventListener('click', () => {
  $('menu-language').value = state.language;
  $('menu-panel').hidden = false;
});
$('menu-close').addEventListener('click', () => { $('menu-panel').hidden = true; });
$('menu-lang-save').addEventListener('click', () => {
  state.language = $('menu-language').value;
  localStorage.setItem('studyPartnerLanguage', state.language);
  const setupLanguage = document.getElementById('language');
  if (setupLanguage) setupLanguage.value = state.language;
  $('menu-panel').hidden = true;
  renderPlanViews(); // the greeting follows the language
  prepareAhead(null);
});

// The home language is chosen once: Save stores it and hides the choice.
document.addEventListener('click', (event) => {
  if (event.target.id !== 'lang-save') return;
  state.language = $('language').value;
  localStorage.setItem('studyPartnerLanguage', state.language);
  $('lang-field').hidden = true;
});

// ---------- start ----------

// The language is chosen once, on the Setup page, and remembered.
document.addEventListener('change', (event) => {
  if (event.target.id !== 'language') return;
  state.language = event.target.value;
  localStorage.setItem('studyPartnerLanguage', state.language);
});

(async function init() {
  try {
    const res = await fetch('/api/status');
    const status = await res.json();
    state.stt = status.stt;
    state.tts = status.tts;
    state.mode = status.mode;
  } catch (err) {
    // The app still works without the status check.
  }
  setupAuth();
  try {
    const me = await (await fetch('/api/me')).json();
    if (me.lastLanguage) state.language = me.lastLanguage;
  } catch (err) {
    // Keep the default language if the server is unreachable.
  }
  insertExamScreen();
  const savedLanguage = localStorage.getItem('studyPartnerLanguage');
  if (savedLanguage) state.language = savedLanguage;
  $('language').value = state.language;
  if (savedLanguage) $('lang-field').hidden = true;
  state.ready = true; // the language is known, so lessons can be prepared ahead
  await loadChapter();
  attachPushToTalk('explain');
  attachPushToTalk('recall');
  attachPushToTalk('ask');
  attachPushToTalk('home');
  attachPushToTalk('notes');
  $('notes-photo').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (file) readNotesPhoto(file);
  });
})();

// ---------- Ask anything: say a concept, hear it explained ----------

// ---------- My notes: photo, spoken explanation, one spoken question ----------

// Phone photos are large; a smaller copy is enough to read and is sent much faster.
function shrinkPhoto(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, 1500 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not read the photo'))), 'image/jpeg', 0.82);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not open the photo')); };
    img.src = url;
  });
}

async function readNotesPhoto(file) {
  const status = $('notes-status');
  const notes = state.notes;
  notes.ready = false;
  $('notes-mic').hidden = true;
  $('notes-score').hidden = true;
  $('notes-heard').textContent = '';
  $('notes-title').textContent = '';
  $('notes-question').textContent = '';
  status.textContent = 'Reading your notes…';
  $('notes-photo-label').classList.add('busy');
  speak('Okay. Let me read your notes.', 'English');
  try {
    const photo = await shrinkPhoto(file);
    const res = await fetch(`/api/notes?language=${encodeURIComponent(state.language)}`, {
      method: 'POST',
      headers: { 'content-type': 'image/jpeg' },
      body: photo,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not read the photo');
    $('notes-photo-label').classList.remove('busy');
    $('notes-photo-text').textContent = 'Take another photo';
    if (!$('screen-notes').classList.contains('active')) return;
    $('notes-title').textContent = data.title || '';
    status.textContent = 'Listen…';
    if (!data.question) {
      speak(data.say, data.lang, () => { status.textContent = 'Take a clearer photo of your notes.'; });
      return;
    }
    prepareSpeech(`Now tell me. ${data.question}`, 'English');
    speak(data.say, data.lang, () => {
      if (!$('screen-notes').classList.contains('active')) return;
      $('notes-question').textContent = data.question;
      $('notes-mic').hidden = false;
      notes.ready = true;
      speak(`Now tell me. ${data.question}`, 'English', () => { status.textContent = 'Your turn. Tap the mic.'; });
    });
  } catch (err) {
    $('notes-photo-label').classList.remove('busy');
    status.textContent = `${err.message}. Try again.`;
  }
}

async function submitNotes(text) {
  const status = $('notes-status');
  if (!state.notes.ready) return;
  $('notes-heard').textContent = '';
  status.textContent = 'Checking your answer…';
  try {
    const res = await fetch('/api/notes-answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: text, language: state.language }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    $('notes-score').innerHTML = `${data.marks}<small>/${data.maxMarks}</small>`;
    $('notes-score').hidden = false;
    status.textContent = 'Listen to your marks…';
    const full = data.marks >= data.maxMarks;
    speakParts([
      { text: `${data.marks} out of ${data.maxMarks}.`, language: 'English' },
      { text: data.feedback, language: data.lang },
      { text: full ? 'Well done. Take another photo when you are ready.' : 'Tap the mic to try once more.', language: 'English' },
    ], () => { status.textContent = full ? 'Take another photo, or go back.' : 'Tap the mic and try once more.'; });
  } catch (err) {
    status.textContent = `${err.message}`;
  }
}

// The home mic. A clear request ("start my lesson", "test me") is acted on at once.
// Exam details go straight to setup. Everything else is a conversation: the app answers aloud,
// in the home language, and takes the student where they need to go.
const EXAM_DETAILS = /\b(class|grade|std|standard)\s*\d|\bchapters?\b|half.?yearly|quarterly|annual exam|\b\d{1,2}(st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b/i;

// Class, date and chapters are said in English, so the app listens in English while an exam is being set up.
function hearsExamDetails(prefix) {
  return prefix === 'setup' || (prefix === 'home' && (state.home.settingUp || !(state.plan && state.plan.hasExam)));
}

// Sets up an exam by talking, on the home screen. Anything missing is asked for once, aloud; then the plan is read out.
async function homeSetup(text) {
  const status = $('home-status');
  const mic = $('home-mic');
  status.textContent = 'Reading your exam…';
  mic.classList.add('busy');
  try {
    const res = await fetch('/api/exam-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, known: state.setup.known || null, asked: state.setup.asked || '', language: state.language }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    mic.classList.remove('busy');
    const line = data.say || data.message || data.missing[0];
    if (data.missing.length) {
      state.setup.known = data.parsed;
      state.setup.asked = line;
      state.home.settingUp = true;
    } else {
      state.setup.known = null;
      state.setup.asked = '';
      state.home.settingUp = false;
      if (data.saved) await loadChapter();
    }
    // The plan is only spoken. A question about something missing is also shown, so the student knows what to say.
    $('home-reply').textContent = data.saved ? '' : line;
    $('home-reply').hidden = true;
    status.textContent = 'Listen…';
    speak(line, 'English', () => {
      status.textContent = homeIdleLine();
    });
  } catch (err) {
    mic.classList.remove('busy');
    status.textContent = 'I could not read that. Tap the mic and say it again.';
  }
}

function goFromHome(go, topic, text) {
  if (go === 'lesson') return show('today');
  if (go === 'rapid') return show('rapid');
  if (go === 'recall') return show('recall');
  if (go === 'exam') return show('dashboard');
  if (go === 'notes') return show('notes');
  if (go === 'setup') {
    // The app has just asked for the exam details; the next thing said is taken as those details.
    state.home.settingUp = true;
    state.setup.known = null;
    state.setup.asked = '';
    $('home-status').textContent = 'Tap the mic and tell me about your exam';
    return null;
  }
  if (go === 'ask') {
    show('ask');
    $('ask-heard').textContent = `You asked: "${text}"`;
    return submitAsk(topic || text);
  }
  return null;
}

async function routeHome(text) {
  const status = $('home-status');
  const said = ` ${String(text).toLowerCase().replace(/[.!?,]/g, ' ')} `;
  const has = (...words) => words.some((w) => said.includes(w));
  const hasExam = Boolean(state.plan && state.plan.hasExam);

  if (state.home.settingUp || (EXAM_DETAILS.test(text) && (!hasExam || has('exam', 'chapter')))) return homeSetup(text);
  const wantsSetup = has('set up', 'setup', 'add an exam', 'add exam', 'new exam', 'change my exam', 'another exam');
  if (wantsSetup || (!hasExam && has(' exam', 'study', 'lesson', 'test me', 'quiz'))) {
    // A subject or a date already said is kept; the rest is asked for, one thing at a time.
    if (!wantsSetup && /science|maths|math|social|english|tomorrow|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday/i.test(text)) return homeSetup(text);
    const line = 'Tell me your class, your subject, the exam date, and the chapters.';
    $('home-reply').textContent = line;
    $('home-reply').hidden = true; // home is voice only: replies are spoken, not written
    speak(line, 'English');
    return goFromHome('setup', '', text);
  }
  // Short, clear requests do not need the model.
  if (said.trim().split(/\s+/).length <= 6) {
    if (has('test me', 'rapid fire', 'rapid-fire', 'quiz me')) return show('rapid');
    if (has('start my lesson', 'start the lesson', 'start today', 'start lesson', "today's lesson", 'todays lesson', 'next lesson', 'பாடம் தொடங்', 'पाठ शुरू')) return show('today');
    if (has('my progress', 'days left')) return show('dashboard');
    if (has('my notes', 'photo', 'picture of')) return show('notes');
  }
  if (state.mode !== 'claude') return goFromHome('ask', '', text);

  status.textContent = 'Thinking…';
  $('home-mic').classList.add('busy');
  const history = state.home.history;
  try {
    const res = await fetch('/api/talk', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, language: state.language, name: state.name || '', history }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    $('home-mic').classList.remove('busy');
    if (!data.say) return goFromHome(data.go, data.topic, text);
    history.push({ who: 'me', text }, { who: 'app', text: data.say });
    if (history.length > 8) history.splice(0, history.length - 8);
    $('home-reply').textContent = data.say;
    $('home-reply').hidden = true; // home is voice only: replies are spoken, not written
    status.textContent = 'Listen…';
    speak(data.say, data.lang, () => {
      if (!$('screen-home').classList.contains('active')) return;
      if (data.go && data.go !== 'none') return goFromHome(data.go, data.topic, text);
      status.textContent = homeIdleLine();
      return null;
    });
  } catch (err) {
    $('home-mic').classList.remove('busy');
    status.textContent = 'I could not answer just now. Tap the mic and try again.';
  }
  return null;
}

async function submitAsk(text) {
  const status = $('ask-status');
  status.textContent = 'Finding it in your book…';
  $('ask-practise').hidden = true;
  try {
    const res = await fetch('/api/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, language: state.language }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    $('ask-name').textContent = data.found ? data.name : '';
    $('ask-answer').textContent = data.say;
    state.ask.conceptId = data.found ? data.conceptId : null;
    state.ask.name = data.found ? data.name : '';
    $('ask-practise').hidden = !data.found;
    status.textContent = 'Listen…';
    speak(data.say, data.lang, () => { status.textContent = 'Tap the mic to ask about another concept'; });
  } catch (err) {
    status.textContent = `Something went wrong: ${err.message}`;
  }
}

$('ask-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = $('ask-text');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  $('ask-heard').textContent = `You asked: "${text}"`;
  submitAsk(text);
});

// Opens the concept the student asked about in Explain, to be answered and marked there.
$('ask-practise').addEventListener('click', () => {
  const id = state.ask.conceptId;
  if (!id) return;
  if (!state.concepts.some((c) => c.id === id)) state.concepts.push({ id, name: state.ask.name });
  selectConcept('explain', id);
  show('explain');
});
