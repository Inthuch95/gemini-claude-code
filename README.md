# gemini-claude-code (`gemini-cc`)

Standalone Anthropic Messages API-compatible HTTP proxy that lets **Claude Code** use Google **Gemini Enterprise** (`businessaicode.googleapis.com`) and **Antigravity Subscription** (`cloudcode-pa.googleapis.com`) models.

## 1. Install (from an empty VM)

Requires **Node.js `>=22.15.0`**.

```bash
# Install Node.js 22+ via nvm
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.bashrc
nvm install 22 && nvm use 22

# Clone & install gemini-cc
git clone https://github.com/Inthuch95/gemini-claude-code.git
cd gemini-claude-code
npm install
npm link
```

## 2. Auth & Project Setup

1. **Sign in with Google OAuth** (uses callback `http://localhost:51121/oauth-callback`):
   ```bash
   gemini-cc login
   ```
   > **On a headless GCP VM:** SSH with port `51121` forwarded first, then open the printed URL in your local browser:
   > ```bash
   > gcloud compute ssh <VM_NAME> --zone=<ZONE> -- -L 51121:localhost:51121
   > ```

2. **Choose backend mode:**
   ```bash
   gemini-cc project <your-gcp-project-id>   # Enterprise
   gemini-cc project subscription            # Subscription
   ```

## 3. Run Proxy Daemon

Start the proxy on `http://127.0.0.1:8787`:

```bash
gemini-cc serve --port 8787
```

Save the `ANTHROPIC_AUTH_TOKEN` printed on startup.

## 4. Expose via Cloudflare Tunnel (Custom Domain)

No open firewall ports required. On the VM:

```bash
# Install cloudflared (Debian/Ubuntu)
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb -o cloudflared.deb
sudo dpkg -i cloudflared.deb

# Authenticate, create tunnel, and route your domain
cloudflared tunnel login
cloudflared tunnel create gemini-cc
cloudflared tunnel route dns gemini-cc gemini.custint.com

# Run the tunnel pointing to the local proxy
cloudflared tunnel run --url http://127.0.0.1:8787 gemini-cc
```

### Connect from your local machine

```bash
export ANTHROPIC_BASE_URL=https://gemini.custint.com
export ANTHROPIC_AUTH_TOKEN=<token-from-serve-output>
claude
```

*(Or run locally without a tunnel using `gemini-cc claude`.)*

## Default Model Mapping

| Claude Code Tier | Default Gemini Model | Default Effort |
| --- | --- | --- |
| `claude-opus-*` | `gemini-4-neon` | `medium` |
| `claude-sonnet-*` | `gemini-4-argon` | `medium` |
| `claude-haiku-*` | `gemini-4-hydrogen` | `medium` |

## Image Generation

Generate images using your signed-in `gemini-cc` Google account (defaults to `gemini-3-pro-image` / Nano Banana Pro).

### CLI

```bash
gemini-cc image "a golden retriever driving along a coastal road at sunset" \
  --aspect-ratio 16:9 \
  --out ./generated-images/dog.png
```

- `--model <id>` — Gemini image model ID (default: `gemini-3-pro-image`)
- `--aspect-ratio` / `--aspect <ratio>` — `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `16:9`, or `21:9`
- `--out` / `-o <path>` — output file or directory (default: `./generated-images/image-<timestamp>.<ext>`)

### Claude Code MCP Tool

`gemini-cc mcp` runs a stdio MCP server exposing the `generate_image` tool (`prompt`, `aspectRatio`, `model`, `outputPath`). Register it with Claude Code:

```bash
claude mcp add gemini-image -- gemini-cc mcp
```

