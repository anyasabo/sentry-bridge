import { createFileSizeCache } from "../prusalink/file-size-cache";
import { WebSocketServer, WebSocket } from "ws";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import * as zlib from "node:zlib";
import { BSON } from "bson";
import { createObicoAgent } from "../obico/agent";
import { ObicoAgentConfig, PrusaLinkCommandDispatcher } from "../obico/types";
import { PrinterStatus, JobInfo } from "../prusalink/types";
import { buildStatusMessage } from "../obico/types";
import { PrintStart, PrintStartStore } from "../obico/print-start-store";
import { Readable } from "node:stream";
import { resilienceConfig } from "../lib/env-config";
import { CircuitState } from "../lib/circuit-breaker";
import { HealthState } from "../lib/health-monitor";

// Mock node:fs so download tests don't touch the real filesystem
jest.mock("node:fs", () => ({
  writeFileSync: jest.fn(),
  createReadStream: jest.fn(
    () =>
      new Readable({
        read() {
          this.push(null);
        },
      })
  ),
  statSync: jest.fn(() => ({ size: 100 })),
  unlinkSync: jest.fn(),
}));

// ──────────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────────

function boundPort(wss: WebSocketServer): number {
  return (wss.address() as AddressInfo).port;
}

function mockResponse(status: number, body?: object): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: () => Promise.resolve(body ?? {}),
    text: () => Promise.resolve(body ? JSON.stringify(body) : ""),
  } as unknown as Response;
}

const mockFetch = jest.fn();
const mockHttp = { fetch: mockFetch };

const mockDispatcher: PrusaLinkCommandDispatcher = {
  pause: jest.fn().mockResolvedValue(undefined),
  resume: jest.fn().mockResolvedValue(undefined),
  cancel: jest.fn().mockResolvedValue(undefined),
  startPrint: jest.fn().mockResolvedValue(undefined),
  uploadFile: jest.fn().mockResolvedValue(undefined),
  listFiles: jest.fn().mockResolvedValue([
    {
      name: "BENCHY~1.BGC",
      displayName: "benchy.bgcode",
      path: "/usb/BENCHY~1.BGC",
      size: 1234,
      date: "2026-01-01T00:00:00.000Z",
    },
    {
      name: "CUBE~1.BGC",
      displayName: "cube.bgcode",
      path: "/usb/CUBE~1.BGC",
      size: 99,
      date: "2026-01-02T00:00:00.000Z",
    },
  ]),
  getFileSize: jest.fn().mockResolvedValue(4321),
};

const idleStatus: PrinterStatus = {
  state: "IDLE",
  tempBed: 25.0,
  targetBed: 0,
  tempNozzle: 26.0,
  targetNozzle: 0,
  axisZ: 0,
  axisX: 0,
  axisY: 0,
  flow: 100,
  speed: 100,
  fanHotend: 0,
  fanPrint: 0,
};

const printingStatus: PrinterStatus = { ...idleStatus, state: "PRINTING" };

const activeJob: JobInfo = {
  id: 1,
  state: "PRINTING",
  progress: 42.5,
  timePrinting: 1800,
  timeRemaining: 2400,
  fileName: "benchy.gcode",
  displayName: "benchy_0.2mm.gcode",
  currentLayer: null,
  totalLayers: null,
  posZMm: null,
};

beforeEach(() => {
  jest.clearAllMocks();
});

// ──────────────────────────────────────────────────────────────────────────────
// buildStatusMessage() — pure function, no I/O
// ──────────────────────────────────────────────────────────────────────────────

describe("buildStatusMessage()", () => {
  it("reflects IDLE state correctly", () => {
    const msg = buildStatusMessage(idleStatus, null);
    expect(msg.status.state.text).toBe("Operational");
    expect(msg.status.state.flags.ready).toBe(true);
    expect(msg.status.state.flags.printing).toBe(false);
    expect(msg.current_print_ts).toBe(-1);
    expect(msg.status.job.file.name).toBeNull();
  });

  it("reflects PRINTING state with job info", () => {
    const msg = buildStatusMessage(
      printingStatus,
      activeJob,
      undefined,
      null,
      1700000000
    );
    expect(msg.status.state.text).toBe("Printing");
    expect(msg.status.state.flags.printing).toBe(true);
    expect(msg.current_print_ts).toBe(1700000000);
    expect(msg.status.job.file.name).toBe("benchy_0.2mm.gcode");
    expect(msg.status.progress.completion).toBe(42.5);
    expect(msg.status.temperatures.tool0.actual).toBe(26.0);
    expect(msg.status.temperatures.bed.actual).toBe(25.0);
  });

  it("sends current_print_ts null while printing with no known print start", () => {
    const msg = buildStatusMessage(printingStatus, null);
    expect(msg.current_print_ts).toBeNull();
  });

  it("sends current_print_ts null in BUSY, which can occur during a print", () => {
    const msg = buildStatusMessage({ ...idleStatus, state: "BUSY" }, null);
    expect(msg.current_print_ts).toBeNull();
  });

  it("treats READY (ready to print) as idle: ready, Operational, current_print_ts -1", () => {
    const msg = buildStatusMessage({ ...idleStatus, state: "READY" }, null);
    expect(msg.current_print_ts).toBe(-1);
    expect(msg.status.state.text).toBe("Operational");
    expect(msg.status.state.flags.ready).toBe(true);
    expect(msg.status.state.flags.printing).toBe(false);
  });

  it("sends current_print_ts null in UNKNOWN, so Obico keeps the current print", () => {
    const msg = buildStatusMessage({ ...idleStatus, state: "UNKNOWN" }, null);
    expect(msg.current_print_ts).toBeNull();
    expect(msg.status.state.text).toBe("Unknown");
    expect(msg.status.state.flags.ready).toBe(false);
  });

  it("reflects PAUSED state", () => {
    const msg = buildStatusMessage(
      { ...idleStatus, state: "PAUSED" },
      activeJob
    );
    expect(msg.status.state.flags.paused).toBe(true);
    expect(msg.status.state.flags.printing).toBe(false);
  });

  // Obico treats a printer as active while operational && !ready (#144).
  it("reflects FINISHED as ready, not finishing, current_print_ts=-1 (Print Done signal)", () => {
    const msg = buildStatusMessage(
      { ...idleStatus, state: "FINISHED" },
      activeJob
    );
    expect(msg.status.state.text).toBe("Operational");
    expect(msg.status.state.flags.ready).toBe(true);
    expect(msg.status.state.flags.finishing).toBe(false);
    expect(msg.status.state.flags.printing).toBe(false);
    expect(msg.current_print_ts).toBe(-1);
  });

  it("reflects STOPPED as ready, so Obico leaves the printing view (#144)", () => {
    const msg = buildStatusMessage({ ...idleStatus, state: "STOPPED" }, null);
    expect(msg.status.state.text).toBe("Operational");
    expect(msg.status.state.flags.ready).toBe(true);
    expect(msg.current_print_ts).toBe(-1);
  });

  it("reflects ERROR state", () => {
    const msg = buildStatusMessage({ ...idleStatus, state: "ERROR" }, null);
    expect(msg.status.state.flags.error).toBe(true);
    expect(msg.status.state.error).toBeTruthy();
  });

  it("includes settings.webcams at top-level when streamUrl provided", () => {
    const msg = buildStatusMessage(
      idleStatus,
      null,
      "http://bridge.local/stream"
    );
    expect(msg.settings?.webcams).toHaveLength(1);
    expect(msg.settings?.webcams?.[0]).toMatchObject({
      stream_url: "http://bridge.local/stream",
      snapshot_url: "http://bridge.local/api/camera/snapshot",
      stream_mode: "h264_transcode",
      is_primary_camera: true,
      stream_id: 1,
    });
  });

  it("omits settings.webcams when streamUrl not provided", () => {
    const msg = buildStatusMessage(idleStatus, null);
    expect(msg.settings).toBeUndefined();
  });

  it("FINISHING state sets finishing flag and preserves current_print_ts", () => {
    const msg = buildStatusMessage(
      { ...idleStatus, state: "FINISHING" },
      activeJob,
      undefined,
      null,
      1700000000
    );
    expect(msg.status.state.text).toBe("Finishing");
    expect(msg.status.state.flags.finishing).toBe(true);
    expect(msg.status.state.flags.printing).toBe(false);
    expect(msg.current_print_ts).toBe(1700000000);
  });

  it("maps job.currentLayer/totalLayers into progress", () => {
    const jobWithLayers: JobInfo = {
      ...activeJob,
      currentLayer: 12,
      totalLayers: 80,
      posZMm: null,
    };
    const msg = buildStatusMessage(printingStatus, jobWithLayers);
    expect(msg.status.progress.currentLayer).toBe(12);
    expect(msg.status.progress.totalLayers).toBe(80);
  });

  it("uses job.posZMm when available, falls back to status.axisZ", () => {
    const jobWithZ: JobInfo = { ...activeJob, posZMm: 4.6 };
    const statusWithAxisZ: PrinterStatus = {
      ...idleStatus,
      state: "PRINTING",
      axisZ: 2.0,
    };
    const msgWithJobZ = buildStatusMessage(statusWithAxisZ, jobWithZ);
    expect(msgWithJobZ.status.progress.currentZ).toBe(4.6);

    const jobNoZ: JobInfo = { ...activeJob, posZMm: null };
    const msgFallback = buildStatusMessage(statusWithAxisZ, jobNoZ);
    expect(msgFallback.status.progress.currentZ).toBe(2.0);
  });

  it("FINISHING with null job still produces valid message with finishing flag and unknown ts", () => {
    const msg = buildStatusMessage({ ...idleStatus, state: "FINISHING" }, null);
    expect(msg.status.state.flags.finishing).toBe(true);
    expect(msg.status.progress.currentLayer).toBeNull();
    expect(msg.status.progress.totalLayers).toBeNull();
    expect(msg.current_print_ts).toBeNull();
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// startPairing() / waitForPairing()
// ──────────────────────────────────────────────────────────────────────────────

describe("startPairing()", () => {
  it("POSTs to /api/v1/octo/verify/ and returns pairing code", async () => {
    mockFetch.mockResolvedValue(
      mockResponse(200, { code: "AB123", expired_at: "2026-01-01T00:00:00Z" })
    );
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "" },
      mockHttp,
      mockDispatcher
    );
    const code = await agent.startPairing("http://obico.local");
    expect(code).toBe("AB123");
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/octo/verify/"),
      expect.objectContaining({ method: "POST" })
    );
  });

  it("throws on non-200 response", async () => {
    mockFetch.mockResolvedValue(mockResponse(500));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "" },
      mockHttp,
      mockDispatcher
    );
    await expect(agent.startPairing("http://obico.local")).rejects.toThrow();
  });
});

