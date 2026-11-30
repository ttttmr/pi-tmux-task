import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_AUTO_BACKGROUND_SECONDS,
  TmuxAutoBackgroundedError,
  buildPaneEnvScript,
  computeStagingSessionName,
  createCrlfNormalizer,
  createTmuxAutoBackgroundOperations,
  deriveAutoTaskName,
  formatAutoBackgroundResult,
  normalizeDisplayCommand,
  parseDoneFileContent,
  pickUniqueTaskName,
  resolveAutoBackgroundSeconds,
  resolveSignalExitCode,
  sanitizeTaskName,
  shouldBypassAutoBackground,
} from "../src/tmux/auto-background.ts";
import { parseListPanes, TMUX_FIELD_SEPARATOR } from "../src/tmux/parse.ts";
import { collectTmuxSnapshot } from "../src/tmux/snapshot.ts";
import { tmuxCapturePaneByWindowId, tmuxHasSession, tmuxKillSession, tmuxListWindows } from "../src/tmux/commands.ts";
import { diffTmuxSnapshots, extractInputPrompt } from "../src/tmux/events.ts";
import extension from "../src/index.ts";

// --- Pure unit tests ---

assert.equal(DEFAULT_AUTO_BACKGROUND_SECONDS, 30);
assert.equal(resolveAutoBackgroundSeconds({}), DEFAULT_AUTO_BACKGROUND_SECONDS);
assert.equal(resolveAutoBackgroundSeconds({ PI_TMUX_AUTO_BG_SECONDS: "25" }), 25);
assert.equal(resolveAutoBackgroundSeconds({ PI_TMUX_AUTO_BG_SECONDS: "0" }), 0);
assert.equal(resolveAutoBackgroundSeconds({ PI_TMUX_AUTO_BG_SECONDS: "-5" }), DEFAULT_AUTO_BACKGROUND_SECONDS);
assert.equal(resolveAutoBackgroundSeconds({ PI_TMUX_AUTO_BG_SECONDS: "abc" }), DEFAULT_AUTO_BACKGROUND_SECONDS);
assert.equal(resolveAutoBackgroundSeconds({ PI_TMUX_AUTO_BG_SECONDS: "99999999" }), DEFAULT_AUTO_BACKGROUND_SECONDS);

assert.equal(shouldBypassAutoBackground(""), true);
assert.equal(shouldBypassAutoBackground("/path/to/tmux-task-run.sh api -- 'npm run dev'"), true);
assert.equal(shouldBypassAutoBackground("cd web && pi-tmux-task-run web -- 'pnpm dev'"), true);
assert.equal(shouldBypassAutoBackground("tmux capture-pane -pt @12 -S -120"), true);
assert.equal(shouldBypassAutoBackground("tmux send-keys -t @12 y Enter"), true);
assert.equal(shouldBypassAutoBackground("tmux list-windows -t \"$PI_TMUX_SESSION\""), true);
assert.equal(shouldBypassAutoBackground("tmux capture-pane -pt @12 && sleep 5"), false);
assert.equal(shouldBypassAutoBackground("echo 'tmux capture-pane' && sleep 15"), false);
assert.equal(shouldBypassAutoBackground("npm test"), false);

assert.equal(sanitizeTaskName("api-server"), "api-server");
assert.equal(sanitizeTaskName("  my task!@# "), "my-task");
assert.equal(sanitizeTaskName("..."), undefined);

assert.equal(deriveAutoTaskName("npm run test"), "npm-test");
assert.equal(deriveAutoTaskName("cd packages/web && FOO=1 pnpm run build --watch"), "pnpm-build");
assert.equal(deriveAutoTaskName("/usr/bin/python3 scripts/sync_data.py --fast"), "python3-sync_data");
assert.equal(deriveAutoTaskName("# comment\nset -e;\ncargo test --workspace"), "cargo-test");
assert.equal(deriveAutoTaskName("sleep 30 && echo done"), "sleep-30");
assert.equal(deriveAutoTaskName("echo hello", "custom_slot"), "custom_slot");
assert.equal(deriveAutoTaskName("   "), "bg-task");

