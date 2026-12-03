# Architecture playbooks

Load-bearing choices still go through the `architecture-decision` skill; these files hold the default answer it starts from.

| Situation | File | Status |
|---|---|---|
| New backend, folder layout, monolith vs services | `modular-monolith.md` | ✅ |
| Routes / controller / service / model, what goes where | `layering.md` | ✅ |
| Side effects, events, "after an order is created also…" | `events-side-effects.md` | ✅ |
| API or schema designed before code, shared types with the frontend | `contract-first.md` | ✅ |
| "Should this be a separate service?" | `when-to-split-service.md` | ✅ |
| Strategy, adapter, repository, factory: when they pay and when they don't | `design-patterns.md` | ✅ |
| Integrating an ERP or legacy/partner system with a different model; mapping codes, ids, units | `anti-corruption-layer.md` | ✅ |
| Build it ourselves or use a service/library; vendor cost in dollars, lock-in, exit plan | `build-vs-buy.md` | ✅ |
| Several caches stacked (CDN, Nginx, memory, Redis); stale data after updates, purge order | `caching-layers.md` | ✅ |
| Where a setting lives: env, SystemSettings, tenant settings, dated rates, flags or code | `configuration-strategy.md` | ✅ |
| A list screen joins many tables or modules and is slow; CQRS, read models, projections, rebuilding them | `cqrs-read-models.md` | ✅ |
| Client requires data to stay in Egypt/KSA/EU, multi-region, which providers may receive the data | `data-residency-multi-region.md` | ✅ |
| List and name all events, payload schemas, versioning an event without breaking consumers | `domain-events-catalog.md` | ✅ |
| Someone proposes event sourcing; full history, "as of" a date, undo, provable balances | `event-sourcing-when-not.md` | ✅ |
| Every client wants custom behaviour; plugins, hooks, tenant-installed integrations, no tenant code | `extension-points-plugins.md` | ✅ |
| Replacing an old system gradually, importing its data, keeping old links and ids, rollback | `legacy-strangler-migration.md` | ✅ |
| One repo or several; Bun workspaces for api, web, admin, mobile; CI for many apps | `monorepo-structure.md` | ✅ |
| Asked for Clean / Hexagonal architecture; where ports pay, faking providers in tests, thin routes and jobs | `ports-adapters.md` | ✅ |
| Decide what runs in the request, in a job or as a 202 operation; slow endpoints sending email | `request-vs-background-work.md` | ✅ |
| Sharing schemas, types, UI or helpers between apps; what belongs in a shared package | `shared-packages.md` | ✅ |
| Same data in two places disagrees; which system owns it, snapshots, counters, reconciliation | `single-source-of-truth.md` | ✅ |
| Enterprise client wants its own database; schema-per-tenant debate; noisy neighbour; restore one tenant | `tenant-isolation-tiers.md` | ✅ |
