// Cloudflare Worker: retter besvarelsen, sender resultatet via Resend,
// LÅSER testen pr. deltagernummer, og gemmer underviser-evalueringer.
//
// Kræver en Workers KV-namespace bundet som "HNUS_KV" (se
// backend-setup-guide.md for opsætning). Facit ligger stadig kun her,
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
      if (url.pathname === "/admin/update-config" && request.method === "POST") {
        return await handleUpdateConfig(request, env);
      }
    } catch (err) {
      return json({ error: "Serverfejl", detail: String(err) }, 500);
    }

    return json({ error: "Ukendt sti" }, 404);
  },
};

// ── Deltager-/underviser-fordeling ───────────────────────────────────
// Samme logik som i index.html — hold de to i sync, hvis du ændrer den
// ene. Standardværdierne matcher den oprindelige, faste opsætning.
const DEFAULT_DIST_CONFIG = {
  basicParticipants: 160,
  advancedParticipants: 160,
  basicInstructors: 15,
  advancedInstructors: 15,
};
const ADMIN_COUNT = 20;

// Faste nummerblokke — samme model som i index.html: Basic starter altid
// på 1, Advanced altid på 1000, Instructor altid på 2000, Admin altid på
// 3000, uanset gruppestørrelser. Se kommentaren i index.html for hvorfor.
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

// ── /admin/update-config — gem en ny fordeling ───────────────────────
async function handleUpdateConfig(request, env) {
  const body = await safeJson(request);
  const { basicParticipants, advancedParticipants, basicInstructors, advancedInstructors, adminNr } = body || {};

  // Valider admin-nummeret mod den NUVÆRENDE fordeling (før ændringen)
  const currentConfig = await getDistConfig(env);
  const currentRanges = computeRanges(currentConfig);
  if (!adminNr || Number(adminNr) < currentRanges.adminStart || Number(adminNr) > currentRanges.adminEnd) {
    return json({ error: "Ugyldigt admin-nummer" }, 403);
  }

  const vals = [basicParticipants, advancedParticipants, basicInstructors, advancedInstructors];
  if (vals.some(v => !Number.isInteger(v) || v < 0)) {
    return json({ error: "Ugyldige tal — alle fire felter skal være hele tal, 0 eller derover" }, 400);
  }
  if (basicParticipants + advancedParticipants < 1) {
    return json({ error: "Der skal være mindst 1 deltager i alt" }, 400);
  }
  // Hver gruppe skal blive inden for sin egen 1000-blok.
  if (basicParticipants > BLOCK_SIZE - 1 || advancedParticipants > BLOCK_SIZE - 1) {
    return json({ error: "Basic og Advanced kan højst have " + (BLOCK_SIZE - 1) + " deltagere hver (blokstørrelse 1000)" }, 400);
  }
  if (basicInstructors + advancedInstructors > BLOCK_SIZE - 1) {
    return json({ error: "Der kan højst være " + (BLOCK_SIZE - 1) + " undervisere i alt (blokstørrelse 1000)" }, 400);
  }

  const newConfig = {
    basicParticipants, advancedParticipants, basicInstructors, advancedInstructors,
    updatedAt: new Date().toISOString(),
    updatedBy: adminNr,
  };
  await env.HNUS_KV.put("config:distribution", JSON.stringify(newConfig));
  return json({ ok: true, config: newConfig });
}

// ── Facit — ret og udvid denne liste efterhånden som testen vokser ──
const ANSWER_KEY = {
  Q1: "a1",
  Q2: "a2",
  Q3: "a3",
  Q4: "a4",
  Q5: "a5",
  Q6: "a6",
};
const PASS_THRESHOLD = 0.70; // 70% rigtige for at bestå

// ── /test-status?nr=123 — tjek om et deltagernummer allerede har afleveret
async function handleTestStatus(url, env) {
  const nr = url.searchParams.get("nr");
  if (!nr) return json({ error: "Mangler deltagernummer" }, 400);

  const existing = await env.HNUS_KV.get("test:" + nr);
  if (!existing) {
    return json({ locked: false });
  }
  const record = JSON.parse(existing);
  return json({
    locked: true,
    submittedAt: record.submittedAt,
    // Bevidst IKKE score/bestået her — det er kun til admin (se nedenfor).
  });
}

