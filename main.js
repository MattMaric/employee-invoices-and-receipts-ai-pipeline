const fs = require('node:fs/promises');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Keep these labels aligned with the assessment output schema and the Gemini response schema.
const CATEGORIES = new Set(['meal', 'transport', 'accommodation', 'equipment', 'software', 'services', 'other']);

// Sent to Gemini for evidence extraction; final approval decisions are made in evaluate().
const POLICY = `Classify exactly one category. Determine the total amount in EUR and mention key evidence.
Policy: meal <=30 EUR, or <=80 EUR with a named client; public transport always approved; taxi only if business-related; accommodation <=120 EUR per night; equipment/software/services <=200 EUR approved, above 200 manual review; alcohol and personal expenses rejected; clear business purpose required; claimed amount must match document; duplicate documents and credit notes (negative amounts) require manual review.`;

/** Parse CSV while preserving commas and newlines inside quoted fields. */
function parseCsv(text) {
  const records = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field.replace(/\r$/, '')); records.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field.length || row.length) { row.push(field.replace(/\r$/, '')); records.push(row); }
  const headers = records.shift();
  return records.filter(r => r.some(v => v !== '')).map(r => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ''])));
}

/** Escape one value using standard CSV quoting rules. */
function csvCell(value) {
  const s = String(value ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/** Convert an amount to integer cents to avoid floating-point comparisons. */
function cents(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`Invalid amount: ${value}`);
  return Math.round((n + Number.EPSILON) * 100);
}

/** Extract selectable text from a PDF using Poppler's pdftotext command. */
function extractPdf(file) {
  const result = spawnSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8', windowsHide: true });
  if (result.error?.code === 'ENOENT') throw new Error('pdftotext is required. Install Poppler and ensure pdftotext is on PATH.');
  if (result.status !== 0) throw new Error(`Could not extract ${path.basename(file)}: ${result.stderr || result.error || 'pdftotext failed'}`);
  return result.stdout.trim();
}

/** Ask Gemini to extract document evidence and retry rate limits or transient network failures. */
async function askGemini(claim, documentText, apiKey, model) {
  const prompt = `${POLICY}\nClaim: ${JSON.stringify(claim)}\nDocument text:\n${documentText.slice(0, 12000)}\nReturn JSON with category, amount_eur (document total), category_amount_eur (subtotal for the selected category), purpose_clear (boolean), alcohol (boolean), personal (boolean), business_taxi (boolean), client_named (boolean), nights (integer or null), reasoning (one concise sentence). For a mixed-category invoice, add the line items by category, choose the category with the largest subtotal, and return that subtotal as category_amount_eur. Category must reflect what was purchased, independently of whether the expense is personal, alcoholic, or reimbursable. Never use other merely because an item is personal or disallowed. A game controller is equipment; a video game or software license is software; an online course or training is services; a book is other; hotel lodging is accommodation; a room rented for a meeting, presentation, or workshop is services. Set alcohol to true only when an alcoholic item is explicitly listed on the receipt; do not infer alcohol from the vendor type or meal context. Set personal to true only when the listed items or document explicitly indicate personal use; ordinary food or drink without alcohol is not itself a personal expense. Do not decide approval; extract evidence only.`;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  // Structured output constrains the response shape and category labels; validation below still checks it.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: `${prompt}\nThe category must be exactly one of: meal, transport, accommodation, equipment, software, services, other. For mixed categories, choose only the category with the largest total amount.` }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'OBJECT',
              properties: {
                category: { type: 'STRING', enum: [...CATEGORIES] },
                amount_eur: { type: 'NUMBER' },
                category_amount_eur: { type: 'NUMBER' },
                purpose_clear: { type: 'BOOLEAN' },
                alcohol: { type: 'BOOLEAN' },
                personal: { type: 'BOOLEAN' },
                business_taxi: { type: 'BOOLEAN' },
                client_named: { type: 'BOOLEAN' },
                nights: { type: 'INTEGER', nullable: true },
                reasoning: { type: 'STRING' },
              },
              required: ['category', 'amount_eur', 'category_amount_eur', 'purpose_clear', 'alcohol', 'personal', 'business_taxi', 'client_named', 'nights', 'reasoning'],
            },
          },
        }),
        signal: AbortSignal.timeout(60000),
      });
      if (!response.ok) {
        const body = (await response.text()).slice(0, 500);
        if (![429, 503].includes(response.status) || attempt === 4) throw new Error(`Gemini API error ${response.status}: ${body}`);
      } else {
        const data = await response.json();
        const result = JSON.parse(data.candidates[0].content.parts[0].text);
        if (!Number.isFinite(Number(result.amount_eur))) throw new Error('Gemini returned an invalid amount');
        if (!Number.isFinite(Number(result.category_amount_eur))) throw new Error('Gemini returned an invalid category subtotal');
        if (!CATEGORIES.has(result.category)) {
          return { ...result, category: 'other', purpose_clear: false, _category_uncertain: true,
            reasoning: `The model returned an invalid category (${String(result.category)}); category and amount need reviewer verification.` };
        }
        return result;
      }
    } catch (error) {
      const retryable = error.name === 'AbortError' || error.name === 'TimeoutError' || error.cause?.code;
      if (!retryable || attempt === 4) throw new Error(`Gemini request failed: ${error.message}`);
    }
    // Exponential backoff gives temporary 429, 503, timeout, and network failures room to recover.
    await new Promise(resolve => setTimeout(resolve, Math.min(2 ** attempt * 1000, 30000)));
  }
  throw new Error('Gemini request failed after retries');
}

