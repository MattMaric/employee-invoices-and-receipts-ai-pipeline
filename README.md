# Employee expense review pipeline

## Requirements

- Node.js 18 or newer (the script uses the built-in `fetch` API)
- Poppler's `pdftotext` command available on `PATH`
- A Gemini API key with access to `gemini-flash-lite-latest`

## Run

Keep `claims.csv` beside `main.js` and the PDFs in `documents/`. Set the key in PowerShell, then run:

```powershell
$env:GEMINI_API_KEY = "your-key"
node main.js
```

The script reads `GEMINI_API_KEY` from the environment and does not save it. Optional arguments are `--claims`, `--documents`, `--output`, and `--model`. For example: `node main.js --output results.csv`. The defaults are `claims.csv`, `documents`, `results.csv`, and `gemini-flash-lite-latest`.

## Model and approach

The pipeline uses Google's `gemini-flash-lite-latest` through the Gemini API. Flash-Lite is a low-cost, fast model intended for high-volume tasks and fits the assignment's stated free-tier limits for 40 documents.

`pdftotext` extracts searchable PDF text locally. Gemini returns structured evidence: category, document amount, business-purpose and policy flags, and a short explanation. Node.js then applies deterministic policy checks for duplicates, credit notes, amount mismatches, alcohol/personal expenses, meal limits, taxi business purpose, accommodation per-night limits, and the 200 EUR threshold. The output amount is rounded to two decimals. Requests are spaced 4.2 seconds apart and temporary HTTP 429/503 and network errors are retried with exponential backoff.

AI extraction can be mistaken, especially for mixed-category invoices or ambiguous receipts. The pipeline sends uncertain purpose and policy cases to manual review and keeps the document evidence explanation with each outcome.

## Improvements with more time

- Add a labelled test set and regression checks for category, amount, decision, and explanation quality.
- Add stronger schema validation, structured logs, checkpointing, and resumable processing after API interruptions.
- Improve handling of mixed line items by extracting item-level amounts and summing them by category.
- Add OCR support for scanned PDFs and better currency conversion with explicit exchange-rate sources.
- Add reviewer feedback capture and monitor model/prompt changes against the labelled set.

## Regression protection (bonus)

Keep a versioned set of representative invoices with expected categories, amounts, and decisions. On every prompt, policy, or model change, run the same documents and compare outputs with the expected values, allowing only documented differences. Include edge cases for duplicates, negative amounts, threshold boundaries, mixed categories, missing business purpose, and amount mismatch. Review failures before updating expected results.
