# LKL PMStudio Plugins

Official plugin catalog (`orca-catalog.json`) for **LKL-PMStudio**, hosted by `lklBESCooperation`.

## Listed Plugins

| Plugin ID | Repository | Latest Version | Description |
| :--- | :--- | :--- | :--- |
| `lklbescooperation.prompt-optimizer` | [lklBESCooperation/PromptOptimizer](https://github.com/lklBESCooperation/PromptOptimizer) | `1.2.0` | In-place prompt refinement with streaming preview, quick mode picker popover, custom system prompts, reusable variables, and model routing. |

## Maintenance & Release Workflow

1. Tag and validate the plugin release in the upstream plugin repository (for example, `v1.2.0` in `lklBESCooperation/PromptOptimizer`).
2. Sync the committed `HEAD` metadata and assets into this catalog:
   ```bash
   node scripts/sync-plugin-release.mjs --plugin-dir ../PromptOptimizer --changelog "<release notes>"
   ```
3. Verify catalog integrity and `orca-marketplace.json` parity:
   ```bash
   node scripts/sync-plugin-release.mjs --check
   ```
   You can also validate directly with PMStudio's strict validator:
   ```bash
   pnpm --dir ../PMStudio run validate:plugin "$(pwd)"
   ```
