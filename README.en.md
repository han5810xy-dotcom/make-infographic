# Dialogue to knowledge structure

Turn an AI conversation into a source-backed structure record, then render it as a main view, branch details, and a knowledge atlas. Every claim points back to a source sentence. Every relation keeps its direction. Unanswered questions stay visible as gaps.

**Local generation · verbatim evidence · deterministic rendering · no API key**

<img src="docs/assets/demo-main.png" width="720" alt="Main knowledge-structure view for the illusion of explanatory depth" />

Download [install.mjs](dist/install.mjs) and [make-infographic-2.1.2.zip](dist/make-infographic-2.1.2.zip) into the same folder, then run:

```powershell
node install.mjs
```

Try it online: [interactive structure](https://chat-to-infographic-ue17fe4mvg7.qoder.zone/structure.html) · [card library](https://chat-to-infographic-ue17fe4mvg7.qoder.zone/library.html) · [public works](https://chat-to-infographic-ue17fe4mvg7.qoder.zone/published.html)

> The bundled demo uses a fixed authored structure and a fixed demo audit. It reproduces 8 propositions, 4 relations, 3 backbone items, and 3 views. The audit is not independent human review.

## Three entry points

- **Qwen browser extension** captures the visible conversation and visible thinking as one Trace.
- **Qoder / DSH Skill** turns selected dialogue into a structure when you say **出图**.
- **Paste or file import** accepts Markdown, plain text, and common JSON exports.

All three preserve the full Trace before entering the same structure workflow.

## Workflow

1. Read the complete dialogue and preserve turn indices and speakers.
2. Split content into single-assertion propositions with verbatim evidence.
3. Add a relation only when the source supports it, and keep its direction.
4. Extract a 3–5 item backbone. Declare parallel lists instead of inventing a spine.
5. Choose flow, tree, matrix, network, cycle, or forest from the topology.
6. Check evidence, direction, layers, node limits, gaps, and cross-view consistency.
7. Render the main view, branch details, and knowledge atlas.
8. Sync formal structures into the local learning store.

The model writes the semantic structure. The program validates, renders, exports, and records it.

## From diagrams to learning

Formal renders sync into the local `.knowledge/` store. The same proposition keeps one `concept_id` across dialogues, while sources, evidence, and learning events retain separate identities.

```bash
node scripts/learn.mjs due
node scripts/learn.mjs prompt <concept_id> --route explain
node scripts/learn.mjs answer <concept_id> --route explain --prompt-id <prompt-id> --self-report without_looking --answer "your own words"
node scripts/learn.mjs reveal <event_id>
node scripts/learn.mjs serve --port 5279
```

The workbench collects the answer before revealing the source proposition and evidence. It does not auto-grade or invent a mastery score. Learning bundles can be exported and restored on another machine.

## Qoder plugin

[Download the Conversation Knowledge Structure plugin 0.2.0](dist/qoder-plugin-conversation-turns-0.2.0.zip). It shows the latest knowledge structure in the sidebar and switches between the main, detail, and atlas views. It falls back to the legacy turn card when no structure exists.

## Current acceptance

- 50 private real dialogues: 471 propositions, 28 audited relations, and 457 rendered images with 0 HTML fallbacks.
- Key-conclusion coverage: 91.3%. Topology consistency: 100%. Cross-view wording errors: 0.
- The installer validates CRCs, stages changes, and rolls back failures.
- Learning regressions cover cross-session identity, retrieval before reveal, append-only answers, export/restore, and concurrent writes.

These are engineering and structure-acceptance numbers, not proof of learning effectiveness. Private dialogues, answers, and evaluation data are excluded from public packages. Live Qwen extension checks and human expert review remain separate.

## Boundaries

- Split structures above 30 propositions by topic.
- Delete relations without a source sentence and record them as gaps.
- Main views have at most 7 nodes; detail views have at most 12.
- Failures degrade to another view, split views, or HTML only. Validation failure is never a deliverable.
- Uses installed Edge or Chrome. It never downloads Chromium.

## License

MIT. See [LICENSE](LICENSE).