/** Apply deterministic policy rules to Gemini's extracted evidence. */
function evaluate(claim, ai, isDuplicate, documentText) {
  const category = ai.category;
  const amount = cents(ai.amount_eur);
  const categoryAmount = cents(ai.category_amount_eur);
  const claimed = cents(claim.amount_eur);
  const evidence = String(ai.reasoning || 'Document classified from receipt evidence.').trim();
  // Resolve hard exceptions before ordinary approval thresholds.
  if (isDuplicate) return ['MANUAL_REVIEW', `The same document appears on multiple claims; reviewer should verify the duplicate and determine which claim is valid. ${evidence}`];
  if (ai._category_uncertain) return ['MANUAL_REVIEW', `The category could not be classified into one allowed category; reviewer should check the invoice line items and select the category with the largest total. ${evidence}`];
  if (amount < 0 || claimed < 0) return ['MANUAL_REVIEW', `A negative amount indicates a credit note; reviewer should verify the refund and accounting treatment. ${evidence}`];
  if (amount !== claimed) return ['MANUAL_REVIEW', `Claimed amount ${(claimed / 100).toFixed(2)} EUR does not match the document total ${(amount / 100).toFixed(2)} EUR; reviewer should verify the claim and correct it if needed.`];
  // Guard against a clear mismatch where entertainment purchases are claimed as unrelated work equipment.
  const gamingItems = /\b(?:video game|game controller|gaming console)\b/i.test(documentText);
  const documentedGamingPurpose = /\b(?:game|gaming|gameplay)\b/i.test(claim.description) && /\b(?:testing|test|development|qa|research|demo)\b/i.test(claim.description);
  if (gamingItems && !documentedGamingPurpose) return ['REJECTED', `The receipt lists gaming equipment or entertainment software, which does not support the stated business purpose (${claim.description}); reviewer should treat these items as personal unless the employee provides evidence of a business gaming or testing use.`];
  if (ai.alcohol || ai.personal) return ['REJECTED', `The document indicates alcohol or a personal expense, which is not reimbursable. ${evidence}`];
  if (!ai.purpose_clear) return ['MANUAL_REVIEW', `The business purpose is unclear; reviewer should confirm the expense was work-related. ${evidence}`];
  // Mixed-category invoices use the selected category subtotal for category-specific limits.
  if (category === 'meal' && categoryAmount > (ai.client_named ? 8000 : 3000)) {
    const limit = ai.client_named ? 80 : 30;
    const context = ai.client_named
      ? 'A named client is stated, so the 80 EUR client-meal limit applies; reviewer should verify the amount and supporting receipt.'
      : 'No named client is stated, so the 30 EUR limit applies; reviewer should check whether the claim details are complete.';
    return ['REJECTED', `Meal subtotal of ${(categoryAmount / 100).toFixed(2)} EUR exceeds the ${limit} EUR limit. ${context} ${evidence}`];
  }
  if (category === 'transport' && /taxi|cab/i.test(claim.description) && !ai.business_taxi) return ['MANUAL_REVIEW', `Taxi eligibility is unclear; reviewer should confirm it was for business. ${evidence}`];
  if (category === 'accommodation') {
    const nights = Number.isInteger(Number(ai.nights)) && Number(ai.nights) > 0 ? Number(ai.nights) : 1;
    if (categoryAmount / nights > 12000) return ['REJECTED', `Accommodation costs ${(categoryAmount / 100 / nights).toFixed(2)} EUR per night across ${nights} night(s), exceeding the 120 EUR limit; reviewer should verify the stay length and eligible amount. ${evidence}`];
  }
  if (['equipment', 'software', 'services'].includes(category) && categoryAmount > 20000) return ['MANUAL_REVIEW', `This ${category} subtotal of ${(categoryAmount / 100).toFixed(2)} EUR exceeds 200 EUR; reviewer should assess the purchase and approval. ${evidence}`];
  return ['APPROVED', evidence];
}

