# Meme Lab MCP

The local stdio server reads the same checked-in catalogue snapshot as Meme
Lab's web gallery. Search supports the gallery's filters and sort order. It
returns at most 20 references at a time. Use the returned offset for the next
page. Reference lookup resolves aliases and includes available provenance and
rights information. A source-preview entry has no established reuse rights.

For an inspected Studio template, `meme_lab_prepare_caption_layout` lists the
caption roles and limits. Supply text for each editable role to get a draft
using the Studio's placement rules. The result includes the public reference
and its reuse-rights status.

`meme_lab_export_selection_prompt` prepares the same prompt as the local
app's export action. It takes the situation or conversation you provide and
returns the prompt, candidate response schema, and version fingerprints.
The local process builds the export in memory.

Use Node.js 22 or newer. Install the pinned workspace dependencies with
`pnpm install --frozen-lockfile`, then configure the MCP client's command as
`node /absolute/path/to/meme-lab/mcp/index.mjs`. The server uses standard input
and output and works from any current directory.

Run `node --test mcp/test.mjs` from the repository root to exercise the actual
stdio server.
