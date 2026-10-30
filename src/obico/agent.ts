import { createReadStream, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin, basename as pathBasename } from "node:path";
import WebSocket from "ws";
import { OctoPrintFile, toOctoPrintFile } from "../prusalink/octoprint";
import {
  ObicoAgent,
  ObicoAgentConfig,
  HttpFetcher,
  PrusaLinkCommandDispatcher,
  buildStatusMessage,
  printEndEvent,
  isIdleState,
} from "./types";
import { recordFrameUpload } from "../lib/metrics";
import { PrinterStatus, JobInfo } from "../prusalink/types";
import { FileSizeCache, fileSizeCache } from "../prusalink/file-size-cache";
import {
  PrintStartStore,
  createMemoryPrintStartStore,
} from "./print-start-store";
import { createCircuitBreaker, CircuitState } from "../lib/circuit-breaker";
import { calculateDelay } from "../lib/retry";
import { resilienceConfig } from "../lib/env-config";
import { healthMonitor, circuitBreakerRegistry } from "../lib/health";
import {
  AgentMessage,
  TunnelRequest,
  decodeAgentFrame,
  encodeTunnelResponse,
  handleTunnelRequest,
} from "./tunnel";
import {
  HealthState,
  ErrorEntry,
  ErrorSeverity,
  isReported,
} from "../lib/health-monitor";

// A frame upload that hangs would block the next one; Obico reports the
// status in a short body (e.g. 413), so a prefix is enough for the log.
const FRAME_UPLOAD_TIMEOUT_MS = 15_000;
const FRAME_UPLOAD_ERROR_BODY_CHARS = 200;
// Consecutive failures before the health monitor hears about it.
const FRAME_UPLOAD_FAILURE_THRESHOLD = 3;

class PassthruError extends Error {}

