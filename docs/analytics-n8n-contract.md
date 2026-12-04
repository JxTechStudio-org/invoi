# invoi ↔ n8n analytics contract

This is the single source of truth for the analytics webhooks between the invoi backend and n8n. The backend (`backend/src/analytics/`) and every n8n analytics workflow must match it. If you change one side, change this file in the same PR.

It replaces the older guide `n8n-webhook-real-user.html` and the callback design in §10 of the technical documentation (v1.3). The call is now **synchronous**: the backend posts one request and waits for the workflow's response. There is no callback route.

Status: written 2026-12-02 for issue #152; the backend matches it since `fix/analytics-backend-followups` and the frontend since `fix/analytics-frontend-followups`.

## 1. Who does what

```
Browser ──JWT──▶ invoi backend ──POST + X-Invoi-Secret──▶ n8n workflow
   ▲                │   (loads the user's invoices        │
   │                │    from Postgres with Prisma)       │
   └── polls job ◀──┴──────────── JSON response ◀─────────┘
```

- The backend decides who the user is from the JWT (`req.user.userId`), loads **only that user's** invoices, and sends them in the request body.
- n8n never touches the database: no Postgres nodes and no database credentials in any analytics workflow.
- The frontend never sends `userId` and never calls n8n directly.
- `N8N_SHARED_SECRET` and the webhook URLs live only in the backend's environment and in the n8n credential. Never in git, code, fixtures, Pin Data or logs.

## 2. Endpoint

| Item | Value |
|---|---|
| Method | `POST` |
| URL | `${N8N_WEBHOOK_BASE_URL}/<type>` |
| `N8N_WEBHOOK_BASE_URL` | `https://<n8n-host>/webhook/invoi` (no trailing slash needed; the backend strips it) |
| Webhook node **Path** | `invoi/<type>`, with no leading slash and no `webhook` in it (n8n adds `/webhook/` itself) |
| Webhook node **Authentication** | Header Auth, using the one shared n8n credential named **`invoi backend`** (header name `X-Invoi-Secret`) |
| Webhook node **Respond** | "Using 'Respond to Webhook' node" |
| Workflow | **Active**. The backend calls the **Production URL**; the Test URL (`/webhook-test/...`) is never used by the backend |
| Request headers | `Content-Type: application/json`, `X-Invoi-Secret: <secret>` |
| Timeout | The backend aborts after `N8N_TIMEOUT_MS` (default 180,000 ms = 3 min) and marks the job failed. Workflows must respond well within that |

## 3. Request body

```json
{
  "jobId": "clx…",
  "userId": "clx…",
  "type": "ap_summary",
  "question": "…",
  "invoices": [ { … }, … ]
}
```

| Field | JSON type | Notes |
|---|---|---|
| `jobId` | string | The backend's `AnalysisJob.id`. Useful in n8n execution logs; workflows don't need to return it |
| `userId` | string | The account owner. Always present when the backend calls. Use it only for the 400 check and for logs, never to look anything up |
| `type` | string | One of the types in §8. Always equals the `<type>` in the URL |
| `question` | string | **Only** for `custom_question`: non-empty, at most 500 characters. For every other type the field is absent (the backend drops it) |
| `invoices` | array | The user's invoices whose `status` is not `processing`, in no guaranteed order. **May be empty** (see §4) |

### Invoice object

Exactly these 11 fields are sent. `fileUrl`, IDs, tax numbers, CR numbers and every other column are **not** sent. New fields are added only when a workflow needs them, and tax or CR numbers never are.

