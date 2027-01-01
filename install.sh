#!/usr/bin/env bash
set -euo pipefail

# remote-agy interactive installer for macOS & Linux
# Usage:
#   ./install.sh          # Interactive mode (recommended)
#   ./install.sh --join   # Join an existing remote-agy Worker (client setup)
#   ./install.sh --full   # Full first-time Cloudflare Worker + Web UI setup

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

MODE=""
for arg in "$@"; do
  case "$arg" in
    --join) MODE="join" ;;
    --full) MODE="full" ;;
    -h|--help)
      cat <<'EOF'
remote-agy installer (macOS & Linux)

Usage:
  ./install.sh          Interactive setup
  ./install.sh --join   Join an existing remote-agy Worker (for a new Mac/laptop)
  ./install.sh --full   Full first-time Cloudflare Worker + R2 + Web UI setup
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help)" >&2
      exit 1
      ;;
  esac
done

OS="$(uname -s)"
ARCH="$(uname -m)"

echo ""
echo "======================================================================"
echo "  remote-agy Installer ($OS / $ARCH)"
echo "======================================================================"
echo ""

# 1. On macOS, ensure Homebrew is on PATH if installed
if [[ "$OS" == "Darwin" ]]; then
  if [[ -x "/opt/homebrew/bin/brew" ]]; then
    eval "$(/opt/homebrew/bin/brew shellenv)"
  elif [[ -x "/usr/local/bin/brew" ]]; then
    eval "$(/usr/local/bin/brew shellenv)"
  fi

  if ! command -v brew >/dev/null 2>&1; then
    echo "[!] Homebrew is not installed."
    echo "    Homebrew is recommended on macOS to install restic, gh, and Node.js."
    echo "    Install it with:"
    echo '      /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'
    echo ""
    read -r -p "Continue without Homebrew? [y/N]: " cont_no_brew
    if [[ ! "${cont_no_brew:-}" =~ ^[Yy]$ ]]; then
      exit 1
    fi
  else
    echo "[+] Homebrew detected: $(command -v brew)"
  fi
fi

# 2. Check Node.js >= 20
ensure_node() {
  if command -v node >/dev/null 2>&1; then
    local major
    major="$(node -p "process.versions.node.split('.')[0]")"
    if [[ "$major" -ge 20 ]]; then
      echo "[+] Node.js v$(node -v | sed 's/^v//') detected"
      return 0
    fi
    echo "[!] Node.js $(node -v) is too old (Node >= 20 required)."
  else
    echo "[!] Node.js is not installed (Node >= 20 required)."
  fi

  if [[ "$OS" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
    read -r -p "[?] Install Node.js via Homebrew now? [Y/n]: " install_node
    if [[ -z "${install_node:-}" || "$install_node" =~ ^[Yy]$ ]]; then
      brew install node
      echo "[+] Node.js $(node -v) installed."
      return 0
    fi
  fi

  echo "Please install Node.js >= 20 (https://nodejs.org or \`brew install node\`) and re-run ./install.sh."
  exit 1
}
ensure_node

# 3. Install helpful macOS prerequisites via Homebrew (restic, gh)
if [[ "$OS" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
  for pkg in restic gh; do
    if ! command -v "$pkg" >/dev/null 2>&1; then
      echo "[*] Installing '$pkg' via Homebrew..."
      brew install "$pkg"
    else
      echo "[+] $pkg detected"
    fi
  done
fi

# 4. Install npm dependencies & build
echo ""
echo "[*] Installing npm dependencies..."
npm install

echo "[*] Building remote-agy packages..."
npm run build

# 5. Link `ragy` into a directory already on PATH so it works in THIS terminal immediately
echo ""
echo "[*] Linking \`ragy\` CLI globally..."
LINKED_GLOBAL=0
if npm link --workspace=@remote-agy/agent >/dev/null 2>&1; then
  LINKED_GLOBAL=1
  echo "[+] \`ragy\` linked via npm global bin (ready in this terminal)."
else
  # Fallback: symlink into a writable dir already on PATH
  for candidate in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin"; do
    if [[ -d "$candidate" && -w "$candidate" ]]; then
      ln -sf "$SCRIPT_DIR/packages/agent/dist/cli.js" "$candidate/ragy"
      ln -sf "$SCRIPT_DIR/packages/agent/dist/cli.js" "$candidate/remote-agy"
      chmod +x "$SCRIPT_DIR/packages/agent/dist/cli.js" 2>/dev/null || true
      echo "[+] \`ragy\` linked into $candidate"
      if [[ ":$PATH:" == *":$candidate:"* ]]; then
        LINKED_GLOBAL=1
      fi
      break
    fi
  done
fi

hash -r 2>/dev/null || true

export PATH="$HOME/.local/bin:$PATH"
if [[ "$OS" == "Darwin" ]] || [[ "${SHELL:-}" == *"zsh" ]]; then
  RC_FILE="$HOME/.zshrc"
else
  RC_FILE="$HOME/.bashrc"
fi

if [[ "$LINKED_GLOBAL" -eq 0 ]]; then
  if [[ ! -f "$RC_FILE" ]] || ! grep -q '\.local/bin' "$RC_FILE" 2>/dev/null; then
    echo "[*] Adding ~/.local/bin to $RC_FILE so \`ragy\` is available in new terminals..."
    printf '\n# remote-agy CLI\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$RC_FILE"
  fi
fi

# 6. Choose setup mode
CLI_JS="$SCRIPT_DIR/packages/agent/dist/cli.js"
if [[ -z "$MODE" ]]; then
  echo ""
  echo "Choose setup mode:"
  echo "  1) Full setup — open Cloudflare login, deploy panel & R2, auto-pair & give link (default)"
  echo "  2) Join an existing remote-agy panel (enter existing Worker URL)"
  echo ""
  read -r -p "Select [1/2] (default: 1): " choice
  case "${choice:-1}" in
    2) MODE="join" ;;
    *) MODE="full" ;;
  esac
fi

echo ""
if [[ "$MODE" == "full" ]]; then
  echo "[*] Running full-stack setup (\`ragy setup\`)..."
  node "$CLI_JS" setup
else
  echo "[*] Running client onboarding (\`ragy init --bootstrap\`)..."
  echo "    Tip: Have your Cloudflare Worker URL and Vault Master Key ready."
  echo ""
  node "$CLI_JS" init --bootstrap
fi

echo ""
echo "[*] Verifying installation with \`ragy doctor\`..."
node "$CLI_JS" doctor || true

# Print static Worker URL if configured and offer to open it in the browser
WORKER_URL="$(node -e "try{const c=JSON.parse(require('fs').readFileSync(require('os').homedir()+'/.ragy/config.json','utf8'));console.log(c.workerUrl||'');}catch{}" 2>/dev/null || true)"

echo ""
echo "======================================================================"
echo "  Installation complete!"
if [[ -n "$WORKER_URL" ]]; then
  echo "  Panel URL : $WORKER_URL"
  echo "  Opening panel in your browser..."
  if [[ "$OS" == "Darwin" ]] && command -v open >/dev/null 2>&1; then
    open "$WORKER_URL" 2>/dev/null || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$WORKER_URL" 2>/dev/null || true
  fi
fi
if command -v ragy >/dev/null 2>&1; then
  echo "  \`ragy\` is ready to use in this terminal right now."
else
  echo "  Run: source $RC_FILE"
fi
echo "  Next: sign in with your username & password to launch the Setup Wizard."
echo "======================================================================"
echo ""