// ── /submit-test — retter, låser, sender email ──────────────────────
async function handleSubmitTest(request, env) {
  const body = await safeJson(request);
  const { nr, email, answers, course } = body || {};
  if (!nr || !email || !answers || typeof answers !== "object") {
    return json({ error: "Mangler deltagernummer, email eller svar" }, 400);
  }

  // Allerede afleveret? Så stopper vi her — ingen ny aflevering tilladt.
  const existing = await env.HNUS_KV.get("test:" + nr);
  if (existing) {
    return json(
      { error: "Testen er allerede afleveret for dette deltagernummer." },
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
    ? `Bestået — ${correctCount} af ${total} rigtige (${scorePct}%)`
    : `Ikke bestået — ${correctCount} af ${total} rigtige (${scorePct}%)`;

  const sendResult = await sendEmail(env, {
    to: email,
    subject: `Dit resultat — ${courseName}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;">
      <h2 style="color:#004B87;">Dit resultat — ${escapeHtml(courseName)}</h2>
      <p style="font-size:16px;"><b>${escapeHtml(resultLine)}</b></p>
      <p style="color:#555;font-size:13px;">Deltagernummer: ${escapeHtml(String(nr))}<br>
      Indsendt: ${new Date(submittedAt).toLocaleString("da-DK")}</p>
    </div>`,
  });

  // Vi låser og gemmer UANSET om mailen lykkedes, så deltageren ikke kan
  // spamme forsøg ved gentagne mail-fejl. Overvej i stedet en "prøv igen"-
  // kø, hvis I oplever mange mail-fejl i praksis.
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

  if (!sendResult.ok) {
    return json(
      { ok: true, warning: "Låst, men email kunne ikke sendes", detail: sendResult.detail },
      200
    );
  }
  return json({ ok: true });
}

// ── /admin/reset-test — nulstil et deltagernummers testlås ──────────
async function handleAdminReset(request, env) {
  const body = await safeJson(request);
  const { nr, adminNr } = body || {};
  if (!nr) return json({ error: "Mangler deltagernummer" }, 400);

  const ranges = computeRanges(await getDistConfig(env));
  if (!adminNr || Number(adminNr) < ranges.adminStart || Number(adminNr) > ranges.adminEnd) {
    return json({ error: "Ugyldigt admin-nummer" }, 403);
  }

  await env.HNUS_KV.delete("test:" + nr);
  return json({ ok: true });
}

// ── /instructor/evaluate — gem/opdater en evaluering, og send feedbacken
// automatisk til deltagerens email, hvis den findes (fra test-afleveringen)
async function handleInstructorEvaluate(request, env) {
  const body = await safeJson(request);
  const { nr, station, instructorNr, rating, comment } = body || {};
  if (!nr || !station || !instructorNr || !rating) {
    return json({ error: "Mangler deltagernummer, station, undervisernummer eller bedømmelse" }, 400);
  }

  const ranges = computeRanges(await getDistConfig(env));
  if (Number(instructorNr) < ranges.instrStart || Number(instructorNr) > ranges.instrEnd) {
    return json({ error: "Ugyldigt undervisernummer" }, 403);
  }

  const record = {
    instructorNr,
    rating, // "bestået" | "ikke bestået" — eller udvid til en skala
    comment: comment || "",
    evaluatedAt: new Date().toISOString(),
  };
  await env.HNUS_KV.put(`eval:${nr}:${station}`, JSON.stringify(record));

  // Deltagerens email kender vi kun, hvis de allerede har afleveret testen
  // (den er gemt på test:<nr> dengang). Findes den ikke endnu, gemmer vi
  // stadig evalueringen, men kan ikke sende feedbacken før senere.
  const existingTest = await env.HNUS_KV.get("test:" + nr);
  if (!existingTest) {
    return json({ ok: true, emailSent: false });
  }

  const testRecord = JSON.parse(existingTest);
  const participantEmail = testRecord.email;
  if (!participantEmail) {
    return json({ ok: true, emailSent: false });
  }

  const ratingLabel = rating === "bestået" ? "Bestået" : "Ikke bestået";
  const sendResult = await sendEmail(env, {
    to: participantEmail,
    subject: `Feedback fra din underviser — ${station} station`,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;">
      <h2 style="color:#004B87;">Feedback fra din underviser</h2>
      <p style="font-size:15px;">Station: <b>${escapeHtml(station)}</b></p>
      <p style="font-size:15px;">Bedømmelse: <b>${escapeHtml(ratingLabel)}</b></p>
      ${comment ? `<p style="font-size:14px;color:#333;">${escapeHtml(comment)}</p>` : ""}
      <p style="color:#555;font-size:12px;margin-top:16px;">
        Sendt: ${new Date().toLocaleString("da-DK")}</p>
    </div>`,
  });

  return json({ ok: true, emailSent: sendResult.ok });
}

// ── Fælles helper til at sende via Resend ────────────────────────────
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
        from: "HNUS Conference <test@din-verificerede-afsender.dk>",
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

// ── Hjælpefunktioner ───────────────────────────────────────────────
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
    "Access-Control-Allow-Origin": "*", // stram evt. til jeres GitHub Pages-domæne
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
