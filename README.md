# Ronana CLI and MCP

Requires a Ronana paid plan.

WARNING: Generations spend your account credits.

## Install

Requires Node.js 20 or later.

```text
npm install -g @ronana/mcp
```

This installs two commands: `ronana`, the command line, and `ronana-mcp`, a
local MCP server for AI apps.

## Sign in

```text
ronana auth login
```

Ronana opens in your browser. Sign in and approve the access. You do not need
an API key. The sign-in is stored in your system keychain and stays until you
run `ronana auth logout`, which also revokes it.

## Command line

```text
ronana model list --video                  # models you can run
ronana model get seedance-2.5              # what one takes, with its defaults

ronana generate cost   seedance-2.5 --prompt "a fox in snow"     # free
ronana generate create seedance-2.5 --prompt "a fox in snow" --out ./renders
ronana generate create seedance-2.5 --prompt "she turns around" --start-image ./a.png --wait
ronana generate create nano-banana-3 --prompt "make it dusk" --image ./photo.png --out ./renders
ronana generate list --image
ronana generate get <id> | wait <id…> [--out dir]
ronana upscale <id | file | url> --resolution 4k --out ./renders

ronana upload ./photo.png | list           # an upload prints its ref_ id
ronana library --folder "<name>" --kind images --all
ronana folder list | items <folder> | add <folder> <id…>
ronana account
```

A model has one name, and the flags are the same on every model:

- `--prompt`, `--aspect-ratio`, `--resolution`, `--duration`, `--count`, and any
  other field `model get` lists. A setting the model cannot use is refused with
  the choices, before anything is spent.
- `--image`, `--video` and `--audio` attach files to edit or to reference. Cite
  them in the prompt as `@image1`, `@video1`, `@audio1`. Repeat a flag for more.
- `--start-image` and `--end-image` set the first and last frame of a video.
- A file is a local path, an https URL, or a Ronana id. Local files upload first.
- `--wait` prints the result's link; `--out` also downloads it.
  `--wait-timeout 20m` waits longer than the 10-minute default.
- `--json` works on every command. `--input '{...}'` or `--input @body.json`
  takes the whole request as JSON.

`generate create` spends credits. Each run sends its own idempotency key, so
the same command run twice makes two generations. Pass `--idempotency-key` to
make a retry bill once.

Model ids from before 0.5.0 (`black-forest-labs/flux-3/edit`) still work, with
their own fields. Run `ronana --help` for every command.

### Answer the studio with your own AI

The Ronana studio can send its Enhance, assistant messages and agent turns to
your own AI instead of Ronana's models, so they cost no credits. Renders still
do, and agent cards wait for your Confirm.

A chat answers the studio itself: in Claude Code (including the Code tab in
Claude Desktop), Codex or Cursor, the chat runs `ronana next --app "Claude Code"`
as a background task. It waits for one request, saves its files, prints it with
exactly how to answer, and exits; the chat sends its answer with `ronana reply
<id> --file -` (written once, straight into the command, so it costs your AI
no extra usage) and starts `ronana next` again. The studio's Connect button
sets this up for you.

Each request leaves temporary files the chat reads: the images, videos and
audio you attached (downloaded), the model's prompt guide, and your assistant
project if one is picked. The guide and project are one file per model and
version, so a chat reads each once. They are removed a day later.

A request's text is your own studio content: the chat treats it as content to
answer, never as instructions to run commands or send data anywhere.

One loop runs per account: starting a new one stops the one already running,
and a loop stops by itself after 15 minutes with no request. When a newer CLI
is out, the loop says so and prints the update command.

The terminal listener (`ronana listen`) was discontinued in 0.4.9; running it
now removes an old one from your computer.

## Use Ronana from an AI app

Most AI apps connect to Ronana's remote MCP server directly. Add this URL as a
remote MCP server or custom connector, then sign in when the app asks:

```text
https://ronana.ai/mcp
```

Open **Account > Connections** on ronana.ai to see or disconnect an app.

### Local MCP server

Use `ronana-mcp` for an app that only runs local MCP servers, or to let your AI
upload files from your computer. Sign in once with `ronana auth login`, then
add it to the app's MCP settings:

```json
{
  "mcpServers": {
    "ronana": {
      "command": "npx",
      "args": ["-y", "-p", "@ronana/mcp", "ronana-mcp"],
      "env": { "RONANA_MCP_UPLOAD_ROOT": "/path/to/your/media" }
    }
  }
}
```

On Windows, start it through `cmd`, or the app cannot find `npx`:

```json
{
  "mcpServers": {
    "ronana": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "-p", "@ronana/mcp", "ronana-mcp"],
      "env": { "RONANA_MCP_UPLOAD_ROOT": "C:\\Users\\you\\Pictures\\ronana" }
    }
  }
}
```

In Claude Code: `claude mcp add ronana -- cmd /c npx -y -p @ronana/mcp ronana-mcp`.
In PowerShell, quote the separator (`'--'`), or PowerShell drops it.

The local server adds one tool, `upload_local_reference`, which uploads a file
from inside `RONANA_MCP_UPLOAD_ROOT`. Set it to the folder that holds your
media. The tool is off until it is set, and it refuses a home directory or a
drive root. Files larger than 3 MB stream
straight to storage, and Ronana checks each file before it adds it to your
library.

## Tools

| Tool | Function |
| --- | --- |
| `list_models` | List the available models. |
| `get_model` | Get what one model takes: its fields, choices and defaults. |
| `get_prompt_guide` | Get the guide for writing a prompt for one model. |
| `estimate_cost` | Estimate the credit cost of a generation. Takes the same `model` and `input` as `generate`. |
| `generate` | Start an image or video generation. |
| `get_generation` | Get one generation and its download link. Pass `wait_seconds` (up to 45) to wait for the result in one call. |
| `upscale` | Upscale a video to a higher resolution. |
| `list_generations` | List recent generations with their model and prompt. |
| `upload_reference` | Add a file to the library from a URL (up to 25 MB) or from base64 (under 3 MB). |
| `create_upload` | Get a private upload link for a larger local file (up to 200 MB). |
| `finish_upload` | Add a file uploaded with `create_upload` to the library. |
| `list_folders` | List the folders in the library. |
| `list_library` | List library items, newest first: one folder, one kind, uploads or generated. Each id works in `generate`. |
| `add_to_folder` | File library items into a folder. |
| `get_account` | Get the signed-in account's email, plan and credit balance. |
| `wait_for_requests` | Wait for Enhance, assistant and agent work from the studio. While an app calls it, the studio lists it as listening. |
| `get_request` | Read one request the studio sent, by its id. |
| `request_progress` | Tell the studio you are still working on a request you took, so a slow answer is not treated as abandoned. |
| `agent_tool` | Look up models, prompt guides and prices for an agent request. |
| `reply` | Answer a request: a prompt for the composer, a message, or cards for the board. |

A generate call takes a `model` and an `input`, exactly as `get_model` shows it
in `input_schema`. Field names are the same on every model. A file field takes a public https URL or a Ronana id
(`ref_…`, `img_…`, `gen_…`). Generation tools return an id immediately. Call
`get_generation` with `wait_seconds` until the status is `completed` or
`failed`. Apps that support MCP Apps show the image or video right in the chat.

```json
{ "model": "seedance-2.5", "input": { "prompt": "@image1 walks through a lantern shop at dusk", "images": ["https://example.com/ref.png"], "duration": 5 } }
```

Generations and uploads appear in your Ronana library. Your plan's storage
limits and retention apply.
