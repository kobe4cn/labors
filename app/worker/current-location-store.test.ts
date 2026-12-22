// 「使用当前位置」的会话内保持（#2498）的存取测试：测试环境是 node、没有
// jsdom，storage 一律注入内存版 FakeStorage；「没有 window」的回落路径
// 直接利用 node 环境顶层没有 window 这个事实。
import { describe, expect, it } from "vitest";

import {
  clearCurrentLocation,
  readCurrentLocation,
  toValidLatLng,
  writeCurrentLocation,
} from "./current-location-store";
import { nonStrings } from "../test/malicious-inputs";

const KEY = "labors.worker.currentLocation";
const FIX = { lat: -36.909, lng: 174.9033 };

/** 内存版 Storage（接口齐全，setItem/getItem 按 W3C 语义返回 null）。 */
class FakeStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

describe("readCurrentLocation / writeCurrentLocation 往返", () => {
  it("写入后读回同一坐标，键固定", () => {
    const storage = new FakeStorage();
    writeCurrentLocation(FIX, storage);
    expect(storage.getItem(KEY)).toBe(JSON.stringify(FIX));
    expect(readCurrentLocation(storage)).toEqual(FIX);
  });

  it("没存过时读回 null", () => {
    expect(readCurrentLocation(new FakeStorage())).toBeNull();
  });

  it("clear 之后读回 null", () => {
    const storage = new FakeStorage();
    writeCurrentLocation(FIX, storage);
    clearCurrentLocation(storage);
    expect(storage.getItem(KEY)).toBeNull();
    expect(readCurrentLocation(storage)).toBeNull();
  });

  it("边界值（lat ±90、lng ±180）有效", () => {
    const storage = new FakeStorage();
    for (const fix of [
      { lat: 90, lng: 180 },
      { lat: -90, lng: -180 },
      { lat: 0, lng: 0 },
    ]) {
      writeCurrentLocation(fix, storage);
      expect(readCurrentLocation(storage)).toEqual(fix);
    }
  });
});

describe("坏值当作没有并清掉", () => {
  // storage 里可能被别的脚本 / 扩展写过脏值：读的时候按不可信输入校验，
  // 各类坏值一律回落 null，且把这条脏值从 storage 里清掉。
  const badRawValues = [
    { label: "坏 JSON", raw: "not-json{" },
    { label: "null 字面量", raw: "null" },
    { label: "数组", raw: "[-36.9,174.9]" },
    { label: "字符串", raw: '"-36.9,174.9"' },
    { label: "坐标是字符串", raw: '{"lat":"-36.9","lng":"174.9"}' },
    { label: "lat 是 Infinity（1e999 解析成 Infinity）", raw: '{"lat":1e999,"lng":1}' },
    { label: "lat 越界（>90）", raw: '{"lat":91,"lng":1}' },
    { label: "lat 越界（<-90）", raw: '{"lat":-91,"lng":1}' },
    { label: "lng 越界（>180）", raw: '{"lat":1,"lng":181}' },
    { label: "lng 越界（<-180）", raw: '{"lat":1,"lng":-181}' },
    { label: "缺 lng", raw: '{"lat":-36.9}' },
    { label: "空对象", raw: "{}" },
  ];
  for (const { label, raw } of badRawValues) {
    it(`${label}：读回 null 且键被清掉`, () => {
      const storage = new FakeStorage();
      storage.setItem(KEY, raw);
      expect(readCurrentLocation(storage)).toBeNull();
      expect(storage.getItem(KEY)).toBeNull();
    });
  }
});

describe("storage 抛异常时不外抛", () => {
  it("getItem 抛异常：读回 null", () => {
    const storage = new FakeStorage();
    storage.setItem(KEY, JSON.stringify(FIX));
    const throwing = new Proxy(storage, {
      get(target, prop, receiver) {
        if (prop === "getItem") {
          return () => {
            throw new Error("SecurityError");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(readCurrentLocation(throwing)).toBeNull();
  });

  it("setItem 抛异常（配额满）：写不抛，读回 null", () => {
    const storage = new FakeStorage();
    const throwing = new Proxy(storage, {
      get(target, prop, receiver) {
        if (prop === "setItem") {
          return () => {
            throw new Error("QuotaExceededError");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(() => writeCurrentLocation(FIX, throwing)).not.toThrow();
    expect(readCurrentLocation(storage)).toBeNull();
  });

  it("removeItem 抛异常：清不抛", () => {
    const throwing = new Proxy(new FakeStorage(), {
      get(target, prop, receiver) {
        if (prop === "removeItem") {
          return () => {
            throw new Error("SecurityError");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(() => clearCurrentLocation(throwing)).not.toThrow();
  });
});

describe("没有可用 storage（node 环境、没有 window）", () => {
  it("不传 storage：读回 null", () => {
    expect(readCurrentLocation()).toBeNull();
  });

  it("不传 storage：写和清都不抛", () => {
    expect(() => writeCurrentLocation(FIX)).not.toThrow();
    expect(() => clearCurrentLocation()).not.toThrow();
  });
});

// #2577：浏览器 Geolocation 回调给的坐标也是不可信输入（扩展 / 测试桩可能
// 给 NaN、Infinity、越界值），页面先过 toValidLatLng，返回 null 按定位失败
// 处理、不写存储。与读回 sessionStorage 用同一份校验。
describe("toValidLatLng", () => {
  it("合法值原样返回（含边界 ±90 / ±180）", () => {
    for (const fix of [
      FIX,
      { lat: 90, lng: 180 },
      { lat: -90, lng: -180 },
      { lat: 0, lng: 0 },
    ]) {
      expect(toValidLatLng(fix)).toEqual(fix);
    }
  });

  it("只取 lat / lng，多余字段不带出", () => {
    expect(toValidLatLng({ ...FIX, accuracy: 5 })).toEqual(FIX);
  });

  it.each([
    { label: "lat 是 NaN", value: { lat: Number.NaN, lng: 174.9 } },
    { label: "lng 是 NaN", value: { lat: -36.9, lng: Number.NaN } },
    { label: "lat 是 Infinity", value: { lat: Infinity, lng: 174.9 } },
    { label: "lat 是 -Infinity", value: { lat: -Infinity, lng: 174.9 } },
    { label: "lng 是 Infinity", value: { lat: -36.9, lng: Infinity } },
    { label: "lng 是 -Infinity", value: { lat: -36.9, lng: -Infinity } },
    { label: "lat 越界（>90）", value: { lat: 90.0001, lng: 1 } },
    { label: "lat 越界（<-90）", value: { lat: -90.0001, lng: 1 } },
    { label: "lng 越界（>180）", value: { lat: 1, lng: 180.0001 } },
    { label: "lng 越界（<-180）", value: { lat: 1, lng: -180.0001 } },
    { label: "坐标是字符串数字", value: { lat: "-36.9", lng: "174.9" } },
    { label: "缺 lng", value: { lat: -36.9 } },
    { label: "空对象", value: {} },
  ])("$label：返回 null", ({ value }) => {
    expect(toValidLatLng(value)).toBeNull();
  });

  it.each(nonStrings)("非对象输入（$label）：返回 null", ({ value }) => {
    expect(toValidLatLng(value)).toBeNull();
  });
});
