"use client";

import { useEffect, useRef, useState, type MouseEvent } from "react";
import { z } from "zod";
import { Alert, buttonClass } from "@/app/_components/ui";

const statusSchema = z.object({ open: z.boolean(), prompts: z.array(z.string()) });
type Input = { kind: "click"; x: number; y: number } | { kind: "text"; text: string } | { kind: "key"; key: "Enter" | "Backspace" | "Tab" | "Escape" };

const title = (prompts: readonly string[]) =>
  prompts.includes("mfa") ? "Discord wants your two-factor code" : "Discord wants a captcha";

/**
 * When an agent's action made Discord ask this account's client for a
 * captcha or two-factor code, shows that client live so the user can answer
 * it: clicks and typing go to the client's page. Polls only while visible.
 */
export function ClientPrompt({ accountId }: { accountId: string }) {
  const [prompts, setPrompts] = useState<readonly string[]>([]);
  const [frame, setFrame] = useState(0);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const image = useRef<HTMLImageElement>(null);
  const query = new URLSearchParams({ id: accountId }).toString();

  useEffect(() => {
    const controller = new AbortController();
    const poll = async () => {
      if (document.hidden) return;
      try {
        const response = await fetch(`/api/discord/client?${query}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok) return;
        const parsed = statusSchema.safeParse(await response.json());
        if (parsed.success) setPrompts(parsed.data.prompts);
      } catch {
        /* Retried at the next poll. */
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 4_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [query]);

  const showing = prompts.length > 0;
  useEffect(() => {
    if (!showing) return;
    const timer = setInterval(() => setFrame((value) => value + 1), 700);
    return () => clearInterval(timer);
  }, [showing]);

  if (!showing) return null;

  const send = async (input: Input) => {
    setError(null);
    try {
      const response = await fetch("/api/discord/client", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId, input }),
      });
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        const parsed = z.object({ error: z.string() }).safeParse(body);
        setError(parsed.success ? parsed.data.error : "Could not reach the Discord client. Try again.");
      }
    } catch {
      setError("Could not reach discord-mcp. Check your connection, then retry.");
    }
  };
  const click = (event: MouseEvent<HTMLImageElement>) => {
    const element = image.current;
    if (element === null || element.clientWidth === 0) return;
    const scale = element.naturalWidth / element.clientWidth;
    void send({ kind: "click", x: Math.round(event.nativeEvent.offsetX * scale), y: Math.round(event.nativeEvent.offsetY * scale) });
  };

  return (
    <div className="flex flex-col gap-3 border-t border-border p-4">
      <Alert tone="warning">
        {title(prompts)} before an agent&apos;s action can finish. Answer it in your Discord client below; the action then
        finishes by itself.
      </Alert>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        ref={image}
        src={`/api/discord/client?${query}&frame=1&n=${frame}`}
        alt="Your Discord client, live. Click to interact."
        className="w-full cursor-pointer rounded-lg border border-border"
        onClick={click}
      />
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (text === "") return;
          void send({ kind: "text", text }).then(() => setText(""));
        }}
      >
        <input
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="Type into the focused field"
          autoComplete="off"
          className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 py-2 text-sm"
        />
        <button type="submit" className={buttonClass("secondary")}>
          Type
        </button>
        {(["Enter", "Backspace", "Tab"] as const).map((key) => (
          <button key={key} type="button" className={buttonClass("ghost")} onClick={() => void send({ kind: "key", key })}>
            {key}
          </button>
        ))}
      </form>
      {error ? <Alert tone="danger">{error}</Alert> : null}
    </div>
  );
}
