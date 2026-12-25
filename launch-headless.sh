#!/usr/bin/env bash
# Gemini Bridge - Background, App Window, & Headless Browser Launcher
# Runs a dedicated Chrome profile with the Gemini Bridge extension loaded.

set -e

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="$DIR/chrome-extension"
DEFAULT_URL="${GEMINI_BRIDGE_URL:-https://gemini.google.com}"

MODE="headless"
TARGET_URLS=()
TABS=1
PROFILE_NAME=""
PROFILE_GIVEN=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --app|-a)
      MODE="app"
      shift
      ;;
    --login|-l)
      MODE="login"
      shift
      ;;
    --tabs)
      if [ "$#" -lt 2 ]; then
        echo "Error: --tabs requires a positive integer argument."
        exit 1
      fi
      TABS="$2"
      shift 2
      ;;
    --tabs=*)
      TABS="${1#--tabs=}"
      shift
      ;;
    --profile)
      if [ "$#" -lt 2 ]; then
        echo "Error: --profile requires a name argument."
        exit 1
      fi
      PROFILE_NAME="$2"
      PROFILE_GIVEN=1
      shift 2
      ;;
    --profile=*)
      PROFILE_NAME="${1#--profile=}"
      PROFILE_GIVEN=1
      shift
      ;;
    --help|-h)
      MODE="help"
      shift
      ;;
    -*)
      echo "Error: Unknown option: $1"
      echo "Run './launch-headless.sh --help' for usage."
      exit 1
      ;;
    *)
      TARGET_URLS+=("$1")
      shift
      ;;
  esac
done

if [ -n "$PROFILE_GIVEN" ]; then
  case "$PROFILE_NAME" in
    ''|*[!A-Za-z0-9._-]*)
      echo "Error: --profile requires a name containing only letters, digits, dot, underscore or hyphen (got: $PROFILE_NAME)"
      exit 1
      ;;
  esac
  PROFILE_DIR="$HOME/.config/gemini-bridge-profile-$PROFILE_NAME"
else
  PROFILE_DIR="${GEMINI_BRIDGE_PROFILE:-$HOME/.config/gemini-bridge-profile}"
fi

case "$TABS" in
  ''|*[!0-9]*)
    echo "Error: --tabs requires a positive integer (got: $TABS)"
    exit 1
    ;;
