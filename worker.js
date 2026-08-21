// Cloudflare Worker: retter besvarelsen, sender resultatet via Resend,
// LOCKS the test per participant number, and stores instructor evaluations.
//
// Requires a Workers KV namespace bound as "HNUS_KV" (see
// backend-setup-guide.md for setup). The answer key still lives only here,
// aldrig i den statiske hjemmeside.

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders() });
    }

    try {
      if (url.pathname === "/test-status" && request.method === "GET") {
        return await handleTestStatus(url, env);
      }
      if (url.pathname === "/submit-test" && request.method === "POST") {
        return await handleSubmitTest(request, env);
      }
      if (url.pathname === "/admin/reset-test" && request.method === "POST") {
        return await handleAdminReset(request, env);
      }
      if (url.pathname === "/instructor/evaluate" && request.method === "POST") {
        return await handleInstructorEvaluate(request, env);
      }
      if (url.pathname === "/config" && request.method === "GET") {
        return await handleGetConfig(env);
      }
      if (url.pathname === "/debug" && request.method === "GET") {
        return await handleDebug(env);
      }
      if (url.pathname === "/admin/update-config" && request.method === "POST") {
        return await handleUpdateConfig(request, env);
      }
      if (url.pathname === "/content" && request.method === "GET") {
        return await handleGetContent(env);
      }
      if (url.pathname === "/admin/update-content" && request.method === "POST") {
        return await handleUpdateContent(request, env);
      }
    } catch (err) {
      return json({ error: "Server error", detail: String(err) }, 500);
    }

    return json({ error: "Ukendt sti" }, 404);
  },
};

// ── Deltager-/underviser-fordeling ───────────────────────────────────
// Same logic as in index.html — keep the two in sync if you change
// one. The defaults match the original, fixed setup.
// Bump this string yourself each time you deploy, so /debug can prove
// which version of the code is actually live — helpful for confirming
// wrangler deploy actually landed on the worker you think it did.
const DEPLOY_MARKER = "2026-08-21-v4-station-editor";

const DEFAULT_DIST_CONFIG = {
  basicParticipants: 160,
  advancedParticipants: 160,
  basicInstructors: 15,
  advancedInstructors: 15,
};
const ADMIN_COUNT = 20;

// Faste nummerblokke — samme model som i index.html: Basic starter altid
// at 1, Advanced always at 1000, Instructor always at 2000, Admin always
// at 3000, regardless of group sizes. See the comment in index.html for why.
const BLOCK_SIZE = 1000;
const BASIC_BLOCK = 1;
const ADV_BLOCK   = 1000;
const INSTR_BLOCK = 2000;
const ADMIN_BLOCK = 3000;

async function getDistConfig(env) {
  const stored = await env.HNUS_KV.get("config:distribution");
  if (!stored) return Object.assign({}, DEFAULT_DIST_CONFIG);
  try {
    return JSON.parse(stored);
  } catch (e) {
    return Object.assign({}, DEFAULT_DIST_CONFIG);
  }
}

function computeRanges(c) {
  const basicStart = BASIC_BLOCK;
  const basicEnd   = basicStart + c.basicParticipants - 1;
  const advStart   = ADV_BLOCK;
  const advEnd     = advStart + c.advancedParticipants - 1;
  const instrStart = INSTR_BLOCK;
  const instrBasicEnd = instrStart + c.basicInstructors - 1;
  const instrEnd   = instrBasicEnd + c.advancedInstructors;
  const adminStart = ADMIN_BLOCK;
  const adminEnd   = adminStart + ADMIN_COUNT - 1;
  return { basicStart, basicEnd, advStart, advEnd, instrStart, instrBasicEnd, instrEnd, adminStart, adminEnd };
}

// ── /config — hent den aktuelle fordeling (offentligt, ingen hemmeligheder)
async function handleGetConfig(env) {
  const config = await getDistConfig(env);
  return json(config);
}