describe("waitForPairing()", () => {
  afterEach(() => {
    // Ensure fake timers are always restored even if a test throws
    jest.useRealTimers();
  });

  it("polls verify endpoint and returns auth_token when confirmed", async () => {
    mockFetch
      .mockResolvedValueOnce(mockResponse(202)) // not yet confirmed
      .mockResolvedValueOnce(
        mockResponse(200, {
          printer: { auth_token: "abc123def456abc1" },
          verified_at: "2026-01-01T00:00:00Z",
        })
      );
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "" },
      mockHttp,
      mockDispatcher
    );
    const token = await agent.waitForPairing("http://obico.local", "AB123");
    expect(token).toBe("abc123def456abc1");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("throws on 410 Gone (code expired)", async () => {
    mockFetch.mockResolvedValue(mockResponse(410));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "" },
      mockHttp,
      mockDispatcher
    );
    await expect(
      agent.waitForPairing("http://obico.local", "AB123")
    ).rejects.toThrow(/expired/i);
  });

  it("rejects with a timeout error after 120s when never confirmed", async () => {
    // Use real timers with a short injected deadline so the test completes
    // in milliseconds rather than 120 real seconds. The production default
    // is 120_000 ms (hardcoded per D3). The optional 3rd parameter lets
    // tests override the deadline — same pattern as camera.testStream(timeoutMs).
    mockFetch.mockResolvedValue(mockResponse(202)); // always 202, never confirmed
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "" },
      mockHttp,
      mockDispatcher
    );
    await expect(
      agent.waitForPairing("http://obico.local", "AB123", 200)
    ).rejects.toThrow(/timed out/i);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// sendFrame()
// ──────────────────────────────────────────────────────────────────────────────

describe("sendFrame()", () => {
  it("POSTs binary JPEG to /api/v1/octo/pic/ with Token auth", async () => {
    mockFetch.mockResolvedValue(mockResponse(200));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "test-key" },
      mockHttp,
      mockDispatcher
    );
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    await agent.sendFrame(jpeg);
    expect(mockFetch).toHaveBeenCalledWith(
      "http://obico.local/api/v1/octo/pic/",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Token test-key" }),
      })
    );
    const callArgs = mockFetch.mock.calls[0][1];
    const body = callArgs.body as FormData;
    expect(body.get("pic")).not.toBeNull();
  });

  it("rejects when the server refuses the frame", async () => {
    mockFetch.mockResolvedValue(mockResponse(400));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "test-key" },
      mockHttp,
      mockDispatcher
    );
    await expect(agent.sendFrame(Buffer.from([0xff, 0xd9]))).rejects.toThrow(
      "400"
    );
  });

  it("includes a truncated response body in the error", async () => {
    mockFetch.mockResolvedValue({
      ...mockResponse(413),
      text: () => Promise.resolve("Request too large " + "x".repeat(1000)),
    });
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "test-key" },
      mockHttp,
      mockDispatcher
    );
    const err = (await agent
      .sendFrame(Buffer.from([0xff, 0xd9]))
      .catch((e: Error) => e)) as Error;
    expect(err.message).toContain("413");
    expect(err.message).toContain("Request too large");
    expect(err.message.length).toBeLessThan(300);
  });

  it("aborts the upload after 15 s", async () => {
    jest.useFakeTimers();
    try {
      mockFetch.mockImplementation(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_, reject) =>
            init.signal.addEventListener("abort", () =>
              reject(new Error("aborted"))
            )
          )
      );
      const agent = createObicoAgent(
        { serverUrl: "http://obico.local", apiKey: "test-key" },
        mockHttp,
        mockDispatcher
      );
      let settled = false;
      const p = agent
        .sendFrame(Buffer.from([0xff, 0xd9]))
        .catch((e: Error) => e)
        .finally(() => (settled = true));
      await jest.advanceTimersByTimeAsync(14_999);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(((await p) as Error).message).toMatch(/abort/i);
    } finally {
      jest.useRealTimers();
    }
  });

  it("reports recovery once uploads succeed after persistent failures", async () => {
    const { healthMonitor } = await import("../lib/health");
    const spy = jest.spyOn(healthMonitor, "pushError");
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "test-key" },
      mockHttp,
      mockDispatcher
    );
    mockFetch.mockResolvedValue(mockResponse(500));
    for (let i = 0; i < 3; i++) {
      await agent.sendFrame(Buffer.from([0xff, 0xd9])).catch(() => {});
    }
    mockFetch.mockResolvedValue(mockResponse(200));
    await agent.sendFrame(Buffer.from([0xff, 0xd9]));
    await agent.sendFrame(Buffer.from([0xff, 0xd9]));
    const msgs = spy.mock.calls
      .filter(([c]) => c === "obico_frames")
      .map(([, m]) => m);
    spy.mockRestore();
    expect(msgs.filter((m) => /recovered/i.test(m))).toHaveLength(1);
  });

  it("does not report recovery below the failure threshold", async () => {
    const { healthMonitor } = await import("../lib/health");
    const spy = jest.spyOn(healthMonitor, "pushError");
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "test-key" },
      mockHttp,
      mockDispatcher
    );
    mockFetch.mockResolvedValue(mockResponse(500));
    await agent.sendFrame(Buffer.from([0xff, 0xd9])).catch(() => {});
    mockFetch.mockResolvedValue(mockResponse(200));
    await agent.sendFrame(Buffer.from([0xff, 0xd9]));
    const calls = spy.mock.calls.filter(([c]) => c === "obico_frames");
    spy.mockRestore();
    expect(calls).toHaveLength(0);
  });

  it("reports persistent upload failures to the health monitor once", async () => {
    const { healthMonitor } = await import("../lib/health");
    const spy = jest.spyOn(healthMonitor, "pushError");
    mockFetch.mockResolvedValue(mockResponse(500));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "test-key" },
      mockHttp,
      mockDispatcher
    );
    for (let i = 0; i < 5; i++) {
      await agent.sendFrame(Buffer.from([0xff, 0xd9])).catch(() => {});
    }
    const calls = spy.mock.calls.filter(
      ([c, m]) => c === "obico_frames" && /frame upload/i.test(m)
    );
    spy.mockRestore();
    expect(calls).toHaveLength(1);
  });

  it("stops calling Obico once the frame breaker opens", async () => {
    mockFetch.mockResolvedValue(mockResponse(500));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "test-key" },
      mockHttp,
      mockDispatcher
    );
    for (let i = 0; i < resilienceConfig.circuitBreaker.threshold; i++) {
      await agent.sendFrame(Buffer.from([0xff, 0xd9])).catch(() => {});
    }
    mockFetch.mockClear();
    await expect(agent.sendFrame(Buffer.from([0xff, 0xd9]))).rejects.toThrow(
      /circuit breaker is open/i
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("files upload warnings under obico_frames, not the WebSocket key", async () => {
    const { healthMonitor } = await import("../lib/health");
    const spy = jest.spyOn(healthMonitor, "pushError");
    mockFetch.mockResolvedValue(mockResponse(500));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "test-key" },
      mockHttp,
      mockDispatcher
    );
    for (let i = 0; i < 3; i++) {
      await agent.sendFrame(Buffer.from([0xff, 0xd9])).catch(() => {});
    }
    const wsCalls = spy.mock.calls.filter(([c]) => c === "obico_ws");
    spy.mockRestore();
    expect(wsCalls).toHaveLength(0);
  });

  describe("frame circuit breaker", () => {
    const threshold = resilienceConfig.circuitBreaker.threshold;
    const frame = Buffer.from([0xff, 0xd9]);
    const newAgent = () =>
      createObicoAgent(
        { serverUrl: "http://obico.local", apiKey: "test-key" },
        mockHttp,
        mockDispatcher
      );
    const failUntilOpen = async (agent: ReturnType<typeof newAgent>) => {
      mockFetch.mockResolvedValue(mockResponse(500));
      for (let i = 0; i < threshold; i++) {
        await agent.sendFrame(frame).catch(() => {});
      }
    };

    afterEach(async () => {
      jest.useRealTimers();
      jest.restoreAllMocks();
      const { healthMonitor } = await import("../lib/health");
      healthMonitor.setState("obico_frames", HealthState.HEALTHY);
    });

    it("closes again after a successful half-open trial upload", async () => {
      jest.useFakeTimers();
      const agent = newAgent();
      await failUntilOpen(agent);
      await jest.advanceTimersByTimeAsync(
        resilienceConfig.circuitBreaker.resetTimeoutMs
      );
      mockFetch.mockClear();
      mockFetch.mockResolvedValue(mockResponse(200));
      await agent.sendFrame(frame);
      await agent.sendFrame(frame);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("leaves the obico_ws breaker closed", async () => {
      const { circuitBreakerRegistry } = await import("../lib/health");
      const agent = newAgent();
      await failUntilOpen(agent);
      expect(circuitBreakerRegistry.get("obico_ws")?.state).toBe(
        CircuitState.CLOSED
      );
    });

    it("marks obico_frames DEGRADED when open and HEALTHY on recovery", async () => {
      jest.useFakeTimers();
      const { healthMonitor } = await import("../lib/health");
      const agent = newAgent();
      await failUntilOpen(agent);
      expect(healthMonitor.getComponentStats("obico_frames").state).toBe(
        HealthState.DEGRADED
      );
      await jest.advanceTimersByTimeAsync(
        resilienceConfig.circuitBreaker.resetTimeoutMs
      );
      mockFetch.mockResolvedValue(mockResponse(200));
      await agent.sendFrame(frame);
      expect(healthMonitor.getComponentStats("obico_frames").state).toBe(
        HealthState.HEALTHY
      );
    });

    it("counts attempted uploads by result in the metrics, not breaker-open rejections", async () => {
      const { metricsRegistry } = await import("../lib/metrics");
      const read = async (name: string, result?: string) =>
        (await metricsRegistry.getSingleMetric(name)!.get()).values.find(
          (v) => v.labels.result === result
        )!.value;
      const uploads = "sentry_bridge_frame_uploads_total";
      const lastSuccess =
        "sentry_bridge_frame_upload_last_success_timestamp_seconds";
      const success = await read(uploads, "success");
      const failure = await read(uploads, "failure");
      const agent = newAgent();

      const before = Math.floor(Date.now() / 1000);
      mockFetch.mockResolvedValue(mockResponse(200));
      await agent.sendFrame(frame);
      expect(await read(uploads, "success")).toBe(success + 1);
      expect(await read(lastSuccess)).toBeGreaterThanOrEqual(before);

      await failUntilOpen(agent);
      await agent.sendFrame(frame).catch(() => {});
      expect(await read(uploads, "success")).toBe(success + 1);
      expect(await read(uploads, "failure")).toBe(failure + threshold);
    });

    it("does not count breaker-open rejections as upload failures", async () => {
      jest.useFakeTimers();
      const { healthMonitor } = await import("../lib/health");
      const spy = jest.spyOn(healthMonitor, "pushError");
      const agent = newAgent();
      await failUntilOpen(agent);
      for (let i = 0; i < 3; i++) {
        await agent.sendFrame(frame).catch(() => {});
      }
      await jest.advanceTimersByTimeAsync(
        resilienceConfig.circuitBreaker.resetTimeoutMs
      );
      mockFetch.mockResolvedValue(mockResponse(200));
      await agent.sendFrame(frame);
      const msgs = spy.mock.calls
        .filter(([c]) => c === "obico_frames")
        .map(([, m]) => m);
      expect(msgs).toContain(
        `Frame upload recovered after ${threshold} failures`
      );
      expect(msgs.some((m) => /circuit breaker/i.test(m))).toBe(false);
    });
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// fetchPrinterId()
// ──────────────────────────────────────────────────────────────────────────────

describe("fetchPrinterId()", () => {
  it("returns printer ID from /api/v1/octo/printer/", async () => {
    mockFetch.mockResolvedValue(
      mockResponse(200, { printer: { id: 42 }, user: { is_pro: true } })
    );
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "token" },
      mockHttp,
      mockDispatcher
    );
    const id = await agent.fetchPrinterId();
    expect(id).toBe(42);
    expect(mockFetch).toHaveBeenCalledWith(
      "http://obico.local/api/v1/octo/printer/",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Token token" }),
      })
    );
  });

  it("returns null on non-200 response", async () => {
    mockFetch.mockResolvedValue(mockResponse(403));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "token" },
      mockHttp,
      mockDispatcher
    );
    expect(await agent.fetchPrinterId()).toBeNull();
  });

  it("returns null when fetch throws", async () => {
    mockFetch.mockRejectedValue(new Error("Network error"));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "token" },
      mockHttp,
      mockDispatcher
    );
    expect(await agent.fetchPrinterId()).toBeNull();
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// updateAgentInfo()
// ──────────────────────────────────────────────────────────────────────────────

