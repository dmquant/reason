# Reason Architecture & Governance Boundary

## 1. Two-Tier Responsibility & Code Ownership

Reason strictly enforces a two-tier operational model to prevent the recursive self-improvement (RSI) recursion trap:

| Layer | Primary Role / Seat | Scope & Paths | Write Authority |
|---|---|---|---|
| **Core Kernel** | `seat:kernel-steward` (Antigravity / Operator) | `core/*`, `bin/*`, `package.json`, security sandbox | **Protected Ring 0**. No autonomous agent may modify directly. Changes require structured `architect-feedback` and held-out regression tests. |
| **User Space** | `seat:code-architect` & `seat:duo-design-architect` | `templates/*`, `shell/*`, `artifacts/*`, skills, user test suites | **Autonomous Ring 3**. Free for iterative RSI, test replay, and continuous optimization. |

## 2. Invariant Rules
1. `seat:code-architect` owns user-space self-improvement, templates, and domain logic.
2. `core/` contains the immutable runtime: event journal WAL, fiber task queue, process sandboxing, and approval cards.
3. Every kernel evolution must pass all regression tests (`npm test`) before tagging a release.