// ── /debug — confirms you're looking at the right worker, and whether
// the Resend key is actually set here. Never reveals the key itself,
// only whether it exists. Safe to leave in; remove later if you want.
async function handleDebug(env) {
  return json({
    workerIsAlive: true,
    hasResendApiKey: !!env.RESEND_API_KEY,
    hasKvBinding: !!env.HNUS_KV,
    deployedAt: DEPLOY_MARKER,
  });
}

// ── /admin/update-config — gem en ny fordeling ───────────────────────
async function handleUpdateConfig(request, env) {
  const body = await safeJson(request);
  const { basicParticipants, advancedParticipants, basicInstructors, advancedInstructors, adminNr } = body || {};

  // Validate the admin number against the CURRENT distribution (before the change)
  const currentConfig = await getDistConfig(env);
  const currentRanges = computeRanges(currentConfig);
  if (!adminNr || Number(adminNr) < currentRanges.adminStart || Number(adminNr) > currentRanges.adminEnd) {
    return json({ error: "Invalid admin number" }, 403);
  }

  const vals = [basicParticipants, advancedParticipants, basicInstructors, advancedInstructors];
  if (vals.some(v => !Number.isInteger(v) || v < 0)) {
    return json({ error: "Invalid numbers — all four fields must be whole numbers, 0 or higher" }, 400);
  }
  if (basicParticipants + advancedParticipants < 1) {
    return json({ error: "There must be at least 1 participant in total" }, 400);
  }
  // Hver gruppe skal blive inden for sin egen 1000-blok.
  if (basicParticipants > BLOCK_SIZE - 1 || advancedParticipants > BLOCK_SIZE - 1) {
    return json({ error: "Basic and Advanced can each have at most " + (BLOCK_SIZE - 1) + " participants (block size 1000)" }, 400);
  }
  if (basicInstructors + advancedInstructors > BLOCK_SIZE - 1) {
    return json({ error: "There can be at most " + (BLOCK_SIZE - 1) + " instructors in total (block size 1000)" }, 400);
  }

  const newConfig = {
    basicParticipants, advancedParticipants, basicInstructors, advancedInstructors,
    updatedAt: new Date().toISOString(),
    updatedBy: adminNr,
  };
  await env.HNUS_KV.put("config:distribution", JSON.stringify(newConfig));
  return json({ ok: true, config: newConfig });
}

// ── /content — public read of all editable site content (contact info,
// station description, industry stands, and the full programme schedule)
async function handleGetContent(env) {
  const stored = await env.HNUS_KV.get("content:site");
  if (!stored) return json({ error: "No content saved yet" }, 404);
  try {
    return json(JSON.parse(stored));
  } catch (e) {
    return json({ error: "Stored content is corrupted" }, 500);
  }
}

// ── /admin/update-content — save the whole content blob (admin-gated) ─
async function handleUpdateContent(request, env) {
  const body = await safeJson(request);
  const { adminNr, content } = body || {};

  const currentConfig = await getDistConfig(env);
  const currentRanges = computeRanges(currentConfig);
  if (!adminNr || Number(adminNr) < currentRanges.adminStart || Number(adminNr) > currentRanges.adminEnd) {
    return json({ error: "Invalid admin number" }, 403);
  }

  if (!content || typeof content !== "object") {
    return json({ error: "Missing content" }, 400);
  }
  // Light validation — trust the shape the editor sends, but make sure
  // the essentials are there so a malformed save can't corrupt the page
  // for everyone.
  if (!content.contact || !content.stations || !content.stations.Basic || !content.stations.Advanced || !content.schedule || !content.schedule.Basic || !content.schedule.Advanced || !Array.isArray(content.industry)) {
    return json({ error: "Content is missing required sections" }, 400);
  }

  await env.HNUS_KV.put("content:site", JSON.stringify(content));
  return json({ ok: true });
}

// ── Answer key — edit and extend this list as the test grows ───────
const ANSWER_KEY = {
  Q1: "a1",
  Q2: "a2",
  Q3: "a3",
  Q4: "a4",
  Q5: "a5",
  Q6: "a6",
};
const PASS_THRESHOLD = 0.70; // 70% correct required to pass

