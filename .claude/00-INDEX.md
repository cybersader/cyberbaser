# Cyberbaser Knowledge Base — Index

> **How this KB works:** the **canonical knowledge base is the docs site** (`docs/src/content/docs/`) — mature, vision-swept, test-covered. Dated chronology lives in `docs/src/content/docs/agent-context/zz-log/`: one entry per meaningful research, architecture, real acceptance, or implementation wave. This `.claude/` layer is the **orientation + pointer layer** for agents: read `PROJECT_CONTEXT.md` then `FOCUS.md` to get the direction, then follow stub pointers into the docs for depth. The numbered files below are greppable stubs, each summarizing current truth and linking its canonical page. **Meaningful work? Update canonical docs, dated chronology, and this orientation layer in the same session.** Docs preflight fails when `FOCUS.md` is newer than the latest dated log.

## Meta (read first, in order)

| File | What it's for |
|---|---|
| [PROJECT_CONTEXT.md](./PROJECT_CONTEXT.md) | The locked identity, hard constraints, knowledge-ops map, siblings |
| [FOCUS.md](./FOCUS.md) | Current state, what's locked, what's next (dated snapshot) |
| [KNOWLEDGE_BASE_PHILOSOPHY.md](./KNOWLEDGE_BASE_PHILOSOPHY.md) | Shared living-KB pattern across Cybersader projects |
| [DOCUMENTATION_STYLE.md](./DOCUMENTATION_STYLE.md) | Naming, structure, tone conventions |
| [RESEARCH_SOURCES.md](./RESEARCH_SOURCES.md) | Curated primary sources (real content, not a stub) |

## Numbered stubs → canonical docs pages

| Stub | Canonical page |
|---|---|
| [01-PROBLEM](./01-PROBLEM.md) | `concepts/problem.mdx` |
| [02-ECOSYSTEM](./02-ECOSYSTEM.md) | `concepts/ecosystem.mdx` |
| [03-CONCEPTS](./03-CONCEPTS.md) | `concepts/primitives.mdx` |
| [04-PRIOR-ART](./04-PRIOR-ART.md) | `research/prior-art/` |
| [05-EXISTING-WORK](./05-EXISTING-WORK.md) | `reference/existing-work.mdx` |
| [10-VISION-SHORT](./10-VISION-SHORT.md) / [11-VISION-LONG](./11-VISION-LONG.md) | `getting-started/vision.mdx` |
| [12-PRINCIPLES](./12-PRINCIPLES.md) | `getting-started/principles.mdx` |
| [20-ROADMAP](./20-ROADMAP.md) | `getting-started/roadmap.mdx` (this one is a real operating view, not just a stub) |
| [21-ARCHITECTURE](./21-ARCHITECTURE.md) | `design/architecture.mdx` |
| [22-TRANSLATION-LAYER](./22-TRANSLATION-LAYER.md) | `design/translation-layer.mdx` |
| [23-CONTRIBUTION-WORKFLOWS](./23-CONTRIBUTION-WORKFLOWS.md) | `design/contribution-workflows.mdx` |
| [31-TRADEOFFS](./31-TRADEOFFS.md) | `reference/tradeoffs.mdx` |
| [40-QUESTIONS-OPEN](./40-QUESTIONS-OPEN.md) | `reference/open-questions.mdx` |
| [41-QUESTIONS-RESOLVED](./41-QUESTIONS-RESOLVED.md) | **Live here** — the agent-side decision log with rationale |

## Current-arc pages without stubs (read from FOCUS, then here)

| Topic | Canonical page |
|---|---|
| Owner identity: one key ring, signed publishing settings, server-only sign-in and recovery | `design/owner-identity.mdx` |
| Real owner setup: proposed hosting, identity-authorized publishing and source preservation | `development/real-owner-setup-plan.mdx` |
| TrueNAS container viability: package/platform evidence, publisher-renderer boundaries and conditional VM choice | `research/truenas-container-viability.mdx` |
| Community operating model: people, four journeys, earned trust versus scoped grants, private sharing, near/next/long-term configurations | `design/contribution-trust-and-access.mdx` |
| Community system design: contracts, records, authority, revisions and evidence-backed delivery gates (working proposal) | `design/community-system-design.mdx` |
| Authentication reuse: embedded Better Auth preferred, no shared SSO or contributor account wall | `research/authentication-reuse.mdx` |
| Apply is a second owner act | `design/owner-application-event.mdx`, `development/applying-approved-suggestion.mdx`, `development/approved-proposal-input.mdx` |
| First real suggestion run (maintainer's sheet) | `development/first-real-application.mdx` |
| Cyberbase Publish replacement: Quartz selected, content/URLs preserved, activation gated | `development/quartz-publishing-migration.mdx` |
| Suggestions on from one config section, intake run by the owner app | `development/suggestions-on-the-private-site.mdx` |
| Forge pull requests in the same inbox | `design/pull-requests-in-the-inbox.mdx` |
| Forgejo on TrueNAS, then the Lane A live check | `development/forgejo-on-truenas.mdx`, `development/forgejo-lane-a-live-validation.mdx` |
| Owner review checkpoint (prepared, unrun) | `development/owner-review-checkpoint.mdx`, `development/owner-proposal-ui-review.mdx` |
| Exact-byte transport regression evidence (synthetic local checks, not live acceptance) | `agent-context/zz-log/2026-10-29-byte-preservation-regression.mdx` |
| Usable owner workspace milestone and current integration limits | `agent-context/zz-log/2026-10-30-usable-owner-workspace.mdx` |
| Owner publication rehearsal: authenticated exact review, local-only Git effects, simulated deployment | `development/owner-publication-rehearsal.mdx` |

## Status Legend

- ✅ Superseded stub (canonical content lives on the docs page; stub keeps key facts greppable)
- 🌳 Live in this layer (PROJECT_CONTEXT, FOCUS, 20-ROADMAP, 40/41, RESEARCH_SOURCES)

Current state (2026-10-01): canonical docs, dated `zz-log` chronology, and the orientation layer are realigned after the September apply, forge-inbox, and private-site-suggestion waves. The April-to-August log gap is explicitly recorded rather than hidden.