describe("updateAgentInfo()", () => {
  it("PATCHes agent_name and agent_version to /api/v1/octo/printer/", async () => {
    mockFetch.mockResolvedValue(mockResponse(200, {}));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "mykey" },
      mockHttp,
      mockDispatcher
    );
    await agent.updateAgentInfo();
    const call = mockFetch.mock.calls[0];
    expect(call[0]).toBe("http://obico.local/api/v1/octo/printer/");
    const body = JSON.parse(call[1].body);
    expect(body.agent_name).toBe("moonraker_obico");
    expect(body.agent_version).toBe("2.1.0");
    expect(body.webcams).toBeUndefined();
  });

  it("does not throw when PATCH fails", async () => {
    mockFetch.mockResolvedValue(mockResponse(403, {}));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "bad" },
      mockHttp,
      mockDispatcher
    );
    await expect(agent.updateAgentInfo()).resolves.toBeUndefined();
  });

  it("does not throw when fetch throws", async () => {
    mockFetch.mockRejectedValue(new Error("Network error"));
    const agent = createObicoAgent(
      { serverUrl: "http://obico.local", apiKey: "bad" },
      mockHttp,
      mockDispatcher
    );
    await expect(agent.updateAgentInfo()).resolves.toBeUndefined();
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Circuit Breaker registration
// ──────────────────────────────────────────────────────────────────────────────

import { circuitBreakerRegistry } from "../lib/health";
import { CircuitState } from "../lib/circuit-breaker";

describe("Obico agent circuit breaker registration", () => {
  beforeEach(() => {
    circuitBreakerRegistry.delete("obico_ws");
  });

  it("registers a circuit breaker under 'obico_ws' when the agent is created", () => {
    const http = { fetch: jest.fn() } as any;
    const dispatcher = {
      pause: jest.fn(),
      resume: jest.fn(),
      cancel: jest.fn(),
    } as any;
    createObicoAgent(
      {
        serverUrl: "http://localhost:9999",
        apiKey: "k",
        streamUrl: "http://x/stream",
      },
      http,
      dispatcher
    );
    const cb = circuitBreakerRegistry.get("obico_ws");
    expect(cb).toBeDefined();
    expect(cb!.state).toBe(CircuitState.CLOSED);
  });

  it("allows reset() on the registered breaker to leave state CLOSED", () => {
    const http = { fetch: jest.fn() } as any;
    const dispatcher = {
      pause: jest.fn(),
      resume: jest.fn(),
      cancel: jest.fn(),
    } as any;
    createObicoAgent(
      {
        serverUrl: "http://localhost:9999",
        apiKey: "k",
        streamUrl: "http://x/stream",
      },
      http,
      dispatcher
    );
    const cb = circuitBreakerRegistry.get("obico_ws")!;
    cb.reset();
    expect(cb.state).toBe(CircuitState.CLOSED);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// WebSocket: connect / sendStatus / control dispatch
// ──────────────────────────────────────────────────────────────────────────────

describe("WebSocket", () => {
  let wss: WebSocketServer;
  let port: number;
  let serverSocket: WebSocket | null = null;

  beforeEach((done) => {
    serverSocket = null;
    wss = new WebSocketServer({ port: 0 });
    wss.on("connection", (ws) => {
      serverSocket = ws;
    });
    wss.on("listening", () => {
      port = boundPort(wss);
      done();
    });
  });

  afterEach((done) => {
    wss.close(done);
  });

  it("connects with Authorization bearer header", (done) => {
    const config: ObicoAgentConfig = {
      serverUrl: `http://localhost:${port}`,
      apiKey: "my-api-key",
    };
    wss.on("connection", (_ws, req) => {
      const authHeader = req.headers["authorization"] ?? "";
      expect(authHeader).toBe("bearer my-api-key");
      done();
    });
    const agent = createObicoAgent(config, mockHttp, mockDispatcher);
    agent.connect();
    setTimeout(() => agent.disconnect(), 200);
  });

  it("sendStatus() sends correct JSON over WebSocket", (done) => {
    const config: ObicoAgentConfig = {
      serverUrl: `http://localhost:${port}`,
      apiKey: "key",
    };
    const agent = createObicoAgent(config, mockHttp, mockDispatcher);
    agent.connect();

    // Wait for connection then send status
    setTimeout(() => {
      agent.sendStatus(idleStatus, null);
    }, 50);

    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        expect(msg.status).toBeDefined();
        expect(msg.status.state.text).toBe("Operational");
        agent.disconnect();
        done();
      });
    });
  });

  it("logs only the keys of received messages, not their content", (done) => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const agent = createObicoAgent(
      { serverUrl: `http://localhost:${port}`, apiKey: "key" },
      mockHttp,
      mockDispatcher
    );
    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ passthru: { ref: "r", secret_marker: "tok" } }));
      setTimeout(() => {
        const logged = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
        logSpy.mockRestore();
        agent.disconnect();
        try {
          expect(logged).toContain("passthru");
          expect(logged).not.toContain("secret_marker");
          expect(logged).not.toContain("tok");
          done();
        } catch (e) {
          done(e);
        }
      }, 100);
    });
    agent.connect();
  });

  it("dispatches pause command to PrusaLink dispatcher", (done) => {
    const config: ObicoAgentConfig = {
      serverUrl: `http://localhost:${port}`,
      apiKey: "key",
    };
    const agent = createObicoAgent(config, mockHttp, mockDispatcher);
    agent.connect();

    wss.on("connection", (ws) => {
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            passthru: {
              ref: "ref-1",
              target: "Printer",
              func: "pause",
              args: [],
              kwargs: {},
            },
          })
        );
      }, 50);
    });

    setTimeout(() => {
      expect(mockDispatcher.pause).toHaveBeenCalled();
      agent.disconnect();
      done();
    }, 200);
  });

  it("dispatches resume command", (done) => {
    const config: ObicoAgentConfig = {
      serverUrl: `http://localhost:${port}`,
      apiKey: "key",
    };
    const agent = createObicoAgent(config, mockHttp, mockDispatcher);
    agent.connect();

    wss.on("connection", (ws) => {
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            passthru: {
              ref: "ref-2",
              target: "Printer",
              func: "resume",
              args: [],
              kwargs: {},
            },
          })
        );
      }, 50);
    });

    setTimeout(() => {
      expect(mockDispatcher.resume).toHaveBeenCalled();
      agent.disconnect();
      done();
    }, 200);
  });

  it("dispatches cancel command", (done) => {
    const config: ObicoAgentConfig = {
      serverUrl: `http://localhost:${port}`,
      apiKey: "key",
    };
    const agent = createObicoAgent(config, mockHttp, mockDispatcher);
    agent.connect();

    wss.on("connection", (ws) => {
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            passthru: {
              ref: "ref-3",
              target: "Printer",
              func: "cancel",
              args: [],
              kwargs: {},
            },
          })
        );
      }, 50);
    });

    setTimeout(() => {
      expect(mockDispatcher.cancel).toHaveBeenCalled();
      agent.disconnect();
      done();
    }, 200);
  });

  it("dispatches pause via commands[] format (real Obico protocol)", (done) => {
    const agent = createObicoAgent(
      { serverUrl: `http://localhost:${port}`, apiKey: "key" },
      mockHttp,
      mockDispatcher
    );
    agent.connect();

    wss.on("connection", (ws) => {
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            commands: [
              {
                cmd: "pause",
                args: { retract: 6.5, lift_z: 2.5, tools_off: true },
                initiator: "api",
              },
            ],
            type: "printer.message",
          })
        );
      }, 50);
    });

    setTimeout(() => {
      expect(mockDispatcher.pause).toHaveBeenCalled();
      agent.disconnect();
      done();
    }, 200);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Print passthru commands (PRINT-01..04)
// ──────────────────────────────────────────────────────────────────────────────