// ── /test-status?nr=123 — tjek om et deltagernummer allerede har afleveret
async function handleTestStatus(url, env) {
  const nr = url.searchParams.get("nr");
  if (!nr) return json({ error: "Missing participant number" }, 400);

  const existing = await env.HNUS_KV.get("test:" + nr);
  if (!existing) {
    return json({ locked: false });
  }
  const record = JSON.parse(existing);
  return json({
    locked: true,
    submittedAt: record.submittedAt,
    // Deliberately NOT score/pass-fail here — that's admin-only (see below).
  });
}

// ── /submit-test — grades, locks, sends email ───────────────────────
async function handleSubmitTest(request, env) {
  const body = await safeJson(request);
  const { nr, email, answers, course } = body || {};
  if (!nr || !email || !answers || typeof answers !== "object") {
    return json({ error: "Missing participant number, email, or answers" }, 400);
  }

  // Already submitted? Stop here — no new submission allowed.
  const existing = await env.HNUS_KV.get("test:" + nr);
  if (existing) {
    return json(
      { error: "The test has already been submitted for this participant number." },
      409
    );
  }

  const total = Object.keys(ANSWER_KEY).length;
  let correctCount = 0;
  for (const qid in ANSWER_KEY) {
    if (answers[qid] === ANSWER_KEY[qid]) correctCount++;
  }
  const scorePct = total > 0 ? Math.round((correctCount / total) * 100) : 0;
  const passed = total > 0 && correctCount / total >= PASS_THRESHOLD;
  const courseName = typeof course === "string" && course.trim() ? course : "Test";
  const submittedAt = new Date().toISOString();

  const resultLine = passed
    ? `Pass — ${correctCount} of ${total} correct (${scorePct}%)`
    : `Fail — ${correctCount} of ${total} correct (${scorePct}%)`;

  const sendResult = await sendEmail(env, {
    to: email,
    subject: `Your result — ${courseName}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;">
      <h2 style="color:#004B87;">Your result — ${escapeHtml(courseName)}</h2>
      <p style="font-size:16px;"><b>${escapeHtml(resultLine)}</b></p>
      <p style="color:#555;font-size:13px;">Participant number: ${escapeHtml(String(nr))}<br>
      Submitted: ${new Date(submittedAt).toLocaleString("en-GB")}</p>
    </div>`,
  });

  // We lock and save REGARDLESS of whether the email succeeded, so the
  // participant can't spam attempts via repeated mail failures. Consider
  // a "retry" queue instead if you see a lot of mail failures in practice.
  const record = {
    email,
    course: courseName,
    answers,
    correctCount,
    total,
    scorePct,
    passed,
    submittedAt,
  };
  await env.HNUS_KV.put("test:" + nr, JSON.stringify(record));

  // Now that we know this participant's email, send any instructor
  // feedback that was saved earlier but couldn't be emailed yet because
  // the email wasn't known at the time (see handleInstructorEvaluate).
  const pendingResult = await sendPendingEvaluationEmails(env, nr, email);

  if (!sendResult.ok) {
    return json(
      { ok: true, warning: "Locked, but the email couldn't be sent", detail: sendResult.detail, pendingEvaluationsSent: pendingResult.sent },
      200
    );
  }
  return json({ ok: true, pendingEvaluationsSent: pendingResult.sent });
}

// Looks up any instructor evaluations for this participant that were
// saved before their email was known, and sends each one now as its own
// separate email (never merged into the test-result email). Marks each
// as sent so it's never sent twice.
async function sendPendingEvaluationEmails(env, nr, participantEmail) {
  let sent = 0;
  const list = await env.HNUS_KV.list({ prefix: `eval:${nr}:` });

  for (const key of list.keys) {
    const raw = await env.HNUS_KV.get(key.name);
    if (!raw) continue;

    let record;
    try {
      record = JSON.parse(raw);
    } catch (e) {
      continue;
    }
    if (record.emailSent) continue; // already sent — never resend

    const station = key.name.split(":")[2] || "?";
    const result = await sendEvaluationEmail(env, participantEmail, station, record);

    record.emailSent = result.ok;
    await env.HNUS_KV.put(key.name, JSON.stringify(record));
    if (result.ok) sent++;
  }

  return { sent };
}

