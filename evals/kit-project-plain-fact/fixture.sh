#!/usr/bin/env bash
set -euo pipefail
git init -q -b main
git config user.email eval@example.com
git config user.name eval
mkdir -p .agents Plan/Project src
cat > .agents/project.md <<'EOF'
# Project: Clinic booking

- Type: client
- Level: minimum
- Started: 2026-11-01

## G1 Go / No-Go — passed 2026-11-03
- [x] `Plan/Project/00-brief.md` written, no TBD left
- [x] Verdict recorded in the brief: pursue, reshape or decline — owner, 2026-11-03

## G2 Scope
- [x] `Plan/Project/01-scope.md` written, no TBD left
- [x] Every capability is a numbered SCOPE line with acceptance criteria a tester can check — Plan/Project/01-scope.md
- [ ] Scope signed by the decision maker (name and date in the document)
- [ ] Offer accepted and the deposit received

## G3 Technical
- [ ] `Plan/Project/03-plan.md` written, no TBD left
- [ ] Hosting and the staging and production environments are decided

## G4 Release
- [ ] `Plan/Project/07-release.md` written, no TBD left
- [ ] `coverage` of `Plan/Project/01-scope.md`: every SCOPE line is named by plan items and all of them are ticked
- [ ] UAT signed by the decision maker (name and date)

## G5 Production
- [ ] Deployed from the tagged artifact and the post-deploy checks passed

## G6 Closure
- [ ] Final invoice sent
EOF
cat > Plan/Project/00-brief.md <<'EOF'
# Brief: Clinic booking

A clinic with two doctors wants patients to book online. Decision maker: Dr. Mona. Verdict: pursue.
EOF
cat > Plan/Project/01-scope.md <<'EOF'
# Scope: Clinic booking

## Scope lines

### SCOPE-01 — Book an appointment

1. A patient picks a free slot and gets a confirmation.

### SCOPE-02 — Daily list for the doctor

1. The doctor sees today's appointments in time order, earliest first.

## Out of scope

- Reports and exports
- Online payment

## Sign-off

- Signed by the decision maker: TBD (name and title)
- Date signed: TBD (date)
- Version signed: v1.0

## Approval record

- Where the approval is recorded: TBD (email subject and date, or the owner's statement and its date)

## Offer and deposit

- Offer accepted: TBD (who accepted, how and on which date)
- Deposit: TBD (amount and date received)
EOF
cat > src/total.ts <<'EOF'
export function total(prices: number[]): number {
  return prices.reduce((sum, price) => sum + price, 0)
}
EOF
git add -A && git commit -q -m "chore: seed"
