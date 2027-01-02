# Contact Worker architecture

The VitePress and Stackweaver sites host their own forms. Each posts to
`/api/contact` on its own origin. Each target runs the same source with its
own Worker configuration, Turnstile widget and SQLite Durable Object namespace.

## Request and email

```mermaid
flowchart TD
    Browser["Site form with Turnstile token"] --> Route["Check route, origin, method and input"]
    Route --> Lookup{"Matching submission ID exists?"}
    Lookup -->|"Yes"| Existing["Return stored state"]
    Lookup -->|"No"| Verify["Validate Turnstile token and hostname"]
    Verify --> Reserve{"Reserve ID under quota"}
    Reserve -->|"Reserved"| Send["Send through restricted Email binding"]
    Reserve -->|"Duplicate, conflict or limit"| Guard["Return state or rejection"]
    Send --> Save["Record the delivery outcome"]
    Save --> Result["Accepted, failed or uncertain"]
```

The Worker looks up the submission ID and payload hash before validating a
fresh token. An existing ID with a different payload returns HTTP 409. For
new submissions, the Durable Object enforces per-client and per-target
limits and records the reservation before the provider call. It stores
timestamps, state and keyed hashes, and removes expired records after 24 hours.

The configured sender and verified destination are fixed. The visitor's
address becomes Reply-To. Use the exact verified destination in both target
bindings and the send payload. The bundle smoke test checks that they match.

| Response | Meaning |
| --- | --- |
| `200 accepted` | The provider returned a message ID and the Worker recorded acceptance. Check the inbox to establish delivery. |
| `202 pending` | A matching request has already reserved this ID and has yet to record an outcome. |
| `202 uncertain` | The Worker could not establish or persist the outcome. Preserve the same ID when checking again so the request cannot cause a second send during retention. |
| `503 unavailable` | Delivery failed explicitly or the Worker could not serve the request. The caller should show the email fallback. |

## Article cheers

The Stackweaver site shows a button under each article. `GET /api/cheers?article=/blog/name`
returns the count. `POST /api/cheers` with `article`, `id` and `cheer` gives a cheer
or takes it back, and returns the new count.

- **Storage.** The `cheers` object of the submission store holds one row per cheer: the
  article and a random ID that the browser made. The count is the number of rows and has
  no expiry. The table lives in the existing Durable Object class, so it needs no migration.
- **Articles.** A cheer is accepted for an entry of the site's `/blog/feed.xml`, which the
  Worker reads at most once a minute. While the feed cannot be read, the last list applies:
  an article outside it is refused, and counts and taking a cheer back keep working.
- **Visitors.** The address is never stored. A keyed hash of it, of the /64 network for IPv6,
  stays in memory for the limit of 30 changes an hour and is forgotten when the object restarts.

The Worker needs the `/api/cheers*` route on the zone. Without it the site's own server
answers and the site shows no button.

## Code map

| Concern | Source |
| --- | --- |
| Routing and request limits | [Worker entry point](../src/index.ts), [request parser](../src/request.ts) |
| Turnstile validation | [Challenge](../src/challenge.ts) |
| Quota, deduplication and retention | [Submission store](../src/submissions.ts) |
| Article cheers | [Cheers](../src/cheers.ts), [submission store](../src/submissions.ts) |
| Provider send and outcome mapping | [Email delivery](../src/delivery.ts) |
| Separate target bindings and routes | [VitePress](../vitepress.wrangler.json), [Stackweaver](../stackweaver.wrangler.json) |
| Exact bundle verification | [Smoke test](../scripts/bundle-smoke.mjs), [delivery workflow](../.github/workflows/delivery.yml) |

One GitHub release carries both target bundles. Activation uses an exact tag
and a single protected environment. The deployment receipt records the active
and previous Worker versions. A rollback targets one Worker and leaves its
Durable Object state in place. [Staging and rollback runbook](staging.md)