// ── /admin/reset-test — reset a participant number's test lock ──────
async function handleAdminReset(request, env) {
  const body = await safeJson(request);
  const { nr, adminNr } = body || {};
  if (!nr) return json({ error: "Missing participant number" }, 400);

  const ranges = computeRanges(await getDistConfig(env));
  if (!adminNr || Number(adminNr) < ranges.adminStart || Number(adminNr) > ranges.adminEnd) {
    return json({ error: "Invalid admin number" }, 403);
  }

  await env.HNUS_KV.delete("test:" + nr);
  return json({ ok: true });
}

// ── /instructor/evaluate — save/update an evaluation, and send the
// feedback automatically to the participant's email if it's known yet
// (from their test submission). If not known yet, the evaluation is
// saved as pending and sent later by sendPendingEvaluationEmails() once
// the participant submits the test and their email becomes known.
async function handleInstructorEvaluate(request, env) {
  const body = await safeJson(request);
  const { nr, station, instructorNr, rating, comment } = body || {};
  if (!nr || !station || !instructorNr || !rating) {
    return json({ error: "Missing participant number, station, instructor number, or rating" }, 400);
  }

  const ranges = computeRanges(await getDistConfig(env));
  if (Number(instructorNr) < ranges.instrStart || Number(instructorNr) > ranges.instrEnd) {
    return json({ error: "Invalid instructor number" }, 403);
  }

  // We know the participant's email only if they've already submitted the
  // test (saved on test:<nr> at that point). If not, we still save the
  // evaluation, but can't send the feedback until later — see
  // sendPendingEvaluationEmails(), called from handleSubmitTest.
  const existingTest = await env.HNUS_KV.get("test:" + nr);
  const participantEmail = existingTest ? JSON.parse(existingTest).email : null;

  let emailSent = false;
  if (participantEmail) {
    const result = await sendEvaluationEmail(env, participantEmail, station, { rating, comment });
    emailSent = result.ok;
  }

  const record = {
    instructorNr,
    rating, // "pass" | "fail" — or extend to a scale
    comment: comment || "",
    evaluatedAt: new Date().toISOString(),
    emailSent,
  };
  await env.HNUS_KV.put(`eval:${nr}:${station}`, JSON.stringify(record));

  return json({ ok: true, emailSent });
}

// Shared email template for instructor feedback — used both when the
// participant's email is already known (handleInstructorEvaluate) and
// when it becomes known later (sendPendingEvaluationEmails).
async function sendEvaluationEmail(env, participantEmail, station, record) {
  const ratingLabel = record.rating === "pass" ? "Pass" : "Fail";
  return sendEmail(env, {
    to: participantEmail,
    subject: `Feedback from your instructor — ${station} station`,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;">
      <h2 style="color:#004B87;">Feedback from your instructor</h2>
      <p style="font-size:15px;">Station: <b>${escapeHtml(station)}</b></p>
      <p style="font-size:15px;">Result: <b>${escapeHtml(ratingLabel)}</b></p>
      ${record.comment ? `<p style="font-size:14px;color:#333;">${escapeHtml(record.comment)}</p>` : ""}
      <p style="color:#555;font-size:12px;margin-top:16px;">
        Sent: ${new Date().toLocaleString("en-GB")}</p>
    </div>`,
  });
}

// ── Shared helper to send via Resend ─────────────────────────────────
async function sendEmail(env, { to, subject, html }) {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        // Skift til jeres egen, verificerede afsenderadresse
        // (se backend-setup-guide.md, trin 5).
        from: "HNUS Conference <admin@hnuscourse.com>",
        to: [to],
        subject,
        html,
      }),
    });
    if (!res.ok) {
      return { ok: false, detail: await res.text() };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: String(err) };
  }
}

// ── Helper functions ─────────────────────────────────────────────
async function safeJson(request) {
  try {
    return await request.json();
  } catch (e) {
    return null;
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: corsHeaders(),
  });
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*", // consider restricting this to your GitHub Pages domain
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json; charset=utf-8",
  };
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
