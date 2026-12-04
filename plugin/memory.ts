/**
 * OpenCode V2 plugin for the persistent memory engine.
 * Automatic retrieval: on each prompt it asks the local CLI for compact, relevant
 * memories and injects them as additional system context.
 * Automatic learning: when a turn ends it sends the collected prompt/tool transcript
 * to the local CLI's heuristic learner. Everything fails open.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CLI = "E:\\OpenCodeData\\memory\\engine\\src\\cli.js";
const FINALIZER = "E:\\OpenCodeData\\memory\\engine\\src\\finalize-session.js";
const LOG_DIR = "E:\\OpenCodeData\\memory\\logs\\sessions";
const HIDDEN = { windowsHide: true } as const;

// OpenCode runs plugins from its native CLI process, where process.execPath is
// opencode.exe, not node. Spawning that binary with our CLI path makes OpenCode
// print help instead of executing the command. Always resolve a real node binary.
function nodeBinary(): string {
  const override = process.env.HARNESS_NODE_BIN;
  if (override) return override;
  const exe = String(process.execPath || "");
  return /opencode/i.test(exe) ? "node" : exe;
}

function run(args: string[], stdin?: string, timeout = 30000): Promise<string> {
  return new Promise((done) => {
    let child;
    try {
      child = spawn(nodeBinary(), [CLI, ...args], { ...HIDDEN, stdio: ["pipe", "pipe", "ignore"] });
    } catch { done(""); return; }
    let out = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} done(""); }, timeout);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (out += d));
    child.on("error", () => { clearTimeout(timer); done(""); });
    child.on("close", () => { clearTimeout(timer); done(out); });
    child.stdin.on("error", () => {});
    if (stdin) child.stdin.write(stdin);
    child.stdin.end();
  });
}

// Append one line to the durable, append-only transcript (single source of truth in CLI).
// Returns a structured result so callers can detect a failed write instead of
// silently losing it. seq is the authoritative durable sequence of the line.
type AppendResult = { ok: boolean; seq: number; duplicate?: boolean };
function durableAppend(sessionId: string, rec: Record<string, unknown>): Promise<AppendResult> {
  return run(["transcript-append"], JSON.stringify({ session_id: sessionId, ...rec }), 8000)
    .then((out) => {
      try {
        const j = JSON.parse(out.trim().split("\n").pop() || "{}");
        if (j.ok !== true) console.error(`[opencode-memory] durable append failed for ${sessionId}: ${out.slice(0, 200)}`);
        return { ok: j.ok === true, seq: Number(j.seq || 0), duplicate: j.duplicate === true };
      } catch {
        console.error(`[opencode-memory] durable append unreadable for ${sessionId}`);
        return { ok: false, seq: 0 };
      }
    });
}

const setupV2 = async (ctx: any) => {
  const directory: string = ctx.location?.directory ?? ctx.location?.path ?? process.cwd();
  // Startup recovery (idempotent, rate-limited server-side). Never blocks interaction.
  void run(["automation-recover-if-due"]);
  const contexts = new Map<string, string>();
  const transcripts = new Map<string, string[]>();
  const toolStart = new Map<string, number>();
  const toolSignatures = new Map<string, string[]>();
  const endTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const processedSeq = new Map<string, number>();
  // Per-session append chain. Serializes durable writes for one session (preserving
  // order and preventing seq collisions) while different sessions stay independent.
  // Turn-end automation awaits this chain before reading the transcript, so it can
  // never observe a partially persisted session as complete.
  const pendingAppends = new Map<string, Promise<AppendResult[]>>();
  const pendingCaptures = new Map<string, Promise<void>>();
  const APPEND_WAIT_MS = Math.max(10000, Number(process.env.HARNESS_APPEND_WAIT_MS || 20000));
  const COALESCE_MS = Math.max(1000, Number(process.env.HARNESS_END_COALESCE_MS || 4000));
  const SETTLE_MS = Math.max(1000, Number(process.env.HARNESS_SETTLE_MS || 3000));
  const MAX_SETTLE_CHECKS = Math.max(1, Number(process.env.HARNESS_MAX_SETTLE_CHECKS || 20));
  const settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const trackedSessions = new Set<string>();
  let stopped = false;

  // Plugin teardown runs while the OpenCode process is still alive. A synchronous
  // finalizer keeps it alive until the complete transcript has been processed,
  // which is more reliable than a detached child on Windows (job-object cleanup
  // kills descendants as soon as the parent command exits).
  function spawnFinalizer(id: string, dir: string) {
    try {
      execFileSync(nodeBinary(), [FINALIZER, id, dir], {
        ...HIDDEN, timeout: 60000, stdio: "ignore",
      });
    } catch (e) {
      console.error(`[opencode-memory] finalizer failed for ${id}: ${String(e).slice(0, 200)}`);
    }
  }

  function trackAppend(id: string, rec: Record<string, unknown>): Promise<AppendResult[]> {
    const prev = pendingAppends.get(id) || Promise.resolve([] as AppendResult[]);
    const next = prev.then(async (acc) => [...acc, await durableAppend(id, rec)]);
    pendingAppends.set(id, next);
    // Drop only this settled chain; a newer chain (if any) is left untouched.
    void next.then(
      () => { if (pendingAppends.get(id) === next) pendingAppends.delete(id); },
      () => { if (pendingAppends.get(id) === next) pendingAppends.delete(id); },
    );
    return next;
  }

  function eventText(value: unknown): string {
    if (typeof value === "string") return value.slice(0, 8000);
    if (Array.isArray(value)) return value.filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text).join("\n").slice(0, 8000);
    return "";
  }

  function captureAssistant(id: string, event?: any): Promise<void> {
    const previous = pendingCaptures.get(id) || Promise.resolve();
    const next = previous.then(async () => {
      const messageId = event?.assistantMessageID ?? event?.messageID ?? event?.message?.id ?? event?.step?.messageID;
      const answer = [event?.text, event?.content, event?.message?.content].map(eventText).find((t) => t.trim());
      const args = ["assistant-text", "--session", id];
      if (typeof messageId === "string" && messageId) args.push("--message", messageId);
      let messages: Array<{ message_id?: string; text: string }> = [];
      try {
        const parsed = JSON.parse((await run(args, undefined, 8000)).trim());
        if (Array.isArray(parsed.messages)) messages = parsed.messages;
      } catch { /* event text remains usable if the original DB is unavailable */ }
      if (answer) messages = [{ message_id: messageId || messages.at(-1)?.message_id, text: answer }];
      for (const message of messages) {
        if (typeof message.text !== "string" || !message.text.trim()) continue;
        const results = await trackAppend(id, { role: "ASSISTANT", text: message.text,
          source_message_id: message.message_id, dedupe_assistant: true, kind: "agent_reasoning", language: "unknown" });
        const appended = results.at(-1);
        if (appended?.ok && !appended.duplicate) {
          transcripts.set(id, [...(transcripts.get(id) || []), `ASSISTANT: ${message.text.slice(0, 800)}`].slice(-40));
        }
      }
    }).catch(() => {});
    pendingCaptures.set(id, next);
    void next.then(() => { if (pendingCaptures.get(id) === next) pendingCaptures.delete(id); });
    return next;
  }

  async function flushAppends(id: string): Promise<AppendResult[]> {
    const pending = pendingAppends.get(id);
    if (!pending) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<AppendResult[]>((_, reject) => {
          timer = setTimeout(() => reject(new Error("append flush timed out")), APPEND_WAIT_MS);
        }),
      ]);
    } catch (e) {
      console.error(`[opencode-memory] append flush failed for ${id}: ${String(e).slice(0, 200)}`);
      return [{ ok: false, seq: 0 }];
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Recover assistant messages and flush writes before passing the snapshot to the existing pipeline.
  async function runTurnEndFor(id: string, directory: string): Promise<number | null> {
    try {
      if (stopped) return null;
      await captureAssistant(id);
      const appends = await flushAppends(id);
      if (stopped) return null;
      const failedWrites = appends.filter((a) => !a.ok).length;
      if (failedWrites > 0) {
        console.error(`[opencode-memory] ${failedWrites} durable append(s) failed for ${id}; in-memory transcript still processed`);
      }

      const inMemory = transcripts.get(id) || [];
      const seq = inMemory.length;
      if (!seq || seq <= (processedSeq.get(id) || 0)) return null;

      const out = await run(["automate", "--session", id, "--project", directory, "--stdin",
        "--seq", String(seq)], inMemory.join("\n"), 120000);
      let parsed: any = null;
      try { parsed = JSON.parse(out.trim().split("\n").pop() || "{}"); } catch { /* keep raw for report */ }
      if (parsed?.ok || parsed?.duplicate) {
        processedSeq.set(id, seq);
        // Phase E: if the host exposes the documented synthetic-message API,
        // deliver the concise learning summary immediately. Feature-detect so
        // older hosts fall back to the next-prompt summary path.
        try {
          if (typeof (ctx as any).session?.synthetic === "function" && parsed?.report?.summary?.text) {
            await (ctx as any).session.synthetic({ sessionID: id, text: parsed.report.summary.text });
            if (parsed.report.report_id) {
              await run(["learning-summary-ack", "--project", directory, "--report", String(parsed.report.report_id)]);
            }
          }
        } catch { /* immediate messaging is optional */ }
        return seq;
      }
      console.error(`[opencode-memory] turn-end automation failed for ${id}: ${out.slice(0, 300)}`);
      return null;
    } catch (e) {
      console.error(`[opencode-memory] turn-end automation error for ${id}: ${String(e).slice(0, 200)}`);
      return null;
    }
  }

  // The tool hook fires for every executed tool, including the last one, and is
  // more reliable than session.idle/execution events in short-lived CLI sessions.
  // Debounce it so a burst of tool calls produces one turn-end; the settling loop
  // still runs again if more lines arrive afterwards.
  function scheduleTurnEnd(id: string, directory: string) {
    if (stopped) return;
    const prior = endTimers.get(id);
    if (prior) clearTimeout(prior);
    const timer = setTimeout(async () => {
      endTimers.delete(id);
      await runTurnEndFor(id, directory);
      scheduleSettleCheck(id, directory, 0);
    }, COALESCE_MS);
    endTimers.set(id, timer);
  }

  // session.execution.* fires per step, so the first turn-end is not proof the
  // session is finished. Re-check the in-memory transcript after a bounded
  // settling window and run again whenever new lines appeared. The last run sees
  // the complete tool trajectory; earlier provisional runs are superseded by the
  // engine when a higher sequence completes.
  function scheduleSettleCheck(id: string, directory: string, attempts: number) {
    if (stopped || attempts >= MAX_SETTLE_CHECKS) return;
    const prior = settleTimers.get(id);
    if (prior) clearTimeout(prior);
    const timer = setTimeout(async () => {
      settleTimers.delete(id);
      await runTurnEndFor(id, directory);
      scheduleSettleCheck(id, directory, attempts + 1);
    }, SETTLE_MS);
    settleTimers.set(id, timer);
  }

  try {
    await ctx.session.hook("prompt", async (e: any) => {
      const id: string = e.sessionID;
      trackedSessions.add(id);
      const text: string = e.prompt?.text ?? "";
      transcripts.set(id, [...(transcripts.get(id) || []), `USER: ${text}`]);
      void trackAppend(id, { role: "USER", text, kind: "user_statement", language: "unknown" });
      const budget = process.env.HARNESS_CONTEXT_BUDGET || "2500";
      const out = await run(["context-package", "--session", id, "--project", directory,
        "--prompt", text.slice(0, 2000), "--budget", budget]);
      if (out.trim()) contexts.set(id, out.trim());
      // Phase E: make a concise prior-task learning summary eligible for the
      // next prompt. Acknowledge only after it has been added to the context.
      try {
        const sumOut = await run(["learning-summary", "--project", directory]);
        const sum = JSON.parse(sumOut.trim().split("\n").pop() || "{}");
        if (sum?.summary) {
          const prior = contexts.get(id) || "";
          contexts.set(id, `${prior}\n${sum.summary}`.trim());
          if (sum.report_id) {
            await run(["learning-summary-ack", "--project", directory, "--report", String(sum.report_id)]);
          }
        }
      } catch { /* summary is optional; never block the prompt */ }
    });
  } catch {}

  try {
    await ctx.session.hook("context", (e: any) => {
      const extra = contexts.get(e.sessionID);
      if (extra && Array.isArray(e.system)) {
        e.system.push({ type: "text", text: `Relevant memory (retrieved automatically):\n${extra}` });
      }
    });
  } catch {}

  try {
    await ctx.tool.hook("execute.before", async (e: any) => {
      toolStart.set(String(e.id ?? `${e.sessionID}:${e.tool}:${Date.now()}`), Date.now());
    });
  } catch {}

  try {
    await ctx.tool.hook("execute.after", async (e: any) => {
      const id: string = e.sessionID;
      trackedSessions.add(id);
      const okRun = e.status === "completed";
      const content = okRun ? e.result?.content : e.error?.message;
      const text = typeof content === "string" ? content : Array.isArray(content)
        ? content.map((c: any) => c?.text ?? "").join(" ")
        : String(content ?? "");
      if (text) {
        transcripts.set(id, [...(transcripts.get(id) || []), `TOOL ${e.tool}: ${text.slice(0, 600)}`].slice(-40));
        void trackAppend(id, { role: "TOOL", text, tool: String(e.tool), kind: "technical_knowledge", language: "unknown" });
      }

      // Only record measurements the harness actually exposes.
      const key = String(e.id ?? `${id}:${e.tool}:${Date.now()}`);
      const started = toolStart.get(key);
      toolStart.delete(key);
      const duration = started !== undefined ? Math.max(0, Date.now() - started) : 0;
      const exit = typeof e.result?.metadata?.exit === "number" ? e.result.metadata.exit : undefined;
      const isError = !okRun || (exit !== undefined && exit !== 0);
      const sig = `${e.tool}:${JSON.stringify(e.input ?? {}).slice(0, 300)}`;
      const prior = toolSignatures.get(id) || [];
      const retryOf = prior.includes(sig) ? prior[prior.length - 1] : undefined;
      toolSignatures.set(id, [...prior.slice(-19), sig]);
      if (duration > 0 || exit !== undefined || isError) {
        const args = ["observe", "--session", id, "--project", directory, "--tool", String(e.tool),
          "--ms", String(duration), "--error", isError ? "1" : "0"];
        if (exit !== undefined) args.push("--exit", String(exit));
        if (retryOf) args.push("--retry-of", retryOf);
        await run(args);
      }
      // The tool hook is the reliable "work happened here" signal. Debounce a
      // turn-end from it; if more tools follow, later calls reset the timer and
      // the settling loop processes the accumulated transcript again.
      scheduleTurnEnd(id, directory);
    });
  } catch {}

  const controller = new AbortController();
  (async () => {
    try {
      for await (const ev of ctx.event.subscribe({ signal: controller.signal })) {
        const t: string = ev?.type ?? "";
        const p = ev?.properties ?? ev?.data ?? ev;
        const id: string = p?.sessionID;
        if (stopped || !id || !trackedSessions.has(id)) continue;
        if (t === "session.step.ended") {
          await captureAssistant(id, p);
          scheduleTurnEnd(id, directory);
        }
        if (t === "session.idle" || t.startsWith("session.execution.")) {
          // Coalesce rapid signals, then hand off to the bounded settling loop.
          // A single execution signal is not proof the session is finished, so the
          // loop re-checks the durable seq and runs again whenever new lines arrive.
          const prior = endTimers.get(id);
          if (prior) clearTimeout(prior);
          const timer = setTimeout(async () => {
            endTimers.delete(id);
            await runTurnEndFor(id, directory);
            scheduleSettleCheck(id, directory, 0);
          }, COALESCE_MS);
          endTimers.set(id, timer);
        }
      }
    } catch {}
  })();

  return async () => {
    stopped = true;
    for (const timer of endTimers.values()) clearTimeout(timer);
    endTimers.clear();
    for (const timer of settleTimers.values()) clearTimeout(timer);
    settleTimers.clear();
    controller.abort();
    // Recover the last assistant answer before the existing finalizer reads the durable transcript.
    for (const id of trackedSessions) {
      await captureAssistant(id);
      await flushAppends(id);
      spawnFinalizer(id, directory);
    }
    trackedSessions.clear();
  };
};

export default { id: "opencode-memory", setup: setupV2 };
