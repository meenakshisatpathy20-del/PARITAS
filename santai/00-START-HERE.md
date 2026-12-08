# Build Paritas on Santai: start here

Deadline: **Tue 8 Dec, 11:59 PM ET** (Wed 9 Dec, about 10:29 AM IST).

Create one Santai **Project** called **Paritas** and build these 3 pieces inside it.

## 1. Codebase: the Paritas web app (do this first)
Two ways. Try A first; if Santai's result has bugs, use B.

**A. Let Santai build it from the prompt**
Create → Codebase → paste everything below the line in [`01-codebase-build-prompt.md`](01-codebase-build-prompt.md).

**B. Give Santai the finished, tested app (safest for the demo)**
1. Download [`dist/paritas.html`](../dist/paritas.html) (one self-contained file: the whole app, about 90 KB).
2. Create → Codebase, attach or paste the file, and say:
   > "Deploy this single HTML file exactly as it is, as the whole app. Do not rewrite, restyle or split it. It needs no backend: everything runs in the browser."
3. Open the live link and click **See it on a sample sale day** and **Blind Lab → Simulate → Lock in & reveal** to check it works.

## 2. Knowledge Base: Payment Leak Playbook
Create → Knowledge Base → name it **Paritas Payment Leak Playbook** → paste [`02-knowledge-base.md`](02-knowledge-base.md).

## 3. Agent: Paritas Assistant
Create → Agent → name it **Paritas Assistant** → attach the Knowledge Base → paste the system prompt from [`03-agent-system-prompt.md`](03-agent-system-prompt.md).

## 4. Before you submit
- Set every piece to **public** and **shown on Explore** (judges can't find it otherwise).
- Open the live app in an incognito window and click through all 5 tabs.
- Submit the artifact link at https://hackathon-submission.artifacts.sant.ai/ and fill in the feedback questions (free entry to the $100 draw).
