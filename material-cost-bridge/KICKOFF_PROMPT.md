Paste this into Claude Code as your first message, after starting it in this folder:

---

Read CLAUDE.md and prototype/index.html. Then:

1. Propose a project structure for the target architecture (FastAPI backend + React/Vite/TypeScript frontend) and wait for my OK.
2. Port the bridge engine to Python in backend/engine/bridge.py as a pure function, with pytest tests that reproduce the prototype's results on its sample data and check that every line reconciles in all three comparison modes.
3. Add a FastAPI endpoint that takes the comparison type, current cycle, base cycle, period and filters, and returns the totals, the waterfall steps and the drill-down lines.
4. Build the React frontend to match the prototype: comparison selector, filters, waterfall, AG Grid drill-down with entity → material grouping, and CSV upload.

Ask me about the open questions in CLAUDE.md before you implement anything that depends on them.
