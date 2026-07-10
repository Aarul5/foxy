const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { GreetingService } = loadTs(
  "src/main/agent/greeting/greeting-service.ts",
);

const nowMs = new Date(2026, 6, 2, 8, 30).getTime();

function mk({ enabled = true, busy = false, state = {} } = {}) {
  const calls = { spoken: [], saved: [] };
  const svc = new GreetingService({
    isEnabled: () => enabled,
    isBusy: () => busy,
    meetingsToday: () => [
      { title: "Standup", startAt: new Date(2026, 6, 2, 10, 0).getTime() },
    ],
    speak: (t) => calls.spoken.push(t),
    getState: () => state,
    setState: (s) => {
      calls.saved.push(s);
      Object.assign(state, s);
    },
    now: () => new Date(nowMs),
  });
  return { svc, calls, state };
}

// 1. First interaction of the day → full brief spoken + state persisted.
{
  const { svc, calls } = mk();
  svc.onWake();
  eq(calls.spoken.length, 1, "one greeting");
  ok(
    calls.spoken[0].includes("1 meeting today"),
    `brief content (got: ${calls.spoken[0]})`,
  );
  eq(calls.saved[0].lastGreetingDate, "2026-07-02", "date persisted");
}

// 2. Second wake same day (past throttle) → 'Welcome back.'
{
  const { svc, calls, state } = mk();
  svc.onWake();
  state.lastGreetingAt = nowMs - 6 * 60_000; // 6 min before the mocked now
  svc.onWake();
  eq(calls.spoken[1], "Welcome back.", "welcome back on later unlock");
}

// 3. Throttle: a wake <5 min after the last greeting says nothing.
{
  const { svc, calls } = mk();
  svc.onWake();
  // lastGreetingAt was just persisted as 'now' — immediate second wake
  svc.onWake();
  eq(calls.spoken.length, 1, "throttled repeat is silent");
}

// 4. Disabled → silent.
{
  const { svc, calls } = mk({ enabled: false });
  svc.onWake();
  eq(calls.spoken.length, 0, "disabled speaks nothing");
}

// 5. Busy (brain turn / recent speech) → silent, and nothing persisted.
{
  const { svc, calls } = mk({ busy: true });
  svc.onWake();
  eq(calls.spoken.length, 0, "busy speaks nothing");
  eq(calls.saved.length, 0, "busy persists nothing");
}

// 6. Debug ignoreThrottle → speaks even inside the 5-min window.
{
  const { svc, calls } = mk();
  svc.onWake();
  svc.onWake({ ignoreThrottle: true });
  eq(calls.spoken.length, 2, "debug bypasses throttle");
}

report("greeting-service");
