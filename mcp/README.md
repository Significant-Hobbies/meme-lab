# Meme Lab MCP

The local stdio server reads the same checked-in catalogue snapshot as Meme
Lab's web gallery. Search supports the gallery's filters and sort order. It
returns at most 20 references at a time. Use the returned offset for the next
page. Reference lookup resolves aliases and includes available provenance and
rights information. A source-preview entry has no established reuse rights.

Discovery groups local reads into three tools. Supply one named argument object,
such as `{"name":"meme_lab_browse","arguments":{"search":{"limit":5}}}`.

- `meme_lab_browse` accepts `filters`, `search` or `reference`.
- `meme_lab_prepare_caption` accepts `layout` or `draft`.
- `meme_lab_select` accepts `local`, `prompt` or `validate`.

The server still accepts individual operation names. Clients enforcing their
current tool list should switch to the grouped calls. PNG and clip
rendering remain separate, as do both opt-in online tools.

For an inspected Studio template, `meme_lab_prepare_caption_layout` lists the
caption roles and limits. Supply text for each editable role to get a draft
using the Studio's placement rules. The result includes the public reference
and its reuse-rights status.

`meme_lab_export_selection_prompt` prepares the same prompt as the local
app's export action. It takes the situation or conversation you provide and
returns the prompt, candidate response schema, and version fingerprints.
The local process builds the export in memory.

Use `meme_lab_select_references_locally` for the app's local keyword
selection. It includes the matched public references and their reuse
status. A keyword score measures overlap.

Use `meme_lab_validate_selection_response` with JSON returned for a prompt
export. Supply its `prompt_hash`, `dataset_hash`, and original `scope`.
The tool validates the result against that candidate pool and resolves
references in the checked-in public catalogue.

Use `meme_lab_prepare_caption_draft` to get the Studio prompt for an active
image or reaction clip. Supply a situation, optional audience, and tone.
For clips, three chronological JPEG previews give the prompt visual context.
Call again with the same brief and the model's JSON response to validate the
editable image layers or ranked clip captions. The local server builds and
validates the draft without sending the brief to a model.

Use `meme_lab_render_caption_png` to render `draft.layers` or your edits
using a gallery `reference_id` or PNG, JPEG, or static WebP bytes as
base64. Gallery mode fetches only the same first-party source image that
Studio opens and returns the canonical reference and its reuse rights.
Captions and user-supplied image bytes stay local. The gallery image limit
is 6 MiB and the supplied-byte limit is 4 MB. Both accept up to 4096
pixels per side and 12 million pixels total. Pass `draft.expected_aspect`
for a prepared layout. The result is a PNG up to 8 MB at the decoded
source dimensions. Chrome or Chromium uses a temporary browser profile
and the renderer removes the working files afterwards. On a machine where Chrome is installed in a different
place, set `MEME_LAB_CHROMIUM_PATH` to the executable.

Use `meme_lab_render_caption_clip` with a reaction clip ID from the catalogue,
your caption, and optionally `position` set to `top` or `bottom`. It uses the
Studio's Chrome renderer, includes the catalogue's credit when available, and
returns a silent MP4 or WebM. Media comes from the bundled catalogue or Meme
Lab's public clip endpoint. Caption text stays in the local render. The
result contains a private local file link, its size and checksum, and the
reference's reuse rights. Move the file out of the temporary folder if you
want to keep it. Clip recording takes roughly the clip's playback time.

## Hosted web picker

Add `--hosted-picker` to the arguments of the same local MCP launcher to
enable `meme_lab_rank_references_online` and `meme_lab_rate_online_match`.
Restart the connection after changing its arguments. Both tools are absent by
default. Existing local keyword matching and caption tools are unchanged.

Use hosted matching when you choose to send a comment to Meme Lab and its
configured AI service. Meme Lab retains the comment and returned candidates
for 30 days, as described on the [website privacy page](https://memes.significanthobbies.com/privacy).
The tool uses the same first-party web endpoint, including its budget limits,
fallbacks, and abstentions. It does not retry uncertain requests. Feedback
requires a candidate from a feedback-enabled result returned in the current
connection session and uses the existing landed or missed action.

## Run the local server

Use Node.js 22 or newer. Install the pinned workspace dependencies with
`pnpm install --frozen-lockfile`, then configure the MCP client's command as
`node /absolute/path/to/meme-lab/mcp/index.mjs`. The server uses standard input
and output and works from any current directory.

Run `node --test mcp/test.mjs` from the repository root to exercise the actual
stdio server.
