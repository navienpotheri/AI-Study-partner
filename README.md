# Study Partner

An AI voice study partner for students in Indian government schools.

These students learn in a regional language and are examined in English. Study Partner lets a student explain what they learned aloud, in Hindi, Tamil, Telugu, Kannada or Malayalam. An LLM listens, marks the answer against the textbook, says what was missing, and gives the English answer the exam expects.

Built for the Scaler × Wispr Flow hackathon "India Runs on Voice", Round 2 (Education track).

- **Live app:** https://ai-study-partner-ndrw.onrender.com (free hosting; the first load can take up to a minute while the server wakes)
- **Demo video (2 min 50 s):** https://youtu.be/4t2UliiwlZM
- **Pitch deck:** [deck/Study-Partner-deck.pdf](deck/Study-Partner-deck.pdf). A copy with the demo video embedded on slide 5, which plays in Adobe Acrobat, is at [deck/Study-Partner-deck-with-video.pdf](deck/Study-Partner-deck-with-video.pdf).

## Run it with one command

You need Docker. From this folder:

```
docker compose up --build
```

Then open http://localhost:3000.

The app starts and shows its main screen with **no secret keys**. With no keys it runs the full flow in English: answers are marked against each concept's key points, and speech uses the browser's own recognition and voice.

## For judges: signing in

Enter any first name and email address on the sign-in page and tap **Sign in**. You are signed in straight away, with no password and no email to check. This is how the app behaves whenever no email key is set, and on the live link.

## What it does

1. **Setup by voice.** The student says their exam, for example "Class 8 science half-yearly on 12 December, chapters 5 to 10". The app keeps each detail it understands and asks once for anything missing.
2. **A study plan.** The plan covers every concept in those chapters, sets a daily number of new concepts, keeps the last days for revision, and adds daily reviews. It is worked out fresh each day, so a missed day is spread over the days left. Several exams can be planned together.
3. **Today's lesson, a spoken exam.**
   - The app teaches one concept aloud in the home language, in a teacher's tone, keeping science words in English.
   - The explanation stays on screen until the student taps the mic, then leaves, so the answer comes from memory.
   - The app asks an exam question aloud, with its marks.
   - The student answers aloud, in any mix of their language and English.
   - The app says the marks, the exact point that was missing, and the model answer in English.
   - An answer below full marks gets one more attempt. Then the app moves to the next concept by itself.
4. **Ask anything.** The student says any concept or question, in any language, and the app finds it in the book and explains it. One tap opens that concept for practice.
5. **Recall** and **Rapid-fire test.** Spoken recall of definitions, and a quick test that puts weak and due concepts first.
6. **My exam.** Days left, syllabus covered, confidence, and what is due today.

Typing is available on every screen for when voice is not possible.

## Content

`data/syllabus-class8-science.json` holds every concept of NCERT Class 8 Science ("Curiosity"): 13 chapters, 126 concepts, each with a definition, three key points and a follow-up question. The list follows each chapter's section headings and its "Snapshots" summary. The definitions are short paraphrases and **have not been reviewed by a teacher**. `tools/build-syllabus.js` rebuilds the file.

For other classes and subjects, the student names the chapters and the LLM drafts the concept list (needs `ANTHROPIC_API_KEY`). Drafted lists are marked as AI-made.

## What it depends on, and what happens without it

| Service | Used for | Without it |
|---|---|---|
| Claude (`ANTHROPIC_API_KEY`) | Teaching text in the home language, marking by meaning, finding a concept from a question, reading exam details | Built-in marking against the key points; English textbook definitions; word matching |
| Sarvam (`SARVAM_API_KEY`) | Hearing mixed Indian-language speech; the app's voice | The browser's own speech recognition and voice |
| Postgres (`DATABASE_URL`) | Progress that survives restarts | Progress kept in `data/progress.json` |
| Resend (`RESEND_API_KEY`) | One-time sign-in links by email | Name and email sign you in directly |

All keys are read on the server only and are never sent to the browser. Copy `.env.example` to `.env` to set them.

Other settings: `CLAUDE_MODEL` (default `claude-haiku-5-5`), `SARVAM_MODEL` (default `saaras:v4`), `SARVAM_SPEAKER` (default `priya`), `SESSION_SECRET` (a long random string, so sign-ins survive restarts), `DEMO_SIGNIN=true` (sign in with no email link), `MAIL_FROM`.

`GET /api/status` reports which mode is active: grading, speech, and storage.

## How it is built

- `server.js`: a Node.js server using the built-in `http` module. It holds the study plan, spaced review, marking (built-in and Claude), the speech proxy, sign-in and storage. One npm dependency: `pg`.
- `public/`: the web app in plain HTML, CSS and JavaScript, with no build step.
- `data/`: the syllabus, and regional words for key terms (`aliases.json`).
- `Dockerfile` and `docker-compose.yml`: the one-command setup.
- `deck/`: the pitch deck, as a PDF.

How review works: a concept answered well comes back after twice as long; a hesitant answer keeps its interval; a failed one comes back the next day.

Privacy: only a hashed email address is stored. Audio is sent for transcription and is not stored; the app keeps scores and transcripts.

## Limits, stated plainly

- The app has not been tested with real students or teachers.
- The concept definitions and the regional word lists need review by a Class 8 teacher.
- Every exam question is currently a three-mark short note; more question types are planned.
- Voice was built for Chrome and Edge, on Android and iPhone. Test it on your device before relying on it.
- Recall and Rapid-fire test are older screens and are less voice-led than Today's lesson.

## Hosting

The live link runs the `Dockerfile` on Render's free plan, with a free Neon Postgres database. Set the keys above as environment variables on the host, and set a spending limit on the Anthropic and Sarvam accounts before sharing the link.

## Licence

The code is released under the [MIT licence](LICENSE). The syllabus follows the NCERT Class 8 Science textbook, which belongs to NCERT; the definitions here are short paraphrases.