describe("Print passthru commands", () => {
  let wss: WebSocketServer;
  let port: number;
  let serverSocket: WebSocket | null = null;

  beforeEach((done) => {
    serverSocket = null;
    wss = new WebSocketServer({ port: 0 });
    wss.on("connection", (ws) => {
      serverSocket = ws;
    });
    wss.on("listening", () => {
      port = boundPort(wss);
      done();
    });
    jest.clearAllMocks();
  });

  afterEach((done) => {
    wss.close(done);
  });

  function makeAgent() {
    return createObicoAgent(
      { serverUrl: `http://localhost:${port}`, apiKey: "key" },
      mockHttp,
      mockDispatcher,
      undefined,
      // #122: a fresh, memory-only cache per agent without lookup pauses.
      createFileSizeCache({ pauseMs: 0 })
    );
  }

  // Test 1 (PRINT-01 Lokal-ACK): start_printer_local_print → startPrint + ACK
  it("PRINT-01: start_printer_local_print calls startPrint and sends ACK", (done) => {
    const agent = makeAgent();
    agent.connect();

    const received: string[] = [];

    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        received.push(data.toString());
      });
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            passthru: {
              target: "file_operations",
              func: "start_printer_local_print",
              ref: "R1",
              args: [
                {
                  url: "http://obico.local/files/foo.gcode",
                  agent_signature: "sig",
                },
              ],
            },
          })
        );
      }, 50);
    });

    setTimeout(() => {
      expect(mockDispatcher.startPrint).toHaveBeenCalledWith("foo.gcode");
      const ack = received.find((m) => m.includes('"ref":"R1"'));
      expect(ack).toBeDefined();
      const parsed = JSON.parse(ack!);
      expect(parsed.passthru.ref).toBe("R1");
      expect(parsed.passthru.ret).toBe("Success");
      agent.disconnect();
      done();
    }, 300);
  });

  // Test 2 (PRINT-01 Lokal-Error-ACK): startPrint rejects → error ACK
  it("PRINT-01: sends error ACK when startPrint rejects", (done) => {
    (mockDispatcher.startPrint as jest.Mock).mockRejectedValueOnce(
      new Error("printer busy")
    );

    const agent = makeAgent();
    agent.connect();

    const received: string[] = [];

    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        received.push(data.toString());
      });
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            passthru: {
              target: "file_operations",
              func: "start_printer_local_print",
              ref: "R2",
              args: [{ url: "http://obico.local/files/test.gcode" }],
            },
          })
        );
      }, 50);
    });

    setTimeout(() => {
      const ack = received.find((m) => m.includes('"ref":"R2"'));
      expect(ack).toBeDefined();
      const parsed = JSON.parse(ack!);
      expect(parsed.passthru.ref).toBe("R2");
      expect(parsed.passthru.error).toMatch(/printer busy/);
      agent.disconnect();
      done();
    }, 300);
  });

  // #113: printer control failures are reported back to Obico and the dashboard
  beforeEach(async () => {
    (await import("../lib/health")).healthMonitor.clearErrors("prusalink");
  });

  function sendAndCollect(
    msg: object,
    check: (received: string[]) => void | Promise<void>,
    done: jest.DoneCallback
  ) {
    const agent = makeAgent();
    agent.connect();
    const received: string[] = [];
    wss.on("connection", (ws) => {
      ws.on("message", (data) => received.push(data.toString()));
      setTimeout(() => ws.send(JSON.stringify(msg)), 50);
    });
    setTimeout(async () => {
      try {
        await check(received);
        done();
      } catch (err) {
        done(err);
      } finally {
        agent.disconnect();
      }
    }, 300);
  }

  const prusalinkErrors = async () =>
    (await import("../lib/health")).healthMonitor
      .getComponentStats("prusalink")
      .lastErrors.map((e) => e.msg);

  it("#113: sends passthru error and shows a WARN when Printer.pause rejects", (done) => {
    (mockDispatcher.pause as jest.Mock).mockRejectedValueOnce(
      new Error("409 Conflict")
    );
    sendAndCollect(
      { passthru: { target: "Printer", func: "pause", ref: "C1" } },
      async (received) => {
        const ack = received.find((m) => m.includes('"ref":"C1"'));
        expect(ack).toBeDefined();
        expect(JSON.parse(ack!).passthru.error).toMatch(/409 Conflict/);
        expect(await prusalinkErrors()).toContainEqual(
          expect.stringMatching(/pause failed: 409 Conflict/)
        );
      },
      done
    );
  });

  it("#113: sends passthru Success ack when Printer.cancel succeeds", (done) => {
    sendAndCollect(
      { passthru: { target: "Printer", func: "cancel", ref: "C2" } },
      (received) => {
        const ack = received.find((m) => m.includes('"ref":"C2"'));
        expect(ack).toBeDefined();
        expect(JSON.parse(ack!).passthru.ret).toBe("Success");
      },
      done
    );
  });

  it("#121: replies with an error to an unknown passthru target", (done) => {
    sendAndCollect(
      { passthru: { target: "octoprint", func: "list", ref: "U1" } },
      (received) => {
        const ack = received.find((m) => m.includes('"ref":"U1"'));
        expect(ack).toBeDefined();
        expect(JSON.parse(ack!).passthru.error).toBe(
          "unsupported: octoprint.list"
        );
      },
      done
    );
  });

  it("#121: replies with an error to an unknown func on a known target", (done) => {
    sendAndCollect(
      { passthru: { target: "Printer", func: "home", ref: "U2" } },
      (received) => {
        const ack = received.find((m) => m.includes('"ref":"U2"'));
        expect(ack).toBeDefined();
        expect(JSON.parse(ack!).passthru.error).toBe(
          "unsupported: Printer.home"
        );
      },
      done
    );
  });

  it("#121: logs target and func of unsupported passthru, not args", (done) => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    sendAndCollect(
      {
        passthru: {
          target: "file_operations",
          func: "nope",
          args: ["secret_arg"],
        },
      },
      () => {
        const logged = warnSpy.mock.calls.map((c) => c.join(" ")).join("\n");
        warnSpy.mockRestore();
        expect(logged).toContain("unsupported passthru file_operations.nope");
        expect(logged).not.toContain("secret_arg");
      },
      done
    );
  });

  const replyFor = (received: string[], ref: string) => {
    const m = received.find((r) => r.includes(`"ref":"${ref}"`));
    expect(m).toBeDefined();
    return JSON.parse(m!).passthru;
  };

  it("#122: answers _file_manager.list_files with OctoPrint-shaped local files", (done) => {
    sendAndCollect(
      {
        passthru: {
          target: "_file_manager",
          func: "list_files",
          kwargs: { path: "", recursive: false, level: 1 },
          ref: "F1",
        },
      },
      (received) => {
        const reply = replyFor(received, "F1");
        // Newest first: older Obico builds show the list in reply order.
        expect(Object.keys(reply.ret.local)).toEqual([
          "CUBE~1.BGC",
          "BENCHY~1.BGC",
        ]);
        // Obico links the detail page by `path` and looks the file up by
        // `name`, so both carry the long display name.
        expect(reply.ret.local["BENCHY~1.BGC"]).toMatchObject({
          name: "benchy.bgcode",
          display: "benchy.bgcode",
          path: "benchy.bgcode",
          type: "machinecode",
          // Unknown until the background lookup finishes.
          size: 0,
          date: 1767225600,
        });
      },
      done
    );
  });

  it("#122: list_files with filter returns only matching files", (done) => {
    sendAndCollect(
      {
        passthru: {
          target: "_file_manager",
          func: "list_files",
          kwargs: { filter: "CUBE", recursive: true },
          ref: "F2",
        },
      },
      (received) => {
        expect(Object.keys(replyFor(received, "F2").ret.local)).toEqual([
          "CUBE~1.BGC",
        ]);
      },
      done
    );
  });

  const manyFiles = Array.from({ length: 12 }, (_, i) => ({
    name: `F${i}.BGC`,
    displayName: `f${i}.bgcode`,
    path: `/usb/F${i}.BGC`,
    size: 0,
    date: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  }));

  it("#122: select_file maps the display name from list_files to the PrusaLink name", (done) => {
    (mockDispatcher.listFiles as jest.Mock).mockResolvedValueOnce(manyFiles);
    (mockDispatcher.startPrint as jest.Mock).mockClear();
    sendAndCollect(
      {
        passthru: {
          target: "_printer",
          func: "select_file",
          args: ["f3.bgcode", null],
          kwargs: { printAfterSelect: true },
          ref: "S8",
        },
      },
      (received) => {
        expect(mockDispatcher.startPrint).toHaveBeenCalledWith("F3.BGC");
        expect(replyFor(received, "S8").ret).toBe("Success");
      },
      done
    );
  });

  it("#122: select_file accepts a listed file", (done) => {
    (mockDispatcher.listFiles as jest.Mock).mockResolvedValueOnce(manyFiles);
    (mockDispatcher.startPrint as jest.Mock).mockClear();
    sendAndCollect(
      {
        passthru: {
          target: "_printer",
          func: "select_file",
          args: ["F0.BGC", null],
          kwargs: { printAfterSelect: true },
          ref: "S9",
        },
      },
      (received) => {
        expect(mockDispatcher.startPrint).toHaveBeenCalledWith("F0.BGC");
        expect(replyFor(received, "S9").ret).toBe("Success");
      },
      done
    );
  });

  it("#122: list_files answers at once and reports sizes looked up in the background", (done) => {
    const files = manyFiles
      .slice(0, 2)
      .map((f) => ({ ...f, name: `BG${f.name}` }));
    // The second list_files is served from the cached file list.
    (mockDispatcher.listFiles as jest.Mock).mockResolvedValueOnce(files);
    (mockDispatcher.getFileSize as jest.Mock).mockClear();
    const msg = (ref: string) =>
      JSON.stringify({
        passthru: { target: "_file_manager", func: "list_files", ref },
      });
    const agent = makeAgent();
    agent.connect();
    const received: string[] = [];
    wss.on("connection", (ws) => {
      ws.on("message", (data) => received.push(data.toString()));
      setTimeout(() => ws.send(msg("C1")), 50);
      setTimeout(() => ws.send(msg("C2")), 150);
    });
    setTimeout(() => {
      try {
        expect(replyFor(received, "C1").ret.local["BGF1.BGC"].size).toBe(0);
        expect(replyFor(received, "C2").ret.local["BGF1.BGC"].size).toBe(4321);
        expect(mockDispatcher.getFileSize).toHaveBeenCalledTimes(2);
        done();
      } catch (err) {
        done(err);
      } finally {
        agent.disconnect();
      }
    }, 300);
  });

  it("#122: list_files replies with an error when PrusaLink fails", (done) => {
    (mockDispatcher.listFiles as jest.Mock).mockRejectedValueOnce(
      new Error("listFiles failed: 500")
    );
    sendAndCollect(
      { passthru: { target: "_file_manager", func: "list_files", ref: "F3" } },
      (received) => {
        expect(replyFor(received, "F3").error).toBe("printer request failed");
      },
      done
    );
  });

  it("#122: _printer.select_file with printAfterSelect starts the print", (done) => {
    (mockDispatcher.startPrint as jest.Mock).mockClear();
    sendAndCollect(
      {
        passthru: {
          target: "_printer",
          func: "select_file",
          args: ["CUBE~1.BGC", null],
          kwargs: { printAfterSelect: "true" },
          ref: "S1",
        },
      },
      (received) => {
        expect(mockDispatcher.startPrint).toHaveBeenCalledWith("CUBE~1.BGC");
        expect(replyFor(received, "S1").ret).toBe("Success");
      },
      done
    );
  });

  it.each([["../etc/passwd"], ["%2e%2e"], ["a?b"], ["a\\b"], ["UNKNOWN.BGC"]])(
    "#122: select_file rejects %s (not in file list) without printing",
    (name, done) => {
      (mockDispatcher.startPrint as jest.Mock).mockClear();
      sendAndCollect(
        {
          passthru: {
            target: "_printer",
            func: "select_file",
            args: [name, null],
            kwargs: { printAfterSelect: "true" },
            ref: "S2",
          },
        },
        (received) => {
          expect(mockDispatcher.startPrint).not.toHaveBeenCalled();
          expect(replyFor(received, "S2").error).toBe("file not found");
        },
        done as jest.DoneCallback
      );
    }
  );

  it("#122: select_file replies with a generic error when startPrint fails", (done) => {
    (mockDispatcher.startPrint as jest.Mock).mockRejectedValueOnce(
      new Error("startPrint failed: 409 secret detail")
    );
    sendAndCollect(
      {
        passthru: {
          target: "_printer",
          func: "select_file",
          args: ["CUBE~1.BGC", null],
          kwargs: { printAfterSelect: true },
          ref: "S4",
        },
      },
      (received) => {
        expect(replyFor(received, "S4").error).toBe("printer request failed");
      },
      done
    );
  });

  it("#122: select_file without printAfterSelect replies with an error", (done) => {
    (mockDispatcher.startPrint as jest.Mock).mockClear();
    sendAndCollect(
      {
        passthru: {
          target: "_printer",
          func: "select_file",
          args: ["CUBE~1.BGC", null],
          ref: "S3",
        },
      },
      (received) => {
        expect(mockDispatcher.startPrint).not.toHaveBeenCalled();
        expect(replyFor(received, "S3").error).toMatch(/printAfterSelect/);
      },
      done
    );
  });

  it("#113: shows a WARN when commands[] resume rejects", (done) => {
    (mockDispatcher.resume as jest.Mock).mockRejectedValueOnce(
      new Error("offline")
    );
    sendAndCollect(
      { commands: [{ cmd: "resume" }] },
      async () => {
        expect(await prusalinkErrors()).toContainEqual(
          expect.stringMatching(/resume failed: offline/)
        );
      },
      done
    );
  });

  it("#113: a later successful command clears the command-failure WARN", (done) => {
    (mockDispatcher.pause as jest.Mock).mockRejectedValueOnce(
      new Error("offline")
    );
    const agent = makeAgent();
    agent.connect();
    wss.on("connection", (ws) => {
      setTimeout(
        () => ws.send(JSON.stringify({ commands: [{ cmd: "pause" }] })),
        50
      );
      setTimeout(
        () => ws.send(JSON.stringify({ commands: [{ cmd: "pause" }] })),
        150
      );
    });
    setTimeout(async () => {
      expect(await prusalinkErrors()).not.toContainEqual(
        expect.stringMatching(/pause failed/)
      );
      agent.disconnect();
      done();
    }, 300);
  });

  it("#113: does not add a second WARN for a failure the client already reported", (done) => {
    import("../lib/health-monitor").then(({ markReported }) => {
      (mockDispatcher.pause as jest.Mock).mockRejectedValueOnce(
        markReported(new Error("pause failed: 503"))
      );
      sendAndCollect(
        { commands: [{ cmd: "pause" }] },
        async () => {
          expect(await prusalinkErrors()).not.toContainEqual(
            expect.stringMatching(/pause failed/)
          );
        },
        done
      );
    });
  });

  // Test 3 (PRINT-02 args/kwargs Tolerance): kwargs instead of args
  it("PRINT-02: handles kwargs envelope same as args", (done) => {
    const agent = makeAgent();
    agent.connect();

    wss.on("connection", (ws) => {
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            passthru: {
              target: "file_operations",
              func: "start_printer_local_print",
              ref: "R3",
              kwargs: { url: "http://obico.local/files/kwargs.gcode" },
            },
          })
        );
      }, 50);
    });

    setTimeout(() => {
      expect(mockDispatcher.startPrint).toHaveBeenCalledWith("kwargs.gcode");
      agent.disconnect();
      done();
    }, 300);
  });

  // Test 4 (PRINT-03 Download-Flow): file_downloader.download → upload + startPrint + ACK + fileId
  it("PRINT-03: file_downloader.download calls uploadFile + startPrint, sends ACK, sets fileId", (done) => {
    // Mock http.fetch for the download
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: () =>
        Promise.resolve(Buffer.from("fake gcode content").buffer),
    } as unknown as Response);

    const agent = makeAgent();
    agent.connect();

    const received: string[] = [];

    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        received.push(data.toString());
      });
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            passthru: {
              target: "file_downloader",
              func: "download",
              ref: "R4",
              args: [
                {
                  url: `http://localhost:${port}/files/benchy.gcode`,
                  safe_filename: "benchy.gcode",
                  id: 42,
                  filename: "benchy.gcode",
                },
              ],
            },
          })
        );
      }, 50);
    });

    setTimeout(() => {
      expect(mockDispatcher.uploadFile).toHaveBeenCalledWith(
        "benchy.gcode",
        expect.any(Buffer),
        { overwrite: true }
      );
      expect(mockDispatcher.startPrint).toHaveBeenCalledWith("benchy.gcode");
      const ack = received.find((m) => m.includes('"ref":"R4"'));
      expect(ack).toBeDefined();
      const parsed = JSON.parse(ack!);
      expect(parsed.passthru.ref).toBe("R4");
      expect(parsed.passthru.ret).toEqual({ target_path: "benchy.gcode" });
      agent.disconnect();
      done();
    }, 500);
  });

  // Test 5 (PRINT-03 Path-Traversal-Mitigation): basename applied to safe_filename
  it("PRINT-03: path traversal in safe_filename is mitigated via basename", (done) => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: () => Promise.resolve(Buffer.from("data").buffer),
    } as unknown as Response);

    const agent = makeAgent();
    agent.connect();

    wss.on("connection", (ws) => {
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            passthru: {
              target: "file_downloader",
              func: "download",
              ref: "R5",
              args: [
                {
                  url: `http://localhost:${port}/files/passwd`,
                  safe_filename: "../../etc/passwd",
                  id: 99,
                  filename: "passwd",
                },
              ],
            },
          })
        );
      }, 50);
    });

    setTimeout(() => {
      expect(mockDispatcher.uploadFile).toHaveBeenCalledWith(
        "passwd",
        expect.any(Buffer),
        { overwrite: true }
      );
      expect(mockDispatcher.startPrint).toHaveBeenCalledWith("passwd");
      agent.disconnect();
      done();
    }, 500);
  });

  // Test 6 (PRINT-03 SSRF-Mitigation): non-http/https URL → error ACK
  it("PRINT-03: SSRF mitigation rejects non-http/https URL (e.g. file://)", (done) => {
    const agent = makeAgent();
    agent.connect();

    const received: string[] = [];

    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        received.push(data.toString());
      });
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            passthru: {
              target: "file_downloader",
              func: "download",
              ref: "R6",
              args: [
                {
                  url: "file:///etc/passwd",
                  safe_filename: "passwd.gcode",
                  id: 1,
                  filename: "passwd.gcode",
                },
              ],
            },
          })
        );
      }, 50);
    });

    setTimeout(() => {
      expect(mockDispatcher.uploadFile).not.toHaveBeenCalled();
      expect(mockDispatcher.startPrint).not.toHaveBeenCalled();
      const ack = received.find((m) => m.includes('"ref":"R6"'));
      expect(ack).toBeDefined();
      const parsed = JSON.parse(ack!);
      expect(parsed.passthru.error).toBeDefined();
      agent.disconnect();
      done();
    }, 300);
  });

  // Test 7 (PRINT-04 fileId in Status): after download-print, sendStatus includes obico_g_code_file_id
  it("PRINT-04: obico_g_code_file_id is set in status after download-print", (done) => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: () => Promise.resolve(Buffer.from("gcode").buffer),
    } as unknown as Response);

    const agent = makeAgent();
    agent.connect();

    const received: string[] = [];

    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        received.push(data.toString());
      });
      setTimeout(() => {
        // trigger download
        ws.send(
          JSON.stringify({
            passthru: {
              target: "file_downloader",
              func: "download",
              ref: "R7",
              args: [
                {
                  url: `http://localhost:${port}/f.gcode`,
                  safe_filename: "f.gcode",
                  id: 42,
                  filename: "f.gcode",
                },
              ],
            },
          })
        );
      }, 50);
    });

    // After download completes, sendStatus should include fileId=42
    setTimeout(() => {
      agent.sendStatus(printingStatus, activeJob);
      setTimeout(() => {
        const statusMsg = received.find((m) => {
          try {
            const p = JSON.parse(m);
            return p.status !== undefined;
          } catch {
            return false;
          }
        });
        expect(statusMsg).toBeDefined();
        const parsed = JSON.parse(statusMsg!);
        expect(parsed.status.job.file.obico_g_code_file_id).toBe(42);
        agent.disconnect();
        done();
      }, 100);
    }, 400);
  });

  it("keeps the file id and progress on the status that closes a cancelled print", (done) => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: () => Promise.resolve(Buffer.from("gcode").buffer),
    } as unknown as Response);
    const agent = makeAgent();
    const received: string[] = [];
    wss.on("connection", (ws) => {
      ws.on("message", (data) => received.push(data.toString()));
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            passthru: {
              target: "file_downloader",
              func: "download",
              ref: "R9",
              args: [
                {
                  url: `http://localhost:${port}/f.gcode`,
                  safe_filename: "f.gcode",
                  id: 42,
                  filename: "f.gcode",
                },
              ],
            },
          })
        );
      }, 50);
    });
    agent.connect();

    setTimeout(() => {
      agent.sendStatus(printingStatus, activeJob);
      agent.sendStatus({ ...idleStatus, state: "STOPPED" }, null);
      // The next print starts before the bridge sees another idle status.
      agent.sendStatus(printingStatus, { ...activeJob, id: 2 });
      setTimeout(() => {
        const msgs = received.map((m) => JSON.parse(m)).filter((m) => m.status);
        agent.disconnect();
        expect(msgs).toHaveLength(3);
        expect(msgs[1].event).toEqual({ event_type: "PrintCancelled" });
        expect(msgs[1].status.job.file).toEqual(msgs[0].status.job.file);
        expect(msgs[1].status.job.file.obico_g_code_file_id).toBe(42);
        expect(msgs[1].status.progress.completion).toBe(activeJob.progress);
        expect(msgs[1].status.progress.printTime).toBe(activeJob.timePrinting);
        expect(msgs[2].status.job.file.obico_g_code_file_id).toBeNull();
        done();
      }, 100);
    }, 400);
  });

  // Test 8 (PRINT-04 Reset bei IDLE): activePrintFileId reset to null on IDLE
  it("PRINT-04: activePrintFileId reset to null when printer becomes IDLE", (done) => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: () => Promise.resolve(Buffer.from("gcode").buffer),
    } as unknown as Response);

    const agent = makeAgent();
    agent.connect();

    const received: string[] = [];

    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        received.push(data.toString());
      });
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            passthru: {
              target: "file_downloader",
              func: "download",
              ref: "R8",
              args: [
                {
                  url: `http://localhost:${port}/f.gcode`,
                  safe_filename: "f.gcode",
                  id: 42,
                  filename: "f.gcode",
                },
              ],
            },
          })
        );
      }, 50);
    });

    setTimeout(() => {
      // Send IDLE status — should reset fileId
      agent.sendStatus(idleStatus, null);
      setTimeout(() => {
        // Send a second status — should now have null fileId
        agent.sendStatus(printingStatus, activeJob);
        setTimeout(() => {
          const statusMsgs = received.filter((m) => {
            try {
              return JSON.parse(m).status !== undefined;
            } catch {
              return false;
            }
          });
          // The second status message should have null fileId (after IDLE reset)
          const secondStatus = JSON.parse(statusMsgs[statusMsgs.length - 1]);
          expect(secondStatus.status.job.file.obico_g_code_file_id).toBeNull();
          agent.disconnect();
          done();
        }, 100);
      }, 50);
    }, 400);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// http.tunnelv2 handler (INFRA-02)
