# Meme Lab catalogue MCP

The local stdio server reads the same checked-in catalogue snapshot as Meme
Lab's web gallery. Search supports the gallery's filters and sort order. It
returns at most 20 references at a time. Use the returned offset for the next
page. Reference lookup resolves aliases and includes available provenance and
rights information. A source-preview entry has no established reuse rights.

The three tools cover public catalogue discovery. Recommendations, feedback,
caption generation, and media export remain in the app.

Use Node.js 22 or newer. Install the pinned workspace dependencies with
`pnpm install --frozen-lockfile`, then configure the MCP client's command as
`node /absolute/path/to/meme-lab/mcp/index.mjs`. The server uses standard input
and output and works from any current directory.

Run `node --test mcp/test.mjs` from the repository root to exercise the actual
stdio server.