esac
TABS=$((10#$TABS))
if [ "$TABS" -lt 1 ]; then
  echo "Error: --tabs requires a positive integer (got: $TABS)"
  exit 1
fi

if [ "${#TARGET_URLS[@]}" -eq 0 ]; then
  TARGET_URLS=("$DEFAULT_URL")
fi

if [ "${#TARGET_URLS[@]}" -eq 1 ] && [ "$TABS" -gt 1 ]; then
  SINGLE_URL="${TARGET_URLS[0]}"
  TARGET_URLS=()
  for ((tab_i=0; tab_i<TABS; tab_i++)); do
    TARGET_URLS+=("$SINGLE_URL")
  done
fi

if [ "$MODE" == "help" ]; then
  echo "Usage: ./launch-headless.sh [OPTIONS] [--tabs N] [URL ...]"
  echo ""
  echo "Options:"
  echo "  --app, -a        Open a dedicated Chrome window with a tab bar (2+ tabs) and the Gemini Bridge extension loaded and visible in the toolbar, with anti-sleep flags (recommended on macOS)"
  echo "  --login, -l      Open visible window once to log into your webchat account"
  echo "  --tabs N         Open N tabs: repeat a single URL N times (default 1; ignored when multiple URLs are given)"
  echo "  --profile <name> Use a separate login profile directory (\$HOME/.config/gemini-bridge-profile-<name>); each profile has its own login and profile directory, so several profiles can run at once"
  echo "  --help, -h       Display this help message"
  echo ""
  echo "Environment variables:"
  echo "  GEMINI_BRIDGE_CHROME_BIN  Path to a Chrome/Chromium binary to use instead of auto-discovery (Playwright Chromium / Chrome for Testing or Chromium recommended; branded Google Chrome 137+ disables --load-extension)"
  echo "  GEMINI_BRIDGE_PROFILE     Chrome profile directory (default: \$HOME/.config/gemini-bridge-profile)"
  echo "  GEMINI_BRIDGE_URL         Default URL when none is given (default: https://gemini.google.com)"
  echo ""
  echo "Multiple URLs (one tab per URL) and --tabs N are supported in --app, --login, and headless modes."
  echo ""
  echo "URLs:"
  echo "  https://aipass.go.th (AI Pass login portal for Gemini Enterprise)"
  echo "  https://gemini.google.com (default)"
  echo "  https://vertexaisearch.cloud.google"
  echo "  https://chatgpt.com"
  echo "  https://claude.ai"
  echo "  https://de.aipass.net/chat (AI Pass)"
  echo ""
  echo "Examples:"
  echo "  # Gemini Enterprise via AI Pass (two-step):"
  echo "  #   first: ./launch-headless.sh --login https://aipass.go.th (log in on AI Pass and open Gemini Enterprise so session and home URL are saved)"
  echo "  #   then:  ./launch-headless.sh --app https://aipass.go.th (or pass your full Gemini Enterprise home URL directly)"
  echo "  ./launch-headless.sh --login https://aipass.go.th  # First time: log in on AI Pass and open Gemini Enterprise so session and home URL are saved"
  echo "  ./launch-headless.sh --app https://aipass.go.th    # Dedicated window starting from AI Pass (or pass your full Gemini Enterprise home URL directly)"
  echo "  ./launch-headless.sh --app https://aipass.go.th https://vertexaisearch.cloud.google  # Dedicated window with 2 tabs: AI Pass login + Gemini Enterprise (extension visible)"
  echo "  ./launch-headless.sh --app --tabs 2 https://aipass.go.th  # Dedicated window with 2 tabs (single URL repeated --tabs times)"
  echo "  # Second login profile (keeps its own cookies/login; run alongside the default profile):"
  echo "  ./launch-headless.sh --login --profile work2 https://aipass.go.th  # First time: log in the second account into its own profile"
  echo "  ./launch-headless.sh --app --profile work2 https://aipass.go.th https://vertexaisearch.cloud.google  # Dedicated window for the second profile"
  echo "  ./launch-headless.sh --login https://vertexaisearch.cloud.google  # First time: login"
  echo "  ./launch-headless.sh --app https://vertexaisearch.cloud.google    # Dedicated window (stays active)"
  echo "  ./launch-headless.sh https://vertexaisearch.cloud.google          # Runs invisibly in headless mode"
  exit 0
fi

CHROME_BIN=""
CHROME_BIN_IS_BRANDED=0

# (a) Explicit override: GEMINI_BRIDGE_CHROME_BIN, when set and executable.
if [ -n "${GEMINI_BRIDGE_CHROME_BIN:-}" ]; then
  if [ -x "$GEMINI_BRIDGE_CHROME_BIN" ]; then
    CHROME_BIN="$GEMINI_BRIDGE_CHROME_BIN"
  elif command -v "$GEMINI_BRIDGE_CHROME_BIN" &>/dev/null; then
    CHROME_BIN="$GEMINI_BRIDGE_CHROME_BIN"
  fi
fi

# (b) Non-branded Chrome for Testing / Chromium in Applications (these still
# support --load-extension, unlike branded Google Chrome 137+).
if [ -z "$CHROME_BIN" ]; then
  NON_BRANDED_CHROME_CANDIDATES=(
    "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
    "/Applications/Chromium.app/Contents/MacOS/Chromium"
    "$HOME/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
    "$HOME/Applications/Chromium.app/Contents/MacOS/Chromium"
  )

  for mac_bin in "${NON_BRANDED_CHROME_CANDIDATES[@]}"; do
    if [ -x "$mac_bin" ]; then
      CHROME_BIN="$mac_bin"
      break
    fi
  done
fi

# (c) Playwright Chromium / Chrome for Testing in the Playwright cache,
# newest revision first (chromium_headless_shell-* excluded).
if [ -z "$CHROME_BIN" ]; then
  PLAYWRIGHT_CACHE_DIRS=(
    "$HOME/Library/Caches/ms-playwright"
    "$HOME/.cache/ms-playwright"
  )
  PLAYWRIGHT_RELATIVE_CANDIDATES=(
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
    "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium"
    "chrome-mac-x64/Chromium.app/Contents/MacOS/Chromium"
    "chrome-linux64/chrome"
    "chrome-linux/chrome"
  )
  PLAYWRIGHT_DIRS=()
  for cache_dir in "${PLAYWRIGHT_CACHE_DIRS[@]}"; do
    if [ -d "$cache_dir" ]; then
      for pw_dir in "$cache_dir"/chromium-*; do
        [ -d "$pw_dir" ] || continue
        case "$(basename "$pw_dir")" in
          chromium_headless_shell-*) continue ;;
        esac
        PLAYWRIGHT_DIRS+=("$pw_dir")
      done
    fi
  done

  if [ "${#PLAYWRIGHT_DIRS[@]}" -gt 0 ]; then
    SORTED_PLAYWRIGHT_DIRS=()
    while IFS=$'\t' read -r _pw_rev pw_dir; do
      SORTED_PLAYWRIGHT_DIRS+=("$pw_dir")
    done < <(
      for pw_dir in "${PLAYWRIGHT_DIRS[@]}"; do
        pw_rev="$(basename "$pw_dir")"
        pw_rev="${pw_rev#chromium-}"
        pw_rev="$(printf '%s' "$pw_rev" | sed 's/[^0-9].*$//')"
        if [ -z "$pw_rev" ]; then
          pw_rev=0
        fi
        printf '%s\t%s\n' "$pw_rev" "$pw_dir"
      done | sort -rn
    )

    for pw_dir in "${SORTED_PLAYWRIGHT_DIRS[@]}"; do
      for pw_rel in "${PLAYWRIGHT_RELATIVE_CANDIDATES[@]}"; do
        pw_bin="$pw_dir/$pw_rel"
        if [ -x "$pw_bin" ]; then
          CHROME_BIN="$pw_bin"
          break 2
        fi
      done
    done
  fi
fi

# (d) Chromium on PATH.
if [ -z "$CHROME_BIN" ]; then
  for bin in chromium chromium-browser; do
    if command -v "$bin" &>/dev/null; then
      CHROME_BIN="$bin"
      break
    fi
  done
fi

# (e) Fall back to branded Google Chrome, which no longer supports
# --load-extension in Chrome 137+.
if [ -z "$CHROME_BIN" ]; then
  BRANDED_CHROME_CANDIDATES=(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    "$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  )

  for mac_bin in "${BRANDED_CHROME_CANDIDATES[@]}"; do
    if [ -x "$mac_bin" ]; then
      CHROME_BIN="$mac_bin"
      CHROME_BIN_IS_BRANDED=1
      break
    fi
  done
fi

if [ -z "$CHROME_BIN" ]; then
  for bin in google-chrome-stable google-chrome; do
    if command -v "$bin" &>/dev/null; then
      CHROME_BIN="$bin"
      CHROME_BIN_IS_BRANDED=1
      break
    fi
  done
fi

if [ "$CHROME_BIN_IS_BRANDED" -eq 1 ]; then
  echo "Warning: branded Google Chrome 137+ disables --load-extension so Playwright Chromium or Chromium is recommended (falling back to $CHROME_BIN; set GEMINI_BRIDGE_CHROME_BIN to a Playwright Chromium/Chromium binary)." >&2
fi

if [ -z "$CHROME_BIN" ]; then
  echo "Error: No Chrome or Chromium binary found in PATH or Applications."
  exit 1
fi

mkdir -p "$PROFILE_DIR"

KEEP_ALIVE_FLAGS=(
  --no-first-run
  --no-default-browser-check
  --disable-background-timer-throttling
  --disable-backgrounding-occluded-windows
  --disable-renderer-backgrounding
  --disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling
  --disable-session-crashed-bubble
  --hide-crash-restore-bubble
)

if [ "$MODE" == "login" ]; then
  PROFILE_ARG=""
  if [ -n "$PROFILE_NAME" ]; then
    PROFILE_ARG=" --profile $PROFILE_NAME"
  fi
  echo "=== Opening Interactive Browser for One-Time Login ==="
  echo "Log into your account (Google Gemini, Gemini Enterprise, ChatGPT, or Claude)."
  echo "For Gemini Enterprise via aipass.go.th, log in on AI Pass, then open Gemini Enterprise after signing in so the session and workspace URL are saved."
  echo "Once logged in, your session is saved to $PROFILE_DIR."
  echo "In the same window, open chrome://extensions once and turn on Developer mode; without it Chrome turns the extension off when it is reloaded."
  echo "Close the window when done, then run './launch-headless.sh --app${PROFILE_ARG} ${TARGET_URLS[*]}' (or without --app for headless)."
  echo ""

  nohup "$CHROME_BIN" \
    --user-data-dir="$PROFILE_DIR" \
    --load-extension="$EXT_DIR" \
    --disable-extensions-except="$EXT_DIR" \
    "${TARGET_URLS[@]}" > /dev/null 2>&1 &

  CHROME_PID=$!
  echo "✓ Login window launched (PID: $CHROME_PID)"
  echo "Close the login window after signing in so the session is saved to $PROFILE_DIR (do not press Ctrl+C)."
  exit 0
fi

if [ "$MODE" == "app" ]; then
  echo "=== Launching Gemini Bridge Dedicated Chrome Window ==="
  echo "Binary:    $CHROME_BIN"
  echo "Extension: $EXT_DIR"
  echo "Profile:   $PROFILE_DIR"
  echo "URLs:      ${TARGET_URLS[*]}"
  echo "Tabs:      ${#TARGET_URLS[@]}"
  echo "Window:    Dedicated keep-alive window with tab bar (2+ tabs); Gemini Bridge extension loaded and visible in the toolbar"
  echo ""

  nohup "$CHROME_BIN" \
    "${KEEP_ALIVE_FLAGS[@]}" \
    --user-data-dir="$PROFILE_DIR" \
    --load-extension="$EXT_DIR" \
    --disable-extensions-except="$EXT_DIR" \
    --window-size=1280,860 \
    --new-window \
    "${TARGET_URLS[@]}" > /dev/null 2>&1 &

  CHROME_PID=$!
  echo "✓ Chrome window launched (PID: $CHROME_PID)"
  echo "Tip (macOS): Keep the window behind other apps or on another Space instead of minimizing it."
  echo "To terminate this app window: kill $CHROME_PID"
  exit 0
fi

echo "=== Launching Gemini Bridge Headless Background Daemon ==="
echo "Binary:    $CHROME_BIN"
echo "Extension: $EXT_DIR"
echo "Profile:   $PROFILE_DIR"
echo "URLs:      ${TARGET_URLS[*]}"
echo "Tabs:      ${#TARGET_URLS[@]}"
echo ""

nohup "$CHROME_BIN" \
  --headless=new \
  --disable-gpu \
  "${KEEP_ALIVE_FLAGS[@]}" \
  --user-data-dir="$PROFILE_DIR" \
  --load-extension="$EXT_DIR" \
  --disable-extensions-except="$EXT_DIR" \
  "${TARGET_URLS[@]}" > /dev/null 2>&1 &

CHROME_PID=$!
echo "✓ Headless Chrome daemon running in background (PID: $CHROME_PID)"
echo "You can now run 'npm start' to start the CLI orchestrator."
echo "To terminate the background browser: kill $CHROME_PID"