// ──────────────────────────────────────────────────────────────────────────────

describe("http.tunnelv2 handler", () => {
  let tunnelServer: http.Server;
  let tunnelPort: number;

  let wss: WebSocketServer;
  let wsPort: number;

  // Last request the local server received, to check what the tunnel forwarded
  const lastRequest: {
    method?: string;
    url?: string;
    headers?: http.IncomingHttpHeaders;
  } = {};

  beforeAll((done) => {
    tunnelServer = http.createServer((req, res) => {
      lastRequest.method = req.method;
      lastRequest.url = req.url;
      lastRequest.headers = req.headers;
      if (req.url === "/api/files?size=big") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("X".repeat(2000));
        return;
      }
      if (req.url === "/api/files?size=slow") {
        // Answers after 15 s, past the 10 s tunnel timeout
        setTimeout(() => {
          try {
            res.end("late");
          } catch {
            /* closed */
          }
        }, 15000);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ files: [] }));
    });
    tunnelServer.listen(0, "127.0.0.1", () => {
      tunnelPort = (tunnelServer.address() as { port: number }).port;
      done();
    });
  });

  afterAll((done) => {
    tunnelServer.close(() => done());
  });

  beforeEach((done) => {
    wss = new WebSocketServer({ port: 0 });
    wss.on("listening", () => {
      wsPort = boundPort(wss);
      done();
    });
    jest.clearAllMocks();
    lastRequest.method = undefined;
    lastRequest.url = undefined;
    lastRequest.headers = undefined;
  });

  afterEach((done) => {
    wss.close(done);
  });

  function makeAgent(localPort = tunnelPort) {
    return createObicoAgent(
      {
        serverUrl: `http://localhost:${wsPort}`,
        apiKey: "key",
        localPort,
        streamUrl: "http://192.168.1.50:3000/stream",
        bridgeUrl: "http://192.168.1.50:3000",
      },
      mockHttp,
      mockDispatcher
    );
  }

  function waitForTunnelResponse(
    serverSocket: WebSocket,
    ref: string,
    timeoutMs = 12000
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(new Error(`Timeout waiting for tunnel response ref=${ref}`)),
        timeoutMs
      );
      serverSocket.on("message", (data) => {
        try {
          if (typeof data === "string" || !Buffer.isBuffer(data)) return;
          const msg = BSON.deserialize(data, { promoteBuffers: true });
          if (msg["http.tunnelv2"]?.ref === ref) {
            clearTimeout(timer);
            resolve(msg["http.tunnelv2"]);
          }
        } catch {
          /* ignore */
        }
      });
    });
  }

  function tunnelRoundTrip(
    request: object,
    ref: string,
    localPort = tunnelPort
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const agent = makeAgent(localPort);
      wss.on("connection", (serverSocket) => {
        waitForTunnelResponse(serverSocket, ref)
          .then(resolve, reject)
          .finally(() => agent.disconnect());
        serverSocket.send(
          BSON.serialize({ "http.tunnelv2": { ref, headers: {}, ...request } })
        );
      });
      agent.connect();
    });
  }

  it("INFRA-02 T1: proxies GET /api/files and sends http.tunnelv2 response", async () => {
    const tunnel = await tunnelRoundTrip(
      { method: "GET", path: "/api/files", timeout: 10 },
      "T1"
    );
    expect(tunnel.ref).toBe("T1");
    expect(tunnel.response.status).toBe(200);
    expect(Buffer.isBuffer(tunnel.response.content)).toBe(true);
    expect(tunnel.response.compressed).toBe(false);
    expect(Array.isArray(tunnel.response.cookies)).toBe(true);
    expect(JSON.parse(tunnel.response.content.toString())).toEqual({
      files: [],
    });
  });

  it("INFRA-02 T2: compresses body >= 1000 bytes (compressed=true)", async () => {
    const tunnel = await tunnelRoundTrip(
      { method: "get", path: "/api/files?size=big" },
      "T2"
    );
    expect(tunnel.response.compressed).toBe(true);
    expect(zlib.inflateSync(tunnel.response.content).toString()).toBe(
      "X".repeat(2000)
    );
  });

  it("INFRA-02 T3: forwards the query string unchanged", async () => {
    await tunnelRoundTrip(
      { method: "get", path: "/api/files?a=1&b=%2F" },
      "T3"
    );
    expect(lastRequest.url).toBe("/api/files?a=1&b=%2F");
  });

  it("INFRA-02 T4: rejects PUT method with 405", async () => {
    const tunnel = await tunnelRoundTrip(
      { method: "PUT", path: "/api/files" },
      "T4"
    );
    expect(tunnel.response.status).toBe(405);
    expect(lastRequest.method).toBeUndefined();
  });

  it("INFRA-02 T5: rejects path outside /api/ with 403", async () => {
    const tunnel = await tunnelRoundTrip(
      { method: "GET", path: "/etc/passwd" },
      "T5"
    );
    expect(tunnel.response.status).toBe(403);
  });

  it("INFRA-02 T6: returns 504 when local HTTP request times out", async () => {
    const tunnel = await tunnelRoundTrip(
      { method: "GET", path: "/api/files?size=slow", timeout: 10 },
      "T6"
    );
    expect(tunnel.response.status).toBe(504);
  }, 15000);

  it("INFRA-02 T7: returns 502 when local HTTP server is unreachable", async () => {
    const tunnel = await tunnelRoundTrip(
      { method: "GET", path: "/api/files", timeout: 5 },
      "T7",
      19999 // nothing listening here
    );
    expect(tunnel.response.status).toBe(502);
  });

  it("INFRA-02 T8: asks the local server for an uncompressed response", async () => {
    await tunnelRoundTrip(
      {
        method: "GET",
        path: "/api/files",
        headers: { "Accept-Encoding": "gzip, br" },
      },
      "T8"
    );
    expect(lastRequest.headers?.["accept-encoding"]).toBe("identity");
  });

  it.each([
    ["POST", "/api/setup/save"],
    ["POST", "/api/wizard/test-prusalink"],
    ["GET", "/api/wizard/configured"],
    ["POST", "/api/bridge/reconnect"],
    ["POST", "/api/control"],
    ["GET", "/api/config"],
    ["POST", "/api/files/upload"],
    ["POST", "/api/files/a.gcode/print"],
    ["DELETE", "/api/files/a.gcode"],
    ["POST", "/api/files"],
    ["GET", "/api/files/"],
    ["GET", "/API/files"],
    ["GET", "/api/../index.html"],
    ["GET", "/api/./files"],
    ["GET", "/api/%2e%2e/setup/save"],
    ["GET", "/api/%2E%2E/x"],
    ["GET", "/api%2ffiles"],
    ["GET", "/api%2Ffiles"],
    ["GET", "/api/files%00"],
    ["GET", "/api\\files"],
    ["GET", "//api/files"],
    ["GET", "/api//files"],
    ["GET", "api/files"],
  ])("INFRA-02 T9: rejects %s %s with 403", async (method, path) => {
    const tunnel = await tunnelRoundTrip({ method, path }, "T9");
    expect(tunnel.response.status).toBe(403);
    expect(lastRequest.url).toBeUndefined();
  });

  it("INFRA-02 T10: rejects PUT via tunnel with 405 even on an allowed path", async () => {
    const tunnel = await tunnelRoundTrip(
      { method: "put", path: "/api/files", data: Buffer.from("x") },
      "T10"
    );
    expect(tunnel.response.status).toBe(405);
  });

  it("answers GET / with a LAN-only HTML page linking to the bridge", async () => {
    const tunnel = await tunnelRoundTrip(
      { method: "get", path: "/?x=1", data: Buffer.alloc(0) },
      "ROOT"
    );
    expect(tunnel.response.status).toBe(200);
    expect(tunnel.response.headers["Content-Type"]).toMatch(/text\/html/);
    const raw: Buffer = tunnel.response.content;
    const html = (
      tunnel.response.compressed ? zlib.inflateSync(raw) : raw
    ).toString();
    expect(html).toContain('href="http://192.168.1.50:3000/"');
    expect(html).toMatch(/LAN/);
    expect(html).not.toMatch(/<(script|link|img)\b/i);
  });

  it("rejects other UI paths such as /assets/ with 403", async () => {
    const tunnel = await tunnelRoundTrip(
      { method: "get", path: "/assets/index.js" },
      "ASSET"
    );
    expect(tunnel.response.status).toBe(403);
  });

  it("rejects POST / with 403", async () => {
    const tunnel = await tunnelRoundTrip(
      { method: "post", path: "/" },
      "ROOTPOST"
    );
    expect(tunnel.response.status).toBe(403);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// FINISHING state: Job-Context-Caching and print id persistence (Gap 1 fix)
// ──────────────────────────────────────────────────────────────────────────────

describe("FINISHING state handling", () => {
  let wss: WebSocketServer;
  let port: number;

  beforeEach((done) => {
    wss = new WebSocketServer({ port: 0 });
    wss.on("listening", () => {
      port = boundPort(wss);
      done();
    });
    jest.clearAllMocks();
  });

  afterEach((done) => {
    wss.close(done);
  });

  it("preserves the print id and job context across PRINTING → FINISHING → IDLE", (done) => {
    const agent = createObicoAgent(
      { serverUrl: `http://localhost:${port}`, apiKey: "key" },
      mockHttp,
      mockDispatcher
    );
    agent.connect();

    const received: string[] = [];

    const printingJob: JobInfo = {
      id: 1,
      state: "PRINTING",
      progress: 99.0,
      timePrinting: 3600,
      timeRemaining: 10,
      fileName: "test.gcode",
      displayName: "test_0.2mm.gcode",
      currentLayer: 80,
      totalLayers: 80,
      posZMm: 12.4,
    };

    const finishingStatus: PrinterStatus = {
      ...idleStatus,
      state: "FINISHING",
    };

    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        received.push(data.toString());
      });
    });

    setTimeout(() => {
      // Step 1: PRINTING with job — caches job
      agent.sendStatus(printingStatus, printingJob);

      setTimeout(() => {
        // Step 2: FINISHING with job=null — must use cached job and its id
        agent.sendStatus(finishingStatus, null);

        setTimeout(() => {
          // Step 3: IDLE — resets cachedJob
          agent.sendStatus(idleStatus, null);

          setTimeout(() => {
            const statusMsgs = received
              .map((m) => {
                try {
                  const p = JSON.parse(m);
                  return p.status !== undefined ? p : null;
                } catch {
                  return null;
                }
              })
              .filter(Boolean);

            // We expect at least 3 status messages
            expect(statusMsgs.length).toBeGreaterThanOrEqual(3);

            // Second message (FINISHING) must have:
            const finishingMsg = statusMsgs[1];
            expect(finishingMsg.status.state.flags.finishing).toBe(true);
            expect(finishingMsg.current_print_ts).toBeGreaterThan(0);
            expect(finishingMsg.current_print_ts).toBe(
              statusMsgs[0].current_print_ts
            );
            expect(finishingMsg.status.job.file.name).toBe("test_0.2mm.gcode");

            // Third message (IDLE) must have current_print_ts === -1
            const idleMsg = statusMsgs[2];
            expect(idleMsg.current_print_ts).toBe(-1);

            agent.disconnect();
            done();
          }, 50);
        }, 50);
      }, 50);
    }, 50);
  });

  it("preserves job context on direct PRINTING → FINISHED → IDLE (Prusa Core One path)", (done) => {
    const agent = createObicoAgent(
      { serverUrl: `http://localhost:${port}`, apiKey: "key" },
      mockHttp,
      mockDispatcher
    );
    agent.connect();

    const received: string[] = [];

    const printingJob: JobInfo = {
      id: 2,
      state: "PRINTING",
      progress: 100.0,
      timePrinting: 7200,
      timeRemaining: 0,
      fileName: "test.gcode",
      displayName: "test_0.2mm.gcode",
      currentLayer: 100,
      totalLayers: 100,
      posZMm: 20.0,
    };

    const finishedStatus: PrinterStatus = {
      ...idleStatus,
      state: "FINISHED",
    };

    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        received.push(data.toString());
      });
    });

    setTimeout(() => {
      // Step 1: PRINTING with job — caches job
      agent.sendStatus(printingStatus, printingJob);

      setTimeout(() => {
        // Step 2: FINISHED with job=null — Prusa Core One skips FINISHING entirely
        // Must use cachedJob as fallback and emit Print Done signal
        agent.sendStatus(finishedStatus, null);

        setTimeout(() => {
          // Step 3: IDLE — full reset
          agent.sendStatus(idleStatus, null);

          setTimeout(() => {
            const statusMsgs = received
              .map((m) => {
                try {
                  const p = JSON.parse(m);
                  return p.status !== undefined ? p : null;
                } catch {
                  return null;
                }
              })
              .filter(Boolean);

            // We expect at least 3 status messages
            expect(statusMsgs.length).toBeGreaterThanOrEqual(3);

            // Second message (FINISHED) must carry job context from cache
            const finishedMsg = statusMsgs[1];
            expect(finishedMsg.status.state.flags.ready).toBe(true); // #144
            // Print Done: the print's own ts with the event, so Obico closes it
            // as done instead of force-closing it on -1.
            expect(finishedMsg.current_print_ts).toBe(
              statusMsgs[0].current_print_ts
            );
            expect(finishedMsg.event).toEqual({ event_type: "PrintDone" });
            expect(finishedMsg.status.job.file.name).toBe("test_0.2mm.gcode"); // from cachedJob
            expect(finishedMsg.status.job.file.path).toBe("/usb/test.gcode");

            // Third message (IDLE) must have current_print_ts === -1 and no job name
            const idleMsg = statusMsgs[2];
            expect(idleMsg.current_print_ts).toBe(-1);
            expect(idleMsg.event).toBeUndefined();
            expect(idleMsg.status.job.file.name).toBeNull();

            agent.disconnect();
            done();
          }, 50);
        }, 50);
      }, 50);
    }, 50);
  });

  it("preserves cachedJob across multiple FINISHED polls until IDLE (Core One long FINISHED)", (done) => {
    const agent = createObicoAgent(
      { serverUrl: `http://localhost:${port}`, apiKey: "key" },
      mockHttp,
      mockDispatcher
    );
    agent.connect();

    const received: string[] = [];

    const printingJob: JobInfo = {
      id: 3,
      state: "PRINTING",
      progress: 100.0,
      timePrinting: 7200,
      timeRemaining: 0,
      fileName: "multiconnect.gcode",
      displayName: "multiconnect_0.2mm.gcode",
      currentLayer: 100,
      totalLayers: 100,
      posZMm: 20.0,
    };

    const finishedStatus: PrinterStatus = {
      ...idleStatus,
      state: "FINISHED",
    };

    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        received.push(data.toString());
      });
    });

    setTimeout(() => {
      // Step 1: PRINTING — cache the job
      agent.sendStatus(printingStatus, printingJob);

      setTimeout(() => {
        // Step 2: 5× FINISHED poll with job=null — printer waiting for user ack at panel
        agent.sendStatus(finishedStatus, null);
        agent.sendStatus(finishedStatus, null);
        agent.sendStatus(finishedStatus, null);
        agent.sendStatus(finishedStatus, null);
        agent.sendStatus(finishedStatus, null);

        setTimeout(() => {
          // Step 3: IDLE — user acknowledged at panel
          agent.sendStatus(idleStatus, null);

          setTimeout(() => {
            const statusMsgs = received
              .map((m) => {
                try {
                  const p = JSON.parse(m);
                  return p.status !== undefined ? p : null;
                } catch {
                  return null;
                }
              })
              .filter(Boolean);

            // 1 PRINTING + 5 FINISHED + 1 IDLE = 7 status messages
            expect(statusMsgs.length).toBeGreaterThanOrEqual(7);

            // All 5 FINISHED messages (indexes 1-5) must carry cachedJob filename
            // Only the first FINISHED poll carries the print's ts and PrintDone.
            expect(statusMsgs[1].current_print_ts).toBe(
              statusMsgs[0].current_print_ts
            );
            expect(statusMsgs[1].event).toEqual({ event_type: "PrintDone" });
            for (let i = 1; i <= 5; i++) {
              const msg = statusMsgs[i];
              expect(msg.status.state.flags.ready).toBe(true); // #144
              if (i > 1) {
                expect(msg.current_print_ts).toBe(-1);
                expect(msg.event).toBeUndefined();
              }
              expect(msg.status.job.file.name).toBe("multiconnect_0.2mm.gcode");
              expect(msg.status.job.file.path).toBe("/usb/multiconnect.gcode");
            }

            // IDLE message (index 6) triggers reset → no job filename
            const idleMsg = statusMsgs[6];
            expect(idleMsg.current_print_ts).toBe(-1);
            expect(idleMsg.status.job.file.name).toBeNull();

            agent.disconnect();
            done();
          }, 50);
        }, 50);
      }, 50);
    }, 50);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// current_print_ts: a start timestamp per PrusaLink job id, kept across restarts
