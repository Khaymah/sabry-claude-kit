# Benchmark v2: multi-request sessions

- `sessions/`: session definitions (requests, hidden tests, reference solutions). `x01`-`x06` are held out: their builders never saw the kit.
- `tools/`: the harness (`batch_sessions.py OUT ARMS`, resumable).
- `results/`: raw result JSON per run. `final-v3` is a partial run (62 of 120) of kit commit d2920ac, stopped on purpose on 2026-12-03.
