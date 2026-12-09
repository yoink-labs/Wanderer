import { Bot, Check, ChevronRight, Copy, KeyRound, Laptop, ShieldCheck, Terminal } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { signInHref } from "../auth/redirect";
import { useSession } from "../auth/session";
import { ConfirmDialog } from "../components/Dialog";
import { PageLoader } from "../components/States";
import { useToast } from "../components/Toast";
import { MCP_HOST } from "../lib/api";
import { isUnsupported, requestFeature, useCapability } from "../lib/capabilities";
import { formatInstant } from "../lib/dates";
import type { CreatedBotToken, DeviceReview, DeviceToken, TokenScope } from "../types";

export const CONNECT_PATH = "/ai";

/** The install options from cli/README.md, the one that needs only Node first. */
const INSTALL_OPTIONS = [
  { key: "install-npm", title: "Anywhere with Node", text: "npm install -g https://github.com/yoink-labs/Wanderer/releases/latest/download/wanderer-cli.tgz" },
  { key: "install-script", title: "Without sudo (installs to ~/.local)", text: "curl -fsSL https://raw.githubusercontent.com/yoink-labs/Wanderer/main/cli/install.sh | sh" },
  { key: "install-brew", title: "Homebrew", text: "brew install yoink-labs/tap/wanderer" },
];

const LOGIN_SNIPPET = "wanderer login";

/** After an approval the CLI creates its token on its next poll (every 5 s), so look again for a while. */
const APPROVAL_RECHECK_MS = 3000;
const APPROVAL_RECHECKS = 4;

const CLAUDE_CODE_SNIPPET = "claude mcp add wanderer -- wanderer mcp";

const STDIO_SNIPPET = JSON.stringify({ mcpServers: { wanderer: { command: "wanderer", args: ["mcp"] } } }, null, 2);

const REMOTE_URL = `${MCP_HOST}/mcp`;
const REMOTE_SNIPPET = JSON.stringify(
  { mcpServers: { wanderer: { url: REMOTE_URL, headers: { Authorization: "Bearer wnd_YOUR_BOT_TOKEN" } } } },
  null,
  2,
);

/** "abcd efgh" or "ABCDEFGH" -> "ABCD-EFGH"; anything else is left as typed (upper-cased). */
export function normalizeDeviceCode(value: string): string {
  const compact = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return compact.length === 8 ? `${compact.slice(0, 4)}-${compact.slice(4)}` : value.toUpperCase().trim();
}

function codeIsComplete(value: string): boolean {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "").length === 8;
}

/** Token timestamps are integers; accept seconds, milliseconds or ISO strings. */
function tokenTime(value: number | string | null | undefined): string {
  return formatInstant(value, { dateStyle: "medium", timeStyle: "short" }) ?? "Never";
}

function tokenIds(tokens: DeviceToken[]): string {
  return tokens.map((token) => token.id).sort().join(",");
}

function scopeLabel(scope: TokenScope): string {
  return scope === "read" ? "Read only" : "Read & write";
}

function useCopy() {
  const { toast } = useToast();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = useCallback(
    async (key: string, text: string, message = "Copied") => {
      try {
        await navigator.clipboard.writeText(text);
        setCopied(key);
        toast(message, "success");
        window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 2000);
      } catch {
        toast("Couldn't copy automatically. Select the text and copy it.", "error");
      }
    },
    [toast],
  );
  return { copied, copy };
}