export function createObicoAgent(
  config: ObicoAgentConfig,
  http: HttpFetcher,
  dispatcher: PrusaLinkCommandDispatcher,
  printStartStore: PrintStartStore = createMemoryPrintStartStore(),
  fileSizes: FileSizeCache = fileSizeCache
): ObicoAgent {
  const cb = createCircuitBreaker(resilienceConfig.circuitBreaker);
  circuitBreakerRegistry.set("obico_ws", cb);
  // Own breaker so a failing upload endpoint neither hammers Obico nor trips
  // the WebSocket breaker.
  const frameCb = createCircuitBreaker(resilienceConfig.circuitBreaker);
  circuitBreakerRegistry.set("obico_frames", frameCb);

  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let disconnecting = false;
  let activePrintFileId: number | null = null;
  let lastPrintState: string | null = null;
  let cachedJob: JobInfo | null = null;
  let printStart = printStartStore.load();

  // Start time of the given PrusaLink job: the stored one if the job id matches and
  // its print was not ended yet. Otherwise now (a new print in Obico), but only for a
  // running job — an ATTENTION dialog after a print still reports the finished job,
  // which must not start a phantom print. Persisted so a restarted bridge sends the
  // same value.
  function printStartTsFor(job: JobInfo | null): number | null {
    if (job === null) return null;
    if (printStart?.jobId === job.id && !printStart.ended) return printStart.ts;
    if (job.state !== "PRINTING" && job.state !== "PAUSED") return null;
    printStart = { jobId: job.id, ts: Math.floor(Date.now() / 1000) };
    printStartStore.save(printStart);
    return printStart.ts;
  }

  // Janus signaling — Obico sends {"janus": "<json>"} on the agent WS.
  // We forward to local Janus and send responses back on the same WS.
  let janusWsUrl: string | null = null;
  let janusWs: WebSocket | null = null;
  const janusQueue: string[] = [];

  function ensureJanusWs(): void {
    // A socket that is still connecting flushes the queue once open; opening
    // another one would orphan it.
    if (
      janusWs &&
      (janusWs.readyState === WebSocket.OPEN ||
        janusWs.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    if (!janusWsUrl) return;

    // Handlers use `socket`, not `janusWs`: by the time they fire, `janusWs`
    // may already point to a newer socket.
    const socket = new WebSocket(janusWsUrl, "janus-protocol");
    janusWs = socket;
    socket.on("open", () => {
      console.log(
        "[obico/janus] Local Janus WS open — flushing",
        janusQueue.length,
        "queued messages"
      );
      for (const msg of janusQueue) socket.send(msg);
      janusQueue.length = 0;
    });
    socket.on("message", (data) => {
      // Forward Janus response back to Obico via agent WS
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ janus: data.toString() }));
      }
    });
    socket.on("close", () => {
      console.log("[obico/janus] Local Janus WS closed");
      if (janusWs === socket) janusWs = null;
    });
    socket.on("error", (err) =>
      console.error("[obico/janus] Local Janus WS error:", err.message)
    );
  }

  function handleJanus(jsonStr: string): void {
    ensureJanusWs();
    if (janusWs?.readyState === WebSocket.OPEN) {
      janusWs.send(jsonStr);
    } else {
      janusQueue.push(jsonStr);
    }
  }

  function wsUrl(serverUrl: string): string {
    return serverUrl.replace(/\/$/, "").replace(/^http/, "ws") + "/ws/dev/";
  }

  function apiUrl(serverUrl: string, path: string): string {
    return serverUrl.replace(/\/$/, "") + path;
  }

  let loggedBsonError = false;
  let loggedJsonError = false;
  function logParseErrorOnce(isBinary: boolean, err: unknown): void {
    if (isBinary ? loggedBsonError : loggedJsonError) return;
    if (isBinary) loggedBsonError = true;
    else loggedJsonError = true;
    console.warn(
      `[obico] ignoring undecodable ${isBinary ? "BSON" : "JSON"} frame (further ones are not logged):`,
      (err as Error).message
    );
  }

  let onOpenCallback: (() => void) | null = null;
  let reconnectAttempt = 0;

  function openWebSocket(url: string): void {
    cb.execute(
      () =>
        new Promise<void>((resolve, reject) => {
          ws = new WebSocket(url, {
            headers: { authorization: `bearer ${config.apiKey}` },
          });

          let settled = false;

          ws.on("open", () => {
            console.log("[obico] WebSocket connected to", url);
            reconnectAttempt = 0;
            healthMonitor.setState("obico_ws", HealthState.HEALTHY);
            if (onOpenCallback) onOpenCallback();
            if (!settled) {
              settled = true;
              resolve();
            }
          });

          ws.on("message", (data, isBinary) => {
            let msg: AgentMessage;
            try {
              msg = decodeAgentFrame(data as Buffer, isBinary);
            } catch (err) {
              logParseErrorOnce(isBinary, err);
              return;
            }
            // Bodies can carry signed download URLs and Janus signaling: log keys only.
            if (!isBinary)
              console.log(
                "[obico] ← received keys:",
                Object.keys(msg).join(",")
              );
            if (msg.passthru) handlePassthru(msg.passthru);
            if (Array.isArray(msg.commands)) handleCommands(msg.commands);
            // Obico also sends {"janus": null}; only string payloads are Janus JSON.
            if (typeof msg.janus === "string" && msg.janus)
              handleJanus(msg.janus);
            const tunnel = msg["http.tunnelv2"];
            if (tunnel) {
              handleHttpTunnel(tunnel).catch((e) =>
                console.error("[obico] handleHttpTunnel failed:", e)
              );
            }
          });

          ws.on("close", (code, reason) => {
            console.log(`[obico] WebSocket closed: ${code} ${reason}`);
            ws = null;
            if (!disconnecting) {
              const msg = `WebSocket closed (code ${code})`;
              healthMonitor.setState("obico_ws", HealthState.RECOVERING);
              healthMonitor.pushError("obico_ws", msg, ErrorSeverity.WARN);
              healthMonitor.incrementRestarts("obico_ws");
              scheduleReconnect(url);
            }
            if (!settled) {
              settled = true;
              reject(new Error(`WebSocket closed before open (code ${code})`));
            }
          });

          ws.on("error", (err) => {
            console.error("[obico] WebSocket error:", err.message);
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
        })
    ).catch(() => {
      // CB open or initial connect failed — close handler only fires if ws was
      // created. If CB rejected before ws was created, schedule reconnect here.
      if (!disconnecting) scheduleReconnect(url);
    });
  }

  function scheduleReconnect(url: string): void {
    // At most one pending reconnect: close handler and catch may both call this.
    if (reconnectTimer) return;
    const delay = calculateDelay(reconnectAttempt, resilienceConfig.retry);
    reconnectAttempt++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      openWebSocket(url);
    }, delay);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function extractArgs(passthru: any): any {
    if (Array.isArray(passthru.args) && passthru.args.length > 0)
      return passthru.args[0];
    if (passthru.kwargs && typeof passthru.kwargs === "object")
      return passthru.kwargs;
    return {};
  }

  function sendPassthruAck(ref: string, ret: unknown): void {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ passthru: { ref, ret } }));
    }
  }

  function sendPassthruError(ref: string, error: string): void {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ passthru: { ref, error } }));
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function handleStartLocalPrint(passthru: any): Promise<void> {
    const ref = passthru.ref;
    const args = extractArgs(passthru);
    try {
      if (!args.url || typeof args.url !== "string") {
        throw new Error("missing url in start_printer_local_print args");
      }
      const urlPath = new URL(args.url).pathname;
      const filename = pathBasename(urlPath);
      if (!filename) throw new Error("could not derive filename from url");
      await dispatcher.startPrint(filename);
      sendPassthruAck(ref, "Success");
    } catch (err) {
      sendPassthruError(ref, err instanceof Error ? err.message : String(err));
    }
  }

  // #140 SSRF mitigation: only the Obico server origin or an explicitly
  // allowed host may be fetched; redirects are re-checked hop by hop.
  const MAX_DOWNLOAD_REDIRECTS = 5;

  function assertDownloadAllowed(url: URL): void {
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new PassthruError(
        `download url not allowed (protocol): ${url.protocol}`
      );
    }
    const allowedHosts = (config.downloadAllowedHosts ?? []).map((h) =>
      h.trim().toLowerCase()
    );
    if (
      url.origin === new URL(config.serverUrl).origin ||
      allowedHosts.includes(url.hostname.toLowerCase())
    ) {
      return;
    }
    throw new PassthruError(`download url not allowed (host): ${url.hostname}`);
  }

  async function fetchAllowedDownload(url: string): Promise<Response> {
    let current = new URL(url);
    for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECTS; hop++) {
      assertDownloadAllowed(current);
      const res = await http.fetch(current.toString(), {
        method: "GET",
        redirect: "manual",
      });
      const location =
        res.status >= 300 && res.status < 400
          ? res.headers.get("location")
          : null;
      if (!location) return res;
      // Release the redirect's connection; a failed cancel must not stop
      // redirect handling.
      res.body?.cancel().catch(() => {});
      current = new URL(location, current);
    }
    throw new PassthruError("download failed: too many redirects");
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function handleDownloadAndPrint(passthru: any): Promise<void> {
    const ref = passthru.ref;
    const args = extractArgs(passthru);
    let tmpPath: string | null = null;
    try {
      const { url, safe_filename, id, filename } = args;
      if (!url || typeof url !== "string") throw new Error("missing url");
      if (!safe_filename || typeof safe_filename !== "string")
        throw new Error("missing safe_filename");

      // Path-Traversal-Mitigation: basename
      const cleanName = pathBasename(safe_filename);
      if (!cleanName || cleanName === "." || cleanName === "..") {
        throw new Error("invalid safe_filename after basename");
      }

      // Download into memory buffer and upload directly (no temp file needed)
      const res = await fetchAllowedDownload(url);
      if (!res.ok) throw new Error(`download failed: ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      // Obico re-sends a file it printed before; replace the copy on USB (#145).
      await dispatcher.uploadFile(cleanName, buf, { overwrite: true });
      fileSizes.invalidateList();

      await dispatcher.startPrint(cleanName);

      // PRINT-04: track fileId (only download-flow has an ID)
      if (typeof id === "number") activePrintFileId = id;

      sendPassthruAck(ref, { target_path: filename ?? cleanName });
    } catch (err) {
      sendPassthruError(ref, err instanceof Error ? err.message : String(err));
    } finally {
      if (tmpPath) {
        try {
          unlinkSync(tmpPath);
        } catch {
          /* ignore */
        }
      }
    }
  }

  // #122: Runs a file passthru handler and answers its ref. Client errors
  // (thrown as PassthruError) are sent verbatim; anything else is logged
  // locally and answered generically so PrusaLink details don't leak.
  async function answerFilePassthru(
    ref: string,
    name: string,
    run: () => Promise<unknown>
  ): Promise<void> {
    try {
      sendPassthruAck(ref, await run());
    } catch (err) {
      if (err instanceof PassthruError) {
        sendPassthruError(ref, err.message);
        return;
      }
      console.warn(`[obico] passthru ${name} failed:`, err);
      sendPassthruError(ref, "printer request failed");
    }
  }

  // #122: Obico's "OctoPrint" file dialog. PrusaLink USB storage is flat, so
  // `path`/`recursive`/`level` are ignored; `filter` is a case-insensitive
  // substring match on name or display name. `name` and `path` are both the
  // long display name: Obico links a file's detail page by `path` and then
  // looks it up by `name`, so they must match. select_file maps it back to the
  // PrusaLink name.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function handleListFiles(passthru: any): Promise<void> {
    return answerFilePassthru(passthru.ref, "list_files", async () => {
      const filter =
        typeof passthru.kwargs?.filter === "string"
          ? passthru.kwargs.filter.toLowerCase()
          : null;
      const local: Record<string, OctoPrintFile> = {};
      // Newest first: older Obico builds show the list in reply order and
      // ignore the dialog's sort choice.
      const all = await fileSizes.list(() => dispatcher.listFiles());
      const entries = all
        .filter(
          (entry) =>
            !filter ||
            entry.name.toLowerCase().includes(filter) ||
            entry.displayName.toLowerCase().includes(filter)
        )
        .sort(
          (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
        );
      // Sizes come from the shared cache; unknown ones are looked up in the
      // background and reported as 0 (Obico expects a number).
      const known = fileSizes.get(all, (n) => dispatcher.getFileSize(n));
      const sizeOf = new Map(all.map((e, i) => [e.name, known[i] ?? 0]));
      entries.forEach((entry) => {
        const display = entry.displayName || entry.name;
        local[entry.name] = {
          ...toOctoPrintFile(entry),
          name: display,
          path: display,
          size: sizeOf.get(entry.name) ?? 0,
        };
      });
      return { local };
    });
  }

  // #122: Obico starts a listed file via select_file(path, sd, printAfterSelect).
  // PrusaLink has no "selected file" state, so selecting without printing is
  // answered with an error. The argument is the display name from list_files
  // (or a PrusaLink name); anything not in the file list is rejected.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function handleSelectFile(passthru: any): Promise<void> {
    return answerFilePassthru(passthru.ref, "select_file", async () => {
      const path = Array.isArray(passthru.args) ? passthru.args[0] : undefined;
      const printAfterSelect = passthru.kwargs?.printAfterSelect;
      if (printAfterSelect !== true && printAfterSelect !== "true") {
        throw new PassthruError(
          "select_file without printAfterSelect is not supported"
        );
      }
      const files = await dispatcher.listFiles();
      const file =
        typeof path === "string"
          ? (files.find((f) => f.displayName === path) ??
            files.find((f) => f.name === path))
          : undefined;
      if (!file) throw new PassthruError("file not found");
      await dispatcher.startPrint(file.name);
      return "Success";
    });
  }

  async function handleHttpTunnel(tunnel: TunnelRequest): Promise<void> {
    const res = await handleTunnelRequest(tunnel, {
      localPort: config.localPort ?? 3000,
      bridgeUrl: config.bridgeUrl,
    });
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(encodeTunnelResponse(tunnel.ref, res));
    }
  }

  const CONTROL_COMMANDS = ["pause", "resume", "cancel"] as const;
  type ControlCommand = (typeof CONTROL_COMMANDS)[number];
  const isControlCommand = (v: unknown): v is ControlCommand =>
    (CONTROL_COMMANDS as readonly unknown[]).includes(v);
  const isCommandFailure = (e: ErrorEntry) =>
    CONTROL_COMMANDS.some((c) => e.msg.startsWith(`${c} failed:`));

  // Runs a printer control command. Failures are surfaced on the dashboard
  // (health WARN) and, when Obico sent a passthru ref, reported back to Obico.
  async function runControlCommand(
    cmd: ControlCommand,
    ref?: string
  ): Promise<void> {
    try {
      await dispatcher[cmd]();
      healthMonitor.clearErrors("prusalink", isCommandFailure);
      if (ref) sendPassthruAck(ref, "Success");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[obico] ${cmd} failed:`, reason);
      // Transport failures (5xx, timeout, network) are already on the dashboard.
      if (!isReported(err)) {
        healthMonitor.pushError(
          "prusalink",
          `${cmd} failed: ${reason}`,
          ErrorSeverity.WARN
        );
      }
      if (ref) sendPassthruError(ref, reason);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function handleCommands(commands: any[]): void {
    for (const command of commands) {
      if (isControlCommand(command.cmd)) {
        void runControlCommand(command.cmd);
      }
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function handlePassthru(passthru: any): void {
    if (passthru.target === "Printer") {
      if (isControlCommand(passthru.func)) {
        void runControlCommand(passthru.func, passthru.ref);
        return;
      }
    }
    if (
      passthru.target === "file_operations" &&
      passthru.func === "start_printer_local_print"
    ) {
      handleStartLocalPrint(passthru).catch((e) =>
        console.error("[obico] handleStartLocalPrint failed:", e)
      );
      return;
    }
    if (passthru.target === "file_downloader" && passthru.func === "download") {
      handleDownloadAndPrint(passthru).catch((e) =>
        console.error("[obico] handleDownloadAndPrint failed:", e)
      );
      return;
    }
    if (passthru.target === "_file_manager" && passthru.func === "list_files") {
      void handleListFiles(passthru);
      return;
    }
    if (passthru.target === "_printer" && passthru.func === "select_file") {
      void handleSelectFile(passthru);
      return;
    }
    const name = `${passthru.target}.${passthru.func}`;
    console.warn(`[obico] unsupported passthru ${name}`);
    if (passthru.ref) sendPassthruError(passthru.ref, `unsupported: ${name}`);
  }

  let frameUploadFailures = 0;

  async function uploadFrame(jpeg: Buffer): Promise<void> {
    const form = new FormData();
    form.append(
      "pic",
      new Blob([new Uint8Array(jpeg)], { type: "image/jpeg" }),
      "pic.jpg"
    );
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), FRAME_UPLOAD_TIMEOUT_MS);
    let res: Awaited<ReturnType<HttpFetcher["fetch"]>>;
    try {
      res = await http.fetch(apiUrl(config.serverUrl, "/api/v1/octo/pic/"), {
        method: "POST",
        headers: { Authorization: `Token ${config.apiKey}` },
        body: form,
        signal: abort.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const detail = body.trim().slice(0, FRAME_UPLOAD_ERROR_BODY_CHARS);
      throw new Error(
        `sendFrame failed: ${res.status}${detail ? ` ${detail}` : ""}`
      );
    }
  }

  return {
    connect(onOpen?: () => void): void {
      disconnecting = false;
      reconnectAttempt = 0;
      onOpenCallback = onOpen ?? null;
      healthMonitor.setState("obico_ws", HealthState.RECOVERING);
      openWebSocket(wsUrl(config.serverUrl));
    },

    disconnect(code: number = 1000): void {
      disconnecting = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        ws.close(code);
        ws = null;
      }
      healthMonitor.setState("obico_ws", HealthState.DOWN);
    },

    async startPairing(serverUrl: string): Promise<string> {
      const res = await http.fetch(apiUrl(serverUrl, "/api/v1/octo/verify/"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!res.ok) throw new Error(`startPairing failed: ${res.status}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const body = (await res.json()) as any;
      return body.code as string;
    },

    async waitForPairing(
      serverUrl: string,
      code: string,
      timeoutMs = 120_000
    ): Promise<string> {
      const deadline = Date.now() + timeoutMs;
      const url = `${apiUrl(serverUrl, "/api/v1/octo/verify/")}?code=${code}`;
      for (;;) {
        if (Date.now() >= deadline) {
          throw new Error("Pairing timed out after 120s");
        }
        const res = await http.fetch(url, { method: "POST" });
        if (res.status === 410) throw new Error("Pairing code expired");
        if (res.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const body = (await res.json()) as any;
          if (body.verified_at) return body.printer.auth_token as string;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    },

    sendStatus(status: PrinterStatus, job: JobInfo | null): void {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        console.log(
          "[obico] sendStatus skipped — WS not open (state:",
          ws?.readyState,
          ")"
        );
        return;
      }

      // Cache the most recent job when available
      if (job !== null) {
        cachedJob = job;
      }

      const isActiveState =
        status.state === "PRINTING" ||
        status.state === "PAUSED" ||
        status.state === "ATTENTION" ||
        status.state === "FINISHING";
      const wasActiveState =
        lastPrintState === "PRINTING" ||
        lastPrintState === "PAUSED" ||
        lastPrintState === "ATTENTION";
      const isFinishingOrFinished =
        status.state === "FINISHING" || status.state === "FINISHED";
      const wasFinishingState =
        lastPrintState === "FINISHED" || lastPrintState === "FINISHING";

      // Reset AFTER sending — only when transitioning to true IDLE.
      // FINISHED is a long-lived state on Prusa Core One (printer waits for
      // user to acknowledge at panel before moving to IDLE). Every FINISHED
      // poll must keep the cached job context, otherwise file.name goes null
      // on subsequent ticks and Obico's UI flickers between "has file" and
      // "no file" → inconsistent display.
      const shouldResetAfterSend =
        isIdleState(status.state) && (wasActiveState || wasFinishingState);

      // The first end state of a print that Obico still tracks carries the
      // print's own ts and the end event, so Obico closes it as done or
      // cancelled. The ticks after it send -1 again.
      const endEvent = printEndEvent(status.state);
      const endingJob = job ?? cachedJob;
      const endingPrint =
        endEvent !== null &&
        printStart &&
        !printStart.ended &&
        (endingJob === null || endingJob.id === printStart.jobId)
          ? printStart
          : null;

      // While the print ends, use cached job if no fresh job available
      const effectiveJob =
        job ?? (isFinishingOrFinished || endingPrint ? cachedJob : null);

      // Reset fileId only on true idle/stopped — not FINISHED/FINISHING. The
      // tick that closes the print still carries it: Obico copies the id, also
      // null, to the print.
      const fileId =
        isIdleState(status.state) && !endingPrint ? null : activePrintFileId;
      if (isIdleState(status.state)) activePrintFileId = null;

      const msg = buildStatusMessage(
        status,
        effectiveJob,
        config.streamUrl,
        fileId,
        isActiveState ? printStartTsFor(effectiveJob) : null
      );

      if (endEvent && endingPrint) {
        msg.current_print_ts = endingPrint.ts;
        msg.event = { event_type: endEvent };
        printStart = { ...endingPrint, ended: true };
        printStartStore.save(printStart);
      }
      const json = JSON.stringify(msg);

      if (isFinishingOrFinished) {
        console.log(
          "[obico] finishing/finished tick — effectiveJob source:",
          job !== null ? "fresh" : cachedJob !== null ? "cached" : "none",
          "file.name:",
          msg.status.job.file.name
        );
      }

      console.log(
        "[obico] sending status:",
        status.state,
        json.substring(0, 200)
      );
      ws.send(json);

      // Without an end event (e.g. straight to IDLE), -1 ends the print in Obico,
      // which then refuses its ts ("re-surrected").
      // Remember that, so the same job id gets a new ts if it shows up active again.
      if (msg.current_print_ts === -1 && printStart && !printStart.ended) {
        printStart = { ...printStart, ended: true };
        printStartStore.save(printStart);
      }

      lastPrintState = status.state;

      // Reset print context AFTER sending — the Done tick needs full job context
      if (shouldResetAfterSend) {
        cachedJob = null;
      }
    },

    async sendFrame(jpeg: Buffer): Promise<void> {
      // Breaker-open rejections are not upload attempts: don't count them.
      if (frameCb.state === CircuitState.OPEN) {
        return frameCb.execute(() => uploadFrame(jpeg));
      }
      try {
        await frameCb.execute(() => uploadFrame(jpeg));
        recordFrameUpload(true);
        healthMonitor.setState("obico_frames", HealthState.HEALTHY);
        if (frameUploadFailures >= FRAME_UPLOAD_FAILURE_THRESHOLD) {
          // The health monitor has no info level; WARN keeps the recovery
          // next to the failure it resolves.
          healthMonitor.pushError(
            "obico_frames",
            `Frame upload recovered after ${frameUploadFailures} failures`,
            ErrorSeverity.WARN
          );
        }
        frameUploadFailures = 0;
      } catch (err) {
        recordFrameUpload(false);
        if (++frameUploadFailures === FRAME_UPLOAD_FAILURE_THRESHOLD) {
          const reason = err instanceof Error ? err.message : String(err);
          healthMonitor.pushError(
            "obico_frames",
            `Frame upload failing: ${reason}`,
            ErrorSeverity.WARN
          );
        }
        if ((frameCb.state as CircuitState) === CircuitState.OPEN) {
          healthMonitor.setState("obico_frames", HealthState.DEGRADED);
        }
        throw err;
      }
    },

    async fetchPrinterId(): Promise<number | null> {
      try {
        const url = apiUrl(config.serverUrl, "/api/v1/octo/printer/");
        const res = await http.fetch(url, {
          headers: { Authorization: `Token ${config.apiKey}` },
        });
        if (!res.ok) return null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const body = (await res.json()) as any;
        return typeof body.printer?.id === "number" ? body.printer.id : null;
      } catch {
        return null;
      }
    },

    setJanusUrl(url: string): void {
      janusWsUrl = url;
    },

    async updateAgentInfo(): Promise<void> {
      try {
        const url = apiUrl(config.serverUrl, "/api/v1/octo/printer/");
        const body = {
          agent_name: "moonraker_obico",
          agent_version: "2.1.0",
        };
        const res = await http.fetch(url, {
          method: "PATCH",
          headers: {
            Authorization: `Token ${config.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        if (res.ok) {
          console.log(
            "[obico] Agent info updated (agent_name/agent_version/webcams)"
          );
        } else {
          console.warn("[obico] updateAgentInfo failed:", res.status);
        }
      } catch (err) {
        console.warn("[obico] updateAgentInfo error:", err);
      }
    },
  };
}
