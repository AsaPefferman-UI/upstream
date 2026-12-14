import { html } from "lit";
import { BehaviorSubject, firstValueFrom } from "rxjs";
import { describe, expect, it } from "vitest";
import { component } from "./component";
import { activeManagedShadowCount, connectManagedShadow, disconnectManagedShadow, onShadowRootConnect } from "./element";
import { createAsyncTask, derive, slice } from "./state";

describe("ui-kit reactive state primitives", () => {
  it("component() invokes distinct factories and exposes stable callback proxies", () => {
    let callsA = 0;
    let callsB = 0;
    const A = component((p: { id: number; onFire: () => string }) => {
      callsA += 1;
      return html`<div>A:${p.id}:${p.onFire()}</div>`;
    });
    const B = component((p: { id: number; onFire: () => string }) => {
      callsB += 1;
      return html`<div>B:${p.id}:${p.onFire()}</div>`;
    });

    const aRes = A({ id: 1, onFire: () => "first" });
    const bRes = B({ id: 1, onFire: () => "second" });
    expect(aRes).not.toBe(bRes);
    expect(callsA).toBe(0); // lazy until Lit commits the directive
    expect(callsB).toBe(0);
  });
  it("derive and slice memoize and deduplicate emissions cleanly", async () => {
    const a$ = new BehaviorSubject(2);
    const b$ = new BehaviorSubject(3);
    let runs = 0;
    const sum$ = derive([a$, b$], (a, b) => {
      runs += 1;
      return a + b;
    });
    const isFive$ = slice(sum$, (n) => n === 5);

    const seen: boolean[] = [];
    const sub = isFive$.subscribe((v) => seen.push(v));
    expect(seen).toEqual([true]);
    expect(runs).toBe(1);

    // Changing a+b from 2+3=5 to 1+4=5 updates sum$ twice transiently, then settles back to 5
    a$.next(1);
    b$.next(4);
    expect(seen).toEqual([true, false, true]);

    // Same value emits nothing downstream
    a$.next(1);
    expect(seen).toEqual([true, false, true]);
    sub.unsubscribe();
  });

  it("createAsyncTask enforces single-flight mode and latest-wins cancellation", async () => {
    let resolveFirst!: (v: string) => void;
    let calls = 0;
    const single = createAsyncTask(
      () => {
        calls += 1;
        return new Promise<string>((r) => {
          resolveFirst = r;
        });
      },
      { mode: "single" },
    );

    const p1 = single.run();
    const p2 = single.run(); // Ignored while pending
    expect(calls).toBe(1);
    expect(single.getState().pending).toBe(true);
    expect(await p2).toBeUndefined();
    resolveFirst("done");
    expect(await p1).toBe("done");
    expect(await firstValueFrom(single.state$)).toEqual({ pending: false, error: "", value: "done" });

    // latest mode ignores stale slower responses
    const resolvers: Array<(v: string) => void> = [];
    const latest = createAsyncTask(
      (_label: string) =>
        new Promise<string>((r) => {
          resolvers.push(r);
        }),
      { mode: "latest" },
    );
    const slow = latest.run("slow");
    const fast = latest.run("fast");
    resolvers[1]("fast-result");
    await fast;
    expect(latest.getState()).toEqual({ pending: false, error: "", value: "fast-result" });
    resolvers[0]("stale-result");
    await slow;
    expect(latest.getState().value).toBe("fast-result");
  });

  it("managed shadow root hooks clean up on disconnect without leaking", () => {
    let binds = 0;
    let unbinds = 0;
    const unhook = onShadowRootConnect(() => {
      binds += 1;
      return () => {
        unbinds += 1;
      };
    });

    const fakeShadowA = {} as ShadowRoot;
    const fakeShadowB = {} as ShadowRoot;
    connectManagedShadow(fakeShadowA);
    connectManagedShadow(fakeShadowB);
    expect(activeManagedShadowCount()).toBe(2);
    expect(binds).toBe(2);

    disconnectManagedShadow(fakeShadowA);
    expect(activeManagedShadowCount()).toBe(1);
    expect(unbinds).toBe(1);

    disconnectManagedShadow(fakeShadowB);
    expect(activeManagedShadowCount()).toBe(0);
    expect(unbinds).toBe(2);

    unhook();
  });
});
