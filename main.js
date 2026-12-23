const fs = require('node:fs/promises');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CATEGORIES = new Set(['meal', 'transport', 'accommodation', 'equipment', 'software', 'services', 'other']);
const POLICY = `Classify exactly one category. Determine the total amount in EUR and mention key evidence.
Policy: meal <=30 EUR, or <=80 EUR with a named client; public transport always approved; taxi only if business-related; accommodation <=120 EUR per night; equipment/software/services <=200 EUR approved, above 200 manual review; alcohol and personal expenses rejected; clear business purpose required; claimed amount must match document; duplicate documents and credit notes (negative amounts) require manual review.`;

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

function csvCell(value) {
  const s = String(value ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function cents(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`Invalid amount: ${value}`);
  return Math.round((n + Number.EPSILON) * 100);
}

function extractPdf(file) {
  const result = spawnSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8', windowsHide: true });
  if (result.error?.code === 'ENOENT') throw new Error('pdftotext is required. Install Poppler and ensure pdftotext is on PATH.');
  if (result.status !== 0) throw new Error(`Could not extract ${path.basename(file)}: ${result.stderr || result.error || 'pdftotext failed'}`);
  return result.stdout.trim();
}

async function askGemini(claim, documentText, apiKey, model) {
  const prompt = `${POLICY}\nClaim: ${JSON.stringify(claim)}\nDocument text:\n${documentText.slice(0, 12000)}\nReturn only JSON with keys category, amount_eur (number), purpose_clear (boolean), alcohol (boolean), personal (boolean), business_taxi (boolean), client_named (boolean), nights (integer or null), reasoning (one concise sentence). Do not decide approval; apply evidence extraction only.`;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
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
                purpose_clear: { type: 'BOOLEAN' },
                alcohol: { type: 'BOOLEAN' },
                personal: { type: 'BOOLEAN' },
                business_taxi: { type: 'BOOLEAN' },
                client_named: { type: 'BOOLEAN' },
                nights: { type: 'INTEGER', nullable: true },
                reasoning: { type: 'STRING' },
              },
              required: ['category', 'amount_eur', 'purpose_clear', 'alcohol', 'personal', 'business_taxi', 'client_named', 'nights', 'reasoning'],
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
    await new Promise(resolve => setTimeout(resolve, Math.min(2 ** attempt * 1000, 30000)));
  }
  throw new Error('Gemini request failed after retries');
}

function evaluate(claim, ai, isDuplicate) {
  const category = ai.category;
  const amount = cents(ai.amount_eur);
  const claimed = cents(claim.amount_eur);
  const evidence = String(ai.reasoning || 'Document classified from receipt evidence.').trim();
  if (isDuplicate) return ['MANUAL_REVIEW', `The same document appears on multiple claims; reviewer should verify the duplicate and determine which claim is valid. ${evidence}`];
  if (ai._category_uncertain) return ['MANUAL_REVIEW', `The category could not be classified into one allowed category; reviewer should check the invoice line items and select the category with the largest total. ${evidence}`];
  if (amount < 0 || claimed < 0) return ['MANUAL_REVIEW', `A negative amount indicates a credit note; reviewer should verify the refund and accounting treatment. ${evidence}`];
  if (amount !== claimed) return ['MANUAL_REVIEW', `Claimed amount ${(claimed / 100).toFixed(2)} EUR does not match document amount ${(amount / 100).toFixed(2)} EUR; reviewer should verify the reimbursable total. ${evidence}`];
  if (ai.alcohol || ai.personal) return ['REJECTED', `The document indicates alcohol or a personal expense, which is not reimbursable. ${evidence}`];
  if (!ai.purpose_clear) return ['MANUAL_REVIEW', `The business purpose is unclear; reviewer should confirm the expense was work-related. ${evidence}`];
  if (category === 'meal' && amount > (ai.client_named ? 8000 : 3000)) return ['REJECTED', `Meal exceeds the applicable limit; reviewer should confirm whether a named client was present. ${evidence}`];
  if (category === 'transport' && /taxi|cab/i.test(claim.description) && !ai.business_taxi) return ['MANUAL_REVIEW', `Taxi eligibility is unclear; reviewer should confirm it was for business. ${evidence}`];
  if (category === 'accommodation') {
    const nights = Number.isInteger(Number(ai.nights)) && Number(ai.nights) > 0 ? Number(ai.nights) : 1;
    if (amount / nights > 12000) return ['REJECTED', `Accommodation exceeds 120 EUR per night; reviewer should verify stay length and eligible cost. ${evidence}`];
  }
  if (['equipment', 'software', 'services'].includes(category) && amount > 20000) return ['MANUAL_REVIEW', `This ${category} expense exceeds 200 EUR; reviewer should assess the purchase and approval. ${evidence}`];
  return ['APPROVED', evidence];
}

function argValue(args, name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

async function main() {
  const args = process.argv.slice(2);
  const claimsFile = argValue(args, '--claims', 'claims.csv');
  const documentsDir = argValue(args, '--documents', 'documents');
  const outputFile = argValue(args, '--output', 'results.csv');
  const model = argValue(args, '--model', process.env.GEMINI_MODEL || 'gemini-flash-lite-latest');
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Set GEMINI_API_KEY before running. See README.md.');

  const claims = parseCsv(await fs.readFile(claimsFile, 'utf8'));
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
    const ai = await askGemini(claim, extractPdf(file), apiKey, model);
    const [decision, reasoning] = evaluate(claim, ai, counts.get(claim.document) > 1);
    results.push({ id: claim.id, category: ai.category, amount_eur: cents(ai.amount_eur), decision, reasoning });
    if (i < claims.length - 1) await new Promise(resolve => setTimeout(resolve, 4200));
  }
  const headers = ['id', 'category', 'amount_eur', 'decision', 'reasoning'];
  const lines = [headers.join(','), ...results.map(row => headers.map(key => key === 'amount_eur' ? (row[key] / 100).toFixed(2) : csvCell(row[key])).join(','))];
  await fs.writeFile(outputFile, `${lines.join('\n')}\n`, 'utf8');
  console.log(`Wrote ${results.length} results to ${outputFile}`);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
