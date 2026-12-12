# Kiraya Register on Netlify — honest credit math

Free plan: **300 credits/month SHARED across every site on the team**
(Salary, Mehngai, Hostel, MHSI, Kiraya, …). Credits exhausted = **all
sites pause** until the next cycle. Rates used (per brief): production
deploy 15 credits, requests 2/10k, bandwidth 20/GB, compute
10/GB-hour. Deploy previews are free.

## Assumptions (stated, not hidden)

- One poll request ≈ 80ms of function time at an assumed 1GB memory
  allocation → compute ≈ 0.00022 credits/poll. If Netlify allocates
  0.5GB or the function runs 40ms, compute halves; request credits
  (0.0002/poll) do not change. Bandwidth per poll ≈ 0.4KB average
  (empty polls are 304s) → negligible. **Total ≈ 4.3 credits per
  10,000 polls**, roughly half requests, half compute.
- "Light chatter" usage model: chat open **1 hour/day, 30 days/month**,
  of which ~10 minutes is active conversation. This model reproduces
  the audit's old-design figure (~65 credits/month at 5 chatters), so
  old vs new below is an apples-to-apples comparison.
- Non-chat use: ~10 visits/day/user, ~6 API calls/visit, static assets
  cached → ~1,800 requests/user/month ≈ 0.8 credits/user/month.
- Photos are downscaled in the browser (~150KB typical): 20 users ×
  10 photo views/month ≈ 30MB ≈ 0.6 credits. Negligible.
- Deploys budgeted at **2 production deploys/month = 30 credits** —
  note this alone is bigger than the whole chat cost at 5 users.
  Deploy discipline matters more than polling at small scale.

## Requests per hour, per open chat

| State | Old design | New design |
|---|---:|---:|
| Sustained active conversation | 960/hr (audit figure; code inspection shows the badge fetch on every 5s poll can push a thread view toward ~1,440/hr) | **720/hr** (5s poll, badge/counts batched into the same request — no extra loops) |
| Typical light hour (10 min active + 50 min idle-open) | 960/hr | **~172/hr** (120 active + ~52 backed-off idle) |
| Idle open, no activity | 960/hr forever | **~32 in the first 30 min, then 0** (polling stops; tap/type/focus resumes) |
| Tab hidden | Browsers throttle timers (~60–120/hr), never zero by design | **0/hr** (stops on `visibilitychange`; one catch-up poll on return) |
| Thread-list page idle | 240/hr (15s) | ~30 in first 30 min, then 0 |

New-design mechanics: one batched cursor request returns new messages
+ tick (delivered/read) updates + unread/notification counts; ETag
makes empty polls 304/tiny; initial load is the latest 50 messages
with a "load older" button; no typing/presence loop exists at all.
A held-open long-poll was **rejected on purpose**: holding a function
25s at 1GB costs ~0.069 credits/request — about **160×** a short
poll — so "fewer, longer" requests would burn far more compute
credits than they save in request credits.

## Credits per month (chat polling only)

| Scenario | Old design | New design |
|---|---:|---:|
| 5 light chatters | ~62 (audit said ~65 — same model) | **~11** |
| 20 light chatters | ~248 in this model (audit said ~170 under a lighter usage assumption; either way it eats most of the shared 300) | **~44** |
| 5 users, sustained active chat 3 hr/day | ~186+ | **~139** |
| 20 users, sustained active chat 3 hr/day | way over | **~558 — pauses every site** |

## Whole-site monthly estimate (new design)

| | 5 light users | 20 light users |
|---|---:|---:|
| Chat polling | ~11 | ~44 |
| Non-chat pages/API/photos | ~4 | ~16 |
| 2 production deploys | 30 | 30 |
| **Kiraya total** | **~45 / 300** | **~90 / 300** |

That leaves headroom for the other sites **only if** they also stay
quiet and deploy-batched. Four other quiet sites at ~35 credits each
(~140) + Kiraya at 20 light users (~90) ≈ 230/300 — under, but a
deploy-heavy week across sites (each production deploy = 15, shared)
is the realistic way to blow the budget, not chat.

## Verdict: SAFE-WITH-LIMITS

- **Safe** at realistic early scale: a handful of owner/tenant pairs
  chatting lightly costs ~45 credits/month all-in; 20 light chatters
  ~90. The redesign cuts chat cost ~5.6× vs the old design at the
  same usage, and forgotten/hidden tabs now cost zero.
- **Dangerous if** many users keep sustained active conversations for
  hours daily (20 users × 3 active hr/day ≈ 558 credits — everything
  pauses), or if production deploys are not batched. The 5s active
  poll is the floor cost of near-real-time chat on this platform;
  halving it to 10s would halve the worst case at the price of
  slower-feeling chat.
- **Abuse note, plainly:** an authenticated user scripting rapid polls
  can burn credits; server-side throttling cannot refund a request
  that already arrived. Remedy is suspending the account (master
  panel) — there is no per-user credit cap on the free plan.
- Watch the real burn after the first production deploy: compare the
  team credit balance before/after one week of real use against the
  ~11 credits/week-at-5-light-users prediction above, and revisit
  the active interval if reality is hotter.