assert.equal(pickUniqueTaskName("npm-test", new Set()), "npm-test");
assert.equal(pickUniqueTaskName("npm-test", new Set(["npm-test"])), "npm-test-2");
assert.equal(pickUniqueTaskName("npm-test", new Set(["npm-test", "npm-test-2"])), "npm-test-3");
const longBase = "a".repeat(40);
const uniqueLong = pickUniqueTaskName(longBase, new Set([longBase]));
assert.ok(uniqueLong.length <= 40);
assert.ok(uniqueLong.endsWith("-2"));

assert.equal(normalizeDisplayCommand("echo  hello\n\tworld  "), "echo hello world");

// Streaming CRLF normalization across chunk boundaries
{
  const norm = createCrlfNormalizer();
  const parts = [
    norm.push(Buffer.from("line1\r")),
    norm.push(Buffer.from("\nline2\r\nline3\r")),
    norm.push(Buffer.from("still3\r\nend\r")),
  ];
  const trailing = norm.flush();
  if (trailing) parts.push(trailing);
  assert.equal(Buffer.concat(parts).toString("utf8"), "line1\nline2\nline3\rstill3\nend\r");
}

// Env script building (skips outer tmux, ephemeral shell state, and bash readonly/special vars)
{
  const script = buildPaneEnvScript(
    {
      PATH: "/usr/bin:/bin",
      TMUX: "/tmp/tmux-1000/default,123,0",
      TMUX_PANE: "%0",
      UID: "1000",
      EUID: "1000",
      PPID: "1234",
      BASHOPTS: "cmdhist:complete_fullquote",
      SHELLOPTS: "braceexpand:hashall",
      "BASH_FUNC_bad%%": "() { :; }",
      QUOTED: "it's ok",
    },
    "pi-demo-sess1",
  );
  assert.ok(script.includes("unset TMUX TMUX_PANE"));
  assert.ok(!script.includes("export TMUX="));
  assert.ok(!script.includes("export TMUX_PANE="));
  assert.ok(!script.includes("export UID="));
  assert.ok(!script.includes("export EUID="));
  assert.ok(!script.includes("export PPID="));
  assert.ok(!script.includes("export BASHOPTS="));
  assert.ok(!script.includes("export SHELLOPTS="));
  assert.ok(!script.includes("BASH_FUNC_bad"));
  assert.ok(script.includes("export QUOTED='it'\\''s ok'"));
  assert.ok(script.includes("export PI_TMUX_SESSION='pi-demo-sess1'"));
  assert.ok(script.includes("export GIT_PAGER='cat'"));
  assert.ok(script.includes("export NO_COLOR='1'"));
}

// Done-file and signal exit-code parsing
{
  assert.deepEqual(parseDoneFileContent("0\t\n"), { exitCode: 0 });
  assert.deepEqual(parseDoneFileContent("42\t\n"), { exitCode: 42 });
  assert.deepEqual(parseDoneFileContent("\tkill\n"), { exitCode: 137 });
  assert.deepEqual(parseDoneFileContent("\tSIGKILL\n"), { exitCode: 137 });
  assert.deepEqual(parseDoneFileContent("\tterm\n"), { exitCode: 143 });
  assert.deepEqual(parseDoneFileContent("\t9\n"), { exitCode: 137 });
  assert.deepEqual(parseDoneFileContent("\t\n"), { exitCode: null });
  assert.equal(resolveSignalExitCode(undefined), null);

  // parseListPanes falls back to pane_dead_signal when pane_dead_status is empty
  const sep = TMUX_FIELD_SEPARATOR;
  const parsedPanes = parseListPanes([
    ["@1", "t1", "%1", "1", "", "sleep", "sleep 10", "15"].join(sep),
    ["@2", "t2", "%2", "1", "", "sleep", "sleep 10", "SIGKILL"].join(sep),
    ["@3", "t3", "%3", "1", "2", "sh", "sh -c exit 2", ""].join(sep),
  ].join("\n"));
  assert.equal(parsedPanes[0].exitCode, 143);
  assert.equal(parsedPanes[1].exitCode, 137);
  assert.equal(parsedPanes[2].exitCode, 2);
}