function Snippet({ id, title, text, copied, onCopy }: { id: string; title: string; text: string; copied: boolean; onCopy: () => void }) {
  return (
    <div className="snippet">
      <div className="snippet__head">
        <span className="snippet__title" id={id}>{title}</span>
        <button type="button" className="button button--secondary button--small" onClick={onCopy} aria-label={`Copy ${title}`}>
          {copied ? <Check size={14} /> : <Copy size={14} />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="snippet__code" aria-labelledby={id} tabIndex={0}><code>{text}</code></pre>
    </div>
  );
}

export default function ConnectAI() {
  const session = useSession();
  const [searchParams] = useSearchParams();

  useEffect(() => {
    document.title = "Connect AI & CLI · Wanderer";
  }, []);

  if (!session.isLoaded) return <div className="page-shell"><PageLoader label="Loading" /></div>;
  if (!session.isSignedIn) {
    const query = searchParams.toString();
    return <Navigate to={signInHref(`${CONNECT_PATH}${query ? `?${query}` : ""}`)} replace />;
  }
  return <ConnectAIPage initialCode={searchParams.get("code") ?? ""} />;
}

function ConnectAIPage({ initialCode }: { initialCode: string }) {
  const session = useSession();
  const { toast } = useToast();
  const { copied, copy } = useCopy();
  const codeId = useId();
  const botNameId = useId();

  const available = useCapability("devices");
  const [loaded, setLoaded] = useState(false);
  const [tokens, setTokens] = useState<DeviceToken[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  /** Token ids from before an approval, while waiting for the new computer to show up. */
  const [awaitingFrom, setAwaitingFrom] = useState<string | null>(null);

  const [code, setCode] = useState(normalizeDeviceCode(initialCode));
  const [review, setReview] = useState<DeviceReview | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [approving, setApproving] = useState(false);

  const [botName, setBotName] = useState("");
  const [botReadOnly, setBotReadOnly] = useState(true);
  const [creating, setCreating] = useState(false);
  const [botError, setBotError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedBotToken | null>(null);

  const [pendingRevoke, setPendingRevoke] = useState<DeviceToken | null>(null);
  const [revoking, setRevoking] = useState(false);

  /** Resolves to the new list, or null when it couldn't be loaded. A quiet load keeps the old list on failure. */
  const load = useCallback(
    async ({ quiet = false }: { quiet?: boolean } = {}): Promise<DeviceToken[] | null> => {
      if (!quiet) setListError(null);
      try {
        const result = await requestFeature("devices", () => session.api.deviceTokens());
        const next = Array.isArray(result) ? result : [];
        setTokens(next);
        setListError(null);
        return next;
      } catch (caught) {
        if (!quiet && !isUnsupported(caught)) {
          setListError(caught instanceof Error ? caught.message : "Couldn't load your connected computers.");
        }
        return null;
      } finally {
        setLoaded(true);
      }
    },
    [session.api],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Re-check a few times until the approved computer appears; stops on unmount.
  useEffect(() => {
    if (awaitingFrom === null) return;
    let cancelled = false;
    let attempts = 0;
    let timer = 0;
    const check = async () => {
      attempts += 1;
      const next = await load({ quiet: true });
      if (cancelled) return;
      if ((next && tokenIds(next) !== awaitingFrom) || attempts >= APPROVAL_RECHECKS) {
        setAwaitingFrom(null);
        return;
      }
      timer = window.setTimeout(() => void check(), APPROVAL_RECHECK_MS);
    };
    timer = window.setTimeout(() => void check(), APPROVAL_RECHECK_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [awaitingFrom, load]);

  async function startReview(event: React.FormEvent) {
    event.preventDefault();
    if (!codeIsComplete(code)) {
      setReviewError("Enter the eight-character code from your terminal.");
      return;
    }
    setApproving(true);
    setReviewError(null);
    try {
      setReview(await session.api.reviewDevice(normalizeDeviceCode(code)));
    } catch (caught) {
      setReviewError(caught instanceof Error ? caught.message : "That code didn't work. Run wanderer login again for a new one.");
    } finally {
      setApproving(false);
    }
  }

  async function approve() {
    setApproving(true);
    setReviewError(null);
    const before = tokenIds(tokens);
    try {
      const result = await session.api.approveDevice(normalizeDeviceCode(code));
      toast(`${result?.name ?? review?.name ?? "Your computer"} is connected. Your terminal will sign in by itself.`, "success");
      setReview(null);
      setCode("");
      const next = await load();
      if (!next || tokenIds(next) === before) setAwaitingFrom(before);
    } catch (caught) {
      setReviewError(caught instanceof Error ? caught.message : "Couldn't approve this computer.");
    } finally {
      setApproving(false);
    }
  }

  async function createBot(event: React.FormEvent) {
    event.preventDefault();
    if (!botName.trim()) {
      setBotError("Give the token a name, like the bot that will use it.");
      return;
    }
    setCreating(true);
    setBotError(null);
    try {
      const result = await session.api.createBotToken(botName.trim(), botReadOnly ? "read" : "write");
      setCreated(result);
      setBotName("");
      await load();
    } catch (caught) {
      setBotError(caught instanceof Error ? caught.message : "Couldn't create the token.");
    } finally {
      setCreating(false);
    }
  }

  async function revoke() {
    if (!pendingRevoke) return;
    setRevoking(true);
    try {
      await session.api.revokeToken(pendingRevoke.id);
      toast(`${pendingRevoke.name} can no longer reach your trips`, "success");
      if (created?.id === pendingRevoke.id) setCreated(null);
      setPendingRevoke(null);
      await load();
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : "Couldn't revoke this token.", "error");
    } finally {
      setRevoking(false);
    }
  }

  const computers = tokens.filter((token) => token.kind !== "bot");
  const bots = tokens.filter((token) => token.kind === "bot");

  return (
    <div className="page-shell connect-page">
      <header className="profile-heading connect-heading">
        <div>
          <p className="context-line">Your account</p>
          <h1>Connect AI & CLI</h1>
          <p className="connect-heading__lede">
            Plan trips from your terminal, or let an assistant like Claude, Codex or Cursor read and edit them through MCP.
            Every request uses your account and the same trip permissions as the app.
          </p>
        </div>
        <div className="profile-heading__chips">
          <Link to="/profile" className="text-link">Back to profile <ChevronRight size={14} /></Link>
        </div>
      </header>

      {!available && (
        <div className="notice connect-notice" role="status">
          <span className="notice__dot" />
          <div>
            <strong>Connecting computers isn't switched on yet</strong>
            <p>The setup steps below will work once it is. Nothing on your account has changed.</p>
          </div>
        </div>
      )}

      <div className="connect-grid">
        <section className="profile-card" aria-labelledby="connect-install">
          <div className="section-heading section-heading--compact">
            <div>
              <h2 id="connect-install"><Terminal size={18} aria-hidden="true" /> 1. Install and sign in</h2>
              <p className="quiet-note">
                Pick one way to install. Needs Node 22.18+ on macOS or Linux. Then <code>wanderer login</code> prints a code and opens this page.
              </p>
            </div>
          </div>
          {INSTALL_OPTIONS.map((option) => (
            <Snippet
              key={option.key}
              id={`snippet-${option.key}`}
              title={option.title}
              text={option.text}
              copied={copied === option.key}
              onCopy={() => void copy(option.key, option.text, "Command copied")}
            />
          ))}
          <Snippet id="snippet-login" title="Then sign in" text={LOGIN_SNIPPET} copied={copied === "login"} onCopy={() => void copy("login", LOGIN_SNIPPET, "Command copied")} />
        </section>

        <section className="profile-card" aria-labelledby="connect-approve">
          <div className="section-heading section-heading--compact">
            <div>
              <h2 id="connect-approve"><Laptop size={18} aria-hidden="true" /> 2. Approve this computer</h2>
              <p className="quiet-note">Enter the code your terminal shows. Codes expire after 10 minutes.</p>
            </div>
          </div>
          {review ? (
            <div className="connect-review" role="group" aria-label="Review the computer asking to connect">
              <p>
                Let <strong>{review.name}</strong> {review.scope === "read" ? "read" : "read and edit"} your trips?
              </p>
              <span className={`status-chip ${review.scope === "read" ? "status-chip--test" : ""}`}>{scopeLabel(review.scope)}</span>
              <p className="field__hint">Only approve a code you just started yourself. You can revoke it below at any time.</p>
              <div className="connect-actions">
                <button type="button" className="button button--primary" onClick={() => void approve()} disabled={approving}>
                  <ShieldCheck size={16} /> {approving ? "Approving…" : "Approve"}
                </button>
                <button type="button" className="button button--secondary" onClick={() => setReview(null)} disabled={approving}>Cancel</button>
              </div>
            </div>
          ) : (
            <form className="connect-code" onSubmit={startReview}>
              <label className="field" htmlFor={codeId}>
                <span className="field__label">Code from your terminal</span>
                <input
                  id={codeId}
                  className="connect-code__input"
                  value={code}
                  onChange={(event) => setCode(event.target.value.toUpperCase())}
                  onBlur={() => setCode((current) => normalizeDeviceCode(current))}
                  placeholder="ABCD-EFGH"
                  maxLength={12}
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  disabled={!available}
                />
              </label>
              <button type="submit" className="button button--primary" disabled={approving || !available || !codeIsComplete(code)}>
                {approving ? "Checking…" : "Review"}
              </button>
            </form>
          )}
          {reviewError && <p className="form-error" role="alert">{reviewError}</p>}
        </section>

        <section className="profile-card connect-grid__wide" aria-labelledby="connect-mcp">
          <div className="section-heading section-heading--compact">
            <div>
              <h2 id="connect-mcp"><Bot size={18} aria-hidden="true" /> 3. Add Wanderer to your assistant</h2>
              <p className="quiet-note">
                Local assistants run <code>wanderer mcp</code> on your computer after you sign in. <code>wanderer mcp install</code> writes
                the config for Claude, Claude Code, Cursor or Codex with the full path to the binary.
              </p>
            </div>
          </div>
          <div className="snippet-grid">
            <Snippet id="snippet-claude-code" title="Claude Code" text={CLAUDE_CODE_SNIPPET} copied={copied === "claude-code"} onCopy={() => void copy("claude-code", CLAUDE_CODE_SNIPPET, "Command copied")} />
            <Snippet id="snippet-stdio" title="Local MCP config (JSON)" text={STDIO_SNIPPET} copied={copied === "stdio"} onCopy={() => void copy("stdio", STDIO_SNIPPET, "Config copied")} />
            <Snippet id="snippet-remote" title="Remote MCP for bots" text={REMOTE_SNIPPET} copied={copied === "remote"} onCopy={() => void copy("remote", REMOTE_SNIPPET, "Config copied")} />
          </div>
          <p className="field__hint">
            Remote MCP lives at <code>{REMOTE_URL}</code>. Hosted bots with no terminal send a bot token from step 4 as the bearer token.
          </p>
        </section>

        {available && (
          <section className="profile-card" aria-labelledby="connect-bot">
            <div className="section-heading section-heading--compact">
              <div>
                <h2 id="connect-bot"><KeyRound size={18} aria-hidden="true" /> 4. Create a bot token</h2>
                <p className="quiet-note">For a bot or server that can't open a browser. It acts as you.</p>
              </div>
            </div>
            {created ? (
              <div className="token-reveal" role="status">
                <p><strong>{created.name}</strong> · {scopeLabel(created.scope)}</p>
                <div className="copy-field">
                  <input value={created.token} readOnly aria-label={`Token for ${created.name}`} onFocus={(event) => event.target.select()} spellCheck={false} />
                  <button type="button" className="button button--ink button--small" onClick={() => void copy("token", created.token, "Token copied")}>
                    {copied === "token" ? <Check size={14} /> : <Copy size={14} />}
                    {copied === "token" ? "Copied" : "Copy"}
                  </button>
                </div>
                <p className="token-reveal__warning">
                  You won't see this token again. Store it somewhere safe now; if you lose it, revoke it and create a new one.
                </p>
                <button type="button" className="button button--secondary button--small" onClick={() => setCreated(null)}>
                  I've saved it
                </button>
              </div>
            ) : (
              <form className="profile-form" onSubmit={createBot}>
                <label className="field" htmlFor={botNameId}>
                  <span className="field__label">Name</span>
                  <input id={botNameId} value={botName} onChange={(event) => setBotName(event.target.value)} placeholder="Trip bot" maxLength={80} autoComplete="off" />
                </label>
                <label className="check-row check-row--privacy">
                  <input type="checkbox" checked={botReadOnly} onChange={(event) => setBotReadOnly(event.target.checked)} />
                  <span className="check-row__mark" aria-hidden="true"><Check size={14} /></span>
                  <span>
                    <strong>Read only</strong>
                    <small>The bot can look at your trips but can't change them. Turn off to let it edit.</small>
                  </span>
                </label>
                {botError && <p className="form-error" role="alert">{botError}</p>}
                <div className="profile-form__actions">
                  <button type="submit" className="button button--primary" disabled={creating || !loaded}>
                    <KeyRound size={16} /> {creating ? "Creating…" : "Create token"}
                  </button>
                </div>
              </form>
            )}
          </section>
        )}

        {available && (
          <section className="profile-card" aria-labelledby="connect-list">
            <div className="section-heading section-heading--compact">
              <div>
                <h2 id="connect-list"><ShieldCheck size={18} aria-hidden="true" /> Connected</h2>
                <p className="quiet-note">Revoking cuts access straight away.</p>
              </div>
            </div>
            {!loaded ? (
              <PageLoader label="Loading connections" />
            ) : listError ? (
              <div className="connect-list-error">
                <p className="form-error" role="alert">{listError}</p>
                <button
                  type="button"
                  className="button button--secondary button--small"
                  onClick={() => {
                    setLoaded(false);
                    void load();
                  }}
                >
                  Try again
                </button>
              </div>
            ) : (
              <>
                <TokenGroup title="Computers" empty="No computers yet." tokens={computers} onRevoke={setPendingRevoke} />
                <TokenGroup title="Bot tokens" empty="No bot tokens yet." tokens={bots} onRevoke={setPendingRevoke} />
              </>
            )}
          </section>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(pendingRevoke)}
        onClose={() => setPendingRevoke(null)}
        onConfirm={revoke}
        title={pendingRevoke?.kind === "bot" ? "Revoke this bot token?" : "Disconnect this computer?"}
        message={pendingRevoke ? `${pendingRevoke.name} will stop working right away. You can connect it again later with a new ${pendingRevoke.kind === "bot" ? "token" : "wanderer login"}.` : ""}
        confirmLabel="Revoke"
        destructive
        busy={revoking}
      />
    </div>
  );
}

function TokenGroup({ title, empty, tokens, onRevoke }: { title: string; empty: string; tokens: DeviceToken[]; onRevoke: (token: DeviceToken) => void }) {
  return (
    <div className="token-group">
      <h3>{title}</h3>
      {tokens.length === 0 ? (
        <p className="quiet-note">{empty}</p>
      ) : (
        <ul className="token-list">
          {tokens.map((token) => (
            <li className="token-row" key={token.id}>
              <span className="token-row__icon" aria-hidden="true">{token.kind === "bot" ? <Bot size={16} /> : <Laptop size={16} />}</span>
              <span className="token-row__copy">
                <strong>{token.name}</strong>
                <small>{scopeLabel(token.scope)} · Added {tokenTime(token.created_at)} · Last used {tokenTime(token.last_used)}</small>
              </span>
              <button type="button" className="button button--danger-quiet button--small" onClick={() => onRevoke(token)} aria-label={`Revoke ${token.name}`}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
