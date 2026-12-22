import type { FileEntry } from "../prusalink/types";
import { PrinterStatus, JobInfo } from "../prusalink/types";

export interface ObicoAgentConfig {
  serverUrl: string;
  apiKey: string;
  streamUrl?: string;
  /** Base URL of the bridge UI on the LAN, e.g. http://192.168.1.50:3000 */
  bridgeUrl?: string;
  localPort?: number;
  /** Extra hostnames (exact, case-insensitive) file downloads may come from (#140). */
  downloadAllowedHosts?: string[];
}

export interface HttpFetcher {
  fetch(url: string, options?: RequestInit): Promise<Response>;
}

/** Obico events that report how a print ended. */
export type PrintEndEvent = "PrintDone" | "PrintCancelled" | "PrintFailed";

// The Obico event for each printer state that follows a print.
// Without an event, the -1 that follows makes Obico close every print as
// finished, also a cancelled one. Obico records PrintFailed as cancelled too.
// After PrintCancelled, Obico keeps the print open until that -1.
// On PrintDone and PrintCancelled it also saves the print time
// (backend/api/octoprint_messages.py).
// Current Buddy firmware does not report ERROR in /api/v1/status; it is mapped
// for other firmware.
export const PRINT_END_EVENTS: Partial<
  Record<PrinterStatus["state"], PrintEndEvent>
> = {
  FINISHED: "PrintDone",
  STOPPED: "PrintCancelled",
  ERROR: "PrintFailed",
};

export interface PrinterStatusMessage {
  current_print_ts: number | null;
  settings?: {
    webcams?: Array<{
      name: string;
      stream_id: number;
      stream_url: string;
      snapshot_url: string;
      is_primary_camera: boolean;
      stream_mode: string;
      flipV: boolean;
      flipH: boolean;
      rotation: number;
      streamRatio: string;
    }>;
  };
  status: {
    _ts: number;
    state: {
      text: string;
      flags: {
        operational: boolean;
        paused: boolean;
        printing: boolean;
        cancelling: boolean;
        pausing: boolean;
        resuming: boolean;
        finishing: boolean;
        closedOrError: boolean;
        error: boolean;
        ready: boolean;
        sdReady: boolean;
      };
      error: string | null;
    };
    job: {
      file: {
        name: string | null;
        path: string | null;
        obico_g_code_file_id: number | null;
      };
    };
    progress: {
      completion: number | null;
      filepos: number | null;
      printTime: number | null;
      printTimeLeft: number | null;
      filamentUsed: number | null;
      currentZ: number | null;
      currentLayer: number | null;
      totalLayers: number | null;
    };
    temperatures: {
      tool0: { actual: number; target: number };
      bed: { actual: number; target: number };
    };
    webcams?: Array<{
      name: string;
      stream_id: number;
      stream_url: string;
      snapshot_url: string;
      is_primary_camera: boolean;
      stream_mode: string;
      flipV: boolean;
      flipH: boolean;
      rotation: number;
      streamRatio: string;
    }>;
  };
  event?: { event_type: PrintEndEvent };
}

export interface PrusaLinkCommandDispatcher {
  pause(): Promise<void>;
  resume(): Promise<void>;
  cancel(): Promise<void>;
  startPrint(filename: string): Promise<void>;
  uploadFile(
    filename: string,
    data: Buffer,
    opts?: { overwrite?: boolean }
  ): Promise<void>;
  listFiles(): Promise<FileEntry[]>;
  getFileSize(filename: string): Promise<number>;
}

export interface ObicoAgent {
  connect(onOpen?: () => void): void;
  disconnect(code?: number): void;
  startPairing(serverUrl: string): Promise<string>;
  waitForPairing(
    serverUrl: string,
    code: string,
    timeoutMs?: number
  ): Promise<string>;
  sendStatus(status: PrinterStatus, job: JobInfo | null): void;
  sendFrame(jpeg: Buffer): Promise<void>;
  /** Fetch printer ID from Obico API. Returns null on failure. */
  fetchPrinterId(): Promise<number | null>;
  /** PATCH agent_name + agent_version so Obico frontend enables WebRTC. */
  updateAgentInfo(): Promise<void>;
  /**
   * Set the local Janus WS URL so the agent can forward Janus signaling messages
   * that Obico sends via the main agent WS ({@code /ws/dev/}).
   */
  setJanusUrl(url: string): void;
}