// Formatted background result
{
  const formatted = formatAutoBackgroundResult({
    sessionName: "pi-demo-abc",
    windowId: "@9",
    paneId: "%9",
    taskName: "npm-test",
    cwd: "/tmp/demo",
    displayCommand: "npm test",
    backgroundAfterSeconds: 10,
    elapsedSeconds: 10.1,
    outputPreview: "running suite...\n",
    outputTruncated: false,
  });
  assert.ok(formatted.includes("session=pi-demo-abc"));
  assert.ok(formatted.includes("window_id=@9"));
  assert.ok(formatted.includes("task=npm-test"));
  assert.ok(formatted.includes("cwd=/tmp/demo"));
  assert.ok(formatted.includes("[tmux-task notification]"));
  assert.ok(formatted.includes("tmux send-keys -t @9"));
  assert.ok(formatted.includes("running suite..."));
}

// --- Real tmux integration tests ---

const testRoot = mkdtempSync(join(tmpdir(), "pi-tmux-autobg-test-"));
const sessionId = `autobg-${process.pid}-${Date.now()}`;
const targetSession = `pi-autobgtest-${sessionId}`;
const stagingSession = computeStagingSessionName(sessionId);

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

try {
  // 1. Fast completion (< backgroundAfter): exact output, exit codes, PI_TMUX_SESSION set, TMUX unset, target session NOT created
  {
    const ops = createTmuxAutoBackgroundOperations({
      sessionId,
      sessionName: targetSession,
      backgroundAfterSeconds: 5,
    });
    const chunks = [];
    const res = await ops.exec(
      "printf 'hello\\nworld\\n'; echo \"sess=$PI_TMUX_SESSION tmux=${TMUX:-unset} ok=$CUSTOM_OK\"",
      testRoot,
      {
        onData: (buf) => chunks.push(buf),
        env: {
          ...process.env,
          TMUX: "stale-tmux",
          PI_TMUX_SESSION: targetSession,
          UID: "999",
          EUID: "999",
          PPID: "1",
          BASHOPTS: "cmdhist",
          SHELLOPTS: "emacs",
          CUSTOM_OK: "yes",
        },
      },
    );
    assert.equal(res.exitCode, 0);
    const out = Buffer.concat(chunks).toString("utf8");
    assert.equal(out, `hello\nworld\nsess=${targetSession} tmux=unset ok=yes\n`);
    assert.equal(await tmuxHasSession(targetSession), false, "fast command must not create target task session");
    assert.equal(await tmuxHasSession(stagingSession), false, "fast command must clean up staging session");
  }

  // 1b. Signal-killed foreground process maps to 128 + signal number (matches native Pi bash)
  {
    const ops = createTmuxAutoBackgroundOperations({
      sessionId,
      sessionName: targetSession,
      backgroundAfterSeconds: 5,
    });
    const res = await ops.exec("kill -9 $$", testRoot, { onData: () => {} });
    assert.equal(res.exitCode, 137);
    assert.equal(await tmuxHasSession(targetSession), false);
    assert.equal(await tmuxHasSession(stagingSession), false);
  }

  // 2. Fast non-zero exit & zero-output command
  {
    const ops = createTmuxAutoBackgroundOperations({
      sessionId,
      sessionName: targetSession,
      backgroundAfterSeconds: 5,
    });
    const chunks = [];
    const failRes = await ops.exec("echo boom; exit 42", testRoot, { onData: (b) => chunks.push(b) });
    assert.equal(failRes.exitCode, 42);
    assert.equal(Buffer.concat(chunks).toString("utf8"), "boom\n");

    const emptyChunks = [];
    const emptyRes = await ops.exec("true", testRoot, { onData: (b) => emptyChunks.push(b) });
    assert.equal(emptyRes.exitCode, 0);
    assert.equal(Buffer.concat(emptyChunks).toString("utf8"), "");
  }

  // 3. Abort before threshold kills staging window and never creates target session
  {
    const ops = createTmuxAutoBackgroundOperations({
      sessionId,
      sessionName: targetSession,
      backgroundAfterSeconds: 5,
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 250);
    await assert.rejects(
      () => ops.exec("sleep 30", testRoot, { onData: () => {}, signal: controller.signal }),
      /aborted/,
    );
    assert.equal(await tmuxHasSession(targetSession), false, "aborted command must not create target session");
    assert.equal(await tmuxHasSession(stagingSession), false, "aborted command must clean up staging session");
  }

  // 4. Slow interactive command promotes to targetSession, preserves live PTY, supports send-keys, and emits input/exit snapshots
  {
    const ops = createTmuxAutoBackgroundOperations({
      sessionId,
      sessionName: targetSession,
      backgroundAfterSeconds: 0.6,
      requestedTaskName: "confirm-step",
    });
    const chunks = [];
    let promotedInfo;
    try {
      await ops.exec(
        "printf 'Proceed? [y/N] '; read -r ans; echo \"ANSWER=$ans\"; exit 0",
        testRoot,
        { onData: (b) => chunks.push(b) },
      );
      assert.fail("expected TmuxAutoBackgroundedError");
    } catch (err) {
      assert.ok(err instanceof TmuxAutoBackgroundedError, `unexpected error: ${err}`);
      promotedInfo = err.info;
    }

    assert.equal(promotedInfo.sessionName, targetSession);
    assert.equal(promotedInfo.taskName, "confirm-step");
    assert.ok(promotedInfo.windowId.startsWith("@"));
    assert.ok(promotedInfo.outputPreview.includes("Proceed? [y/N]"));
    assert.equal(await tmuxHasSession(stagingSession), false, "staging session should be gone after promotion");
    assert.equal(await tmuxHasSession(targetSession), true, "target session should exist after promotion");
    assert.equal(
      await tmuxHasSession(targetSession.slice(0, -1)),
      false,
      "tmuxHasSession must use exact matching and not match session name prefixes",
    );

    // Two consecutive snapshots while blocked on prompt should trigger an `input` event.
    // Also verify no placeholder (__init__ / __pi_init__) or intermediate stage window exists.
    const snap1 = await collectTmuxSnapshot(targetSession);
    assert.deepEqual(
      snap1.tasks.map((t) => t.windowName),
      ["confirm-step"],
      "promoted target session must contain only the final named task window",
    );
    const snap2 = await collectTmuxSnapshot(targetSession);
    const task1 = snap1.tasks.find((t) => t.windowId === promotedInfo.windowId);
    assert.ok(task1);
    assert.equal(task1.dead, false);
    assert.equal(extractInputPrompt(task1.outputPreview), "Proceed? [y/N]");
    const inputEvents = diffTmuxSnapshots(snap1, snap2);
    assert.ok(inputEvents.some((e) => e.type === "input" && e.task.windowId === promotedInfo.windowId));

    // Answer the interactive prompt via tmux send-keys and verify normal exit!
    execFileSync("tmux", ["send-keys", "-t", promotedInfo.windowId, "y", "Enter"]);
    await sleep(300);
    const snap3 = await collectTmuxSnapshot(targetSession);
    const task3 = snap3.tasks.find((t) => t.windowId === promotedInfo.windowId);
    assert.ok(task3);
    assert.equal(task3.dead, true);
    assert.equal(task3.exitCode, 0);
    const captured = await tmuxCapturePaneByWindowId(promotedInfo.windowId, -40);
    assert.ok(captured?.includes("ANSWER=y"), `expected ANSWER=y in pane output, got: ${captured}`);
    const exitEvents = diffTmuxSnapshots(snap2, snap3);
    assert.ok(exitEvents.some((e) => e.type === "exited" && e.task.exitCode === 0));
  }

  // 5. Parallel calls (2 fast + 1 slow) have zero race conditions and deduplicate task names
  {
    const ops1 = createTmuxAutoBackgroundOperations({
      sessionId,
      sessionName: targetSession,
      backgroundAfterSeconds: 5,
    });
    const ops2 = createTmuxAutoBackgroundOperations({
      sessionId,
      sessionName: targetSession,
      backgroundAfterSeconds: 5,
    });
    const opsSlow = createTmuxAutoBackgroundOperations({
      sessionId,
      sessionName: targetSession,
      backgroundAfterSeconds: 0.5,
      requestedTaskName: "confirm-step", // already exists in targetSession -> should become confirm-step-2
    });

    const out1 = [];
    const out2 = [];
    const [r1, r2, rSlow] = await Promise.allSettled([
      ops1.exec("echo fast-one", testRoot, { onData: (b) => out1.push(b) }),
      ops2.exec("echo fast-two", testRoot, { onData: (b) => out2.push(b) }),
      opsSlow.exec("echo slow-start; sleep 2; echo slow-done", testRoot, { onData: () => {} }),
    ]);

    assert.equal(r1.status, "fulfilled");
    assert.equal(r1.value.exitCode, 0);
    assert.equal(Buffer.concat(out1).toString("utf8"), "fast-one\n");

    assert.equal(r2.status, "fulfilled");
    assert.equal(r2.value.exitCode, 0);
    assert.equal(Buffer.concat(out2).toString("utf8"), "fast-two\n");

    assert.equal(rSlow.status, "rejected");
    assert.ok(rSlow.reason instanceof TmuxAutoBackgroundedError);
    assert.equal(rSlow.reason.info.taskName, "confirm-step-2");
    assert.equal(await tmuxHasSession(stagingSession), false);
  }

  // 5b. High-concurrency regression (>= UV_THREADPOOL_SIZE=4): 8 concurrent staged calls must not deadlock libuv threadpool
  {
    const probeFile = join(testRoot, "threadpool-probe.txt");
    writeFileSync(probeFile, "probe-ok\n");

    const count = 8;
    const outputs = Array.from({ length: count }, () => []);
    const started = Date.now();
    const runs = Array.from({ length: count }, (_, idx) => {
      const ops = createTmuxAutoBackgroundOperations({
        sessionId,
        sessionName: targetSession,
        backgroundAfterSeconds: 5,
      });
      const cmd = idx < 6 ? `sleep 0.25; echo worker-${idx}` : `echo worker-${idx}`;
      return ops.exec(cmd, testRoot, { onData: (b) => outputs[idx].push(b) });
    });

    // While all staged commands are live, async fs.promises.readFile must remain responsive (no threadpool starvation).
    await sleep(100);
    const probeContent = await Promise.race([
      readFile(probeFile, "utf8"),
      sleep(3000).then(() => {
        throw new Error("libuv threadpool starved while concurrent staged bash commands were running");
      }),
    ]);
    assert.equal(probeContent, "probe-ok\n");

    const results = await Promise.race([
      Promise.all(runs),
      sleep(8000).then(() => {
        throw new Error("concurrent staged bash commands deadlocked");
      }),
    ]);
    // Must complete well before backgroundAfterSeconds (5s) so missed pane-died hooks are caught.
    assert.ok(Date.now() - started < 4000, `concurrent burst took too long (${Date.now() - started}ms)`);
    for (let idx = 0; idx < count; idx++) {
      assert.equal(results[idx].exitCode, 0, `worker-${idx} should exit 0`);
      assert.equal(Buffer.concat(outputs[idx]).toString("utf8"), `worker-${idx}\n`);
    }
    assert.equal(await tmuxHasSession(stagingSession), false, "staging session must be empty after concurrent burst");
  }

  // 6. Full extension `bash` tool registration & execution (foreground + auto-background + bypass + timeout + quit cleanup)
  {
    const tools = new Map();
    const handlers = new Map();
    const notices = [];
    const statuses = [];
    const sentMessages = [];
    const fakePi = {
      on(name, fn) {
        handlers.set(name, fn);
      },
      registerShortcut() {},
      registerCommand() {},
      registerTool(def) {
        tools.set(def.name, def);
      },
      events: { on: () => () => {} },
      sendMessage(msg, opts) {
        sentMessages.push({ msg, opts });
      },
    };
    extension(fakePi);

    const bashTool = tools.get("bash");
    assert.ok(bashTool, "extension must register bash tool override");
    assert.equal(bashTool.renderCall, undefined, "should inherit built-in renderCall");
    assert.equal(bashTool.renderResult, undefined, "should inherit built-in renderResult");
    // The auto-background threshold is fixed extension configuration, never a model-facing parameter.
    assert.equal(bashTool.parameters.properties.backgroundAfter, undefined, "backgroundAfter must not be a tool parameter");
    assert.ok(!bashTool.description.includes("backgroundAfter"));
    const previousAutoBgEnv = process.env.PI_TMUX_AUTO_BG_SECONDS;
    const setAutoBg = (seconds) => {
      process.env.PI_TMUX_AUTO_BG_SECONDS = String(seconds);
    };

    const extSessionId = `ext-${process.pid}-${Date.now()}`;
    const otherSessionId = `ext-other-${process.pid}-${Date.now()}`;
    const otherStagingSession = computeStagingSessionName(otherSessionId);
    const fakeCtx = {
      cwd: testRoot,
      mode: "tui",
      hasUI: true,
      isIdle: () => true,
      sessionManager: {
        getSessionId: () => extSessionId,
        getSessionName: () => "auto-bg-test",
        getSessionFile: () => undefined,
        getBranch: () => [],
      },
      ui: {
        theme: { fg: (_c, s) => s },
        notify: (msg, level) => notices.push({ msg, level }),
        setStatus: (key, val) => statuses.push({ key, val }),
        setWidget() {},
      },
    };

    try {
      const startHandler = handlers.get("session_start");
      assert.ok(startHandler);
      await startHandler({}, fakeCtx);

      // Fast foreground command via overridden bash tool
      setAutoBg(5);
      const fast = await bashTool.execute(
        "tc-1",
        { command: "echo hi && echo \"$PI_TMUX_SESSION\"" },
        undefined,
        undefined,
        fakeCtx,
      );
      assert.equal(fast.isError, undefined);
      assert.ok(fast.content[0].text.includes("hi"));
      assert.ok(fast.content[0].text.includes(extSessionId));
      assert.equal(fast.structuredContent.exit_code, 0);

      // Slow command auto-backgrounds cleanly (non-error result + status updated + notice emitted + session title synced).
      // A stray model-supplied backgroundAfter (as seen in old transcripts) is ignored; only the configured threshold applies.
      setAutoBg(0.5);
      const promoted = await bashTool.execute(
        "tc-2",
        { command: "echo starting; sleep 3", backgroundAfter: 3500, taskName: "ext-slow" },
        undefined,
        undefined,
        fakeCtx,
      );
      assert.equal(promoted.isError, undefined);
      assert.ok(promoted.content[0].text.includes("moved to a managed tmux background task"));
      assert.ok(promoted.content[0].text.includes("task=ext-slow"));
      assert.equal(promoted.details.backgrounded, true);
      assert.equal(promoted.structuredContent.backgrounded, true);
      assert.equal(promoted.structuredContent.task, "ext-slow");
      assert.ok(notices.some((n) => n.msg.includes("ext-slow") && n.msg.includes("moved to background")));
      assert.ok(statuses.some((s) => s.key === "tmux-task" && typeof s.val === "string" && s.val.includes("tmux:1")));

      // Verify @pi_session_title was synced immediately upon first auto-background promotion
      await sleep(150);
      const syncedTitle = execFileSync(
        "tmux",
        ["show-option", "-qv", "-t", promoted.details.session, "@pi_session_title"],
        { encoding: "utf8" },
      ).trim();
      assert.equal(syncedTitle, "auto-bg-test");

      // PI_TMUX_AUTO_BG_SECONDS=0 disables auto-backgrounding: runs synchronously past 0.5s
      setAutoBg(0);
      const syncResult = await bashTool.execute(
        "tc-3",
        { command: "sleep 0.6 && echo sync-ok" },
        undefined,
        undefined,
        fakeCtx,
      );
      assert.equal(syncResult.isError, undefined);
      assert.ok(syncResult.content[0].text.includes("sync-ok"));
      assert.equal(syncResult.structuredContent.exit_code, 0);
      assert.equal(syncResult.structuredContent.backgrounded, undefined);

      // timeout <= backgroundAfter: hard-killed in foreground before backgroundAfter is ever reached
      setAutoBg(2);
      await assert.rejects(
        () =>
          bashTool.execute(
            "tc-4",
            { command: "sleep 5", timeout: 0.4 },
            undefined,
            undefined,
            fakeCtx,
          ),
        /timed out/i,
      );

      // Invalid huge timeout rejected upfront
      await assert.rejects(
        () => bashTool.execute("tc-4b", { command: "echo nope", timeout: 3_000_000 }, undefined, undefined, fakeCtx),
        /Invalid timeout: maximum/,
      );

      // timeout > backgroundAfter (finishes before timeout): promotes to background with timeout metadata,
      // then completes normally with exit code 0 instead of timing out
      setAutoBg(0.25);
      const bgFinishBeforeTimeout = await bashTool.execute(
        "tc-5a",
        { command: "echo bg-start; sleep 0.6; echo bg-ok", timeout: 8, taskName: "bg-ok" },
        undefined,
        undefined,
        fakeCtx,
      );
      assert.equal(bgFinishBeforeTimeout.details.backgrounded, true);
      assert.equal(bgFinishBeforeTimeout.details.timeout, 8);
      assert.equal(bgFinishBeforeTimeout.structuredContent.timeout, 8);
      assert.ok(bgFinishBeforeTimeout.content[0].text.includes("timeout=8s"));

      // timeout > backgroundAfter (exceeds timeout): promotes to background at backgroundAfter,
      // then gets auto-killed when timeout elapses, keeps remain-on-exit window, and notifies via poller
      const bgWillTimeout = await bashTool.execute(
        "tc-5b",
        { command: "echo before-timeout; sleep 15", timeout: 0.9, taskName: "bg-timeout" },
        undefined,
        undefined,
        fakeCtx,
      );
      assert.equal(bgWillTimeout.details.backgrounded, true);
      assert.equal(bgWillTimeout.details.timeout, 0.9);
      assert.equal(bgWillTimeout.structuredContent.timeout, 0.9);

      const timeoutDeadline = Date.now() + 5000;
      let timeoutNotification;
      let normalExitNotification;
      while (Date.now() < timeoutDeadline) {
        timeoutNotification = sentMessages.find(
          (entry) =>
            entry.msg.customType === "tmux-task-event" &&
            entry.msg.content.includes("bg-timeout") &&
            entry.msg.content.includes("timed out after 0.9s and was killed"),
        );
        normalExitNotification = sentMessages.find(
          (entry) =>
            entry.msg.customType === "tmux-task-event" &&
            entry.msg.content.includes("bg-ok") &&
            entry.msg.content.includes("exited with code 0"),
        );
        if (timeoutNotification && normalExitNotification) break;
        await sleep(100);
      }
      assert.ok(normalExitNotification, `expected normal exit notification for bg-ok, got: ${JSON.stringify(sentMessages)}`);
      assert.ok(timeoutNotification, `expected timeout notification for bg-timeout, got: ${JSON.stringify(sentMessages)}`);
      assert.ok(
        timeoutNotification.msg.content.includes("code 143") || timeoutNotification.msg.content.includes("code 137"),
        `expected signal exit code in timeout notification, got: ${timeoutNotification.msg.content}`,
      );
      assert.ok(
        timeoutNotification.msg.content.includes("before-timeout"),
        `expected recent output preserved in timeout notification, got: ${timeoutNotification.msg.content}`,
      );
      // Window must still exist (remain-on-exit) so user/agent can inspect full output
      const remainingWindows = await tmuxListWindows(bgWillTimeout.details.session);
      assert.ok(
        remainingWindows.some((w) => w.windowId === bgWillTimeout.details.windowId),
        "timed out window should stay in remain-on-exit state for inspection",
      );

      // session_shutdown with reason "quit" cleans up leftover staging sessions from other session IDs too
      const otherCtx = {
        ...fakeCtx,
        sessionManager: {
          ...fakeCtx.sessionManager,
          getSessionId: () => otherSessionId,
        },
      };
      setAutoBg(5);
      await bashTool.execute("tc-6", { command: "echo other" }, undefined, undefined, otherCtx);
      // Create a dummy leftover staging session for otherSessionId to confirm quit kills it
      execFileSync("tmux", ["new-session", "-d", "-s", otherStagingSession, "sleep 30"]);
      assert.equal(await tmuxHasSession(otherStagingSession), true);
      const shutdownHandler = handlers.get("session_shutdown");
      assert.ok(shutdownHandler);
      await shutdownHandler({ reason: "quit" }, fakeCtx);
      assert.equal(await tmuxHasSession(otherStagingSession), false, "quit must clean up all tracked staging sessions");
    } finally {
      if (previousAutoBgEnv === undefined) delete process.env.PI_TMUX_AUTO_BG_SECONDS;
      else process.env.PI_TMUX_AUTO_BG_SECONDS = previousAutoBgEnv;
      const shutdownHandler = handlers.get("session_shutdown");
      await shutdownHandler?.({ reason: "quit" }, fakeCtx).catch(() => {});
      await tmuxKillSession(otherStagingSession);
      const extTmuxSession = execFileSync("tmux", ["list-sessions", "-F", "#{session_name}"], { encoding: "utf8" })
        .split(/\r?\n/)
        .filter((name) => name.includes(extSessionId) || name.includes(otherSessionId));
      for (const s of extTmuxSession) {
        await tmuxKillSession(s);
      }
    }
  }
} finally {
  await tmuxKillSession(targetSession);
  await tmuxKillSession(stagingSession);
  rmSync(testRoot, { recursive: true, force: true });
}

console.log("auto-background tests passed");
