// requestLocation 的单元测试（#1403）：Vitest 跑在 node 环境，没有 jsdom，
// 所以传入假的 geo 对象测纯函数，不起浏览器。假时钟照
// app/scheduler.server.test.ts 的做法：vi.useFakeTimers()，afterEach 里
// vi.useRealTimers()。
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestLocation } from "./request-location";

/** 四个坐标字段齐全的合法定位（形状同浏览器 getCurrentPosition 成功回调）。 */
function fakePosition(): GeolocationPosition {
  return {
    coords: {
      latitude: -36.8485,
      longitude: 174.7633,
      accuracy: 30,
      altitude: null,
      altitudeAccuracy: null,
      heading: null,
      speed: null,
      toJSON: () => ({}),
    },
    timestamp: 1700000000000,
    toJSON: () => ({}),
  };
}

describe("requestLocation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("给 getCurrentPosition 传 timeout: 10000", () => {
    vi.useFakeTimers();
    const getCurrentPosition = vi.fn();
    requestLocation({ getCurrentPosition }, vi.fn());
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(getCurrentPosition.mock.calls[0]?.[2]).toEqual({ timeout: 10000 });
  });

  it("权限框一直没人理：10 秒兜底到点按未提供定位回调一次", () => {
    vi.useFakeTimers();
    const done = vi.fn();
    // 永不回调的 getCurrentPosition：模拟用户关不掉 / 不理权限框。
    const getCurrentPosition = vi.fn();
    requestLocation({ getCurrentPosition }, done);
    vi.advanceTimersByTime(9999);
    expect(done).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(undefined);
  });

  it("超时之后再到的 success / error 回调一律忽略，done 仍只调一次", () => {
    vi.useFakeTimers();
    const done = vi.fn();
    let succeed: ((position: GeolocationPosition) => void) | undefined;
    let fail: ((error: GeolocationPositionError) => void) | undefined;
    const getCurrentPosition = vi.fn(
      (
        success: (position: GeolocationPosition) => void,
        error?: (geoError: GeolocationPositionError) => void,
      ) => {
        succeed = success;
        fail = error;
      },
    );
    requestLocation({ getCurrentPosition }, done);
    vi.advanceTimersByTime(10000);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(undefined);
    succeed?.(fakePosition());
    fail?.({
      code: 1,
      message: "User denied Geolocation",
      PERMISSION_DENIED: 1,
      POSITION_UNAVAILABLE: 2,
      TIMEOUT: 3,
    });
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(undefined);
  });

  it("先成功：done 收到那个 position，之后推进 10 秒也只调一次", () => {
    vi.useFakeTimers();
    const done = vi.fn();
    const position = fakePosition();
    const getCurrentPosition = vi.fn(
      (success: (position: GeolocationPosition) => void) => {
        success(position);
      },
    );
    requestLocation({ getCurrentPosition }, done);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(position);
    vi.advanceTimersByTime(10000);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("先失败：按未提供定位回调一次，兜底到点不再回调", () => {
    vi.useFakeTimers();
    const done = vi.fn();
    const getCurrentPosition = vi.fn(
      (
        _success: (position: GeolocationPosition) => void,
        error?: (geoError: GeolocationPositionError) => void,
      ) => {
        error?.({
          code: 2,
          message: "Position unavailable",
          PERMISSION_DENIED: 1,
          POSITION_UNAVAILABLE: 2,
          TIMEOUT: 3,
        });
      },
    );
    requestLocation({ getCurrentPosition }, done);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(undefined);
    vi.advanceTimersByTime(10000);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("浏览器不支持 geolocation：同步按未提供回调一次，不起定时器", () => {
    vi.useFakeTimers();
    const done = vi.fn();
    requestLocation(undefined, done);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(undefined);
    expect(vi.getTimerCount()).toBe(0);
  });
});