// READY = idle with a print prepared ("ready to print"), not printing.
// STOPPED = a print was cancelled; the printer is idle again.
export function isIdleState(state: PrinterStatus["state"]): boolean {
  return state === "IDLE" || state === "READY" || state === "STOPPED";
}

export function buildStatusMessage(
  status: PrinterStatus,
  job: JobInfo | null,
  streamUrl?: string,
  fileId?: number | null,
  printStartTs?: number | null
): PrinterStatusMessage {
  const now = Math.floor(Date.now() / 1000);
  const isPrinting = status.state === "PRINTING";
  const isPaused = status.state === "PAUSED" || status.state === "ATTENTION";
  // FINISHING is dead with current Buddy firmware (reported as PRINTING); kept for safety.
  const isFinishing = status.state === "FINISHING";
  const isError = status.state === "ERROR";
  // Obico shows a printer as active while operational && !ready, so every
  // state after a print (FINISHED waits for the panel acknowledgement) must be
  // ready (#144).
  const isReady =
    status.state === "IDLE" ||
    status.state === "READY" ||
    status.state === "FINISHED" ||
    status.state === "STOPPED";

  const webcamEntry = streamUrl
    ? {
        name: "camera",
        stream_id: 1,
        stream_url: streamUrl,
        snapshot_url: streamUrl.replace("/stream", "/api/camera/snapshot"),
        is_primary_camera: true,
        stream_mode: "h264_transcode",
        flipV: false,
        flipH: false,
        rotation: 0,
        streamRatio: "16:9",
      }
    : null;

  return {
    // Obico stores current_print_ts as Print.ext_id and starts a new print when it changes.
    // printStartTs is the time the bridge first saw PrusaLink's job id. The agent persists
    // the job id → start time mapping, so the value stays the same for one print, also
    // across a restart of the bridge. A timestamp (not the job id itself) stays unique
    // when the printer's 16-bit job counter wraps or is reset, and consecutive prints
    // differ by far more than Obico's ±20 skew window.
    // null means "unknown": Obico keeps its current print. -1 ends the current print.
    // BUSY can occur during a print (e.g. crash recovery), so it must not end the print.
    // UNKNOWN says nothing about the print, so it must not end it either.
    current_print_ts:
      isPrinting || isPaused || isFinishing
        ? (printStartTs ?? null)
        : status.state === "BUSY" || status.state === "UNKNOWN"
          ? null
          : -1,
    ...(webcamEntry ? { settings: { webcams: [webcamEntry] } } : {}),
    status: {
      _ts: now,
      state: {
        text: toStateText(status.state),
        flags: {
          operational: !isError,
          paused: isPaused,
          printing: isPrinting,
          cancelling: false,
          pausing: false,
          resuming: false,
          finishing: isFinishing,
          closedOrError: isError,
          error: isError,
          ready: isReady,
          sdReady: true,
        },
        error: isError ? "Printer error" : null,
      },
      job: {
        file: {
          name: job?.displayName ?? job?.fileName ?? null,
          path: job?.fileName ? `/usb/${job.fileName}` : null,
          obico_g_code_file_id: fileId ?? null,
        },
      },
      progress: {
        completion: job?.progress ?? null,
        filepos: null,
        printTime: job?.timePrinting ?? null,
        printTimeLeft: job?.timeRemaining ?? null,
        filamentUsed: null,
        currentZ: job?.posZMm ?? status.axisZ ?? null,
        currentLayer: job?.currentLayer ?? null,
        totalLayers: job?.totalLayers ?? null,
      },
      temperatures: {
        tool0: { actual: status.tempNozzle, target: status.targetNozzle },
        bed: { actual: status.tempBed, target: status.targetBed },
      },
      ...(webcamEntry ? { webcams: [webcamEntry] } : {}),
    },
  };
}

function toStateText(state: PrinterStatus["state"]): string {
  const map: Record<PrinterStatus["state"], string> = {
    IDLE: "Operational",
    READY: "Operational",
    BUSY: "Busy",
    PRINTING: "Printing",
    PAUSED: "Paused",
    FINISHED: "Operational",
    FINISHING: "Finishing",
    STOPPED: "Operational",
    ERROR: "Error",
    ATTENTION: "Paused",
    UNKNOWN: "Unknown",
  };
  return map[state];
}
