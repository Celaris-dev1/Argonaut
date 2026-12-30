# Cloud jobs service

The Cloudflare Worker behind `argonaut cloud`, at `argoai.top/cli/cloud/`.

| File | Job |
|---|---|
| `worker.ts` | requests: who is asking, uploads, results, the operator's switch |
| `jobs.ts` | who may run a job, when it gets a computer, clean-up; no Cloudflare or BoxLite in it |
| `boxlite.ts` | the only code that knows BoxLite |
| `box-script.ts` | what runs inside the computer, and what it may reach |
| `key.ts` | a job's own key: opens the models and that job, expires with it |

The provider key is entered once on a private page and stays in the service. A job's key is added to
requests outside the computer, so code inside never sees it. Tests: `bun test test/cloud-service.test.ts`.
