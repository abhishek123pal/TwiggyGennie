import { useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

type Cart = {
  restaurant_id: string | null;
  version: number;
  cart_hash: string;
  items: Array<{
    dish_id: string;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>;
  total: number;
  eta_source: string;
};

type ChatMessage = { role: "user" | "assistant"; content: string };
type ToolTrace = {
  tool_name: string;
  args: unknown;
  status: "success" | "error";
  latency_ms: number;
};
type PendingConfirmation = {
  confirmation_id: string;
  total_amount: number;
};

async function request<T>(
  path: string,
  init: RequestInit = {},
  token?: string,
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set("Content-Type", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(path, { ...init, headers, credentials: "include" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? `HTTP_${response.status}`);
  }
  return response.json() as Promise<T>;
}

function App() {
  const [token, setToken] = useState("");
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [city, setCity] = useState("Bengaluru");
  const [diet, setDiet] = useState("veg");
  const [budget, setBudget] = useState("1000");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [traces, setTraces] = useState<ToolTrace[]>([]);
  const [cart, setCart] = useState<Cart | null>(null);
  const [threadId, setThreadId] = useState("");
  const [draft, setDraft] = useState("");
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingConfirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  async function refreshCart(authToken = token) {
    if (!authToken) return;
    setCart(await request<Cart>("/api/cart", {}, authToken));
  }

  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setNotice("");
    try {
      const body = mode === "signup"
        ? { email, password, city, diet, budget: Number(budget), allergens: [] }
        : { email, password };
      const result = await request<{ token: string }>(
        `/api/auth/${mode}`,
        { method: "POST", body: JSON.stringify(body) },
      );
      setToken(result.token);
      setNotice("");
      await refreshCart(result.token);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Authentication failed");
    }
  }

  function handleSseEvent(eventText: string, assistantIndex: number) {
    const lines = eventText.split(/\r?\n/);
    const eventName = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
    const dataText = lines.filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart()).join("\n");
    if (!eventName || !dataText) return;

    let data: Record<string, unknown>;
    try {
      data = JSON.parse(dataText) as Record<string, unknown>;
    } catch {
      setNotice("The chat stream returned invalid event data.");
      return;
    }

    if (eventName === "meta" && typeof data.thread_id === "string") {
      setThreadId(data.thread_id);
    } else if (eventName === "text" && typeof data.text === "string") {
      setMessages((current) => current.map((item, index) =>
        index === assistantIndex ? { ...item, content: item.content + data.text } : item));
    } else if (eventName === "tool_call") {
      setTraces((current) => [...current, {
        tool_name: String(data.tool_name ?? "unknown"),
        args: data.args,
        status: data.status === "success" ? "success" : "error",
        latency_ms: Number(data.latency_ms ?? 0),
      }]);
      void refreshCart();
    } else if (eventName === "confirmation") {
      setPendingConfirmation({
        confirmation_id: String(data.confirmation_id),
        total_amount: Number(data.total_amount),
      });
    } else if (eventName === "error") {
      setNotice(String(data.error ?? "CHAT_FAILED"));
    } else if (eventName === "done") {
      void refreshCart();
    }
  }

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || busy || !token) return;
    setDraft("");
    setBusy(true);
    setNotice("");
    setMessages((current) => [...current, { role: "user", content: text }, { role: "assistant", content: "" }]);
    const assistantIndex = messages.length + 1;
    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        credentials: "include",
        body: JSON.stringify({ message: text, ...(threadId ? { thread_id: threadId } : {}) }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? `HTTP_${response.status}`);
      }
      if (!response.body) throw new Error("CHAT_STREAM_MISSING");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() ?? "";
        for (const eventText of events) handleSseEvent(eventText, assistantIndex);
      }
      if (buffer.trim()) handleSseEvent(buffer, assistantIndex);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "CHAT_FAILED");
    } finally {
      setBusy(false);
      await refreshCart();
    }
  }

  async function removeItem(dishId: string) {
    try {
      setCart(await request<Cart>(
        `/api/cart/items/${encodeURIComponent(dishId)}`,
        { method: "DELETE" },
        token,
      ));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "CART_UPDATE_FAILED");
    }
  }

  async function confirmHighValue() {
    if (!pendingConfirmation) return;
    try {
      await request(
        `/api/confirmations/${encodeURIComponent(pendingConfirmation.confirmation_id)}/confirm-high-value`,
        { method: "POST", body: "{}" },
        token,
      );
      setPendingConfirmation(null);
      setNotice("High-value confirmation recorded. You can now explicitly ask Twiggy Genie to place the order.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "CONFIRMATION_FAILED");
    }
  }

  function signOut() {
    setToken("");
    setCart(null);
    setMessages([]);
    setTraces([]);
    setThreadId("");
    setPendingConfirmation(null);
  }

  if (!token) {
    return (
      <main className="auth-page">
        <section className="auth-card">
          <div className="brand-mark">tg</div>
          <p className="eyebrow">YOUR FOOD, YOUR RULES</p>
          <h1>Meet Twiggy Genie.</h1>
          <p className="muted">A thoughtful food companion that keeps your preferences and order confirmations in your hands.</p>
          <form onSubmit={authenticate} className="auth-form">
            {mode === "signup" && (
              <>
                <label>City<input value={city} onChange={(event) => setCity(event.target.value)} required /></label>
                <div className="form-row">
                  <label>Diet
                    <select value={diet} onChange={(event) => setDiet(event.target.value)}>
                      <option value="veg">Vegetarian</option>
                      <option value="jain">Jain</option>
                      <option value="eggetarian">Eggetarian</option>
                      <option value="nonveg">Non-vegetarian</option>
                    </select>
                  </label>
                  <label>Budget (₹)<input type="number" min="0" value={budget} onChange={(event) => setBudget(event.target.value)} required /></label>
                </div>
              </>
            )}
            <label>Email<input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required /></label>
            <label>Password<input type="password" autoComplete={mode === "signup" ? "new-password" : "current-password"} value={password} onChange={(event) => setPassword(event.target.value)} minLength={mode === "signup" ? 8 : undefined} required /></label>
            <button className="primary-button" type="submit">{mode === "signup" ? "Create account" : "Sign in"} <span>→</span></button>
          </form>
          {notice && <p className="notice" role="status">{notice}</p>}
          <button className="text-button" onClick={() => setMode(mode === "login" ? "signup" : "login")}>
            {mode === "login" ? "New here? Create an account" : "Already have an account? Sign in"}
          </button>
          <p className="privacy-note">Your bearer token stays in memory for this tab only. It is never saved to local storage.</p>
        </section>
      </main>
    );
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#"><span className="brand-mark">tg</span><span>Twiggy <b>Genie</b></span></a>
        <div className="top-actions"><span className="secure-label"><i /> Secure session</span><button className="text-button" onClick={signOut}>Sign out</button></div>
      </header>
      <div className="workspace">
        <section className="chat-column">
          <div className="welcome">
            <p className="eyebrow">A LITTLE MORE THOUGHTFUL</p>
            <h1>What sounds good?</h1>
            <p className="muted">Tell me what you're craving. I'll keep your diet, allergens, and budget in mind.</p>
          </div>
          <div className="conversation" aria-live="polite">
            {messages.length === 0 && (
              <div className="suggestions">
                {["Find a light Jain lunch", "Something vegetarian under ₹300", "Show my cart"].map((item) =>
                  <button key={item} onClick={() => setDraft(item)}>{item}<span>↗</span></button>)}
              </div>
            )}
            {messages.map((item, index) => (
              <article className={`message ${item.role}`} key={`${index}-${item.role}`}>
                <span className="message-label">{item.role === "user" ? "YOU" : "GENIE"}</span>
                <p>{item.content || (busy && index === messages.length - 1 ? <span className="typing">Thinking<span>.</span><span>.</span><span>.</span></span> : "")}</p>
              </article>
            ))}
            {pendingConfirmation && (
              <aside className="consent-card">
                <div><span className="consent-icon">!</span><div><b>Out-of-band confirmation needed</b><p>This preview is ₹{pendingConfirmation.total_amount.toLocaleString("en-IN")}, above ₹2,000.</p></div></div>
                <button className="primary-button" onClick={() => void confirmHighValue()}>Confirm high-value order <span>→</span></button>
                <small>This confirms consent only. You must still explicitly ask to place the order.</small>
              </aside>
            )}
          </div>
          <form className="composer" onSubmit={sendMessage}>
            <input aria-label="Message Twiggy Genie" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Tell me what you're craving..." disabled={busy} />
            <button className="send-button" type="submit" disabled={busy || !draft.trim()} aria-label="Send message">↑</button>
          </form>
          <p className="composer-hint">Genie can make mistakes. Check your cart and confirm before ordering.</p>
        </section>
        <aside className="side-column">
          <section className="panel cart-panel">
            <div className="panel-heading"><div><p className="eyebrow">YOUR ORDER</p><h2>Live cart</h2></div><button className="icon-button" onClick={() => void refreshCart()} title="Refresh cart">↻</button></div>
            {cart ? (
              <>
                {cart.items.length === 0 ? <p className="empty-state">Your cart is waiting for something delicious.</p> : (
                  <ul className="cart-items">
                    {cart.items.map((item) => (
                      <li key={item.dish_id}>
                        <div className="dish-initial">{item.name.slice(0, 1)}</div>
                        <div className="dish-info"><b>{item.name}</b><span>{item.quantity} × ₹{item.unit_price.toLocaleString("en-IN")}</span></div>
                        <strong>₹{item.line_total.toLocaleString("en-IN")}</strong>
                        <button className="remove-button" onClick={() => void removeItem(item.dish_id)} aria-label={`Remove ${item.name}`}>×</button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="cart-total"><span>Total</span><b>₹{cart.total.toLocaleString("en-IN")}</b></div>
                <dl className="cart-meta">
                  <div><dt>Version</dt><dd>{cart.version}</dd></div>
                  <div><dt>ETA source</dt><dd>{cart.eta_source.replaceAll("_", " ")}</dd></div>
                </dl>
                <p className="hash-label">Cart hash <code>{cart.cart_hash}</code></p>
              </>
            ) : <p className="empty-state">Loading your cart…</p>}
          </section>
          <section className="panel trace-panel">
            <div className="panel-heading"><div><p className="eyebrow">WHAT I'M DOING</p><h2>Tool activity</h2></div><span className="trace-count">{traces.length}</span></div>
            {traces.length === 0 ? <p className="empty-state">Tool calls and timings will appear here.</p> : (
              <ol className="trace-list">
                {traces.slice().reverse().map((trace, index) => (
                  <li key={`${trace.tool_name}-${index}`}>
                    <div className="trace-top"><b>{trace.tool_name}</b><span className={`status ${trace.status}`}>{trace.status}</span></div>
                    <code>{JSON.stringify(trace.args)}</code>
                    <small>{trace.latency_ms} ms</small>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </aside>
      </div>
      {notice && <div className="toast" role="status"><span>{notice}</span><button onClick={() => setNotice("")}>×</button></div>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
