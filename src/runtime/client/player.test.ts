import { afterEach, describe, expect, it, vi } from "vitest";
import { drive, fakeClock, seededRandom } from "../../testing/faketime.ts";
import { unavailableInput, type PlayerInput } from "./input.ts";
import { estimateVelocity, flightTo, projectileFor, PROJECTILES, solveIntercept, type Ballistics } from "./ballistics.ts";
import { minimumJerk, planOffset, planTurn, TURN_MAX_MS, TURN_MIN_MS, turnDurationMs } from "./camera.ts";
import { angleDiff, pitchTo, yawTo } from "./geometry.ts";
import { moveKeys, type MoveVector } from "./input.ts";
import type { EngineInput } from "./inputprovider.ts";
import { PlayerController } from "./player.ts";
import type { EntityInfo, PlayerState, PlayerWorld, Vec3 } from "./types.ts";

describe("motion profile", () => {
  it("follows a minimum-jerk curve: 0 to 1, monotonic, symmetric", () => {
    expect(minimumJerk(0)).toBe(0);
    expect(minimumJerk(1)).toBe(1);
    expect(minimumJerk(0.5)).toBeCloseTo(0.5, 10);
    let prev = 0;
    for (let i = 1; i <= 100; i++) {
      const v = minimumJerk(i / 100);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
    expect(minimumJerk(0.2) + minimumJerk(0.8)).toBeCloseTo(1, 10);
  });

  it("takes longer for farther and narrower turns (Fitts' law), within 150 to 450 ms", () => {
    const d = [2, 10, 30, 90, 180].map((deg) => turnDurationMs(deg, 4));
    for (let i = 1; i < d.length; i++) expect(d[i]).toBeGreaterThanOrEqual(d[i - 1] ?? 0);
    expect(d[1]).toBeGreaterThan(d[0] ?? 0);
    expect(d[3]).toBeGreaterThan(d[1] ?? 0);
    expect(Math.min(...d)).toBeGreaterThanOrEqual(TURN_MIN_MS);
    expect(Math.max(...d)).toBeLessThanOrEqual(TURN_MAX_MS);
    expect(turnDurationMs(30, 1)).toBeGreaterThan(turnDurationMs(30, 8));
  });

  it("plans a turn that moves monotonically along its axis and ends within a few percent of the target", () => {
    const values = [0.1, 0.9, 0.3, 0.7];
    let n = 0;
    const random = () => values[n++ % values.length] ?? 0.5;
    const plan = planTurn(120, -30, 4, 1000, random);
    expect(plan.durationMs).toBe(turnDurationMs(Math.hypot(120, -30), 4));
    const len = Math.hypot(120, -30);
    const ux = 120 / len;
    const uy = -30 / len;
    let prev = -1;
    for (let t = 1000; t <= 1000 + plan.durationMs; t += 1000 / 120) {
      const o = planOffset(plan, t);
      const along = o.yaw * ux + o.pitch * uy;
      expect(along).toBeGreaterThanOrEqual(prev - 1e-9);
      prev = along;
    }
    const end = planOffset(plan, 1000 + plan.durationMs);
    expect(end.yaw).toBeCloseTo(plan.yaw, 9);
    expect(end.pitch).toBeCloseTo(plan.pitch, 9);
    // The overshoot or undershoot of a primary movement is small, and none for a short correction.
    expect(Math.abs(end.yaw - 120)).toBeLessThanOrEqual(120 * 0.08);
    expect(planTurn(5, 0, 4, 0, random).missYaw).toBe(0);
  });

  it("picks the WASD keys that walk toward a heading relative to the view", () => {
    expect(moveKeys(0, 0)).toEqual(["w"]);
    expect(moveKeys(0, 90)).toEqual(["d"]);
    expect(moveKeys(0, -45)).toEqual(["w", "a"]);
    expect(moveKeys(90, -90)).toEqual(["s"]);
    expect(moveKeys(170, -145)).toEqual(["w", "d"]);
  });
});

describe("view angles", () => {
  it("wraps the shortest turn across ±180", () => {
    expect(angleDiff(170, -170)).toBe(20);
    expect(angleDiff(-170, 170)).toBe(-20);
    expect(angleDiff(0, 180)).toBe(180);
  });

  it("uses Bedrock's yaw (0 = +Z, 90 = -X) and pitch (+ = down)", () => {
    const o = { x: 0, y: 0, z: 0 };
    expect(yawTo(o, { x: 0, y: 0, z: 5 })).toBeCloseTo(0);
    expect(yawTo(o, { x: -5, y: 0, z: 0 })).toBeCloseTo(90);
    expect(yawTo(o, { x: 5, y: 0, z: 0 })).toBeCloseTo(-90);
    expect(pitchTo(o, { x: 0, y: -5, z: 5 })).toBeCloseTo(45);
  });
});

/** Fly a projectile tick by tick from the solution's yaw and pitch and return its closest approach to `at(tick)`. */
function closestApproach(b: Ballistics, origin: Vec3, yaw: number, pitch: number, at: (tick: number) => Vec3): number {
  const y = (yaw * Math.PI) / 180;
  const p = (-pitch * Math.PI) / 180;
  const v = { x: -Math.sin(y) * Math.cos(p) * b.speed, y: Math.sin(p) * b.speed, z: Math.cos(y) * Math.cos(p) * b.speed };
  let pos = { ...origin };
  let best = Number.POSITIVE_INFINITY;
  for (let n = 0; n < 100; n++) {
    // Sub-steps between ticks, since the target point is crossed mid-tick.
    for (let k = 0; k < 10; k++) {
      const f = k / 10;
      const q = { x: pos.x + v.x * f, y: pos.y + v.y * f, z: pos.z + v.z * f };
      const t = at(n + f);
      best = Math.min(best, Math.hypot(q.x - t.x, q.y - t.y, q.z - t.z));
    }
    pos = { x: pos.x + v.x, y: pos.y + v.y, z: pos.z + v.z };
    v.x *= b.drag;
    v.z *= b.drag;
    v.y = v.y * b.drag - b.gravity;
  }
  return best;
}

describe("projectile intercept", () => {
  const origin = { x: 0, y: 65.52, z: 0 };
  const snowball = PROJECTILES.snowball;

  it("hits a stationary target with the lower arc", () => {
    const target = { x: 3, y: 64.6, z: 7.5 };
    const r = solveIntercept(snowball, origin, target, { x: 0, y: 0, z: 0 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.yaw).toBeCloseTo(yawTo(origin, target), 6);
    // Lower solution: a flat throw at 8 blocks, not a lob.
    expect(Math.abs(r.pitch)).toBeLessThan(15);
    expect(r.ticks).toBeGreaterThan(5);
    expect(r.ticks).toBeLessThan(7);
    expect(closestApproach(snowball, origin, r.yaw, r.pitch, () => target)).toBeLessThan(0.05);
  });

  it("leads a moving target so both arrive at the same point", () => {
    const start = { x: 0, y: 64.6, z: 8 };
    const velocity = { x: 0.1, y: 0, z: 0 }; // 2 blocks per second sideways
    const lead = 3;
    const r = solveIntercept(snowball, origin, start, velocity, lead);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Aims ahead of the target: it walks towards -yaw (+X), so the yaw is negative.
    expect(r.yaw).toBeLessThan(yawTo(origin, start) - 2);
    expect(r.aim.x).toBeCloseTo(0.1 * (lead + r.ticks), 6);
    const at = (t: number) => ({ x: start.x + velocity.x * (lead + t), y: start.y, z: start.z + velocity.z * (lead + t) });
    expect(closestApproach(snowball, origin, r.yaw, r.pitch, at)).toBeLessThan(0.05);
    // Aiming where the target is now would miss by about its travel during the flight.
    const naive = solveIntercept(snowball, origin, at(0), { x: 0, y: 0, z: 0 });
    if (!naive.ok) throw new Error(naive.message);
    expect(closestApproach(snowball, origin, naive.yaw, naive.pitch, at)).toBeGreaterThan(0.4);
  });

  it("hits uphill and with an arrow's faster, heavier flight", () => {
    const target = { x: -10, y: 70, z: 12 };
    const r = solveIntercept(PROJECTILES.arrow, origin, target, { x: 0, y: 0, z: 0 });
    if (!r.ok) throw new Error(r.message);
    expect(r.pitch).toBeLessThan(0);
    expect(closestApproach(PROJECTILES.arrow, origin, r.yaw, r.pitch, () => target)).toBeLessThan(0.05);
  });

  it("says clearly when no launch angle reaches the target", () => {
    const r = solveIntercept(snowball, origin, { x: 0, y: 64, z: 120 }, { x: 0, y: 0, z: 0 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toMatch(/out of range: 120\.0 blocks away/);
    expect(r.message).toMatch(/snowball/);
    // A target running away faster than the drag-limited snowball can follow is out of range too.
    expect(solveIntercept(snowball, origin, { x: 0, y: 64, z: 10 }, { x: 0, y: 0, z: 2 }).ok).toBe(false);
  });

  it("models drag and gravity per tick", () => {
    // Flat throw: after one tick it has moved the full launch speed and not yet fallen.
    expect(flightTo(snowball, 0, 1.5)).toEqual({ height: 0, ticks: 1 });
    // Second tick: speed 1.485 after drag, falling 0.03.
    const f = flightTo(snowball, 0, 1.5 + 1.485);
    expect(f?.ticks).toBeCloseTo(2, 9);
    expect(f?.height).toBeCloseTo(-0.03, 9);
  });

  it("estimates velocity from noisy timestamped samples and picks the projectile from the held item", () => {
    const samples = [0, 2, 4, 6, 8].map((tick, i) => ({ tick, location: { x: 1 + 0.05 * tick + (i % 2 ? 0.01 : -0.01), y: 64, z: 2 - 0.02 * tick } }));
    const v = estimateVelocity(samples);
    expect(v.x).toBeCloseTo(0.05, 2);
    expect(v.z).toBeCloseTo(-0.02, 3);
    expect(estimateVelocity(samples.slice(0, 1))).toEqual({ x: 0, y: 0, z: 0 });
    expect(projectileFor("minecraft:bow")).toBe("arrow");
    expect(projectileFor("minecraft:snowball")).toBe("snowball");
    expect(projectileFor("minecraft:stick")).toBeUndefined();
  });
});

/**
 * A fake game: mouse motion turns the view at `degPerPx`, WASD walk relative to the yaw. With `latencyMs`, the
 * state streams like the helper's (every 50 ms tick) and shows the game `latencyMs` before it arrives. With `engine`,
 * the world also has the agent's input route: absolute views, an analog movement vector and attacks that strike
 * whatever entity lies within 8 degrees of the view and 3 blocks; `failAfter` makes it fail from that call on, and
 * `lookFrameMs` applies (and answers) one look per that many milliseconds, first come first served, as the agent's
 * main-thread drain does once per game frame.
 */
function fakeWorld(
  degPerPx: number,
  opts: { blocked?: boolean; latencyMs?: number; entities?: EntityInfo[]; engine?: { failAfter?: number; prepareFails?: boolean; noTick?: boolean; noKeys?: boolean; noAttackHold?: boolean; lookFrameMs?: number } } = {},
) {
  const s: PlayerState = {
    tick: 0,
    name: "p",
    location: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0 },
    dimension: "minecraft:overworld",
    onGround: true,
    sneaking: false,
    sprinting: false,
    gameMode: "survival",
    selectedSlot: 1,
  };
  const held = new Set<string>();
  const pressed = new Set<string>();
  const clicks: number[] = [];
  const history: { at: number; state: PlayerState }[] = [];
  const steps: number[] = [];
  let last = Date.now();
  const engineLog: { method: string; params: unknown; at: number }[] = [];
  let engineMove: MoveVector | undefined;
  /** Move for the time since the last event, with the keys held during it. */
  const advance = () => {
    const now = Date.now();
    const f = engineMove ? engineMove.forward : (held.has("w") ? 1 : 0) - (held.has("s") ? 1 : 0);
    const r = engineMove ? engineMove.strafe : (held.has("d") ? 1 : 0) - (held.has("a") ? 1 : 0);
    if ((f || r) && !opts.blocked) {
      const step = (4.3 * (now - last)) / 1000 / Math.max(1, Math.hypot(f, r));
      const yaw = (s.rotation.y * Math.PI) / 180;
      // Forward is (-sin, cos), right is (-cos, -sin) in Bedrock's yaw.
      s.location = { x: s.location.x + (-Math.sin(yaw) * f - Math.cos(yaw) * r) * step, y: 0, z: s.location.z + (Math.cos(yaw) * f - Math.sin(yaw) * r) * step };
    }
    last = now;
    history.push({ at: now, state: structuredClone(s) });
    while (history.length > 2 && (history[1]?.at ?? now) < now - 1000) history.shift();
  };
  const input: PlayerInput = {
    keyDown: async (k) => {
      advance();
      held.add(k);
      pressed.add(k);
    },
    keyUp: async (k) => {
      advance();
      held.delete(k);
    },
    look: async (dx, dy) => {
      advance();
      steps.push(Math.hypot(Math.round(dx) * degPerPx, Math.round(dy) * degPerPx));
      s.rotation.y = ((s.rotation.y + Math.round(dx) * degPerPx + 540) % 360) - 180;
      s.rotation.x = Math.max(-90, Math.min(90, s.rotation.x + Math.round(dy) * degPerPx));
      advance();
    },
    button: async (b, down) => {
      if (b === 1 && down) clicks.push(Date.now());
    },
  };
  /** The state as the stream shows it: one per 50 ms tick, `latencyMs` old when it arrives. */
  const streamed = () => {
    advance();
    const latency = opts.latencyMs ?? 0;
    const at = Math.floor(Date.now() / 50) * 50;
    const seen = [...history].reverse().find((h) => h.at <= at - latency) ?? history[0];
    return { at, state: structuredClone(seen?.state ?? s) };
  };
  /** Looks waiting for the agent's frame (`lookFrameMs`), and the views it applied. */
  const lookQueue: { pitch: number; yaw: number; resolve: () => void }[] = [];
  let lookDrain: NodeJS.Timeout | undefined;
  const applied: { at: number; yaw: number }[] = [];
  let calls = 0;
  /** One engine call: logged, and failing once `failAfter` calls were made. */
  const call = (method: string, params: unknown) => {
    advance();
    engineLog.push({ method, params, at: Date.now() });
    if (opts.engine?.failAfter !== undefined && ++calls > opts.engine.failAfter) throw new Error("disconnected: agent closed the connection");
  };
  const engine: EngineInput | undefined = opts.engine && {
    prepare: async () => {
      if (opts.engine?.prepareFails) throw new Error("not_attached: no agent is listening");
      if (opts.engine?.noTick) throw new Error("the agent accepted stream.subscribe but sent no tick notification within 1.5 s");
      s.source = "engine";
    },
    reachable: async () => !opts.engine?.prepareFails,
    look: async (pitch, yaw) => {
      call("look", { pitch, yaw });
      const frame = opts.engine?.lookFrameMs;
      if (frame !== undefined) {
        const { promise, resolve } = Promise.withResolvers<void>();
        lookQueue.push({ pitch, yaw, resolve });
        lookDrain ??= setInterval(() => {
          const l = lookQueue.shift();
          if (!l) return;
          advance();
          s.rotation = { x: l.pitch, y: l.yaw };
          applied.push({ at: Date.now(), yaw: l.yaw });
          l.resolve();
        }, frame);
        return promise;
      }
      s.rotation = { x: pitch, y: yaw };
      advance();
    },
    move: async (m) => {
      call("move", m);
      engineMove = { ...m };
    },
    release: async () => {
      call("release", {});
      engineMove = undefined;
    },
    attack: async () => {
      call("attack", {});
      const eye = { ...s.location, y: s.location.y + 1.62 };
      const hit = opts.entities?.find((e) => {
        const centre = { ...e.location, y: e.location.y + 0.8 };
        const off = Math.hypot(angleDiff(s.rotation.y, yawTo(eye, centre)), s.rotation.x - pitchTo(eye, centre));
        return off < 8 && Math.hypot(centre.x - eye.x, centre.y - eye.y, centre.z - eye.z) <= 3;
      });
      return hit?.id ?? null;
    },
    use: async (down) => {
      call("use", { down });
    },
    // The held attack button (the agent's `input.attack {hold}`).
    ...(opts.engine.noAttackHold
      ? {}
      : {
          attackHold: async (down: boolean) => {
            call("attackHold", { down });
          },
        }),
    // The game's keyboard: a digit key picks that hotbar slot.
    ...(opts.engine.noKeys
      ? {}
      : {
          key: async (key: string, down: boolean) => {
            call("key", { key, down });
            if (down && /^[1-9]$/.test(key)) s.selectedSlot = Number(key);
          },
        }),
  };
  const world: PlayerWorld = {
    input,
    state: async () => (opts.latencyMs === undefined ? (advance(), structuredClone(s)) : streamed().state),
    ...(opts.latencyMs === undefined ? {} : { sample: streamed }),
    ...(engine ? { engine } : {}),
    entity: async (id) => opts.entities?.find((e) => e.id === id) ?? null,
    nearest: async () => opts.entities?.[0] ?? null,
    impacts: async () => ({ tick: 0, impacts: [] }),
  };
  return { world, held, pressed, steps, s, engineLog, clicks, applied, stop: () => clearInterval(lookDrain) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("PlayerController", () => {
  it("turns to the requested view with a mouse sensitivity it has to learn", async () => {
    const { world, s } = fakeWorld(0.15);
    const pc = new PlayerController(world);
    expect(await pc.turnTo(-120, 30)).toBe(true);
    expect(Math.abs(angleDiff(s.rotation.y, -120))).toBeLessThanOrEqual(2);
    expect(Math.abs(s.rotation.x - 30)).toBeLessThanOrEqual(2);
    // The sensitivity is learned from the first state that shows the whole turn.
    await pc.camera.idle();
    expect(pc.camera.yawCalibration.degPerPx).toBeCloseTo(0.15, 1);
  });

  it("carries the streamed position forward by the mouse route's latency, and leaves engine states alone", () => {
    const { world, s } = fakeWorld(0.26);
    const pc = new PlayerController(world);
    pc.camera.latencyMs = 200;
    const walking = { ...s, location: { x: 1, y: 64, z: 2 }, velocity: { x: 0.2, y: -0.08, z: -0.1 } };
    // 200 ms is 4 ticks: x + 0.8, z - 0.4, the height as streamed.
    const now = pc.camera.present(walking).location;
    expect(now.x).toBeCloseTo(1.8);
    expect(now.y).toBe(64);
    expect(now.z).toBeCloseTo(1.6);
    expect(pc.camera.present({ ...walking, source: "engine" }).location).toEqual(walking.location);
  });

  it("turns smoothly in small steps, closing the loop over a lagging state stream", async () => {
    // On fake time: frames come every 1/120 s exactly, as they do on a quiet desktop. On real time a loaded runner
    // or Windows' 15.6 ms timer tick stretches frames, and each step covers more of the curve.
    vi.useFakeTimers();
    const { world, s, steps } = fakeWorld(0.26, { latencyMs: 60 });
    const pc = new PlayerController(world, { clock: fakeClock, random: seededRandom(1) });
    expect(await drive(pc.turnTo(90, -20))).toBe(true);
    // turnTo accepts 2°, and a step still in flight when it returns can add a fraction of a degree of hand jitter.
    expect(Math.abs(angleDiff(s.rotation.y, 90))).toBeLessThanOrEqual(3);
    expect(Math.abs(s.rotation.x + 20)).toBeLessThanOrEqual(3);
    // Many small steps (about 120 per second), none of them a jump.
    expect(steps.length).toBeGreaterThan(20);
    expect(Math.max(...steps)).toBeLessThan(6);
  });

  it("walks to a target and releases the forward key", async () => {
    const { world, held, s } = fakeWorld(0.26);
    const pc = new PlayerController(world);
    const r = await pc.moveTo({ x: -3, z: 3 }, 0.7, false, 10_000);
    expect(r.ok).toBe(true);
    expect(Math.hypot(s.location.x + 3, s.location.z - 3)).toBeLessThanOrEqual(0.7);
    expect(held.size).toBe(0);
  });

  it("walks while keeping the crosshair on an entity off to the side, strafing", async () => {
    // On fake time: the camera tracks a moving target at 120 Hz, and the view must not depend on the runner's timer tick.
    vi.useFakeTimers();
    const cow: EntityInfo = { id: "cow", typeId: "minecraft:cow", location: { x: 6, y: 0, z: 4 }, health: { current: 10, max: 10 } };
    const { world, held, pressed, s } = fakeWorld(0.26, { latencyMs: 40, entities: [cow] });
    const pc = new PlayerController(world, { clock: fakeClock, random: seededRandom(1) });
    const r = await drive(pc.moveTo({ x: 0, z: 6 }, 0.7, false, 10_000, { look: "cow" }));
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/looking at cow/);
    expect(Math.hypot(s.location.x, s.location.z - 6)).toBeLessThanOrEqual(0.7);
    const eye = { ...s.location, y: 1.62 };
    expect(Math.abs(angleDiff(s.rotation.y, yawTo(eye, cow.location)))).toBeLessThan(8);
    expect(pressed.has("a") || pressed.has("d")).toBe(true);
    expect(held.size).toBe(0);
  });

  it("stops a long action at once when its signal aborts, with nothing left held", async () => {
    const { world, held } = fakeWorld(0.26);
    const pc = new PlayerController(world);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const started = Date.now();
    const r = await pc.run({ action: "hold", keys: ["w"], ms: 10_000 }, ac.signal);
    expect(r).toMatchObject({ ok: false, message: "cancelled" });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(held.size).toBe(0);
    const turn = new AbortController();
    setTimeout(() => turn.abort(), 50);
    expect(await pc.run({ action: "look_at", yaw: 170, pitch: 40 }, turn.signal)).toMatchObject({ ok: false, message: "cancelled" });
  });

  it("gives up when the player cannot make progress, with no key left held", async () => {
    const { world, held } = fakeWorld(0.26, { blocked: true });
    const pc = new PlayerController(world);
    const r = await pc.moveTo({ x: 0, z: 10 }, 0.7, false, 10_000);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/stuck/);
    expect(held.size).toBe(0);
  });
});

describe("PlayerController on the engine route", () => {
  it("picks the engine when the world has one that answers, the keyboard otherwise", async () => {
    expect(await new PlayerController(fakeWorld(0.26, { engine: {} }).world).selectInput()).toBe("engine");
    expect(await new PlayerController(fakeWorld(0.26).world).selectInput()).toBe("keyboard");
    const down = new PlayerController(fakeWorld(0.26, { engine: { prepareFails: true } }).world);
    expect(await down.selectInput("auto")).toBe("keyboard");
    expect(down.inputNote).toMatch(/engine route not used: not_attached/);
    await expect(down.selectInput("engine")).rejects.toThrow(/engine input is not available: not_attached/);
    await expect(new PlayerController(fakeWorld(0.26).world).selectInput("engine")).rejects.toThrow(/no in-process input provider/);
  });

  it("keeps auto on the engine when the agent answers but its tick stream has not started yet", async () => {
    const pc = new PlayerController(fakeWorld(0.26, { engine: { noTick: true } }).world);
    expect(await pc.selectInput("auto")).toBe("engine");
    expect(pc.input).toBe("engine");
    expect(pc.inputNote).toMatch(/tick stream not ready/);
    await expect(pc.selectInput("engine")).rejects.toThrow(/no tick notification/);
  });

  it("keeps the game's view within 2 frames of the commanded one when the agent applies one look a frame", async () => {
    // The agent applies one look per game frame (16.7 ms) and answers it then; the camera runs at 120 Hz. Live, with
    // up to 8 looks queued, each view reached the game about 8 frames late and the turn landed as one jump.
    vi.useFakeTimers();
    const frame = 1000 / 60;
    const { world, s, applied, stop } = fakeWorld(0.26, { latencyMs: 20, engine: { lookFrameMs: frame } });
    const pc = new PlayerController(world, { clock: fakeClock, random: seededRandom(3) });
    expect(await drive(pc.selectInput())).toBe("engine");
    const commanded: { at: number; yaw: number }[] = [];
    let worst = 0;
    const watch = setInterval(() => {
      const now = Date.now();
      const v = pc.camera.view();
      if (v) commanded.push({ at: now, yaw: v.yaw });
      // The game holds a view the camera commanded at most 2 frames ago (and a millisecond of timer rounding).
      const recent = commanded.filter((c) => c.at >= now - 2 * frame - 1);
      if (recent.length) worst = Math.max(worst, Math.min(...recent.map((c) => Math.abs(angleDiff(c.yaw, s.rotation.y)))));
    }, 1);
    const r = await drive(pc.run({ action: "look_at", yaw: 60, pitch: 0 }));
    clearInterval(watch);
    stop();
    expect(r).toMatchObject({ ok: true, input: "engine" });
    expect(worst).toBeLessThan(0.5);
    // No applied step is bigger than the curve's biggest step by more than a frame's worth of it.
    const curve = commanded.slice(1).map((c, k) => Math.abs(angleDiff((commanded[k] as { yaw: number }).yaw, c.yaw)));
    const perMs = Math.max(...curve);
    const steps = applied.slice(1).map((a, k) => Math.abs(angleDiff((applied[k] as { yaw: number }).yaw, a.yaw)));
    expect(Math.max(...steps)).toBeLessThanOrEqual(perMs * (1000 / 120 + frame) + 0.1);
  });

  it("turns with absolute views every frame along the same smooth curve, without moving the mouse", async () => {
    // On fake time, like the mouse turn above: the step bound is about the curve, not the runner's timer tick.
    vi.useFakeTimers();
    const { world, s, steps, engineLog } = fakeWorld(0.26, { latencyMs: 20, engine: {} });
    const pc = new PlayerController(world, { clock: fakeClock, random: seededRandom(1) });
    expect(await drive(pc.selectInput())).toBe("engine");
    const started = Date.now();
    const r = await drive(pc.run({ action: "look_at", yaw: 90, pitch: -20 }));
    const took = Date.now() - started;
    expect(r).toMatchObject({ ok: true, input: "engine" });
    expect(Math.abs(angleDiff(s.rotation.y, 90))).toBeLessThanOrEqual(2);
    expect(Math.abs(s.rotation.x + 20)).toBeLessThanOrEqual(2);
    expect(steps).toHaveLength(0);
    // Human speed (Fitts' law), not a snap: many absolute views, each a small step from the one before.
    expect(took).toBeGreaterThanOrEqual(150);
    expect(took).toBeLessThan(1500);
    const looks = engineLog.filter((e) => e.method === "look").map((e) => e.params as { pitch: number; yaw: number });
    expect(looks.length).toBeGreaterThan(15);
    let prev = { pitch: 0, yaw: 0 };
    for (const l of looks) {
      expect(Math.hypot(angleDiff(prev.yaw, l.yaw), l.pitch - prev.pitch)).toBeLessThan(6);
      prev = l;
    }
  });

  it("walks with an analog movement vector held through the engine and swings only for real hits", async () => {
    const zombie: EntityInfo = { id: "-77", typeId: "minecraft:zombie", location: { x: 4, y: 0, z: 6 }, health: { current: 20, max: 20 } };
    const { world, s, pressed, engineLog, clicks } = fakeWorld(0.26, { latencyMs: 20, engine: {}, entities: [zombie] });
    const pc = new PlayerController(world);
    await pc.selectInput();
    const walked = await pc.run({ action: "move_to", x: 0, z: 3 });
    expect(walked).toMatchObject({ ok: true, input: "engine" });
    expect(Math.hypot(s.location.x, s.location.z - 3)).toBeLessThanOrEqual(0.7);
    const moves = engineLog.filter((e) => e.method === "move").map((e) => e.params as MoveVector);
    expect(moves.some((m) => m.forward > 0.9)).toBe(true);
    // The walk ends standing still.
    expect(moves.at(-1)).toMatchObject({ forward: 0, strafe: 0 });
    const hit = await pc.run({ action: "attack", entity: "-77", hits: 2, timeoutMs: 8000 });
    expect(hit).toMatchObject({ ok: true, input: "engine" });
    expect(hit.message).toMatch(/hit zombie 2 time\(s\)/);
    expect(engineLog.filter((e) => e.method === "attack").length).toBeGreaterThanOrEqual(2);
    expect(clicks).toEqual([]);
    expect(pressed.size).toBe(0);
  });

  it("lets go and finishes with the keyboard when the engine fails mid-action, and says so", async () => {
    const { world, s, steps, engineLog } = fakeWorld(0.26, { latencyMs: 20, engine: { failAfter: 5 } });
    const pc = new PlayerController(world);
    await pc.selectInput();
    const r = await pc.run({ action: "look_at", yaw: -120, pitch: 30 });
    expect(r).toMatchObject({ ok: true, input: "keyboard" });
    expect(r.message).toMatch(/engine input failed \(disconnected: agent closed the connection\), finished with keyboard input/);
    // turnTo accepts 2°, and a step still in flight when it returns can add a fraction of a degree of hand jitter.
    expect(Math.abs(angleDiff(s.rotation.y, -120))).toBeLessThanOrEqual(3);
    expect(steps.length).toBeGreaterThan(0);
    expect(engineLog.filter((e) => e.method === "look").length).toBe(6);
    expect(pc.input).toBe("keyboard");
    // The next action stays on the keyboard until the route is picked again.
    expect(await pc.run({ action: "look_at", yaw: -100, pitch: 30 })).toMatchObject({ ok: true, input: "keyboard" });
  });
  it("drives a game without a keyboard route (a Linux desktop window) on the engine alone", async () => {
    const reason = "player control needs window or off-screen mode on Linux (game_launch with display: window or headless), or Windows";
    const game = (engine: { failAfter?: number; prepareFails?: boolean }) => {
      const fake = fakeWorld(0.26, { latencyMs: 20, engine });
      return { ...fake, world: { ...fake.world, input: unavailableInput(reason) } };
    };
    const { world, s } = game({});
    const pc = new PlayerController(world);
    expect(await pc.selectInput("auto")).toBe("engine");
    expect(await pc.run({ action: "look_at", yaw: 60, pitch: 10 })).toMatchObject({ ok: true, input: "engine" });
    expect(Math.abs(angleDiff(s.rotation.y, 60))).toBeLessThanOrEqual(2);
    await expect(pc.selectInput("keyboard")).rejects.toThrow(reason);
    // An agent that does not answer leaves no route at all.
    await expect(new PlayerController(game({ prepareFails: true }).world).selectInput("auto")).rejects.toThrow(
      `engine input is not available (not_attached: no agent is listening), and the keyboard route is unavailable: ${reason}`,
    );
    // An engine failure mid-action fails the action instead of redoing it on a keyboard that is not there.
    const failing = new PlayerController(game({ failAfter: 5 }).world);
    await failing.selectInput();
    const r = await failing.run({ action: "look_at", yaw: -120, pitch: 30 });
    expect(r).toMatchObject({ ok: false, input: "engine" });
    expect(r.message).toBe(`engine input failed (disconnected: agent closed the connection), and the keyboard route is unavailable: ${reason}`);
    await failing.releaseAll();
  });

  it("picks hotbar slots and holds keys through the provider's game keyboard when there is no keyboard route", async () => {
    const reason = "player control needs window or off-screen mode on Linux (game_launch with display: window or headless), or Windows";
    const game = (engine: { noKeys?: boolean; noAttackHold?: boolean }) => {
      const fake = fakeWorld(0.26, { latencyMs: 20, engine });
      return { ...fake, world: { ...fake.world, input: unavailableInput(reason) } };
    };
    const { world, s, engineLog } = game({});
    const pc = new PlayerController(world);
    expect(await pc.selectInput("auto")).toBe("engine");

    const picked = await pc.run({ action: "select_slot", slot: 3 });
    expect(picked).toMatchObject({ ok: true, input: "engine" });
    expect(s.selectedSlot).toBe(3);
    const keys = () => engineLog.filter((e) => e.method === "key").map((e) => e.params);
    expect(keys()).toEqual([{ key: "3", down: true }, { key: "3", down: false }]);
    // The skills' hands use the same key.
    expect(await pc.hands.selectSlot(5)).toBe(true);
    expect(s.selectedSlot).toBe(5);

    // Movement keys become the held movement vector; the others go to the game's keyboard, and all are let go after.
    engineLog.length = 0;
    const held = await pc.run({ action: "hold", keys: ["w", "Control_L", "e"], ms: 300 });
    expect(held).toMatchObject({ ok: true, input: "engine" });
    expect(Math.hypot(s.location.x, s.location.z)).toBeGreaterThan(0.5);
    const moves = engineLog.filter((e) => e.method === "move").map((e) => e.params as MoveVector);
    expect(moves[0]).toMatchObject({ forward: 1, strafe: 0, sprint: true });
    expect(moves.at(-1)).toMatchObject({ forward: 0, sprint: false });
    expect(keys()).toEqual([{ key: "e", down: true }, { key: "e", down: false }]);

    // The held attack goes through the provider: pressed, pressed again while it lasts (the agent lets go a second
    // after the last press), then let go.
    engineLog.length = 0;
    const mined = await pc.run({ action: "mine", holdMs: 700 });
    expect(mined).toMatchObject({ ok: true, input: "engine", message: "held the attack button" });
    const holds = engineLog
      .filter((e) => e.method === "attackHold")
      .map((e) => (typeof e.params === "object" && e.params !== null && "down" in e.params ? e.params.down : undefined));
    expect(holds[0]).toBe(true);
    expect(holds.filter((down) => down === true).length).toBeGreaterThanOrEqual(2);
    expect(holds.at(-1)).toBe(false);

    // A provider that takes no keys and holds no attack leaves both to the keyboard route, which is not there.
    const keyless = new PlayerController(game({ noKeys: true, noAttackHold: true }).world);
    await keyless.selectInput();
    const r = await keyless.run({ action: "select_slot", slot: 2 });
    expect(r).toMatchObject({ ok: false, input: "engine" });
    expect(r.message).toBe(reason);
    const unheld = await keyless.run({ action: "mine", holdMs: 100 });
    expect(unheld).toMatchObject({ ok: false, input: "engine" });
    expect(unheld.message).toBe(`mine holds the attack button, which this input provider cannot hold, and the keyboard route is unavailable: ${reason}`);
    await keyless.releaseAll();
  });

  it("lets go of a key held through the provider when the action is cancelled", async () => {
    const { world, engineLog } = fakeWorld(0.26, { latencyMs: 20, engine: {} });
    const ac = new AbortController();
    const engine = world.engine!;
    // Cancelled as soon as the key is down, while the hold waits.
    const key = engine.key!;
    const pc = new PlayerController({
      ...world,
      engine: {
        ...engine,
        key: async (k, down) => {
          await key(k, down);
          if (down) ac.abort();
        },
      },
    });
    await pc.selectInput();
    const r = await pc.run({ action: "hold", keys: ["q"], ms: 5000 }, ac.signal);
    expect(r).toMatchObject({ ok: false, message: "cancelled" });
    expect(engineLog.filter((e) => e.method === "key").map((e) => e.params)).toEqual([{ key: "q", down: true }, { key: "q", down: false }]);
  });

  it("changes pitch without drifting yaw when yaw is omitted", async () => {
    vi.useFakeTimers();
    const { world, s } = fakeWorld(0.26, { latencyMs: 20, engine: {} });
    s.rotation.y = 42;
    const pc = new PlayerController(world, { clock: fakeClock, random: seededRandom(7) });
    expect(await drive(pc.selectInput("engine"))).toBe("engine");
    const r = await drive(pc.run({ action: "look_at", pitch: -35 }));
    expect(r.ok).toBe(true);
    expect(Math.abs(s.rotation.x + 35)).toBeLessThanOrEqual(2);
    expect(s.rotation.y).toBeCloseTo(42, 6);
  });

  it("cancels an earlier jump timer when jump is held explicitly, and clears timers on hands.stop()", async () => {
    vi.useFakeTimers();
    const { world } = fakeWorld(0.26, { latencyMs: 20, engine: {} });
    const pc = new PlayerController(world, { clock: fakeClock, random: seededRandom(1) });
    expect(await drive(pc.selectInput("engine"))).toBe("engine");
    await pc.hands.jump(100);
    await vi.advanceTimersByTimeAsync(40);
    await pc.hands.move({ jump: true });
    await vi.advanceTimersByTimeAsync(150);
    expect(pc.hands.movement().jump).toBe(true);
    await pc.hands.stop();
    expect(pc.hands.movement().jump).toBe(false);
  });

  it("skips tapping the hotbar key when select_slot is already selected", async () => {
    const { world, s, engineLog } = fakeWorld(0.26, { latencyMs: 20, engine: {} });
    s.selectedSlot = 4;
    const pc = new PlayerController(world);
    await pc.selectInput("engine");
    const r = await pc.run({ action: "select_slot", slot: 4 });
    expect(r).toMatchObject({ ok: true, message: "selected slot 4 (empty)" });
    expect(engineLog.filter((e) => e.method === "key")).toEqual([]);
  });

  it("resets impact tick tracking after a /reload or rejoin resets the game tick", async () => {
    vi.useFakeTimers();
    const zombie: EntityInfo = { id: "-9", typeId: "minecraft:zombie", location: { x: 0, y: 0, z: 6 }, health: { current: 20, max: 20 } };
    const { world, s } = fakeWorld(0.26, { latencyMs: 20, engine: {}, entities: [zombie] });
    s.holding = { typeId: "minecraft:snowball", amount: 16 };
    s.tick = 10_000;
    const impactLog: { tick: number; projectile: string; location: Vec3; entity?: { id: string; typeId: string } }[] = [];
    const worldWithImpacts: PlayerWorld = {
      ...world,
      impacts: async (since) => ({ tick: s.tick, impacts: impactLog.filter((i) => i.tick > since) }),
    };
    const pc = new PlayerController(worldWithImpacts, { clock: fakeClock, random: seededRandom(2) });
    expect(await drive(pc.selectInput("engine"))).toBe("engine");
    impactLog.push({ tick: 10_004, projectile: "minecraft:snowball", location: zombie.location, entity: { id: zombie.id, typeId: zombie.typeId } });
    const first = await drive(pc.run({ action: "shoot", entity: zombie.id, shots: 1, timeoutMs: 5000 }));
    expect(first.ok).toBe(true);
    // Simulate /reload or rejoin resetting game ticks back to 0, then flush the simulated stream history.
    s.tick = 10;
    await world.state();
    await vi.advanceTimersByTimeAsync(100);
    impactLog.length = 0;
    impactLog.push({ tick: 14, projectile: "minecraft:snowball", location: zombie.location, entity: { id: zombie.id, typeId: zombie.typeId } });
    const afterReload = await drive(pc.run({ action: "shoot", entity: zombie.id, shots: 1, timeoutMs: 5000 }));
    expect(afterReload).toMatchObject({ ok: true });
  });

  it("backs off Follow polling when world.entity falls back to a slow query", async () => {
    vi.useFakeTimers();
    const zombie: EntityInfo = { id: "-10", typeId: "minecraft:zombie", location: { x: 0, y: 0, z: 6 }, health: { current: 20, max: 20 } };
    const { world } = fakeWorld(0.26, { latencyMs: 20, engine: {}, entities: [zombie] });
    const calls: number[] = [];
    const slowWorld: PlayerWorld = {
      ...world,
      entity: async () => {
        calls.push(fakeClock.now());
        await fakeClock.sleep(40);
        return zombie;
      },
    };
    const pc = new PlayerController(slowWorld, { clock: fakeClock, random: seededRandom(1) });
    const f = await drive(pc.hands.follow(zombie.id));
    expect(f).toBeDefined();
    await vi.advanceTimersByTimeAsync(250);
    f?.stop();
    await vi.advanceTimersByTimeAsync(100);
    // Initial follow lookup + slow background polls separated by >= 90 ms (40 ms query + 50 ms backoff).
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (let i = 2; i < calls.length; i++) {
      expect((calls[i] as number) - (calls[i - 1] as number)).toBeGreaterThanOrEqual(85);
    }
  });

  it("honors optional toleranceDeg and timeoutMs on look_at", async () => {
    vi.useFakeTimers();
    const { world, s } = fakeWorld(0.26, { latencyMs: 20, engine: {} });
    const pc = new PlayerController(world, { clock: fakeClock, random: seededRandom(1) });
    expect(await drive(pc.selectInput("engine"))).toBe("engine");

    // Wide tolerance accepts a view already within toleranceDeg without error.
    s.rotation = { x: 0, y: 10 };
    const wide = await drive(pc.run({ action: "look_at", yaw: 14, pitch: 0, toleranceDeg: 6, timeoutMs: 1000 }));
    expect(wide.ok).toBe(true);

    // Tight timeout fails promptly rather than waiting for the default 4000 ms.
    const started = fakeClock.now();
    const timedOut = await drive(pc.run({ action: "look_at", yaw: -170, pitch: 45, toleranceDeg: 0.1, timeoutMs: 100 }));
    expect(timedOut.ok).toBe(false);
    expect(timedOut.message).toMatch(/could not settle/);
    expect(fakeClock.now() - started).toBeLessThan(500);
  });

  it("drops one item or a full stack via drop_item, selecting a slot when requested", async () => {
    vi.useFakeTimers();
    const { world, s, engineLog } = fakeWorld(0.26, { latencyMs: 20, engine: {} });
    s.selectedSlot = 2;
    const pc = new PlayerController(world, { clock: fakeClock, random: seededRandom(1) });
    expect(await drive(pc.selectInput("engine"))).toBe("engine");
    const keys = () => engineLog.filter((e) => e.method === "key").map((e) => e.params);

    // Single drop from current slot taps q without changing slot.
    const one = await drive(pc.run({ action: "drop_item" }));
    expect(one).toMatchObject({ ok: true, input: "engine", message: "dropped item" });
    expect(keys()).toEqual([{ key: "q", down: true }, { key: "q", down: false }]);

    // Full stack drop from a named slot switches slot first, then holds Control_L across q.
    engineLog.length = 0;
    const stackDrop = await drive(pc.run({ action: "drop_item", slot: 6, all: true }));
    expect(stackDrop).toMatchObject({ ok: true, input: "engine", message: "dropped stack from slot 6" });
    expect(s.selectedSlot).toBe(6);
    expect(keys()).toEqual([
      { key: "6", down: true },
      { key: "6", down: false },
      { key: "Control_L", down: true },
      { key: "q", down: true },
      { key: "q", down: false },
      { key: "Control_L", down: false },
    ]);

    // Invalid slot fails before pressing any key.
    engineLog.length = 0;
    const bad = await drive(pc.run({ action: "drop_item", slot: 10 }));
    expect(bad).toMatchObject({ ok: false, message: "slot must be 1-9" });
    expect(keys()).toEqual([]);

    // Host keyboard route sends q and Control_L+q and leaves no key held.
    const kb = fakeWorld(0.26);
    const kbPc = new PlayerController(kb.world, { clock: fakeClock });
    const kbDrop = await drive(kbPc.run({ action: "drop_item", all: true }));
    expect(kbDrop).toMatchObject({ ok: true, input: "keyboard", message: "dropped stack" });
    expect(kb.pressed.has("Control_L")).toBe(true);
    expect(kb.pressed.has("q")).toBe(true);
    expect(kb.held.size).toBe(0);
  });
});
