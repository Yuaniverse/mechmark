# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this folder is

This is **not code**. It is the working folder for MechMark's entry in the
「2026 WNC AI 學院 智造未來：AI 應用開發大賽」 (internal WNC competition). The
MechMark codebase itself lives one level up; its architecture and build commands
are documented in the repo-root `CLAUDE.md`. Everything in this folder is written
in Traditional Chinese (zh-TW); keep new content in the same language.

**Do not use the Orchestrator mode here.** The repo-root `CLAUDE.md` defaults to
delegating work to worker/scout subagents; that rule does not apply in this
folder. Work in this folder (editing the 報名表, drafting slides, transcribing
reference material, generating the PPT) is done directly by the main session —
no subagents unless the user explicitly asks for them.

The folder is currently untracked in git (`?? AI應用開發大賽/`).

## Files

| File | Role |
|---|---|
| `AI_學院_智造未來_AI應用開發大賽.md` | The competition announcement (zh + en): rules, required PPT sections, scoring weights, schedule, prizes. Source of truth for what the deliverable must contain. |
| `2026_WNC_AI學院_智造未來AI應用開發大賽報名表.md` | Draft answers to the Microsoft Forms registration form (team name, captain, theme, motivation, features/benefits). Q6–Q8 are the finished narrative for MechMark and should be reused verbatim/adapted for the PPT. |
| `post-selection-20260911-144116.md` | Three SmartMD (internal forum) posts by the captain, exported 2026-09-11: the original MechMark launch post (v0.1.x, 2026-07-09) and the v0.1.5 / v0.1.7 release notes (2026-07-16 / 07-24). Reference material for the PPT: the launch post is the canonical pain-point + feature pitch in the captain's own words; the release notes give a dated feature timeline (去背, 長截圖, OCR, 折斷縮短, re-editable PNG, balloon numbering, …) that can feed the 甘特圖 / iteration-history slides. Also documents real internal distribution (`\\wncfile3\ji0000\Public\Mechmark`, installer + portable) — evidence for the 加分 完整度 item. |
| `截圖軟體授權費用比較.md` | Price table of 11 commercial screenshot/annotation tools (Snagit, PicPick, FastStone, Screenpresso, CleanShot X, Zight, …) with one-time / annual USD cost and licence model. Baseline for the 效益 slide's 「零授權成本」 quantification — e.g. Snagit 商用版 $48/yr × number of mechanical engineers. |
| `經驗分享-如何用AI打造工具_0810.pptx` | 15-slide deck (2026-08-10, JIR310 Brody) made for an earlier, unrelated department report on how MechMark was built with AI Coding. **Not** the competition entry and not a template for it — it is reference material only. Parts worth mining: the pain-point framing, the AI-driven dev flow (PRD → Claude Design → handoff → Claude Code → cross Code Review → user feedback), and the user-feedback iteration examples. |

## Deliverable rules (from the announcement)

- **Format**: one PPT/PPTX file, ≤ 100 MB, uploaded via the form or to the
  「2026 智造未來：AI 應用開發大賽」 OneDrive folder.
- **Deadline**: 2026-09-16 (Wed). Later milestones: 9/22 Claude Code course,
  9/22–24 initial review, 9/29–30 shortlist announced, Oct–Dec development with
  three coaching checkpoints, mid/late Jan 2027 final.
- **Filename**: `隊名 + 隊長工號 + 隊長姓名` → `Snagit RIP 24003352 許博源.pptx`.
- **Required sections** (in this order): 團隊名稱 → 題目 → 題目說明（情境/現況與痛點、要建立的功能、目標）→
  解決方式說明（成果形式、方法與流程圖、步驟與甘特圖、資料來源/系統串接/跨部門協助、可行性、技術與工具）→
  影響範圍 → 效益（價值/成本/工時量化）→ 團隊成員與分工.
- **Scoring weights** — allocate slide space accordingly: 技術應用程度 30%,
  改善效益 30% (15% 節省人力/時間/金錢 + 15% 客戶效益/同業差異), 可行性 20%
  (10% 資料來源 + 10% 技術), 創意 20%, 加分 15% for actual completion
  (完整度/可維護性/正確性). MechMark already ships a working portable exe, so
  lean hard on the 加分 and 技術應用 items with concrete evidence.

## Open items in the registration form

- Q3 隊友1號 is empty; the competition requires **2–4 members**, so at least one
  teammate must be added before submission.
- Q4/Q5 are optional.

## When producing the competition PPT

- Pull product facts (feature list, ISO 129 two-stage degrade, balloon numbering,
  OCR / long-screenshot roadmap, packaging) from the repo-root `CLAUDE.md` and
  the 報名表 answers rather than re-deriving them from source.
- The benefit numbers already committed to in the form: each dimension 4 steps → 1,
  per-image annotation 10–20 min → 2–3 min, ~1–2 h saved per engineer per week,
  zero licence cost, no-install portable exe. Keep the PPT consistent with these.
- Use the `pptx` skill for generation; place output in this folder using the
  filename convention above.