| Field | JSON type | Values and notes |
|---|---|---|
| `vendorName` | string \| null | As printed; Arabic or English |
| `invoiceNumber` | string \| null | |
| `invoiceDate` | string \| null | ISO 8601 UTC, for example `2026-10-03T00:00:00.000Z` |
| `dueDate` | string \| null | ISO 8601 UTC |
| `totalAmount` | number \| null | Including VAT. Two decimals at most. May be `0` |
| `taxAmount` | number \| null | VAT amount. May be `0`; `null` = not printed |
| `amountPaid` | number \| null | Amount paid so far. `null` = unknown |
| `currency` | string \| null | `SAR`, `USD`, `AED`, `EUR`, `GBP`, `KWD`, `QAR`, `BHD`, `OMR`, `EGP`, `JOD`, `CNY`, `INR`. Amounts are in this currency; **the backend does not convert**. Don't add amounts of different currencies together |
| `paymentStatus` | string \| null | `paid`, `unpaid`, `partially_paid`, `overdue` |
| `paidAt` | string \| null | ISO 8601 UTC. The date the invoice was marked `paid`: **use it for DPO and payment timing, never `updatedAt`** (which isn't sent). Set when a person marks the invoice paid; invoices read as paid by extraction have no date. Cleared whenever `paymentStatus` changes away from `paid`. Invoices marked paid before this rule have no date either (there is no backfill), so `paidAt` can be `null` even when `paymentStatus` is `paid`. **DPO uses only invoices with a `paidAt`**; leave the rest out and don't guess a date |
| `status` | string | `needs_review` or `completed` (never `processing`) |

Full examples: [`analytics-n8n/sample-request.json`](analytics-n8n/sample-request.json) (30 fake invoices covering every field and payment status), [`sample-request-empty.json`](analytics-n8n/sample-request-empty.json), [`sample-request-invalid.json`](analytics-n8n/sample-request-invalid.json) (no `userId`).

## 4. Workflow rules

Every analytics workflow follows the same layout:

1. **Webhook** node, set up as in §2. Its Pin Data wraps the content of `sample-request.json` the way n8n delivers a webhook call, with empty `headers` (no secret) and the sample as `body`:
   ```json
   [
     {
       "headers": {},
       "params": {},
       "query": {},
       "body": { "jobId": "sample-job-0001", "userId": "sample-user-0001", "type": "ap_summary", "invoices": [ … ] }
     }
   ]
   ```
   Pasting the sample without this wrapper leaves `$json.body` undefined, so the IF check below sends every test run to the 400 branch.
2. Right after it, an **IF** node checks the body. It continues when both are true:
   - `{{ $json.body.userId }}` is not empty
   - `{{ Array.isArray($json.body.invoices) }}` is `true`

   Otherwise it goes to a **Respond to Webhook** node with response code **400** and the JSON body:
   ```json
   { "message": "userId and invoices are required" }
   ```
3. A **Code** node reads the invoices with:
   ```js
   const { invoices, type, question } = $('Webhook').first().json.body;
   ```
   `'Webhook'` is the node's name: use the workflow's actual Webhook node name, for example `$('Receive DPO Request')`. All calculation nodes (for example Calculate KPIs, Calculate DPO & Aging) work from `body.invoices`.
4. **Empty `invoices` is not an error.** Respond **200** with the normal shape: every KPI `0` and a `report` saying there are no invoices to analyse yet (for example «لا توجد فواتير لتحليلها بعد»). Don't call the AI model for an empty list.
5. **No Postgres nodes, no `(temp)` nodes, no fixed test user.**
6. The last node is a **Respond to Webhook** with response code **200** that returns **one JSON object** in the shape of §5 ("Respond With: JSON", not "All Incoming Items", which would return an array).

## 5. Response body (200)

```json
{
  "type": "ap_summary",
  "title": "ملخص الحسابات الدائنة",
  "generatedAt": "2026-12-02T08:30:00.000Z",
  "kpis": [
    { "label": "إجمالي المستحق", "value": 125430.5, "unit": "SAR" },
    { "label": "فواتير متأخرة", "value": 4, "unit": "invoices" }
  ],
  "chart": {
    "kind": "bar",
    "items": [
      { "label": "حالية", "value": 98000 },
      { "label": "1–30 يوم", "value": 27430.5 }
    ]
  },
  "report": "## الملخص\n…",
  "costUsd": 0.0042
}
```

| Field | Type | Required | Notes |
|---|---|---|---|
| `type` | string | yes | Copied from the request's `type` |
| `title` | string | yes | Arabic, shown as the card title |
| `generatedAt` | string | yes | ISO 8601 time the workflow produced the result. The frontend uses it to pick the newest result |
| `kpis` | array | one of the three | `{ label: string, value: number \| string, unit?: string }`. Known units are translated in the UI: `SAR`, `days`, `invoices`; any other unit is shown as is. If `label` already contains `(`, the unit isn't appended |
| `chart` | object | one of the three | `{ kind: "bar", items: [{ label: string, value: number }] }` |
| `report` | string | one of the three | Markdown, Arabic. Tables and lists are rendered |
| `costUsd` | number | no | AI cost of this run in USD, `≥ 0`. Omit it if the workflow can't compute it; the job then keeps a `null` cost. The backend stores it on the job (it counts toward the shared monthly AI budget) and removes it from the stored result |

### Backend validation (copied from `validateResponse` in `analytics.service.ts`)

The job fails with «تنسيق نتيجة التحليل غير صالح» unless **all** of these hold:

1. The body is a single JSON object: not an array, not `null`.
2. `type` is strictly equal to the requested type.
3. `title` is a string that isn't empty after trimming.
4. At least one of these is present:
   - `kpis` is an array (an empty array counts);
   - `chart` is an object whose `items` is an array (an empty array counts);
   - `report` is a string that isn't empty after trimming.
5. If `kpis` is an array, every item is an object with a string `label` and a `value` key (any JSON value; the UI expects a number or string).
6. If `chart.items` is an array, every item is an object with a string `label` and a `value` of JSON type number.

`generatedAt` and `chart.kind` aren't checked by the backend, but the UI relies on them, so always send them. A `chart` without an `items` array is ignored, not rejected. A non-numeric or negative `costUsd` is ignored, never a reason to reject. If the sweep (§7) already failed the job when a late response arrives, the result is dropped but its `costUsd` is still recorded.

The job also fails if the response status isn't 2xx («فشل تنفيذ التحليل من الخادم»), the body isn't JSON («استجابة التحليل غير صالحة»), n8n can't be reached («تعذر الوصول لخدمة التحليل»), or the timeout passes («التحليل أخذ وقتاً أطول من المتوقع»).

## 6. Webhook status codes (what `test-webhook.sh` checks)

| # | Request | Expected |
|---|---|---|
| 1 | Missing or wrong `X-Invoi-Secret` | **403** (n8n Header Auth, before the workflow runs) |
| 2 | Bad body (`sample-request-invalid.json`, no `userId`) | **400** `{ "message": "userId and invoices are required" }` |
| 3 | `invoices: []` (`sample-request-empty.json`) | **200**, §5 shape, zero KPIs, report saying there are no invoices |
| 4 | Full sample (`sample-request.json`) | **200**, §5 shape |

Run all four with [`analytics-n8n/test-webhook.sh <type>`](analytics-n8n/test-webhook.sh). It reads `N8N_WEBHOOK_BASE_URL` and `N8N_SHARED_SECRET` from the environment and never prints either.

**Running on Windows (Git Bash).** The curl that ships with Git for Windows (8.8.0, Schannel) fails every https request to the n8n host with `curl: (43) A libcurl function was given a bad argument`. Point the script at the Windows curl instead (`CURL`, default `curl`); the secret still goes over stdin:

```bash
CURL=/c/Windows/System32/curl.exe bash docs/analytics-n8n/test-webhook.sh dpo_aging
```

If jq was installed with `winget`, Git Bash may not find it until you open a new terminal (or restart Windows).

## 7. Backend API errors (frontend ↔ backend)

`POST /api/analytics` with `{ type, question? }` returns `201 { jobId }`; the frontend then polls `GET /api/analytics/jobs/:id`. The refusals below happen **before** any job is created or n8n is called.

| Status | When | Body |
|---|---|---|
| 400 | Unknown `type`, unknown field, `question` over 500 characters, or `custom_question` without a non-empty `question` | `{ message }`; for the missing question: «اكتب سؤالك قبل طلب التحليل» |
| 403 | Live mode and the month's shared AI spend (extraction + analytics, UTC month; `null` cost counts as 0) has reached `EXTRACTION_MONTHLY_BUDGET_USD` | `{ message: "تم الوصول إلى حد ميزانية الذكاء الاصطناعي لهذا الشهر، حاول مرة أخرى الشهر القادم", code: "ANALYTICS_BUDGET_REACHED" }` |
| 409 | The user already has a `pending` job | `{ message: "يوجد تحليل قيد التنفيذ حالياً، انتظر حتى ينتهي", jobId }`. `jobId` is that pending job; the frontend resumes polling it |
| 429 | Daily limit reached | `{ message: "لقد وصلت إلى الحد اليومي المسموح به للتحليلات (5 تحليلات يومياً)", limit: 5 }`, with the configured limit |

Checks run in the order 400, 409, 429, 403. Daily limit: `ANALYTICS_DAILY_LIMIT` (default 5) jobs per user per day, where the day starts at **00:00 Asia/Riyadh** (21:00 UTC). Only jobs with `status` `pending` or `completed` count (failed jobs don't use up the quota), and only jobs created in the current mode (`ANALYTICS_MOCK=true` counts mock jobs, live counts live jobs). The check, the 409 check and the job creation run in one transaction that locks the user row.

Jobs never stay `pending`: on startup every `pending` job is marked failed, and a sweep every minute fails `pending` jobs older than `N8N_TIMEOUT_MS` + 30 s. The frontend polls every 3 s and stops polling a job still `pending` 4 minutes after its `createdAt` (it shows a "try again" message and forgets the stored job id). It forgets the stored job id on a 404 too, but keeps it and keeps polling on network or server errors. Retry repeats the failed job's `type` and `question`, so it also works after a page refresh. After a 429, 403 or 400 it shows the server's `message` without a retry button.

`ANALYTICS_MOCK=true` returns built-in sample results without calling n8n; local development uses it until the workflows are live.

## 8. Analysis types

One workflow per type. The backend's `ANALYTICS_TYPES` (`backend/src/analytics/dto/analytics.dto.ts`) and the frontend's `ANALYSIS_TYPES` (`frontend/src/features/analytics/api/analyticsApi.ts`) list exactly the types below. A type without a working workflow is removed from both lists, the mock and this table.

| n8n workflow name | `type` | Webhook Path | Status |
|---|---|---|---|
| invoi_executive_narrative | `ap_summary` | `invoi/ap_summary` | passing (2026-12-04) |
| Automated DPO & Payables Aging Tracker | `dpo_aging` | `invoi/dpo_aging` | passing (2026-12-04) |
| Invoice Anomaly & Duplicate Detection | `invoices_review` | `invoi/invoices_review` | passing (2026-12-04) |
| Financial Management Analysis Agent | `custom_question` | `invoi/custom_question` | passing (2026-12-04) |
| 4-Week Payables Forecast Agent | `payables_forecast` | `invoi/payables_forecast` | passing (2026-12-04) |
| Daily Overdue High-Value Invoice Alert | `overdue_high_value` | `invoi/overdue_high_value` | passing (2026-12-04) |
| Detect Stale Payment Status | `stale_payments` | `invoi/stale_payments` | passing (2026-12-04) |

Slack AI Financial Assistant: not an analytics type yet; to be designed later.

Status changes from TBD to passing once the workflow passes `test-webhook.sh` (§6). All 7 passed all four checks on 2026-12-04 and are active on their Production URLs.

**AI provider.** `custom_question`, `ap_summary`, `invoices_review` and `payables_forecast` use Gemini (`gemini-3.1-flash-lite`) through the n8n credential `invoi gemini`. `dpo_aging`, `overdue_high_value` and `stale_payments` use no AI (the page shows «ملخص بالذكاء الاصطناعي» on the report only for the first four). No workflow sends `costUsd` yet, so analytics runs add nothing to the shared monthly AI spend (§7).

`top_suppliers` was removed (2026-12-04). Jobs of a removed type may still be in the database: `GET /analytics/latest` lists only the current types, and the page ignores a stored selection or job of a type it doesn't know (it forgets the stored job id).

## 9. Secret handling

- One shared secret, generated with `openssl rand -hex 32`, stored only in the n8n credential `invoi backend` and the backend env (`N8N_SHARED_SECRET`, loaded like `ANTHROPIC_API_KEY`).
- Rotating it: update the credential and the server env together. The old value must stop working (check 1 in §6 with the old value returns 403).
- Before sharing or committing an exported workflow JSON, check that `pinData` and every node's headers contain no secret, URL token or real invoice.
- The backend logs only job id, type, invoice count, HTTP status and duration; never the secret, the URL or invoice contents.