/** Read a simple --name value pair from process arguments. */
function argValue(args, name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

/** Load claims, process each document, and write the requested results CSV. */
async function main() {
  const args = process.argv.slice(2);
  const claimsFile = argValue(args, '--claims', 'claims.csv');
  const documentsDir = argValue(args, '--documents', 'documents');
  const outputFile = argValue(args, '--output', 'results.csv');
  const model = argValue(args, '--model', process.env.GEMINI_MODEL || 'gemini-flash-lite-latest');
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Set GEMINI_API_KEY before running. See README.md.');

  const claims = parseCsv(await fs.readFile(claimsFile, 'utf8'));
  // Count document references once so duplicate submissions can be flagged before approval.
  const counts = new Map();
  for (const claim of claims) counts.set(claim.document, (counts.get(claim.document) || 0) + 1);
  const results = [];
  for (let i = 0; i < claims.length; i++) {
    const claim = claims[i];
    const file = path.join(documentsDir, claim.document);
    try {
      await fs.access(file);
    } catch {
      results.push({ id: claim.id, category: 'other', amount_eur: cents(claim.amount_eur), decision: 'MANUAL_REVIEW', reasoning: `Document ${claim.document} is missing; reviewer should locate it and verify the claim.` });
      continue;
    }
    const documentText = extractPdf(file);
    const ai = await askGemini(claim, documentText, apiKey, model);
    const [decision, reasoning] = evaluate(claim, ai, counts.get(claim.document) > 1, documentText);
    results.push({ id: claim.id, category: ai.category, amount_eur: cents(ai.amount_eur), decision, reasoning });
    // Stay below the approximate Flash-Lite requests-per-minute limit.
    if (i < claims.length - 1) await new Promise(resolve => setTimeout(resolve, 4200));
  }
  // Keep output column names and order exactly as required by the assignment.
  const headers = ['id', 'category', 'amount_eur', 'decision', 'reasoning'];
  const lines = [headers.join(','), ...results.map(row => headers.map(key => key === 'amount_eur' ? (row[key] / 100).toFixed(2) : csvCell(row[key])).join(','))];
  await fs.writeFile(outputFile, `${lines.join('\n')}\n`, 'utf8');
  console.log(`Wrote ${results.length} results to ${outputFile}`);
}

// Print actionable failures to stderr and return a non-zero exit code to the shell.
main().catch(error => { console.error(error.message); process.exitCode = 1; });