// ──────────────────────────────────────────────────────────────────────────────

function memoryStore(initial: PrintStart | null = null): PrintStartStore & {
  saved: PrintStart[];
} {
  let current = initial;
  const saved: PrintStart[] = [];
  return {
    saved,
    load: () => current,
    save: (record) => {
      current = record;
      saved.push(record);
    },
  };
}

describe("current_print_ts", () => {
  let wss: WebSocketServer;
  let port: number;
  const sockets: WebSocket[] = [];

  beforeEach((done) => {
    sockets.length = 0;
    wss = new WebSocketServer({ port: 0 });
    wss.on("connection", (ws) => sockets.push(ws));
    wss.on("listening", () => {
      port = boundPort(wss);
      done();
    });
  });

  afterEach((done) => {
    jest.restoreAllMocks();
    wss.close(done);
  });

  type Received = {
    current_print_ts: number | null;
    file: string | null;
    event: string | null;
  };

  // One agent (one run of the bridge): connect, send each status, and return
  // every status message Obico received.
  async function run(
    store: PrintStartStore,
    statuses: Array<[PrinterStatus, JobInfo | null]>
  ): Promise<Received[]> {
    const agent = createObicoAgent(
      { serverUrl: `http://localhost:${port}`, apiKey: "key" },
      mockHttp,
      mockDispatcher,
      store
    );
    const before = sockets.length;
    agent.connect();
    while (sockets.length === before)
      await new Promise((r) => setTimeout(r, 10));
    const received: Received[] = [];
    sockets[before].on("message", (d) => {
      const msg = JSON.parse(d.toString());
      if (msg.status)
        received.push({
          current_print_ts: msg.current_print_ts,
          file: msg.status.job.file.name,
          event: msg.event?.event_type ?? null,
        });
    });
    await new Promise((r) => setTimeout(r, 20));
    for (const [status, job] of statuses) agent.sendStatus(status, job);
    await new Promise((r) => setTimeout(r, 50));
    agent.disconnect();
    return received;
  }

  async function tsOf(
    store: PrintStartStore,
    statuses: Array<[PrinterStatus, JobInfo | null]>
  ): Promise<Array<number | null>> {
    return (await run(store, statuses)).map((m) => m.current_print_ts);
  }

  function mockNow(unixSeconds: number): void {
    jest.spyOn(Date, "now").mockReturnValue(unixSeconds * 1000);
  }

  const attentionStatus: PrinterStatus = { ...idleStatus, state: "ATTENTION" };
  const pausedStatus: PrinterStatus = { ...idleStatus, state: "PAUSED" };
  const busyStatus: PrinterStatus = { ...idleStatus, state: "BUSY" };
  const finishedStatus: PrinterStatus = { ...idleStatus, state: "FINISHED" };
  const job41: JobInfo = { ...activeJob, id: 41 };
  const job42: JobInfo = { ...activeJob, id: 42 };

  it("sends the start time of the job, the same before and after a restart", async () => {
    const store = memoryStore();
    mockNow(1_700_000_000);
    expect(await tsOf(store, [[printingStatus, job41]])).toEqual([
      1_700_000_000,
    ]);
    expect(store.saved).toEqual([{ jobId: 41, ts: 1_700_000_000 }]);

    mockNow(1_700_003_600);
    expect(await tsOf(store, [[printingStatus, job41]])).toEqual([
      1_700_000_000,
    ]);
    expect(store.saved).toHaveLength(1);
  });

  it("gives a new job id a new start time", async () => {
    const store = memoryStore({ jobId: 41, ts: 1_700_000_000 });
    mockNow(1_700_007_200);
    expect(await tsOf(store, [[printingStatus, job42]])).toEqual([
      1_700_007_200,
    ]);
    expect(store.saved).toEqual([{ jobId: 42, ts: 1_700_007_200 }]);
  });

  it("sends null, not -1 or a new value, until a restarted bridge knows the job", async () => {
    const store = memoryStore({ jobId: 41, ts: 1_700_000_000 });
    expect(
      await tsOf(store, [
        [printingStatus, null],
        [printingStatus, job41],
      ])
    ).toEqual([null, 1_700_000_000]);
  });

  it("keeps the start time through ATTENTION and PAUSED", async () => {
    const store = memoryStore();
    mockNow(1_700_000_000);
    expect(
      await tsOf(store, [
        [printingStatus, job41],
        [attentionStatus, job41],
        [pausedStatus, job41],
        [printingStatus, job41],
      ])
    ).toEqual([1_700_000_000, 1_700_000_000, 1_700_000_000, 1_700_000_000]);
  });

  it("does not end the print in BUSY (e.g. crash recovery)", async () => {
    const store = memoryStore();
    mockNow(1_700_000_000);
    expect(
      await tsOf(store, [
        [printingStatus, job41],
        [busyStatus, null],
        [printingStatus, job41],
      ])
    ).toEqual([1_700_000_000, null, 1_700_000_000]);
  });

  it("ends the print with PrintDone, then -1, and gives the next print its own start time", async () => {
    const store = memoryStore();
    mockNow(1_700_000_000);
    const first = await tsOf(store, [
      [printingStatus, job41],
      [finishedStatus, null],
      [idleStatus, null],
    ]);
    mockNow(1_700_000_600);
    const second = await tsOf(store, [
      [printingStatus, null],
      [printingStatus, job42],
    ]);
    expect([...first, ...second]).toEqual([
      1_700_000_000,
      1_700_000_000,
      -1,
      null,
      1_700_000_600,
    ]);
  });

  it("gives the same job id a new start time once its print was ended", async () => {
    const store = memoryStore();
    const errorStatus: PrinterStatus = { ...idleStatus, state: "ERROR" };
    mockNow(1_700_000_000);
    const first = await tsOf(store, [
      [printingStatus, job41],
      [errorStatus, null],
    ]);
    expect(store.saved[store.saved.length - 1]).toEqual({
      jobId: 41,
      ts: 1_700_000_000,
      ended: true,
    });
    // After a restart, the same job continues: Obico refuses the ended ts.
    mockNow(1_700_000_120);
    const second = await tsOf(store, [[printingStatus, job41]]);
    expect([...first, ...second]).toEqual([
      1_700_000_000, 1_700_000_000, 1_700_000_120,
    ]);
    expect(store.saved[store.saved.length - 1]).toEqual({
      jobId: 41,
      ts: 1_700_000_120,
    });
  });

  it("sends null for ATTENTION outside a print whose job is already finished", async () => {
    const store = memoryStore();
    const finishedJob41: JobInfo = { ...job41, state: "FINISHED" };
    mockNow(1_700_000_000);
    const first = await tsOf(store, [
      [printingStatus, job41],
      [finishedStatus, null],
    ]);
    mockNow(1_700_000_300);
    // Panel dialog after the print: /api/v1/job still reports the finished job.
    const second = await tsOf(store, [[attentionStatus, finishedJob41]]);
    expect([...first, ...second]).toEqual([1_700_000_000, 1_700_000_000, null]);
    expect(store.saved).toHaveLength(2);
  });

  it("marks a stored print as ended when the first tick after a restart is IDLE", async () => {
    const store = memoryStore({ jobId: 41, ts: 1_700_000_000 });
    expect(await tsOf(store, [[idleStatus, null]])).toEqual([-1]);
    expect(store.saved).toEqual([
      { jobId: 41, ts: 1_700_000_000, ended: true },
    ]);
  });

  it("marks the print as ended only once across repeated -1 ticks", async () => {
    const store = memoryStore();
    mockNow(1_700_000_000);
    await tsOf(store, [
      [printingStatus, job41],
      [finishedStatus, null],
      [finishedStatus, null],
      [idleStatus, null],
    ]);
    expect(store.saved).toEqual([
      { jobId: 41, ts: 1_700_000_000 },
      { jobId: 41, ts: 1_700_000_000, ended: true },
    ]);
  });

  async function eventsOf(
    store: PrintStartStore,
    statuses: Array<[PrinterStatus, JobInfo | null]>
  ): Promise<Array<[number | null, string | null]>> {
    return (await run(store, statuses)).map((m) => [
      m.current_print_ts,
      m.event,
    ]);
  }

  it.each([
    ["FINISHED", "PrintDone"],
    ["STOPPED", "PrintCancelled"],
    ["ERROR", "PrintFailed"],
  ] as const)(
    "closes the print in Obico with an event on %s, one time",
    async (state, event) => {
      const store = memoryStore();
      const endStatus: PrinterStatus = { ...idleStatus, state };
      mockNow(1_700_000_000);
      expect(
        await eventsOf(store, [
          [printingStatus, job41],
          [endStatus, null],
          [endStatus, null],
          [idleStatus, null],
        ])
      ).toEqual([
        [1_700_000_000, null],
        [1_700_000_000, event],
        [-1, null],
        [-1, null],
      ]);
    }
  );

  it("sends the event after a restart if the stored print was not ended", async () => {
    const store = memoryStore({ jobId: 41, ts: 1_700_000_000 });
    expect(await eventsOf(store, [[finishedStatus, null]])).toEqual([
      [1_700_000_000, "PrintDone"],
    ]);
    expect(store.saved).toEqual([
      { jobId: 41, ts: 1_700_000_000, ended: true },
    ]);
  });

  it("sends no event for a finished job that is not the stored print", async () => {
    const store = memoryStore({ jobId: 41, ts: 1_700_000_000 });
    const finishedJob42: JobInfo = { ...job42, state: "FINISHED" };
    expect(await eventsOf(store, [[finishedStatus, finishedJob42]])).toEqual([
      [-1, null],
    ]);
  });

  it("sends no event when the print ends through IDLE", async () => {
    const store = memoryStore();
    mockNow(1_700_000_000);
    expect(
      await eventsOf(store, [
        [printingStatus, job41],
        [idleStatus, null],
      ])
    ).toEqual([
      [1_700_000_000, null],
      [-1, null],
    ]);
  });

  it("resets the cached job on PRINTING → ATTENTION → IDLE", async () => {
    const store = memoryStore();
    const msgs = await run(store, [
      [printingStatus, job41],
      [attentionStatus, null],
      [idleStatus, null],
      // A FINISHED tick without a fresh job only shows a file name if the
      // cached job survived the IDLE tick.
      [finishedStatus, null],
    ]);
    expect(msgs.map((m) => m.file)).toEqual([
      "benchy_0.2mm.gcode",
      null,
      null,
      null,
    ]);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Reconnect after the obico_ws breaker opened (#127)
// ──────────────────────────────────────────────────────────────────────────────

describe("WebSocket reconnect after obico_ws breaker opens", () => {
  const saved = {
    cb: { ...resilienceConfig.circuitBreaker },
    retry: { ...resilienceConfig.retry },
  };

  afterEach(() => {
    Object.assign(resilienceConfig.circuitBreaker, saved.cb);
    Object.assign(resilienceConfig.retry, saved.retry);
  });

  it("reconnects on its own once Obico is reachable again", async () => {
    Object.assign(resilienceConfig.circuitBreaker, {
      threshold: 2,
      resetTimeoutMs: 100,
    });
    Object.assign(resilienceConfig.retry, { baseDelayMs: 10, maxDelayMs: 20 });

    // Reserve a port, then free it so Obico is unreachable.
    const probe = new WebSocketServer({ port: 0 });
    await new Promise((r) => probe.on("listening", r));
    const port = boundPort(probe);
    await new Promise((r) => probe.close(r));

    const agent = createObicoAgent(
      {
        serverUrl: `http://localhost:${port}`,
        apiKey: "k",
        streamUrl: "http://x/stream",
      },
      mockHttp as any,
      mockDispatcher
    );
    agent.connect();
    try {
      const cb = circuitBreakerRegistry.get("obico_ws")!;
      const deadline = Date.now() + 2000;
      while (cb.state !== CircuitState.OPEN && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 5));
      expect(cb.state).toBe(CircuitState.OPEN);
      // Let the agent hit the open breaker at least once.
      await new Promise((r) => setTimeout(r, 50));

      const wss = new WebSocketServer({ port });
      const connected = new Promise<void>((r) =>
        wss.on("connection", () => r())
      );
      try {
        await Promise.race([
          connected,
          new Promise((_, rej) =>
            setTimeout(() => rej(new Error("agent did not reconnect")), 1500)
          ),
        ]);
        const { healthMonitor } = await import("../lib/health");
        await new Promise((r) => setTimeout(r, 20));
        expect(healthMonitor.getComponentStats("obico_ws").state).toBe(
          HealthState.HEALTHY
        );
      } finally {
        agent.disconnect();
        await new Promise((r) => wss.close(r));
      }
    } finally {
      agent.disconnect();
    }
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// #140: download origin allowlist (SSRF)
// ──────────────────────────────────────────────────────────────────────────────

describe("file_downloader.download origin allowlist (#140)", () => {
  let wss: WebSocketServer;
  let port: number;

  beforeEach((done) => {
    wss = new WebSocketServer({ port: 0 });
    wss.on("listening", () => {
      port = boundPort(wss);
      done();
    });
    jest.clearAllMocks();
  });

  afterEach((done) => {
    wss.close(done);
  });

  const okBody = {
    ok: true,
    status: 200,
    headers: { get: () => null },
    arrayBuffer: () => Promise.resolve(Buffer.from("gcode").buffer),
  } as unknown as Response;

  function redirectTo(
    location: string,
    cancel: jest.Mock = jest.fn(() => Promise.resolve())
  ): Response {
    return {
      ok: false,
      status: 302,
      body: { cancel },
      headers: {
        get: (h: string) => (h.toLowerCase() === "location" ? location : null),
      },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    } as unknown as Response;
  }

  function download(
    url: string,
    downloadAllowedHosts?: string[]
  ): Promise<{ ret?: unknown; error?: string }> {
    const agent = createObicoAgent(
      {
        serverUrl: `http://localhost:${port}`,
        apiKey: "key",
        downloadAllowedHosts,
      },
      mockHttp,
      mockDispatcher,
      undefined,
      createFileSizeCache({ pauseMs: 0 })
    );
    return new Promise((resolve) => {
      wss.on("connection", (ws) => {
        ws.on("message", (data) => {
          const msg = JSON.parse(data.toString());
          if (msg.passthru?.ref === "DL") {
            agent.disconnect();
            resolve(msg.passthru);
          }
        });
        ws.send(
          JSON.stringify({
            passthru: {
              target: "file_downloader",
              func: "download",
              ref: "DL",
              args: [{ url, safe_filename: "a.gcode", id: 1 }],
            },
          })
        );
      });
      agent.connect();
    });
  }

  it("rejects a URL on a host other than the Obico server without fetching", async () => {
    const reply = await download("http://169.254.169.254/latest/meta-data");
    expect(reply.error).toMatch(/not allowed/);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockDispatcher.uploadFile).not.toHaveBeenCalled();
  });

  it("rejects the server host on a different port", async () => {
    const reply = await download(`http://localhost:${port + 1}/f.gcode`);
    expect(reply.error).toMatch(/not allowed/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("accepts a host from downloadAllowedHosts, case-insensitively", async () => {
    mockFetch.mockResolvedValue(okBody);
    const reply = await download("https://Files.Example.COM/a.gcode", [
      "files.example.com",
    ]);
    expect(reply.error).toBeUndefined();
    expect(mockDispatcher.uploadFile).toHaveBeenCalledWith(
      "a.gcode",
      expect.any(Buffer),
      { overwrite: true } // #145: printing the same Obico file again
    );
  });

  it("does not follow a redirect to a disallowed host", async () => {
    mockFetch.mockResolvedValueOnce(redirectTo("http://192.168.1.1/admin"));
    const reply = await download(`http://localhost:${port}/a.gcode`);
    expect(reply.error).toMatch(/not allowed/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
    expect(mockDispatcher.uploadFile).not.toHaveBeenCalled();
  });

  it("follows a redirect to an allowed host", async () => {
    mockFetch
      .mockResolvedValueOnce(redirectTo("https://files.example.com/a.gcode"))
      .mockResolvedValueOnce(okBody);
    const reply = await download(`http://localhost:${port}/a.gcode`, [
      "files.example.com",
    ]);
    expect(reply.error).toBeUndefined();
    expect(mockFetch.mock.calls[1][0]).toBe(
      "https://files.example.com/a.gcode"
    );
    expect(mockDispatcher.uploadFile).toHaveBeenCalled();
  });

  it("cancels the body of a redirect response it does not return", async () => {
    const cancel = jest.fn(() => Promise.resolve());
    mockFetch.mockResolvedValueOnce(
      redirectTo("http://192.168.1.1/admin", cancel)
    );
    await download(`http://localhost:${port}/a.gcode`);
    expect(cancel).toHaveBeenCalled();
  });

  it("still follows a redirect when cancelling its body fails", async () => {
    const cancel = jest.fn(() => Promise.reject(new Error("boom")));
    mockFetch
      .mockResolvedValueOnce(
        redirectTo("https://files.example.com/a.gcode", cancel)
      )
      .mockResolvedValueOnce(okBody);
    const reply = await download(`http://localhost:${port}/a.gcode`, [
      "files.example.com",
    ]);
    expect(reply.error).toBeUndefined();
    expect(cancel).toHaveBeenCalled();
  });

  it("gives up after too many redirects", async () => {
    mockFetch.mockResolvedValue(redirectTo(`http://localhost:${port}/loop`));
    const reply = await download(`http://localhost:${port}/a.gcode`);
    expect(reply.error).toMatch(/redirect/);
    expect(mockDispatcher.uploadFile).not.toHaveBeenCalled();
  });
});
